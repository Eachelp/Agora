"use strict";

// 6-2a 변경 파일 패널의 git 읽기(src/chat/workspace-git.js): 실행 인자(읽기 명령만), 안내 상태, 목록에 없는 경로 거부,
// 작업 폴더 밖으로 풀리는 새 파일 거부, 출력 상한은 가짜 실행기로 보고, 실제 git이 든 임시 저장소로 한 번 끝까지 돌려 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createWorkspaceGit, parseStatus, parseNumstat } = require("../src/chat/workspace-git");

const nul = (...parts) => parts.map((part) => `${part}\0`).join("");
const failWith = (code, extra = {}) => Object.assign(new Error("git 실패"), { code, ...extra });

// 시험이 끝나면 지우는 임시 폴더(실제 경로).
function tmpDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

// answer(명령부, 폴더)가 { stdout } 또는 { error, stdout? }를 돌려준다. 모든 호출을 calls에 쌓는다.
function fakeGit(answer) {
  const calls = [];
  const impl = (file, args, options, callback) => {
    const at = args.indexOf("--literal-pathspecs");
    const call = { file, args, options, folder: args[args.indexOf("-C") + 1], command: args.slice(at + 1) };
    calls.push(call);
    const result = answer(call.command, call.folder);
    setImmediate(() => (result.error ? callback(result.error, result.stdout || "") : callback(null, result.stdout ?? "")));
  };
  return { impl, calls };
}

const INSIDE = ["rev-parse", "--is-inside-work-tree", "--show-toplevel"];
const STATUS = ["status", "--porcelain=v1", "-z", "--untracked-files=all"];
const NUMSTAT = ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "HEAD"];
const DIFF = (file) => ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD", "--", file];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function repoAnswer(root, { status = "", numstat = "", diff = () => "" } = {}) {
  return (command) => {
    if (same(command, INSIDE)) return { stdout: `true\n${root}\n` };
    if (same(command, STATUS)) return { stdout: status };
    if (same(command, NUMSTAT)) return { stdout: numstat };
    if (command[0] === "diff") return { stdout: diff(command.at(-1)) };
    throw new Error(`부르면 안 되는 명령: ${command.join(" ")}`);
  };
}

test("실행 인자: 읽기 명령 넷만, 셸 없이, 폴더·경로 해석·fsmonitor·잠금을 고정하고 5초·256KB로 묶는다", async (t) => {
  const root = tmpDir(t, "agora-git-args-");
  const workspace = path.join(root, "sub");
  fs.mkdirSync(workspace);
  fs.writeFileSync(path.join(workspace, "new.txt"), "x\n");
  const fake = fakeGit(repoAnswer(root, { status: nul(" M sub/a.txt", "?? sub/new.txt", "?? other.txt"), numstat: nul("1\t0\tsub/a.txt"), diff: () => "@@ -1 +1 @@\n-a\n+b\n" }));
  const git = createWorkspaceGit(fake.impl);
  await git.status(workspace);
  await git.diff(workspace, "sub/a.txt");
  await git.diff(workspace, "sub/new.txt");

  assert.deepEqual(fake.calls.map((call) => call.command), [INSIDE, STATUS, NUMSTAT, DIFF("sub/a.txt")]);
  const PREFIX = ["--no-optional-locks", "-c", "core.quotepath=off", "-c", "core.fsmonitor=false", "-C"];
  const WRITERS = ["add", "apply", "checkout", "reset", "stash", "fetch", "commit", "clean", "restore", "rm", "mv", "merge", "rebase", "pull", "push", "config", "init", "clone", "update-index"];
  for (const call of fake.calls) {
    assert.equal(call.file, "git");
    assert.deepEqual(call.args.slice(0, 6), PREFIX);
    assert.equal(call.args[7], "--literal-pathspecs");
    assert.ok(["rev-parse", "status", "diff"].includes(call.command[0]), call.command[0]);
    assert.deepEqual(call.command.filter((arg) => WRITERS.includes(arg)), [], "저장소를 바꾸는 명령은 부르지 않는다");
    assert.deepEqual(call.options, { timeout: 5000, maxBuffer: 256 * 1024, windowsHide: true, encoding: "utf8" }, "셸 옵션이 없다");
  }
  // 첫 호출만 작업 폴더에서, 나머지는 git이 알려 준 저장소 맨 위 폴더에서 돈다.
  assert.deepEqual(fake.calls.map((call) => call.folder), [workspace, root, root, root]);
  assert.equal(fake.calls.filter((call) => call.command.includes("--")).length, 1, "경로를 받는 명령은 diff 하나이고, 새 파일은 git에 묻지 않고 읽는다");
  assert.deepEqual((await git.status(workspace)).files.map((file) => file.path), ["sub/a.txt", "sub/new.txt"], "작업 폴더 밖(other.txt)의 변경은 목록에 없다");
  await assert.rejects(git.diff(workspace, "other.txt"), /목록에 없는/);
});

