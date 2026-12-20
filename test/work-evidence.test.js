"use strict";

// 6-2b 기억의 작업 증거: 저장할 때 변경 파일과 HEAD를 source.work에 붙이는 것(capture), 고를 때 그 파일이 그 뒤 바뀌었는지 읽는 것(changedIds),
// 프롬프트 줄의 표시, 레코드 칸이 옛 레코드·옛 앱과 어긋나지 않는 것. git은 가짜 실행기로 보고, 실제 git이 든 임시 저장소로 한 번 끝까지 돌려 본다.
// 배선(꺼짐이면 코드를 불러오지 않음, 저장 레코드에 칸이 없음)은 work-evidence-ipc.test.js가 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createWorkspaceGit } = require("../src/chat/workspace-git");
const { createWorkEvidence } = require("../src/chat/work-evidence");
const { createMemoryStore } = require("../src/agora/memory/store");
const { acceptRemembered } = require("../src/agora/memory/intake");
const { renderMemoryBlock } = require("../src/agora/memory/select");

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const nul = (...parts) => parts.map((part) => `${part}\0`).join("");
const failWith = (code, extra = {}) => Object.assign(new Error("git 실패"), { code, ...extra });
const REPO = path.join(os.tmpdir(), "work-evidence-repo");
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function tmpDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

// answer(명령부, 폴더)가 { stdout } 또는 { error }를 돌려준다. { hang: true }면 끝내 답하지 않는다. 모든 호출을 calls에 쌓는다.
function fakeGit(answer) {
  const calls = [];
  const impl = (file, args, options, callback) => {
    const call = { args, options, folder: args[args.indexOf("-C") + 1], command: args.slice(args.indexOf("--literal-pathspecs") + 1) };
    calls.push(call);
    const result = answer(call.command, call.folder);
    if (result.hang) return;
    setImmediate(() => (result.error ? callback(result.error, result.stdout || "") : callback(null, result.stdout ?? "")));
  };
  return { impl, calls };
}

const INSIDE = ["rev-parse", "--is-inside-work-tree", "--show-toplevel"];
const HEAD = ["rev-parse", "--verify", "HEAD"];
const STATUS = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
const SINCE = (head, files) => ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", head, "HEAD", "--", ...files];

// since·dirty는 (head, files) 또는 files를 받아 출력을 돌려주는 함수이거나 { error }다.
function repoAnswer({ root = REPO, head = SHA, since = "", dirty = "" } = {}) {
  const pick = (value, ...args) => (typeof value === "function" ? value(...args) : value);
  const out = (value) => (value?.error || value?.hang ? value : { stdout: value });
  return (command) => {
    if (same(command, INSIDE)) return { stdout: `true\n${root}\n` };
    if (same(command, HEAD)) return out(head);
    if (same(command.slice(0, 4), STATUS) && command[4] === "--") return out(pick(dirty, command.slice(5)));
    if (command[0] === "diff" && command.includes("--name-only")) return out(pick(since, command[6], command.slice(command.indexOf("--") + 1)));
    throw new Error(`부르면 안 되는 명령: ${command.join(" ")}`);
  };
}

const evidenceOf = (answer) => {
  const fake = fakeGit(answer);
  return { fake, evidence: createWorkEvidence(createWorkspaceGit(fake.impl)) };
};
const record = (id, work) => ({ id, source: { author: "claude", ...(work === undefined ? {} : { work }) } });

test("저장: 변경 파일을 저장소 맨 위 기준 상대 경로로 바꿔 HEAD와 함께 돌려주고, 밖의 파일·커밋 전 변경이 있는 파일은 뺀다", async () => {
  const { fake, evidence } = evidenceOf(repoAnswer({ dirty: nul(" M src/b.js", "?? new.txt") }));
  const work = await evidence.capture(REPO, [
    path.join(REPO, "src", "a.js"), "src/b.js", path.join(REPO, "new.txt"), path.join(os.tmpdir(), "elsewhere", "x.js"), "../outside.js", path.join(REPO, "src", "a.js"), "docs/ok.md",
  ]);
  assert.deepEqual(work, { head: SHA, files: ["src/a.js", "docs/ok.md"] });
  // 맨 위 폴더 묻기, HEAD 읽기, 상태 읽기 셋뿐이고, 상태는 저장소 안의 경로만(중복 없이) 글자 그대로 묻는다.
  assert.deepEqual(fake.calls.map((call) => call.command), [INSIDE, HEAD, [...STATUS, "--", "src/a.js", "src/b.js", "new.txt", "docs/ok.md"]]);
  assert.deepEqual(fake.calls.map((call) => call.folder), [REPO, REPO, REPO]);
  assert.ok(fake.calls.every((call) => call.args.includes("--literal-pathspecs") && call.args.includes("--no-optional-locks") && call.options.timeout === 5000));
});

