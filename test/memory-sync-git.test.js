"use strict";

// 6-4b 기억 동기화의 원격 git(src/agora/memory/sync-git.js): 가짜 execFile로 부르는 인자·순서·환경·실패 처리를, 실제 git으로 빈 원격 하나(bare)와 클론 둘에서 두 기기가 오가는 것을 본다.
// 모든 폴더·저장소·원격은 임시 폴더다. 바깥 원격에는 아무것도 보내지 않는다(가짜는 아무것도 실행하지 않고, 실제 git은 임시 bare 저장소에만 닿는다).
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createSyncGit } = require("../src/agora/memory/sync-git");
const { createMemoryStore } = require("../src/agora/memory/store");
const { syncMemory, describeSync } = require("../src/agora/memory/sync");

const DEVICE = "0a1b2c3d";
const FILES = [`agora-memory/user/${DEVICE}.json`, `agora-memory/0123456789abcdef/${DEVICE}.json`];
const tmp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-sync-git-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
};
const exit = (code, stderr = "") => ({ error: Object.assign(new Error("실패"), { code }), stderr });

// handler(args, 몇 번째 호출)가 { error, stdout, stderr }를 돌려주면 그대로 콜백한다. 아무것도 안 돌려주면 성공이다.
function fake(folder, handler = () => undefined) {
  const calls = [];
  const exec = (file, args, options, callback) => {
    calls.push({ file, prefix: args.slice(0, 3), args: args.slice(3), options });
    const sub = args[3];
    const reply = handler(args.slice(3), calls.length) ?? (sub === "rev-parse" ? { stdout: `${folder}\n` } : {});
    setImmediate(() => callback(reply.error ?? null, reply.stdout ?? "", reply.stderr ?? ""));
  };
  return { git: createSyncGit(exec), calls, subs: () => calls.map((call) => call.args.join(" ")) };
}
// diff --cached --quiet는 바뀐 것이 있으면 종료 코드 1이다.
const staged = (args) => (args[0] === "diff" ? exit(1) : undefined);
const NOTHING_STAGED = () => undefined;

test("올리기: 맨 위 폴더 확인 → 자기 파일 add → 바뀐 것이 있을 때만 그 파일만 commit → pull --rebase → push 순서이고, 실행 방식은 고정이다", async (t) => {
  const folder = tmp(t);
  const { git, calls, subs } = fake(folder, staged);
  await git.push(folder, DEVICE, FILES);
  assert.deepEqual(subs(), [
    "rev-parse --show-toplevel",
    `add -- ${FILES.join(" ")}`,
    `diff --cached --quiet -- ${FILES.join(" ")}`,
    `commit -m agora memory ${DEVICE} -- ${FILES.join(" ")}`,
    "pull --rebase",
    "push",
  ]);
  for (const call of calls) {
    assert.equal(call.file, "git");
    assert.deepEqual(call.prefix, ["-C", folder, "--literal-pathspecs"]);
    assert.equal(call.options.timeout, 30000);
    assert.equal(call.options.windowsHide, true);
    assert.equal(call.options.env.GIT_TERMINAL_PROMPT, "0", "인증 창이 필요하면 기다리지 않고 실패한다");
    assert.equal(call.options.env.GCM_INTERACTIVE, "never");
    assert.equal(call.options.env.LC_ALL, "C");
    // Windows의 process.env는 이름의 대소문자를 가리지 않지만 펼친 객체는 가린다(CI 러너는 Path).
    const pathKey = Object.keys(call.options.env).find((key) => key.toUpperCase() === "PATH");
    assert.equal(call.options.env[pathKey], process.env.PATH, "나머지 환경은 그대로 넘긴다");
  }
  assert.equal(calls[3].args[2], `agora memory ${DEVICE}`);
});

test("받기: 읽기 전에는 커밋해 둔 뒤 pull --rebase까지만 한다. 바뀐 것이 없으면 commit하지 않고, 자기 파일이 없으면 add·commit도 하지 않는다", async (t) => {
  const folder = tmp(t);
  const clean = fake(folder, NOTHING_STAGED);
  await clean.git.pull(folder, DEVICE, FILES);
  assert.deepEqual(clean.subs(), ["rev-parse --show-toplevel", `add -- ${FILES.join(" ")}`, `diff --cached --quiet -- ${FILES.join(" ")}`, "pull --rebase"]);
  const empty = fake(folder, staged);
  await empty.git.push(folder, DEVICE, []);
  assert.deepEqual(empty.subs(), ["rev-parse --show-toplevel", "pull --rebase", "push"]);
});