test("상태 해석: 이름 바꿈은 원래 경로를 건너뛰고, 상태 글자와 더한·뺀 줄 수가 붙고, 바이너리·새 파일은 줄 수가 없다", () => {
  const status = nul("M  a.txt", " D gone.txt", "R  new name.txt", "old name.txt", "A  b.txt", "UU c.txt", "?? 한글 파일.txt", " T mode.sh");
  assert.deepEqual(parseStatus(status, false), [
    { path: "a.txt", status: "M" }, { path: "gone.txt", status: "D" }, { path: "new name.txt", status: "R" },
    { path: "b.txt", status: "A" }, { path: "c.txt", status: "U" }, { path: "한글 파일.txt", status: "?" }, { path: "mode.sh", status: "M" },
  ]);
  const stats = parseNumstat(`3\t1\ta.txt\0-\t-\timg.png\0` + "2\t0\t\0old name.txt\0new name.txt\0", false);
  assert.deepEqual([...stats], [["a.txt", { added: 3, removed: 1 }], ["img.png", { added: null, removed: null }], ["new name.txt", { added: 2, removed: 0 }]]);
});

test("안내 상태: git 없음, git 폴더 아님, 첫 커밋 전, 시간 초과", async () => {
  const kind = async (answer) => (await createWorkspaceGit(fakeGit(answer).impl).status("/work")).kind;
  assert.equal(await kind(() => ({ error: failWith("ENOENT") })), "no-git");
  assert.equal(await kind(() => ({ error: failWith(128) })), "not-repo");
  assert.equal(await kind(() => ({ stdout: "false\n" })), "not-repo", ".git 안에서는 작업 트리가 아니다");
  assert.equal(await kind((command) => (same(command, NUMSTAT) ? { error: failWith(128) } : repoAnswer("/work")(command))), "no-commit");
  await assert.rejects(createWorkspaceGit(fakeGit(() => ({ error: failWith(null, { killed: true }) })).impl).status("/work"), /5초/);
});

