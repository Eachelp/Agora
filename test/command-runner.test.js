"use strict";

// 6-3a 명령 실행기(src/chat/command-runner.js): 가짜 spawn으로 셸 인자·작업 폴더·표준 입력 닫힘·출력 이어 붙이기와 상한·중지, 실제 셸로 한글 출력과 종료 코드.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { startCommand } = require("../src/chat/command-runner");

function fakeSpawn() {
  const calls = [];
  const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
  const spawn = (file, args, options) => {
    calls.push({ file, args, options });
    return child;
  };
  return { spawn, child, calls };
}

// 시작하고, 끝날 때 불린 횟수를 센다.
function begin(options) {
  const updates = [];
  const handle = startCommand({ sessionId: "r1", cwd: "/work", command: "echo hi", onUpdate: (final) => updates.push(final), ...options });
  return { handle, updates };
}

test("셸 인자: Windows는 cmd /d /s /c에 명령을 한 쌍의 따옴표로, POSIX는 새 그룹의 /bin/sh -c로 띄우고, 표준 입력은 닫고 작업 폴더를 준다", () => {
  const win = fakeSpawn();
  begin({ spawn: win.spawn, platform: "win32", command: 'echo "한 글" && dir' });
  const [first] = win.calls;
  assert.match(first.file, /cmd(\.exe)?$/i);
  assert.deepEqual(first.args, ["/d", "/s", "/c", '"echo "한 글" && dir"']);
  assert.deepEqual([first.options.cwd, first.options.stdio, first.options.windowsVerbatimArguments, first.options.windowsHide, first.options.detached], ["/work", ["ignore", "pipe", "pipe"], true, true, undefined]);

  const posix = fakeSpawn();
  begin({ spawn: posix.spawn, platform: "linux", command: "ls | wc -l" });
  assert.deepEqual(posix.calls[0].args, ["-c", "ls | wc -l"]);
  assert.equal(posix.calls[0].file, "/bin/sh");
  assert.deepEqual([posix.calls[0].options.cwd, posix.calls[0].options.stdio[0], posix.calls[0].options.detached], ["/work", "ignore", true]);
});

test("출력: 표준 출력과 오류를 오는 순서대로 잇고, 색 부호와 CRLF를 정리하고, 나뉘어 온 한글을 깨지 않으며, 끝나면 종료 코드와 시간을 남긴다", () => {
  const { spawn, child } = fakeSpawn();
  const { handle, updates } = begin({ spawn, platform: "linux" });
  const bytes = Buffer.from("한글\n");
  child.stdout.emit("data", Buffer.from("\u001b[32m초록\u001b[0m\r\n"));
  child.stderr.emit("data", Buffer.from("오류\n"));
  child.stdout.emit("data", bytes.subarray(0, 4));
  child.stdout.emit("data", bytes.subarray(4));
  child.stdout.emit("data", Buffer.from("\u001b]0;제목\u0007끝"));
  assert.deepEqual(handle.snapshot(), { sessionId: "r1", command: "echo hi", running: true, text: "초록\n오류\n한글\n끝", omitted: false, exit: null });
  child.stdout.emit("end");
  child.emit("close", 3, null);
  const done = handle.snapshot();
  assert.equal(done.running, false);
  assert.deepEqual({ code: done.exit.code, signal: done.exit.signal, stopped: done.exit.stopped }, { code: 3, signal: null, stopped: false });
  assert.ok(done.exit.ms >= 0);
  assert.deepEqual(updates, [false, false, false, false, false, true], "출력마다 알리고 끝나면 한 번 알린다");
  child.stdout.emit("data", Buffer.from("늦은 출력"));
  assert.equal(handle.snapshot().text, "초록\n오류\n한글\n끝", "끝난 뒤 온 출력은 받지 않는다");
});

