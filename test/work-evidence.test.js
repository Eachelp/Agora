"use strict";

// 6-2b 기억의 작업 증거: 저장할 때 변경 파일의 내용 지문을 source.work에 붙이는 것(capture), 고를 때 그 파일의 지금 지문과 견주는 것(changedIds),
// 프롬프트 줄의 표시, 레코드 칸이 옛 레코드·옛 앱과 어긋나지 않는 것. git은 저장소 맨 위 폴더를 묻는 데만 쓰이므로 가짜 실행기로 보고,
// 실제 git이 든 임시 저장소로 한 번 끝까지 돌려 본다. 배선(꺼짐이면 코드를 불러오지 않음, 저장 레코드에 칸이 없음)은 work-evidence-ipc.test.js가 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createWorkspaceGit } = require("../src/chat/workspace-git");
const { createWorkEvidence } = require("../src/chat/work-evidence");
const { createMemoryStore } = require("../src/agora/memory/store");
const { acceptRemembered } = require("../src/agora/memory/intake");
const { renderMemoryBlock } = require("../src/agora/memory/select");

const sha1 = (text) => crypto.createHash("sha1").update(text).digest("hex");
const STALE = "0".repeat(40);
const failWith = (code) => Object.assign(new Error("git 실패"), { code });
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const INSIDE = ["rev-parse", "--is-inside-work-tree", "--show-toplevel"];
const hasGit = (() => {
  try {
    execFileSync("git", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

function tmpDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

// answer(명령부)가 { stdout } 또는 { error }를 돌려준다. { hang: true }면 끝내 답하지 않는다. 모든 호출을 calls에 쌓는다.
function fakeGit(answer) {
  const calls = [];
  const impl = (file, args, options, callback) => {
    const call = { args, options, folder: args[args.indexOf("-C") + 1], command: args.slice(args.indexOf("--literal-pathspecs") + 1) };
    calls.push(call);
    const result = answer(call.command);
    if (result.hang) return;
    setImmediate(() => (result.error ? callback(result.error, "") : callback(null, result.stdout ?? "")));
  };
  return { impl, calls };
}

const evidenceOf = (answer) => {
  const fake = fakeGit(answer);
  return { fake, evidence: createWorkEvidence(createWorkspaceGit(fake.impl)) };
};

// 실제 파일이 든 임시 폴더. 가짜 git이 이 폴더를 저장소 맨 위라고 답하고, 맨 위 폴더를 묻는 것 말고는 모두 오류로 답한다.
function repoFixture(t, files = { "src/a.js": "a\n", "src/b.js": "b\n", "docs/ok.md": "ok\n", "new.txt": "n\n" }) {
  const dir = tmpDir(t, "work-evidence-repo-");
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  };
  for (const [name, text] of Object.entries(files)) write(name, text);
  return { dir, write, ...evidenceOf((command) => (same(command, INSIDE) ? { stdout: `true\n${dir}\n` } : { error: new Error(`부르면 안 되는 명령: ${command.join(" ")}`) })) };
}

const record = (id, work) => ({ id, source: { author: "claude", ...(work === undefined ? {} : { work }) } });
const work = (files) => ({ files });

test("저장: 변경 파일을 저장소 맨 위 기준 상대 경로와 내용 지문으로 돌려주고, 아직 커밋하지 않은 파일도 붙는다", async (t) => {
  const { dir, fake, evidence } = repoFixture(t);
  fs.mkdirSync(path.join(dir, "src", "dir.js"));
  const result = await evidence.capture(dir, [
    path.join(dir, "src", "a.js"), "src/b.js", path.join(os.tmpdir(), "elsewhere", "x.js"), "../outside.js", path.join(dir, "src", "a.js"), "docs/ok.md", "gone.js", "src/dir.js",
  ]);
  assert.deepEqual(result, work({ "src/a.js": sha1("a\n"), "src/b.js": sha1("b\n"), "docs/ok.md": sha1("ok\n") }), "밖의 파일·없는 파일·폴더는 빠지고 중복은 하나다");
  // git은 저장소 맨 위 폴더를 묻는 한 번뿐이다(파일 상태·커밋은 읽지 않는다).
  assert.deepEqual(fake.calls.map((call) => call.command), [INSIDE]);
  assert.ok(fake.calls.every((call) => call.folder === dir && call.args.includes("--literal-pathspecs") && call.options.timeout === 5000));
});

test("저장: 하위 폴더가 작업 폴더여도 맨 위 기준 경로이고, 읽을 수 없는 파일은 자리를 차지하지 않으며, 파일은 최대 10개다", async (t) => {
  const many = Array.from({ length: 15 }, (_, index) => `f${index}.js`);
  const { dir, write, evidence } = repoFixture(t, { "sub/x.js": "x", "sub/y.js": "y", "top.js": "t" });
  const sub = path.join(dir, "sub");
  assert.deepEqual(Object.keys((await evidence.capture(sub, [path.join(sub, "x.js"), "y.js", path.join(dir, "top.js")])).files), ["sub/x.js", "sub/y.js", "top.js"]);
  for (const name of many) write(name, name);
  assert.deepEqual(Object.keys((await evidence.capture(dir, ["m1.js", "m2.js", "m3.js", ...many])).files), many.slice(0, 10));
  write("big.bin", Buffer.alloc(2 * 1024 * 1024 + 1));
  assert.equal(await evidence.capture(dir, ["big.bin"]), null, "너무 큰 파일은 지문을 만들지 않는다");
});

test("저장: 붙일 것이 없으면 null이다 — 작업 폴더·변경 파일 없음, git 없음, git 폴더 아님, 읽을 수 있는 파일이 없음", async (t) => {
  const files = ["src/a.js"];
  const none = repoFixture(t);
  assert.equal(await none.evidence.capture(null, files), null);
  assert.equal(await none.evidence.capture(none.dir, []), null);
  assert.equal(await none.evidence.capture(none.dir, undefined), null);
  assert.equal(await none.evidence.capture(none.dir, [path.join(os.tmpdir(), "elsewhere", "x.js"), "gone.js"]), null, "저장소 밖·없는 파일뿐");
  assert.equal(await evidenceOf(() => ({ error: failWith("ENOENT") })).evidence.capture(none.dir, files), null, "git 없음");
  assert.equal(await evidenceOf(() => ({ error: failWith(128) })).evidence.capture(none.dir, files), null, "git 폴더가 아님");
  assert.equal(await evidenceOf(() => ({ stdout: "false\n" })).evidence.capture(none.dir, files), null);
});

test("저장: git이 끝내 답하지 않으면 1초 안에 붙이지 않고 지나간다", async (t) => {
  const { dir } = repoFixture(t);
  const started = Date.now();
  assert.equal(await evidenceOf(() => ({ hang: true })).evidence.capture(dir, ["src/a.js"]), null);
  assert.ok(Date.now() - started < 3000, "5초 시간 제한까지 기다리지 않는다");
});

test("저장: 작업 폴더가 링크(junction)여도 그 안의 경로가 저장소(실제 경로) 안으로 풀린다", async (t) => {
  const { dir, evidence } = repoFixture(t);
  const link = path.join(tmpDir(t, "work-evidence-link-"), "ws");
  fs.symlinkSync(dir, link, "junction");
  const result = await evidence.capture(link, [path.join(link, "src", "a.js"), "src/b.js"]);
  assert.deepEqual(result, work({ "src/a.js": sha1("a\n"), "src/b.js": sha1("b\n") }));
  // 작업 폴더(하위 폴더) 밖이지만 저장소 안인 파일을 다른 이름(링크, CI의 8.3 짧은 이름)으로 적어도 빠지지 않는다.
  assert.deepEqual(await evidence.capture(path.join(dir, "src"), ["a.js", path.join(link, "docs", "ok.md")]), work({ "src/a.js": sha1("a\n"), "docs/ok.md": sha1("ok\n") }));
});

test("고르기: 내용이 달라졌거나 사라졌으면 바뀜, 같으면 안 바뀜이다(내용이 같게 다시 쓰이면 안 바뀜)", async (t) => {
  const { dir, write, fake, evidence } = repoFixture(t);
  const saved = await evidence.capture(dir, ["src/a.js", "src/b.js"]);
  const records = [record("r1", saved), record("r2", work({ ...saved.files })), record("r3", work({ "docs/ok.md": sha1("ok\n") })), record("r4"), record("r5", null)];
  const ids = async () => [...await evidence.changedIds(dir, records)];
  assert.deepEqual(await ids(), [], "저장한 그대로면 안 바뀜(저장할 때 커밋 전 변경이었어도 같다)");
  write("src/a.js", "a\n");
  assert.deepEqual(await ids(), [], "같은 내용으로 다시 써도 안 바뀜");
  write("src/b.js", "b 수정\n");
  assert.deepEqual(await ids(), ["r1", "r2"]);
  write("src/b.js", "b\n");
  fs.rmSync(path.join(dir, "src", "a.js"));
  assert.deepEqual(await ids(), ["r1", "r2"], "지워졌다");
  write("docs/ok.md", "고침");
  assert.deepEqual(await ids(), ["r1", "r2", "r3"]);
  assert.deepEqual(fake.calls.map((call) => call.command), [INSIDE], "git은 맨 위 폴더를 한 번만 묻는다");
});

test("고르기: 확인하지 못하면(git 없음, 시간 초과, 작업 폴더 없음) 표시 없이 지나간다", async (t) => {
  const { dir } = repoFixture(t);
  const a = record("r1", work({ "src/a.js": STALE }));
  assert.deepEqual([...await evidenceOf(() => ({ error: failWith("ENOENT") })).evidence.changedIds(dir, [a])], []);
  assert.deepEqual([...await evidenceOf(() => ({ error: failWith(128) })).evidence.changedIds(dir, [a])], [], "git 폴더가 아니다");
  const noFolder = evidenceOf(() => ({ stdout: `true\n${dir}\n` }));
  assert.deepEqual([...await noFolder.evidence.changedIds(null, [a])], []);
  assert.equal(noFolder.fake.calls.length, 0, "작업 폴더가 없으면 git을 부르지 않는다");

  const started = Date.now();
  assert.deepEqual([...await evidenceOf(() => ({ hang: true })).evidence.changedIds(dir, [a])], []);
  assert.ok(Date.now() - started < 1500, "0.2초 뒤에는 기다리지 않고 지나간다");
});

test("고르기: 한 번에 확인하는 기억은 작업 증거가 달린 것 가운데 앞의 20건까지다", async (t) => {
  const { dir, evidence } = repoFixture(t, Object.fromEntries(Array.from({ length: 25 }, (_, index) => [`c${index}.js`, `${index}`])));
  const crowd = Array.from({ length: 25 }, (_, index) => record(`c${index}`, work({ [`c${index}.js`]: STALE })));
  assert.deepEqual([...await evidence.changedIds(dir, [record("plain"), ...crowd])], crowd.slice(0, 20).map((entry) => entry.id));
});

test("고르기: 로그를 손으로 고쳐 모양이 틀린 칸은 읽지 않는다(위로 올라가는 경로, 절대 경로, 지문이 16진수가 아님)", async (t) => {
  const { dir, fake, evidence } = repoFixture(t);
  const bad = [
    record("h1", work({ "../x.js": STALE })), record("h2", work({ [path.join(dir, "src", "a.js")]: STALE })), record("h3", work({ "src/a.js": "--output=x" })),
    record("h4", work("src/a.js")), record("h5", work(["src/a.js"])), record("h6", "문자열"), record("h7", work({})), record("h8", work({ "src/a.js": 3, "a\0b": STALE })),
    record("h9", { head: STALE, files: ["src/a.js"] }), record("h10", work(null)), record("h11", work({ "src/a.js": [STALE] })),
  ];
  assert.deepEqual([...await evidence.changedIds(dir, bad)], []);
  assert.equal(fake.calls.length, 0, "맞는 칸이 없으면 git도 부르지 않는다");
  const mixed = [...await evidence.changedIds(dir, [record("ok", work({ "../x.js": STALE, "src/a.js": STALE, "src/b.js": 4 }))])];
  assert.deepEqual(mixed, ["ok"], "맞는 파일이 남으면 그것만 쓴다");
});

test("실행 인자: 저장과 고르기가 부르는 git은 맨 위 폴더를 묻는 rev-parse 한 번뿐이다", async (t) => {
  const { dir, fake, evidence } = repoFixture(t);
  await evidence.capture(dir, ["src/a.js"]);
  await evidence.changedIds(dir, [record("r1", work({ "src/a.js": STALE }))]);
  assert.deepEqual(fake.calls.map((call) => call.command), [INSIDE]);
});

test("판 규칙: 작업 증거 칸은 v:1 로그에 그대로 쓰이고 읽히며, 칸이 없는 옛 레코드와 어긋나지 않고, 지우기 정리에서도 남는다", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agora-work-store-")), "builtin");
  const open = () => createMemoryStore({ dir });
  const store = open();
  const saved = work({ "src/a.js": STALE });
  const withWork = store.add("project-p1", { type: "fact", text: "파서는 두 번 읽는다", trust: "agent", source: { author: "claude", work: saved } }).record;
  const without = store.add("project-p1", { type: "fact", text: "표는 마크다운으로 쓴다", trust: "agent", source: { author: "claude" } }).record;
  const gone = store.add("project-p1", { type: "fact", text: "지울 기억이다", trust: "agent", source: { author: "claude" } }).record;
  store.markDeleted("project-p1", gone.id);
  assert.equal(store.purge("project-p1"), 1);

  const lines = fs.readFileSync(path.join(dir, "project-p1.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(lines.every((line) => line.v === 1), "판 번호를 올리지 않는다");
  const reopened = open();
  assert.equal(reopened.isReadOnly("project-p1"), false, "읽기 전용 판정이 걸리지 않는다");
  assert.deepEqual(reopened.get("project-p1", withWork.id).source.work, saved);
  assert.equal(Object.hasOwn(reopened.get("project-p1", without.id).source, "work"), false);
  // 이 칸을 모르는 옛 앱은 source를 보지 않고(레코드 모양 검사는 칸이 없어도 같다) 쓰던 대로 읽는다: 칸의 모양이 무엇이든 레코드는 active다.
  fs.appendFileSync(path.join(dir, "project-p1.jsonl"), `${JSON.stringify({ v: 1, ts: 9, op: "put", record: { ...without, id: "odd", text: "이상한 칸의 기억", source: { work: 3 } } })}\n`);
  assert.equal(open().get("project-p1", "odd").status, "active");
});

test("쓰기 입구: work는 프로젝트 범위 레코드에만 붙고 개인 범위에는 붙지 않으며, 없으면 칸도 없다", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agora-work-intake-")), "builtin");
  const store = createMemoryStore({ dir });
  const items = [
    { type: "fact", content: "배포는 금요일에 한다" },
    { type: "preference", content: "답변은 존댓말로 쓴다 | 범위: 개인 | 근거: 앞으로 답변은 존댓말로 써 주세요" },
  ];
  const userMessages = [{ id: "u1", text: "앞으로 답변은 존댓말로 써 주세요" }];
  const saved = work({ "src/a.js": STALE });
  const run = (extra) => acceptRemembered(store, { projectId: "p1", items, userMessages, source: { sessionId: "s", messageId: "m", author: "claude" }, ...extra });

  const [project, personal] = run({ work: saved });
  assert.notEqual(store.get("user", personal.record.id), null, "개인 범위로 들어갔다");
  assert.deepEqual(store.get("project-p1", project.record.id).source.work, saved);
  assert.equal(Object.hasOwn(store.get("user", personal.record.id).source, "work"), false);

  const noWork = fs.mkdtempSync(path.join(os.tmpdir(), "agora-work-intake-"));
  const plain = createMemoryStore({ dir: path.join(noWork, "builtin") });
  const [plainProject] = acceptRemembered(plain, { projectId: "p1", items, userMessages, source: { sessionId: "s", messageId: "m", author: "claude" } });
  assert.equal(Object.hasOwn(plain.get("project-p1", plainProject.record.id).source, "work"), false, "스위치가 꺼져 work를 넘기지 않으면 칸이 없다");
});

test("프롬프트 줄: 관련 파일이 바뀐 기억의 줄 끝에만 한 줄 표시가 붙고 나머지 줄은 그대로다", () => {
  const row = (id, text) => ({ scope: "project-p1", counted: true, record: { id, type: "fact", trust: "agent", text, createdAt: Date.UTC(2026, 11, 20, 12) } });
  const picked = [row("aaaaaaaa-1", "파서는 두 번 읽는다"), row("bbbbbbbb-2", "표는 마크다운으로 쓴다")];
  const plain = renderMemoryBlock(picked);
  assert.equal(renderMemoryBlock(picked, new Set()), plain);
  const marked = renderMemoryBlock(picked, new Set(["bbbbbbbb-2"])).split("\n");
  assert.deepEqual(marked.slice(0, 2), plain.split("\n").slice(0, 2));
  assert.ok(marked[2].endsWith("표는 마크다운으로 쓴다 (관련 파일이 그 뒤 바뀜)"), marked[2]);
});

test("실제 git 저장소: 커밋 전 변경도 저장 → 안 바뀜 → 수정하면 바뀜 → 되돌리면 안 바뀜 → 커밋 기록이 바뀌어도 안 바뀜 → 지우면 바뀜", { skip: !hasGit }, async (t) => {
  const base = tmpDir(t, "agora-work-real-");
  const repo = path.join(base, "repo");
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-C", repo, ...args], { stdio: "pipe" }).toString().trim();
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  };
  fs.mkdirSync(repo);
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = base;
  t.after(() => { if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = ceiling; });
  git("init", "-q");
  const reader = createWorkspaceGit();
  const evidence = createWorkEvidence(reader);
  // 실제 git 실행은 부하가 있으면 0.2초가 모자랄 수 있다. 맨 위 폴더 답을 먼저 받아 두면(폴더마다 한 번만 묻고 기억한다) 고르기는 파일 읽기만 0.2초로 본다.
  await reader.repoRoot(repo, 20_000);

  write("a.js", "one\n");
  write("sub/b.js", "b\n");
  const fresh = await evidence.capture(repo, [path.join(repo, "a.js"), path.join(repo, "sub", "b.js")]);
  assert.deepEqual(fresh, work({ "a.js": sha1("one\n"), "sub/b.js": sha1("b\n") }), "첫 커밋 전이고 아직 커밋하지 않은 파일도 붙는다");
  const changed = async () => (await evidence.changedIds(repo, [record("r1", fresh)])).size === 1;

  assert.equal(await changed(), false, "안 바뀜");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  const index = fs.readFileSync(path.join(repo, ".git", "index"));
  assert.equal(await changed(), false, "저장한 내용 그대로 커밋해도 안 바뀜");
  assert.ok(index.equals(fs.readFileSync(path.join(repo, ".git", "index"))), "저장하고 확인해도 색인 파일은 그대로다");
  write("a.js", "one\ntwo\n");
  assert.equal(await changed(), true, "작업 트리의 수정");
  git("commit", "-q", "-am", "second");
  assert.equal(await changed(), true, "커밋된 수정");
  write("a.js", "one\n");
  assert.equal(await changed(), false, "내용이 처음으로 돌아오면 안 바뀜");
  // 줄바꿈 변환(autocrlf)을 켠 채 체크아웃하면 같은 내용이 CRLF로 다시 쓰인다. 줄바꿈만 다른 것은 바뀐 것이 아니다.
  git("add", "a.js");
  fs.rmSync(path.join(repo, "a.js"));
  git("-c", "core.autocrlf=true", "checkout", "--", "a.js");
  assert.equal(fs.readFileSync(path.join(repo, "a.js"), "utf8"), "one\r\n", "시험 전제: 체크아웃이 CRLF로 썼다");
  assert.equal(await changed(), false, "줄바꿈만 다른 파일은 안 바뀜");
  git("commit", "-q", "-a", "--amend", "--allow-empty", "-m", "rewritten");
  assert.equal(await changed(), false, "커밋 기록이 바뀌어도(리베이스 등) 내용만 본다");
  fs.rmSync(path.join(repo, "sub", "b.js"));
  assert.equal(await changed(), true, "지워졌다");
});
