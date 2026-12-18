"use strict";

// macOS·Linux에서 [중지]가 직계 자식에 SIGTERM 한 번만 보내던 문제. 손자 프로세스가 남고, CLI가 SIGTERM을 무시하면
// close가 오지 않아 그 담당자의 새 턴이 막혔다. 실행은 프로세스 그룹으로 띄우고 그룹에 SIGTERM → 유예 → SIGKILL을 보낸다.
// 이 PC(Windows)에서도 돌도록 POSIX 경로는 가짜 자식·가짜 process.kill로 순서를 본다. 실제 프로세스 시험은 POSIX에서만 돈다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");
const { runAgentProcess } = require("../src/chat/chat-agent-runner");
const { killTree } = require("../src/chat/process-tree");
const { createChatFeature } = require("../src/chat/chat-ipc");

function fakeChild(pid) {
  const child = new EventEmitter();
  Object.assign(child, { pid, exitCode: null, signalCode: null, killed: false, signals: [] });
  child.kill = (signal) => {
    child.killed = true;
    child.signals.push(signal);
    return true;
  };
  child.stdin = new PassThrough();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  return child;
}

// 진짜 process.kill은 부르지 않는다(가짜 pid가 다른 기기에서 실제 프로세스 그룹일 수 있다).
function mockKill(t, { noGroup = false } = {}) {
  const calls = [];
  t.mock.method(process, "kill", (pid, signal) => {
    calls.push([pid, signal]);
    if (noGroup && pid < 0) throw Object.assign(new Error("kill ESRCH"), { code: "ESRCH" });
    return true;
  });
  return calls;
}