test("부르는 git 명령은 이 일곱 가지뿐이고, 강제·브랜치·원격·저장소 만들기·되돌리기 인자는 어느 경로에도 없다", async (t) => {
  const folder = tmp(t);
  const all = [];
  const run = async (handler, step) => {
    const { git, calls } = fake(folder, handler);
    await git[step](folder, DEVICE, FILES).catch(() => {});
    all.push(...calls.map((call) => call.args));
  };
  await run(staged, "push");
  await run(staged, "pull");
  await run((args) => (args[0] === "pull" ? exit(1, "error: could not apply 1234567... agora memory\nCONFLICT (add/add)") : staged(args)), "push");
  await run((args) => (args[0] === "pull" ? exit(1, "no such ref was fetched") : staged(args)), "push");
  assert.ok(all.some((args) => args[0] === "rebase" && args[1] === "--abort"), "충돌 경로의 rebase --abort도 목록에 든다");
  assert.deepEqual([...new Set(all.map((args) => args[0]))].sort(), ["add", "commit", "diff", "pull", "push", "rebase", "rev-parse"]);
  const flat = all.flat();
  for (const bad of ["--force", "-f", "--force-with-lease", "--set-upstream", "-u", "--no-verify", "--amend", "--hard", "-b", "--all", "--mirror", "--delete", "origin"]) assert.equal(flat.includes(bad), false, bad);
  assert.deepEqual(all.filter((args) => args[0] === "push"), [["push"], ["push"]], "push에는 인자가 없다(원격·브랜치는 사용자가 git에 정해 둔 대로)");
  assert.deepEqual(all.filter((args) => args[0] === "pull").map((args) => args.join(" ")), Array(all.filter((args) => args[0] === "pull").length).fill("pull --rebase"));
  for (const args of all.filter((args) => ["add", "commit", "diff"].includes(args[0]))) assert.equal(args.slice(args.indexOf("--") + 1).every((file) => FILES.includes(file)), true, "경로는 자기 기기 파일뿐이다");
});