test("출력 상한: 잘린 목록은 끊긴 마지막 항목을 버리고 알린다, 잘린 diff도 앞부분을 돌려준다", async (t) => {
  const root = tmpDir(t, "agora-git-cap-");
  const cut = Object.assign(new Error("max"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
  const fake = fakeGit((command) => (same(command, STATUS) ? { error: cut, stdout: nul(" M a.txt", " M b.txt").slice(0, -4) }
    : command[0] === "diff" && command.includes("--") ? { error: cut, stdout: "@@ -1 +1 @@\n+앞부분" } : repoAnswer(root)(command)));
  const git = createWorkspaceGit(fake.impl);
  const result = await git.status(root);
  assert.deepEqual(result.files.map((file) => file.path), ["a.txt"]);
  assert.equal(result.truncated, true);
  assert.deepEqual(await git.diff(root, "a.txt"), { kind: "text", diff: "@@ -1 +1 @@\n+앞부분", truncated: true });
});

test("diff는 방금 낸 목록에 있는 경로만 받고, 거절한 요청은 git을 부르지 않는다", async (t) => {
  const root = tmpDir(t, "agora-git-gate-");
  const other = tmpDir(t, "agora-git-gate-other-");
  const fake = fakeGit(repoAnswer(root, { status: nul(" M a.txt"), numstat: nul("1\t1\ta.txt"), diff: () => "Binary files a/a.txt and b/a.txt differ\n" }));
  const git = createWorkspaceGit(fake.impl);
  await assert.rejects(git.diff(root, "a.txt"), /목록에 없는/, "목록을 낸 적이 없으면 받지 않는다");
  await git.status(root);
  const before = fake.calls.length;
  for (const bad of ["b.txt", "../a.txt", "/etc/passwd", "a.txt/..", "", null, 5, { path: "a.txt" }]) await assert.rejects(git.diff(root, bad), /목록에 없는/, String(bad));
  await assert.rejects(git.diff(other, "a.txt"), /목록에 없는/, "다른 폴더의 목록으로는 받지 않는다");
  assert.equal(fake.calls.length, before);
  assert.deepEqual(await git.diff(root, "a.txt"), { kind: "binary" });
});

test("추적하지 않는 새 파일: 앞 256KB를 모두 추가된 줄로 보이고, 바이너리·너무 큰 파일·폴더·작업 폴더 밖으로 풀리는 경로를 가른다", async (t) => {
  const root = tmpDir(t, "agora-git-new-");
  const outside = tmpDir(t, "agora-git-outside-");
  fs.writeFileSync(path.join(root, "a.txt"), "첫 줄\n둘째 줄\n");
  fs.writeFileSync(path.join(root, "empty.txt"), "");
  fs.writeFileSync(path.join(root, "bin.dat"), Buffer.from([1, 2, 0, 3]));
  fs.writeFileSync(path.join(root, "big.txt"), `${"x".repeat(99)}\n`.repeat(4000));
  fs.mkdirSync(path.join(root, "dir"));
  fs.writeFileSync(path.join(outside, "secret.txt"), "비밀\n");
  fs.symlinkSync(outside, path.join(root, "link"), "junction");
  const names = ["a.txt", "empty.txt", "bin.dat", "big.txt", "dir/", "link/secret.txt", "gone.txt"];
  const git = createWorkspaceGit(fakeGit(repoAnswer(root, { status: nul(...names.map((name) => `?? ${name}`)) })).impl);
  await git.status(root);

  assert.deepEqual(await git.diff(root, "a.txt"), { kind: "text", diff: "@@ -0,0 +1,2 @@\n+첫 줄\n+둘째 줄", truncated: false });
  assert.deepEqual(await git.diff(root, "empty.txt"), { kind: "text", diff: "", truncated: false });
  assert.deepEqual(await git.diff(root, "bin.dat"), { kind: "binary" });
  const big = await git.diff(root, "big.txt");
  assert.equal(big.truncated, true);
  assert.ok(big.diff.length <= 256 * 1024 + 4000 && big.diff.length > 200 * 1024, "앞 256KB만 읽는다");
  await assert.rejects(git.diff(root, "dir/"), /파일이 아니라서/);
  await assert.rejects(git.diff(root, "link/secret.txt"), /작업 폴더 밖/);
  await assert.rejects(git.diff(root, "gone.txt"), /찾지 못했습니다/);
});

test("하위 폴더가 작업 폴더이면 경계는 그 폴더다: 저장소의 다른 곳 변경은 목록에 없고, 그쪽으로 풀리는 링크의 새 파일은 거절한다", async (t) => {
  const root = tmpDir(t, "agora-git-scope-");
  const docs = path.join(root, "docs");
  fs.mkdirSync(docs);
  fs.writeFileSync(path.join(root, "secret.txt"), "저장소 맨 위의 파일\n");
  fs.writeFileSync(path.join(docs, "ok.txt"), "안\n");
  fs.symlinkSync(root, path.join(docs, "up"), "junction");
  const status = nul("?? secret.txt", "?? docs/ok.txt", "?? docs/up/secret.txt", " M docsx/near.txt");
  const git = createWorkspaceGit(fakeGit(repoAnswer(root, { status })).impl);

  const listed = await git.status(docs);
  assert.deepEqual(listed.files.map((file) => file.path), ["docs/ok.txt", "docs/up/secret.txt"], "docs/ 안의 것만 남고, 이름이 비슷한 docsx/는 빠진다");
  assert.equal((await git.diff(docs, "docs/ok.txt")).diff, "@@ -0,0 +1,1 @@\n+안");
  await assert.rejects(git.diff(docs, "docs/up/secret.txt"), /작업 폴더 밖/, "글자로는 docs/ 안이지만 실제로는 저장소 맨 위 파일이다");
  await assert.rejects(git.diff(docs, "secret.txt"), /목록에 없는/);
  assert.equal((await git.status(root)).files.length, 4, "저장소 맨 위가 작업 폴더이면 모두 보인다");
});

// 실제 git이 든 임시 저장소. git이 없는 PC에서는 건너뛴다. 저장소는 이 시험이 만든 임시 폴더이고, 그 안에서만 쓴다.
let hasGit = true;
try {
  execFileSync("git", ["--version"], { stdio: "ignore" });
} catch {
  hasGit = false;
}

test("실제 git 저장소: 목록·줄 수·diff가 맞고, 하위 폴더가 작업 폴더이면 그 안의 것만 보이며, 저장소를 바꾸지 않는다", { skip: !hasGit }, async (t) => {
  const base = tmpDir(t, "agora-git-real-");
  const repo = path.join(base, "repo");
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-C", repo, ...args], { stdio: "pipe" });
  const write = (name, text) => {
    fs.mkdirSync(path.dirname(path.join(repo, name)), { recursive: true });
    fs.writeFileSync(path.join(repo, name), text);
  };
  fs.mkdirSync(repo);
  const reader = createWorkspaceGit();
  // 첫 커밋 전과 저장소가 아닌 폴더. 위쪽 폴더를 뒤져 이 PC의 다른 저장소를 만나지 않게 한다.
  const ceiling = process.env.GIT_CEILING_DIRECTORIES;
  process.env.GIT_CEILING_DIRECTORIES = base;
  t.after(() => { if (ceiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES; else process.env.GIT_CEILING_DIRECTORIES = ceiling; });
  assert.equal((await reader.status(repo)).kind, "not-repo");
  git("init", "-q");
  assert.equal((await reader.status(repo)).kind, "no-commit");

  write("tracked.txt", "one\ntwo\n");
  write("docs/guide.md", "# 안내\n");
  write("gone.txt", "bye\n");
  write("img.bin", Buffer.from([0, 1, 2]));
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  write("tracked.txt", "one\nTWO\nthree\n");
  write("img.bin", Buffer.from([0, 9, 9, 9]));
  fs.rmSync(path.join(repo, "gone.txt"));
  write("staged.txt", "s\n");
  git("add", "staged.txt");
  write("한글 파일.txt", "새 파일\n");
  write("docs/guide.md", "# 안내\n추가\n");
  write("docs/draft.md", "초안\n");
  const indexBefore = fs.readFileSync(path.join(repo, ".git", "index"));

  const result = await reader.status(repo);
  assert.equal(result.kind, "ok");
  const byPath = Object.fromEntries(result.files.map((file) => [file.path, file]));
  assert.deepEqual(Object.keys(byPath).sort(), ["docs/draft.md", "docs/guide.md", "gone.txt", "img.bin", "staged.txt", "tracked.txt", "한글 파일.txt"]);
  assert.deepEqual([byPath["tracked.txt"].status, byPath["tracked.txt"].added, byPath["tracked.txt"].removed], ["M", 2, 1]);
  assert.deepEqual([byPath["gone.txt"].status, byPath["gone.txt"].added, byPath["gone.txt"].removed], ["D", 0, 1]);
  assert.deepEqual([byPath["staged.txt"].status, byPath["staged.txt"].added], ["A", 1]);
  assert.deepEqual([byPath["img.bin"].added, byPath["img.bin"].removed], [null, null]);
  assert.deepEqual([byPath["한글 파일.txt"].status, byPath["한글 파일.txt"].added], ["?", null]);

  const tracked = await reader.diff(repo, "tracked.txt");
  assert.equal(tracked.kind, "text");
  assert.match(tracked.diff, /^@@ -1,2 \+1,3 @@\n one\n-two\n\+TWO\n\+three\n$/m);
  assert.deepEqual(await reader.diff(repo, "img.bin"), { kind: "binary" });
  assert.match((await reader.diff(repo, "gone.txt")).diff, /-bye/);
  assert.match((await reader.diff(repo, "staged.txt")).diff, /\+s/);
  assert.equal((await reader.diff(repo, "한글 파일.txt")).diff, "@@ -0,0 +1,1 @@\n+새 파일");

  // 하위 폴더가 작업 폴더: 같은 저장소에서 그 안의 변경만 보이고, 경로는 저장소 맨 위 기준 그대로라 diff가 맞는다.
  const docs = path.join(repo, "docs");
  const scoped = await reader.status(docs);
  assert.deepEqual(scoped.files.map((file) => [file.path, file.status]), [["docs/guide.md", "M"], ["docs/draft.md", "?"]]);
  assert.match((await reader.diff(docs, "docs/guide.md")).diff, /\+추가/);
  assert.equal((await reader.diff(docs, "docs/draft.md")).diff, "@@ -0,0 +1,1 @@\n+초안");
  await assert.rejects(reader.diff(docs, "tracked.txt"), /목록에 없는/);
  assert.ok(indexBefore.equals(fs.readFileSync(path.join(repo, ".git", "index"))), "목록과 diff를 읽어도 색인 파일은 그대로다");
});