test("저장: 하위 폴더가 작업 폴더여도 맨 위 기준 경로이고, 파일은 최대 10개다", async () => {
  const sub = path.join(REPO, "sub");
  const { evidence } = evidenceOf(repoAnswer());
  assert.deepEqual(await evidence.capture(sub, [path.join(sub, "x.js"), "y.js", path.join(REPO, "top.js")]), { head: SHA, files: ["sub/x.js", "sub/y.js", "top.js"] });
  const many = Array.from({ length: 15 }, (_, index) => `f${index}.js`);
  assert.deepEqual((await evidence.capture(REPO, many)).files, many.slice(0, 10));
});

test("저장: 붙일 것이 없으면 null이다 — 작업 폴더·변경 파일 없음, git 없음, git 폴더 아님, 첫 커밋 전, 모두 커밋 전 변경", async () => {
  const files = ["a.js"];
  const none = evidenceOf(repoAnswer());
  assert.equal(await none.evidence.capture(null, files), null);
  assert.equal(await none.evidence.capture(REPO, []), null);
  assert.equal(await none.evidence.capture(REPO, undefined), null);
  assert.equal(await none.evidence.capture(REPO, [path.join(os.tmpdir(), "elsewhere", "x.js")]), null, "저장소 밖 파일뿐이면 HEAD도 읽지 않는다");
  assert.deepEqual(none.fake.calls.map((call) => call.command), [INSIDE]);
  assert.equal(await evidenceOf(() => ({ error: failWith("ENOENT") })).evidence.capture(REPO, files), null);
  assert.equal(await evidenceOf(() => ({ error: failWith(128) })).evidence.capture(REPO, files), null);
  assert.equal(await evidenceOf((command) => (same(command, INSIDE) ? { stdout: "false\n" } : { stdout: "" })).evidence.capture(REPO, files), null);
  assert.equal(await evidenceOf(repoAnswer({ head: { error: failWith(128) } })).evidence.capture(REPO, files), null, "HEAD가 없는 새 저장소");
  assert.equal(await evidenceOf(repoAnswer({ dirty: nul(" M a.js") })).evidence.capture(REPO, files), null, "저장할 때 이미 바뀌어 있던 파일뿐");
  assert.equal(await evidenceOf(repoAnswer({ head: "git이 이상한 글을 냈다\n" })).evidence.capture(REPO, files), null, "HEAD가 16진수가 아니면 붙이지 않는다");
});

test("고르기: 커밋된 변경·작업 트리 변경이 있으면 바뀜, 없으면 안 바뀜이고, 같은 HEAD·같은 파일 묶음은 git을 한 번만 묻는다", async () => {
  const a = { head: SHA, files: ["a.js", "b.js"] };
  const changed = evidenceOf(repoAnswer({ since: (head) => (head === SHA ? nul("a.js") : "") }));
  assert.deepEqual([...await changed.evidence.changedIds(REPO, [record("r1", a), record("r2", { ...a }), record("r3", { head: OTHER, files: ["c.js"] }), record("r4"), record("r5", null)])], ["r1", "r2"]);
  // 맨 위 폴더는 한 번, 묶음(SHA+a·b, OTHER+c)마다 since와 status를 한 번씩. 모두 짧은 시간 제한(0.2초)이다.
  assert.deepEqual(changed.fake.calls.map((call) => call.command).sort(), [
    INSIDE, [...STATUS, "--", "a.js", "b.js"], [...STATUS, "--", "c.js"], SINCE(SHA, ["a.js", "b.js"]), SINCE(OTHER, ["c.js"]),
  ].sort());
  assert.ok(changed.fake.calls.every((call) => call.options.timeout === 200 && call.folder === REPO));

  assert.deepEqual([...await evidenceOf(repoAnswer({ dirty: nul(" M b.js") })).evidence.changedIds(REPO, [record("r1", a)])], ["r1"], "아직 커밋하지 않은 변경도 바뀜이다");
  assert.deepEqual([...await evidenceOf(repoAnswer()).evidence.changedIds(REPO, [record("r1", a)])], [], "안 바뀜");
});