// 한글이 OEM 코드 페이지(949)로 나오는 PC에서만 견줄 수 있다.
function koreanOem() {
  if (process.platform !== "win32") return false;
  try {
    return /OEMCP\s+REG_SZ\s+949/.test(execFileSync(path.join(process.env.SystemRoot, "System32", "reg.exe"), ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage", "/v", "OEMCP"], { encoding: "latin1" }));
  } catch {
    return false;
  }
}

test("Windows 출력 읽기: 줄마다 UTF-8이면 그대로, 아니면 OEM 코드 페이지로 읽고, 줄이 끝나기 전 조각은 다음 조각을 기다린다", { skip: !koreanOem() && "OEM 코드 페이지가 949가 아니다" }, () => {
  const { spawn, child } = fakeSpawn();
  const { handle } = begin({ spawn, platform: "win32" });
  const utf8 = Buffer.from("노드 출력\n");
  const cp949 = Buffer.from([0xc7, 0xd1, 0xb1, 0xdb, 0x0a]); // "한글\n"
  child.stdout.emit("data", Buffer.concat([utf8, cp949.subarray(0, 2)]));
  assert.equal(handle.snapshot().text, "노드 출력\n", "끝나지 않은 줄은 기다린다");
  child.stdout.emit("data", Buffer.concat([cp949.subarray(2), Buffer.from("끝")]));
  assert.equal(handle.snapshot().text, "노드 출력\n한글\n");
  child.stdout.emit("end");
  assert.equal(handle.snapshot().text, "노드 출력\n한글\n끝", "스트림이 끝나면 남은 조각도 읽는다");
});

test("출력 상한: 최근 1MB(글자 수)만 두고 앞부분을 버렸다고 알린다", () => {
  const { spawn, child } = fakeSpawn();
  const { handle } = begin({ spawn, platform: "linux" });
  const limit = 1024 * 1024;
  child.stdout.emit("data", Buffer.from("a".repeat(limit)));
  assert.equal(handle.snapshot().omitted, false, "딱 상한이면 줄이지 않는다");
  child.stdout.emit("data", Buffer.from("b".repeat(10) + "끝"));
  const { text, omitted } = handle.snapshot();
  assert.equal(text.length, limit);
  assert.equal(omitted, true);
  assert.equal(text.slice(-12), "a" + "b".repeat(10) + "끝", "버려지는 쪽은 앞이고 남는 것은 가장 최근 쪽이다");
  assert.equal(text.indexOf("b"), limit - 11);
});

test("중지: 프로세스 트리를 끝내고 stopped로 남기며, 거듭 눌러도 kill은 부르되(중복은 killTree가 거른다) 끝맺음은 한 번이고, close가 오지 않아도 정해진 시간 뒤에 끝맺는다", async () => {
  const { spawn, child } = fakeSpawn();
  const killed = [];
  const { handle, updates } = begin({ spawn, platform: "win32", kill: (target, platform) => killed.push([target, platform]), killGraceMs: 20 });
  handle.stop();
  handle.stop();
  assert.deepEqual(killed, [[child, "win32"], [child, "win32"]], "앱 종료 중에는 이미 걸린 taskkill을 동기로 다시 끝내야 해서 거듭 불러도 kill까지 간다");
  assert.equal(handle.snapshot().running, true, "close가 오기 전까지는 실행 중이다");
  child.emit("close", 1, null);
  assert.deepEqual([handle.snapshot().running, handle.snapshot().exit.stopped], [false, true]);

  const stuck = fakeSpawn();
  const second = begin({ spawn: stuck.spawn, kill: () => {}, killGraceMs: 20 });
  second.handle.stop();
  second.handle.stop();
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.deepEqual([second.handle.snapshot().running, second.handle.snapshot().exit.stopped], [false, true]);
  assert.deepEqual(second.updates.filter(Boolean), [true], "끝맺음 알림은 한 번이다");
  assert.equal(updates.filter(Boolean).length, 1);
});

test("띄우지 못한 명령(없는 작업 폴더)은 오류와 함께 끝난다", async () => {
  const { spawn, child } = fakeSpawn();
  const { handle } = begin({ spawn });
  child.emit("error", new Error("spawn /bin/sh ENOENT"));
  child.emit("close", -2, null);
  assert.deepEqual([handle.snapshot().running, handle.snapshot().exit.error], [false, "spawn /bin/sh ENOENT"]);
});

// --- 실제 셸: 해 없는 명령만, 임시 폴더에서 ---

function runReal(command, cwd) {
  return new Promise((resolve) => {
    let handle;
    handle = startCommand({ sessionId: "r1", cwd, command, onUpdate: (final) => final && resolve(handle) });
  });
}

test("실제 셸: echo 한글은 깨지지 않고 종료 코드 0, 폴더 목록에 한글 파일 이름이 그대로 나온다", { skip: process.platform === "win32" && !koreanOem() && "OEM 코드 페이지가 949가 아니다" }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-cmd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "한글 파일.txt"), "x");
  const echoed = (await runReal("echo 한글 출력", dir)).snapshot();
  assert.equal(echoed.exit.code, 0);
  assert.match(echoed.text, /한글 출력/);
  const listed = (await runReal(process.platform === "win32" ? "dir" : "ls", dir)).snapshot();
  assert.match(listed.text, /한글 파일\.txt/);
  assert.doesNotMatch(listed.text, /\uFFFD/);
});

test("실제 셸: 종료 코드가 0이 아닌 명령과 표준 오류 출력, 없는 작업 폴더", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-cmd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const failed = (await runReal("echo stderr-line 1>&2 && exit 3", dir)).snapshot();
  assert.equal(failed.exit.code, 3);
  assert.match(failed.text, /stderr-line/);
  const missing = (await runReal("echo hi", path.join(dir, "없는 폴더"))).snapshot();
  assert.equal(missing.running, false);
  assert.ok(missing.exit.error || missing.exit.code !== 0);
});

test("실제 셸: 끝나지 않는 명령도 중지하면 트리째 끝나 stopped로 남고, 입력을 기다리는 명령은 바로 입력이 닫혀 끝난다", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-cmd-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const node = `"${process.execPath}"`;
  const waiting = await new Promise((resolve) => {
    const handle = startCommand({ sessionId: "r1", cwd: dir, command: `${node} -e "setTimeout(() => {}, 60000)"`, onUpdate: (final) => final && resolve(handle) });
    setTimeout(() => handle.stop(), 400);
  });
  assert.equal(waiting.snapshot().exit.stopped, true);
  const { code, signal } = waiting.snapshot().exit;
  assert.ok(code !== null || signal !== null, "close가 와서 끝났다(기다리다 시간이 다해 끝맺은 것이 아니다)");
  const reading = (await runReal(`${node} -e "process.stdin.on('end', () => console.log('입력 끝')); process.stdin.resume()"`, dir)).snapshot();
  assert.match(reading.text, /입력 끝/);
});