test("POSIX 중지는 프로세스 그룹에 SIGTERM을 보내고, 유예 뒤 SIGKILL로 그룹을 끝낸다", (t) => {
  const calls = mockKill(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeChild(4321);
  killTree(child, "linux");
  assert.deepEqual(calls, [[-4321, "SIGTERM"]]);
  t.mock.timers.tick(100);
  // 중지를 거듭 눌러도 SIGTERM을 다시 보내거나 유예를 줄이지 않는다.
  killTree(child, "linux");
  assert.deepEqual(calls, [[-4321, "SIGTERM"]]);
  t.mock.timers.tick(10_000);
  assert.deepEqual(calls, [[-4321, "SIGTERM"], [-4321, "SIGKILL"]]);
  assert.deepEqual(child.signals, [], "그룹이 있으면 직계 자식에게 따로 보내지 않는다");
});

test("그룹이 없는 자식(detached 없이 띄움)은 직계 자식에게 같은 순서로 보낸다", (t) => {
  mockKill(t, { noGroup: true });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeChild(4322);
  killTree(child, "darwin");
  assert.deepEqual(child.signals, ["SIGTERM"]);
  t.mock.timers.tick(10_000);
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
});

test("POSIX 실행은 프로세스 그룹으로 띄우고, 중지하면 SIGTERM → 유예 → SIGKILL 뒤 프로세스가 끝나야 실행이 끝난다", async (t) => {
  const calls = mockKill(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const child = fakeChild(5001);
  let spawnOptions = null;
  const run = runAgentProcess({
    commandPath: "fake-cli",
    prompt: "hi",
    platform: "linux",
    silenceWarningMs: 0,
    spawnFn: (command, args, options) => {
      spawnOptions = options;
      return child;
    },
  });
  assert.equal(spawnOptions.detached, true);
  let settled = false;
  run.promise.then(() => { settled = true; });
  run.cancel();
  assert.deepEqual(calls, [[-5001, "SIGTERM"]]);
  t.mock.timers.tick(100);
  assert.deepEqual(calls, [[-5001, "SIGTERM"]], "유예가 끝나기 전에는 SIGKILL을 보내지 않는다");
  t.mock.timers.tick(10_000);
  assert.deepEqual(calls, [[-5001, "SIGTERM"], [-5001, "SIGKILL"]]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false, "프로세스가 끝났는지 확인하기 전에는 실행을 끝내지 않는다");
  child.signalCode = "SIGKILL";
  child.emit("exit", null, "SIGKILL");
  child.emit("close", null, "SIGKILL");
  const result = await run.promise;
  assert.equal(result.cancelled, true);
});

test("Windows 실행은 지금처럼 프로세스 그룹 없이 띄운다", async () => {
  const child = fakeChild(5002);
  let spawnOptions = null;
  const run = runAgentProcess({
    commandPath: "fake-cli",
    prompt: "hi",
    platform: "win32",
    silenceWarningMs: 0,
    spawnFn: (command, args, options) => {
      spawnOptions = options;
      return child;
    },
  });
  assert.notEqual(spawnOptions.detached, true);
  child.exitCode = 0;
  child.emit("close", 0);
  await run.promise;
});

// 진짜 자식과 손자를 띄워 본다. CI의 Ubuntu·macOS에서 돈다.
test("POSIX: SIGTERM을 무시하는 CLI와 그 손자도 중지하면 모두 끝나고 실행이 끝난다", { skip: process.platform === "win32" ? "POSIX 전용 시험" : false, timeout: 15_000 }, async () => {
  const grandSrc = "process.on('SIGTERM',()=>{});console.log('ready');setInterval(()=>{},1000)";
  const parentSrc = [
    "const { spawn } = require('node:child_process');",
    "process.on('SIGTERM', () => {});",
    `const g = spawn(process.execPath, ['-e', ${JSON.stringify(grandSrc)}], { stdio: ['ignore', 'pipe', 'ignore'] });`,
    "g.stdout.once('data', () => console.log(JSON.stringify({ kind: 'status', pid: g.pid })));",
    "setInterval(() => {}, 1000);",
  ].join("\n");
  let grandPid = null;
  let ready;
  const started = new Promise((resolve) => { ready = resolve; });
  const run = runAgentProcess({
    commandPath: process.execPath,
    argv: ["-e", parentSrc],
    prompt: "",
    silenceWarningMs: 0,
    parseLine: (line) => {
      try { return JSON.parse(line); } catch { return null; }
    },
    onEvent: (event) => {
      if (event.kind === "status" && event.pid) {
        grandPid = event.pid;
        ready();
      }
    },
  });
  await started;
  const at = Date.now();
  run.cancel();
  const result = await Promise.race([run.promise, new Promise((resolve) => setTimeout(() => resolve("hang"), 10_000))]);
  assert.notEqual(result, "hang", "SIGTERM을 무시하는 CLI를 중지했는데 실행이 끝나지 않았습니다");
  assert.equal(result.cancelled, true);
  assert.ok(Date.now() - at < 5000);
  // 끝난 고아 손자는 OS가 거둘 때까지 잠깐 좀비로 남을 수 있다.
  const running = () => {
    try {
      process.kill(grandPid, 0);
    } catch {
      return false;
    }
    if (process.platform !== "linux") return true;
    try {
      return !/\) Z /.test(fs.readFileSync(`/proc/${grandPid}/stat`, "utf8"));
    } catch {
      return false;
    }
  };
  for (let i = 0; i < 40 && running(); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(running(), false, "SIGTERM을 무시하는 손자 프로세스가 남았습니다");
});

// 앱 종료 경로는 한 방향으로만 켜지므로(useSynchronousTreeKill) 이 파일의 마지막 시험이어야 한다.
// 그룹으로 띄운 자식은 앱이 꺼져도 따라 죽지 않으므로, 앱이 사라지기 전에 그룹째 끝내야 한다.
test("앱 종료(shutdown) 뒤에는 유예 없이 프로세스 그룹에 바로 SIGKILL을 보낸다", (t) => {
  const storeRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agora-process-tree-"));
  t.after(() => fs.rmSync(storeRoot, { recursive: true, force: true }));
  const feature = createChatFeature({
    electron: { ipcMain: { handle() {}, on() {}, send() {} }, dialog: {}, BrowserWindow: class {}, shell: {} },
    storeRoot,
    capabilities: { defs: [], getRecord: () => null, discover: async () => [] },
  });
  const calls = mockKill(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  // 사용자가 먼저 중지해 유예 중이던 실행: 방은 중지 때 취소 목록을 비우므로 종료 경로가 다시 부르지 않는다.
  const stopping = fakeChild(6001);
  killTree(stopping, "linux");
  feature.shutdown();
  assert.deepEqual(calls, [[-6001, "SIGTERM"], [-6001, "SIGKILL"]]);
  // 종료 경로가 끄는 실행(방의 stopAllSilently → 실행 취소 → killTree).
  killTree(fakeChild(6002), "linux");
  assert.deepEqual(calls, [[-6001, "SIGTERM"], [-6001, "SIGKILL"], [-6002, "SIGKILL"]]);
  t.mock.timers.tick(10_000);
  assert.equal(calls.length, 3, "종료 경로에서 끝낸 그룹에 유예 타이머가 다시 보내지 않는다");
});