test("고르기: 확인하지 못하면(HEAD가 사라짐, git 없음, 시간 초과, 작업 폴더 없음) 표시 없이 지나가고 다른 묶음은 따로 본다", async () => {
  const a = record("r1", { head: SHA, files: ["a.js"] });
  const b = record("r2", { head: OTHER, files: ["b.js"] });
  // 리베이스 등으로 한쪽 HEAD가 사라졌다: 그 묶음만 건너뛴다.
  const vanished = evidenceOf(repoAnswer({ since: (head) => (head === SHA ? { error: failWith(128) } : nul("b.js")) }));
  assert.deepEqual([...await vanished.evidence.changedIds(REPO, [a, b])], ["r2"]);
  assert.deepEqual([...await evidenceOf(() => ({ error: failWith("ENOENT") })).evidence.changedIds(REPO, [a, b])], []);
  assert.deepEqual([...await evidenceOf(() => ({ error: failWith(128) })).evidence.changedIds(REPO, [a, b])], [], "git 폴더가 아니다");
  const none = evidenceOf(repoAnswer({ since: nul("a.js") }));
  assert.deepEqual([...await none.evidence.changedIds(null, [a])], []);
  assert.equal(none.fake.calls.length, 0, "작업 폴더가 없으면 git을 부르지 않는다");

  // 한 묶음이라도 0.2초 안에 못 끝나면 그 턴은 모두 표시 없이 지나간다.
  const slow = evidenceOf((command) => (command[0] === "diff" && command.includes("--name-only") && command.includes(OTHER) ? { hang: true } : repoAnswer({ since: nul("a.js") })(command)));
  const started = Date.now();
  assert.deepEqual([...await slow.evidence.changedIds(REPO, [a, b])], []);
  assert.ok(Date.now() - started < 1500, "기다리지 않고 지나간다");
});

test("고르기: 로그를 손으로 고쳐 모양이 틀린 칸은 git에 보내지 않는다(옵션 끼워 넣기, 위로 올라가는 경로, 절대 경로)", async () => {
  const bad = [
    record("h1", { head: "--output=/tmp/x", files: ["a.js"] }), record("h2", { head: SHA, files: ["../x.js"] }), record("h3", { head: SHA, files: [path.join(REPO, "a.js")] }),
    record("h4", { head: SHA, files: "a.js" }), record("h5", { head: SHA, files: [] }), record("h6", "문자열"), record("h7", { head: SHA, files: [3, null, "a\0b"] }),
  ];
  const { fake, evidence } = evidenceOf(repoAnswer({ since: nul("x") }));
  assert.deepEqual([...await evidence.changedIds(REPO, bad)], []);
  assert.equal(fake.calls.length, 0);
  const mixed = evidenceOf(repoAnswer({ since: nul("a.js") }));
  assert.deepEqual([...await mixed.evidence.changedIds(REPO, [record("ok", { head: SHA, files: ["../x.js", "a.js", 4] })])], ["ok"], "맞는 파일이 남으면 그것만 쓴다");
  assert.deepEqual(mixed.fake.calls.map((call) => call.command).filter((command) => command[0] === "diff"), [SINCE(SHA, ["a.js"])]);
});

test("실행 인자: 읽기 명령(rev-parse·status·diff)뿐이고 저장소를 바꾸는 명령은 없다", async () => {
  const { fake, evidence } = evidenceOf(repoAnswer({ since: nul("a.js") }));
  await evidence.capture(REPO, ["a.js"]);
  await evidence.changedIds(REPO, [record("r1", { head: SHA, files: ["a.js"] })]);
  const WRITERS = ["add", "apply", "checkout", "reset", "stash", "fetch", "commit", "clean", "restore", "rm", "mv", "merge", "rebase", "pull", "push", "config", "init", "update-index"];
  assert.ok(fake.calls.length >= 5);
  for (const { command } of fake.calls) {
    assert.ok(["rev-parse", "status", "diff"].includes(command[0]), command[0]);
    assert.deepEqual(command.slice(0, command.indexOf("--") < 0 ? undefined : command.indexOf("--")).filter((arg) => WRITERS.includes(arg)), []);
  }
});