test("충돌로 리베이스가 멈추면 rebase --abort로 되돌리고 알리며 올리지 않는다. 충돌이 아닌 pull 실패에는 abort를 부르지 않는다", async (t) => {
  const folder = tmp(t);
  const conflict = fake(folder, (args) => (args[0] === "pull" ? exit(1, "Rebasing (1/1)error: could not apply 02a3d6c... agora memory\nhint: Resolve all conflicts manually") : staged(args)));
  await assert.rejects(conflict.git.push(folder, DEVICE, FILES), /충돌이 나서 되돌렸습니다/);
  assert.deepEqual(conflict.subs().slice(-2), ["pull --rebase", "rebase --abort"]);
  assert.equal(conflict.subs().includes("push"), false);

  // abort 자체가 실패해도(이미 풀렸다 등) 충돌로 알린다.
  const stuck = fake(folder, (args) => (args[0] === "pull" ? exit(1, "could not apply") : args[0] === "rebase" ? exit(128, "fatal: no rebase in progress") : staged(args)));
  await assert.rejects(stuck.git.pull(folder, DEVICE, FILES), /충돌이 나서 되돌렸습니다/);

  // 시간 초과로 git이 리베이스 도중에 죽었을 수 있다: 되돌리고(안 돼도 무시), 알리는 글은 시간 초과 그대로다.
  const killed = fake(folder, (args) => (args[0] === "pull" ? { error: Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM", code: null }) } : staged(args)));
  await assert.rejects(killed.git.push(folder, DEVICE, FILES), /30초 안에 끝나지 않았습니다/);
  assert.deepEqual(killed.subs().slice(-2), ["pull --rebase", "rebase --abort"]);

  // 사용자가 직접 하던 리베이스가 있어 pull이 거절당한 경우: 그 리베이스를 건드리지 않는다.
  const theirs = fake(folder, (args) => (args[0] === "pull" ? exit(128, "fatal: It seems that there is already a rebase-merge directory, and I wonder if you are in the middle of another rebase.") : staged(args)));
  await assert.rejects(theirs.git.push(folder, DEVICE, FILES), /종료 코드 128/);
  assert.equal(theirs.subs().some((sub) => sub.startsWith("rebase")), false);
});

test("원격이 비어 있어 받을 것이 없으면(첫 기기가 처음 올리기 전) 올리기는 계속한다", async (t) => {
  const folder = tmp(t);
  const empty = fake(folder, (args) => (args[0] === "pull" ? exit(1, "Your configuration specifies to merge with the ref 'refs/heads/master'\nfrom the remote, but no such ref was fetched.") : staged(args)));
  await empty.git.push(folder, DEVICE, FILES);
  assert.equal(empty.subs().at(-1), "push");
});

test("실패는 상태 줄에 쓸 한 줄이다: 원격 없음·인증 실패(원격 주소·비밀 값이 없다)·사용자 정보 없음·커밋하지 않은 변경·git 없음·시간 초과·저장소 아님", async (t) => {
  const folder = tmp(t);
  const failing = (sub, reply) => fake(folder, (args) => (args[0] === sub ? reply : args[0] === "diff" ? exit(1) : undefined));
  // 원격이 없어 받지 못하면 올리지 않는다.
  const noRemote = failing("pull", exit(1, "There is no tracking information for the current branch.\nPlease specify which branch you want to rebase against."));
  await assert.rejects(noRemote.git.push(folder, DEVICE, FILES), /^Error: 원격\(origin\)이나 추적 브랜치가 없습니다\./);
  assert.equal(noRemote.subs().includes("push"), false);
  await assert.rejects(failing("push", exit(128, "fatal: No configured push destination.\nEither specify the URL from the command-line or configure a remote repository using")).git.push(folder, DEVICE, FILES), /원격\(origin\)이나 추적 브랜치가 없습니다/);

  const secret = "remote: Invalid username or password.\nfatal: Authentication failed for 'https://user:ghp_SECRET123@example.com/me/mem.git/'";
  const rejected = await failing("push", exit(128, secret)).git.push(folder, DEVICE, FILES).catch((error) => error);
  assert.match(rejected.message, /^원격 인증에 실패했습니다\. git의 자격 증명 관리자에/);
  assert.doesNotMatch(rejected.message, /SECRET|example\.com|https/, "git이 낸 원문은 상태 줄에 싣지 않는다");
  await assert.rejects(failing("pull", exit(128, "fatal: could not read Username for 'https://example.com': terminal prompts disabled")).git.pull(folder, DEVICE, FILES), /원격 인증에 실패했습니다/);

  await assert.rejects(failing("commit", exit(128, "Author identity unknown\n\n*** Please tell me who you are.")).git.push(folder, DEVICE, FILES), /사용자 이름과 이메일이 없어 커밋하지 못했습니다/);
  await assert.rejects(failing("pull", exit(1, "error: cannot pull with rebase: You have unstaged changes.")).git.pull(folder, DEVICE, FILES), /커밋하지 않은 다른 변경이 있어 받지 못했습니다/);
  await assert.rejects(failing("push", exit(1, "! [rejected] master -> master (fetch first)\nTo https://user:tok@example.com/x.git")).git.push(folder, DEVICE, FILES), /^Error: git이 실패했습니다\(종료 코드 1\)\. 동기화 폴더에서 git으로 직접 확인해 주세요\.$/);

  const missing = fake(folder, () => ({ error: Object.assign(new Error("spawn git ENOENT"), { code: "ENOENT" }) }));
  await assert.rejects(missing.git.push(folder, DEVICE, FILES), /git을 찾을 수 없습니다/);
  const slow = fake(folder, (args) => (args[0] === "push" ? { error: Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM", code: null }) } : staged(args)));
  await assert.rejects(slow.git.push(folder, DEVICE, FILES), /git이 30초 안에 끝나지 않았습니다/);
  await assert.rejects(fake(folder, (args) => (args[0] === "rev-parse" ? exit(128, "fatal: not a git repository (or any of the parent directories): .git") : undefined)).git.pull(folder, DEVICE, FILES), /^Error: 동기화 폴더가 git 저장소가 아닙니다\.$/);
});

test("동기화 폴더가 저장소의 맨 위 폴더가 아니면(다른 저장소 안의 하위 폴더) 커밋도 받기도 올리기도 하지 않는다", async (t) => {
  const parent = tmp(t);
  const folder = path.join(parent, "sync");
  fs.mkdirSync(folder);
  const inside = fake(folder, (args) => (args[0] === "rev-parse" ? { stdout: `${parent.replaceAll("\\", "/")}\n` } : undefined));
  await assert.rejects(inside.git.push(folder, DEVICE, FILES), /저장소의 맨 위 폴더가 아닙니다/);
  assert.deepEqual(inside.subs(), ["rev-parse --show-toplevel"]);
  // git이 슬래시로 돌려주는 같은 폴더는 맨 위 폴더로 본다.
  const same = fake(folder, (args) => (args[0] === "rev-parse" ? { stdout: `${folder.replaceAll("\\", "/")}\n` } : undefined));
  await same.git.pull(folder, DEVICE, []);
});

// ---- 실제 git: 임시 bare 원격 하나와 클론 둘 ----

const hasGit = spawnSync("git", ["--version"]).status === 0;
const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0" } }).trim();
const DAY = Date.parse("2026-12-20T09:00:00+09:00");
const P = "project-p1";
const input = (text) => ({ type: "decision", text, trust: "agent", source: { sessionId: "s1", messageId: "m1", author: "claude" } });

function device(root, remote, id) {
  const folder = path.join(root, id);
  git(root, "clone", remote, folder);
  git(folder, "config", "user.name", id);
  git(folder, "config", "user.email", `${id}@example.invalid`);
  let clock = DAY;
  const store = createMemoryStore({ dir: path.join(root, `${id}-memory`, "memory", "builtin"), now: () => clock });
  const projects = [{ id: "p1", name: "배포" }];
  return { id, folder, store, at: (ms) => { clock = DAY + ms; }, sync: (mode = "all") => syncMemory({ store, projects, folder, device: id, mode, now: () => DAY, git: createSyncGit() }) };
}

test("실제 git: 빈 원격에서 시작한 두 기기가 파일 하나씩만 커밋하며 서로의 기억을 주고받는다", { skip: !hasGit && "git이 없다" }, async (t) => {
  const root = tmp(t);
  const remote = path.join(root, "origin.git");
  git(root, "init", "--bare", remote);
  const [a, b] = ["aaaaaaaa", "bbbbbbbb"].map((id) => device(root, remote, id));
  const subjects = () => git(remote, "log", "--format=%s", "--reverse", "HEAD").split("\n");

  // 첫 기기: 원격이 비어 받을 것이 없어도 올린다.
  a.at(1000);
  a.store.add(P, input("배포는 금요일 오후에만 한다"));
  const first = await a.sync();
  assert.equal(first.git, "", describeSync(first, "all", DAY));
  assert.match(describeSync(first, "all", DAY), / · 원격 git 반영함$/);
  assert.deepEqual(subjects(), ["agora memory aaaaaaaa"]);
  assert.match(git(remote, "ls-tree", "-r", "--name-only", "HEAD"), /^agora-memory\/[0-9a-f]{16}\/aaaaaaaa\.json$/);

  // 둘째 기기(원격이 비어 있을 때 복제한 것): 받아서 합치고, 자기 기억을 더해 올린다.
  const second = await b.sync();
  assert.deepEqual([second.git, second.merged], ["", 1]);
  assert.deepEqual(b.store.list(P).map((r) => r.text), ["배포는 금요일 오후에만 한다"]);
  b.at(5000);
  b.store.add(P, input("릴리스 노트는 영어로 쓴다"));
  assert.equal((await b.sync("write")).git, "");
  // 파일은 그 기기가 아는 전부라서, 받은 기억을 쓴 첫 동기화와 자기 기억을 더한 두 번째가 각각 커밋이다.
  assert.deepEqual(subjects(), ["agora memory aaaaaaaa", "agora memory bbbbbbbb", "agora memory bbbbbbbb"]);

  // 첫 기기가 받는다. 다른 기기 파일은 읽기만 하고 고쳐 쓰지 않는다(그 파일의 커밋은 그 기기 것뿐이다).
  const third = await a.sync();
  assert.deepEqual([third.git, third.merged], ["", 1]);
  assert.deepEqual(a.store.list(P).map((r) => r.text).sort(), ["릴리스 노트는 영어로 쓴다", "배포는 금요일 오후에만 한다"]);
  await b.sync();
  // 모든 커밋은 그 기기의 파일 하나만 바꾼다(다른 기기 파일은 읽기만 한다).
  for (const hash of git(remote, "log", "--format=%H").split("\n")) {
    const [subject, ...files] = git(remote, "show", "--name-only", "--format=%s", hash).split("\n").filter(Boolean);
    assert.deepEqual(files.map((file) => path.basename(file)), [`${subject.split(" ").at(-1)}.json`]);
  }
  for (const [dev, name] of [[a, "aaaaaaaa"], [b, "bbbbbbbb"]]) {
    assert.equal(git(dev.folder, "status", "--porcelain"), "", `${name} 폴더에 커밋하지 않은 것이 남지 않는다`);
    assert.equal(git(dev.folder, "rev-parse", "HEAD"), git(remote, "rev-parse", "HEAD"), `${name}는 원격과 같은 곳이다`);
  }
  // 바뀐 것이 없으면 커밋을 더 만들지 않는다.
  const commits = subjects().length;
  const quiet = await a.sync();
  assert.deepEqual([quiet.git, quiet.written, subjects().length], ["", 0, commits]);
});

test("실제 git: 사용자가 따로 스테이징해 둔 파일은 커밋에 들어가지 않고, 그 때문에 받지 못하면 상태 줄에 알리되 폴더 동기화는 끝난다", { skip: !hasGit && "git이 없다" }, async (t) => {
  const root = tmp(t);
  const remote = path.join(root, "origin.git");
  git(root, "init", "--bare", remote);
  const a = device(root, remote, "aaaaaaaa");
  a.at(1000);
  a.store.add(P, input("배포는 금요일 오후에만 한다"));
  await a.sync();
  fs.writeFileSync(path.join(a.folder, "notes.txt"), "내 메모");
  git(a.folder, "add", "notes.txt");
  a.at(2000);
  a.store.add(P, input("두 번째 기억"));
  const own = git(a.folder, "ls-files", "agora-memory");
  const result = await a.sync("write");
  assert.match(result.git, /커밋하지 않은 다른 변경이 있어 받지 못했습니다/);
  assert.equal(result.written, 1, "폴더에는 썼다");
  assert.deepEqual(git(a.folder, "show", "--name-only", "--format=", "HEAD").split("\n"), [own], "방금 커밋은 자기 기기 파일뿐이다");
  assert.match(git(a.folder, "status", "--porcelain"), /^A {2}notes\.txt$/, "사용자의 스테이징은 그대로다");
  assert.equal(git(a.folder, "rev-list", "--count", "HEAD"), "2");
  assert.equal(git(remote, "rev-list", "--count", "HEAD"), "1", "받지 못했으니 올리지도 않았다");
  // 사용자가 자기 변경을 커밋하면 다음 동기화가 모두 올린다.
  git(a.folder, "commit", "-m", "내 메모");
  assert.equal((await a.sync("write")).git, "");
  assert.equal(git(remote, "rev-list", "--count", "HEAD"), "3");
});

test("실제 git: 리베이스가 충돌하면 되돌려 저장소가 멈춘 채로 남지 않고, 자기 파일과 로컬 기억은 그대로다", { skip: !hasGit && "git이 없다" }, async (t) => {
  const root = tmp(t);
  const remote = path.join(root, "origin.git");
  git(root, "init", "--bare", remote);
  const a = device(root, remote, "aaaaaaaa");
  a.at(1000);
  a.store.add(P, input("배포는 금요일 오후에만 한다"));
  await a.sync();
  // 같은 기기 id를 쓰는 다른 복제: 같은 이름의 다른 내용을 로컬에 커밋해 둔 상태에서 받는다.
  const twin = device(root, remote, "aaaaaaaa-twin");
  git(twin.folder, "pull", "--rebase");
  const file = git(twin.folder, "ls-files", "agora-memory").split("\n")[0];
  const [mine, theirs] = [path.join(twin.folder, file), path.join(a.folder, file)];
  fs.writeFileSync(mine, "{ \"v\": 1, \"records\": [] }\n");
  git(twin.folder, "commit", "-am", "agora memory aaaaaaaa");
  fs.writeFileSync(theirs, `${fs.readFileSync(theirs, "utf8")}\n`);
  git(a.folder, "commit", "-am", "agora memory aaaaaaaa 2");
  git(a.folder, "push");
  const before = fs.readFileSync(mine, "utf8");
  const result = await syncMemory({ store: twin.store, projects: [{ id: "p1", name: "배포" }], folder: twin.folder, device: "0a1b2c3d", mode: "all", now: () => DAY, git: createSyncGit() });
  assert.match(result.git, /충돌이 나서 되돌렸습니다/);
  assert.equal(fs.existsSync(path.join(twin.folder, ".git", "rebase-merge")) || fs.existsSync(path.join(twin.folder, ".git", "rebase-apply")), false, "리베이스가 멈춘 채 남지 않는다");
  assert.equal(fs.readFileSync(mine, "utf8").replaceAll("\r\n", "\n"), before, "줄바꿈 변환(core.autocrlf)만 달라질 수 있다");
  assert.equal(git(twin.folder, "status", "--porcelain"), "");
});
