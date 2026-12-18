"use strict";

// taskkill /T /F로 프로세스를 끝낼 수 있는 환경인지 한 번 확인한다. Codex 샌드박스처럼 taskkill이 끝나지 않는
// 곳에서는 손자 프로세스까지 끝나는지 보는 시험을 건너뛴다. 그런 곳에서 killTree는 5초 뒤 직계 프로세스만 끈다.
const { spawn, spawnSync } = require("node:child_process");
const { EventEmitter } = require("node:events");
const { PassThrough } = require("node:stream");

// 건너뛸 이유(문자열)를 돌려주고, 시험할 수 있으면 false를 돌려준다. node:test의 skip 옵션에 그대로 넘긴다.
function treeKillSkipReason() {
  if (process.platform !== "win32") return "Windows 전용 시험";
  // CI에서는 건너뛰지 않는다. 느린 러너에서 확인이 조용히 빠지면 손자 프로세스가 남는 회귀를 놓친다.
  if (process.env.CI) return false;
  const target = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore", windowsHide: true });
  target.unref();
  try {
    const result = spawnSync("taskkill", ["/pid", String(target.pid), "/T", "/F"], { windowsHide: true, timeout: 5000 });
    if (result.error || result.status !== 0) {
      const why = result.error ? result.error.code || result.error.message : "종료 코드 " + result.status;
      return "이 환경에서는 taskkill로 프로세스 트리를 끝낼 수 없어 건너뜀(" + why + ")";
    }
    return false;
  } finally {
    try {
      target.kill();
    } catch {
      // 이미 끝났으면 할 일이 없다.
    }
  }
}

// 띄우지 않은 가짜 자식. 받은 신호는 signals에 남는다. pid를 주지 않으면 pid가 없어서, 끌 때 실제 taskkill·process.kill에
// 닿지 않고 child.kill만 불린다.
function fakeChild(pid) {
  const child = new EventEmitter();
  Object.assign(child, { exitCode: null, signalCode: null, killed: false, signals: [] });
  if (pid !== undefined) child.pid = pid;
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

module.exports = { treeKillSkipReason, fakeChild };