test("판 규칙: 작업 증거 칸은 v:1 로그에 그대로 쓰이고 읽히며, 칸이 없는 옛 레코드와 어긋나지 않고, 지우기 정리에서도 남는다", () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agora-work-store-")), "builtin");
  const open = () => createMemoryStore({ dir });
  const store = open();
  const work = { head: SHA, files: ["src/a.js"] };
  const withWork = store.add("project-p1", { type: "fact", text: "파서는 두 번 읽는다", trust: "agent", source: { author: "claude", work } }).record;
  const without = store.add("project-p1", { type: "fact", text: "표는 마크다운으로 쓴다", trust: "agent", source: { author: "claude" } }).record;
  const gone = store.add("project-p1", { type: "fact", text: "지울 기억이다", trust: "agent", source: { author: "claude" } }).record;
  store.markDeleted("project-p1", gone.id);
  assert.equal(store.purge("project-p1"), 1);

  const lines = fs.readFileSync(path.join(dir, "project-p1.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  assert.ok(lines.every((line) => line.v === 1), "판 번호를 올리지 않는다");
  const reopened = open();
  assert.equal(reopened.isReadOnly("project-p1"), false, "읽기 전용 판정이 걸리지 않는다");
  assert.deepEqual(reopened.get("project-p1", withWork.id).source.work, work);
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
  const work = { head: SHA, files: ["src/a.js"] };
  const run = (extra) => acceptRemembered(store, { projectId: "p1", items, userMessages, source: { sessionId: "s", messageId: "m", author: "claude" }, ...extra });

  const [project, personal] = run({ work });
  assert.notEqual(store.get("user", personal.record.id), null, "개인 범위로 들어갔다");
  assert.deepEqual(store.get("project-p1", project.record.id).source.work, work);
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

let hasGit = true;
try {
  execFileSync("git", ["--version"], { stdio: "ignore" });
} catch {
  hasGit = false;
}

test("실제 git 저장소: 저장 → 안 바뀜 → 수정하면 바뀜 → 커밋해도 바뀜, 다른 파일의 커밋·사라진 HEAD는 표시하지 않는다", { skip: !hasGit }, async (t) => {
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
  // 실제 git은 부하가 있으면 0.2초가 모자라 확인이 비는 일이 있다. 시간 제한을 늘려 git 읽기 자체(workChanged)만 본다. 0.2초 규칙은 위 가짜 git 시험이 본다.
  const reader = createWorkspaceGit();
  const evidence = createWorkEvidence(reader);
  const changed = (folder, work) => reader.workChanged(folder, work, 20_000);
  assert.equal(await evidence.capture(repo, ["a.js"]), null, "첫 커밋 전에는 붙이지 않는다");

  write("a.js", "one\n");
  write("sub/b.js", "b\n");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  write("sub/b.js", "b 수정\n");
  const work = await evidence.capture(repo, [path.join(repo, "a.js"), path.join(repo, "sub", "b.js")]);
  assert.deepEqual(work, { head: git("rev-parse", "HEAD"), files: ["a.js"] }, "커밋 전 변경이 있는 b.js는 빠진다");
  const index = fs.readFileSync(path.join(repo, ".git", "index"));

  assert.equal(await changed(repo, work), false, "안 바뀜");
  assert.ok(index.equals(fs.readFileSync(path.join(repo, ".git", "index"))), "저장하고 확인해도 색인 파일은 그대로다");
  write("a.js", "one\ntwo\n");
  assert.equal(await changed(repo, work), true, "작업 트리의 수정");
  git("add", "a.js");
  git("commit", "-q", "-m", "second");
  assert.equal(await changed(repo, work), true, "커밋된 수정");

  const fresh = await evidence.capture(repo, ["a.js"]);
  write("c.js", "c\n");
  git("add", "c.js");
  git("commit", "-q", "-m", "other file");
  assert.equal(await changed(repo, fresh), false, "다른 파일의 커밋은 바뀜이 아니다");
  await assert.rejects(changed(repo, { head: "1234567890".repeat(4), files: ["a.js"] }), { code: 128 }, "없는 HEAD는 확인하지 못한 것이다(던진다)");

  // 하위 폴더가 작업 폴더여도 맨 위 기준 경로로 적고 읽는다.
  const inSub = await evidence.capture(path.join(repo, "sub"), [path.join(repo, "a.js")]);
  assert.deepEqual(inSub.files, ["a.js"]);
  assert.equal(await changed(path.join(repo, "sub"), inSub), false);
  write("a.js", "three\n");
  assert.equal(await changed(path.join(repo, "sub"), inSub), true);
});
