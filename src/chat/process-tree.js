"use strict";

// 실행한 CLI를 자손까지 끝낸다. Windows는 taskkill /T, macOS·Linux는 프로세스 그룹(실행기가 detached로 띄운다).
// 출처(POSIX 그룹 종료): CodePet src/chat/chat-agent-runner.js (b35793d), MIT
const { spawn, spawnSync } = require("node:child_process");

// 같은 자식을 다시 죽이려는 호출(출력 폭주 중 반복, 중지 거듭 누르기 등)은 무시합니다.
const treeKillStarted = new WeakSet();

// taskkill이 이 시간 안에 끝나지 않으면 더 기다리지 않고 직계 프로세스를 직접 끕니다. taskkill이 끝나지 않는
// 환경(Codex 샌드박스 등)에서는 기다리기만 하면 CLI가 남고 실행도 끝나지 않았습니다. 이때 손자 프로세스는 남을 수 있습니다.
const TREE_KILL_TIMEOUT_MS = 5000;

// SIGTERM을 받은 CLI가 스스로 정리할 시간. 넘기면 SIGKILL로 끝낸다(SIGTERM을 무시하면 close가 오지 않아 턴이 막힌다).
const GROUP_KILL_GRACE_MS = 500;

// SIGTERM을 보내고 유예 중인 그룹(자식 → SIGKILL 타이머).
const groupsInGrace = new Map();

// 앱 종료 경로 전용. 비동기 taskkill은 앱이 먼저 사라지면 함께 죽어(자식 프로세스 묶음) CLI가 남으므로,
// 종료가 시작된 뒤에는 taskkill이 끝날 때까지 기다린다. 앱이 곧 끝나므로 되돌리지 않는다.
// 그룹으로 띄운 자식은 앱과 함께 죽지 않고, 유예 타이머는 돌 시간이 없다. 중지해 둔 그룹도 여기서 바로 끝낸다.
let killTreeSynchronously = false;
function useSynchronousTreeKill() {
  killTreeSynchronously = true;
  for (const [child, timer] of groupsInGrace) {
    clearTimeout(timer);
    signalGroup(child, "SIGKILL");
  }
  groupsInGrace.clear();
}

// 그룹이 있으면 그룹 전체에, 없으면(detached 없이 띄운 자식) 직계 자식에게만 보낸다.
// 자식이 이미 끝났어도 그룹에는 보낸다: SIGTERM에 CLI만 끝나고 그 손자가 남았을 수 있다.
function signalGroup(child, signal) {
  try {
    process.kill(-child.pid, signal);
    return;
  } catch {
    // 그룹이 없다. 아래에서 직계 자식만 끈다.
  }
  if (child.exitCode != null || child.signalCode != null) return;
  try {
    child.kill(signal);
  } catch {
    // 이미 끝난 프로세스면 끌 것이 없다.
  }
}

// macOS·Linux: 그룹에 SIGTERM → 유예 → SIGKILL. 앱 종료 중이면 유예 없이 바로 SIGKILL(Windows의 taskkill /F와 같다).
// 실행기는 close가 와야 실행을 끝내므로, 프로세스가 실제로 끝났는지는 거기서 확인된다.
function killProcessGroup(child) {
  if (!child || child.exitCode != null || child.signalCode != null) return;
  // 띄우지 못한 자식(pid 없음)은 끌 그룹이 없다. 예전처럼 직계 자식만 한 번 끈다.
  if (!child.pid) {
    if (!child.killed) child.kill("SIGTERM");
    return;
  }
  if (killTreeSynchronously) {
    signalGroup(child, "SIGKILL");
    return;
  }
  if (treeKillStarted.has(child)) return;
  treeKillStarted.add(child);
  signalGroup(child, "SIGTERM");
  const timer = setTimeout(() => {
    groupsInGrace.delete(child);
    signalGroup(child, "SIGKILL");
  }, GROUP_KILL_GRACE_MS);
  if (typeof timer.unref === "function") timer.unref();
  groupsInGrace.set(child, timer);
}

// timeoutMs·spawnTaskkill은 시험에서 끝나지 않는 taskkill을 흉내 낼 때만 넘깁니다.
function killTree(child, platform = process.platform, { timeoutMs = TREE_KILL_TIMEOUT_MS, spawnTaskkill = spawn } = {}) {
  if (platform !== "win32") {
    killProcessGroup(child);
    return;
  }
  if (!child || child.killed || child.exitCode != null) return;
  // 이미 비동기 taskkill이 걸린 자식도 종료 경로에서는 끝까지 기다려 다시 죽인다.
  if (treeKillStarted.has(child) && !killTreeSynchronously) return;
  treeKillStarted.add(child);
  const killSelf = () => {
    try {
      child.kill();
    } catch {
      // 이미 끝난 프로세스면 끌 것이 없다.
    }
  };
  if (!child.pid) {
    killSelf();
    return;
  }
  // shell(cmd.exe) 경유 실행 시 자식까지 함께 종료해야 합니다.
  // taskkill이 트리를 훑기 전에 부모를 먼저 죽이면 자손이 고아로 남으므로,
  // taskkill이 끝난 뒤(또는 실행 자체가 막혔을 때)에만 직계 프로세스를 닫습니다.
  try {
    if (killTreeSynchronously) {
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: timeoutMs });
      killSelf();
      return;
    }
    const killer = spawnTaskkill("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
      windowsHide: true,
      stdio: "ignore",
    });
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(guard);
      killSelf();
    };
    // 시간 안에 끝나지 않은 taskkill은 그대로 두되(늦게라도 끝나면 남은 자손을 정리한다) 앱이나 시험이
    // 끝나는 것을 붙잡지 않게 놓아 준다. 출력을 받지 않으므로(stdio ignore) 열린 파이프도 없다.
    const guard = setTimeout(() => {
      try {
        killer.unref();
      } catch {
        // 놓아 주지 못해도 직계 프로세스는 바로 아래에서 끈다.
      }
      finish();
    }, timeoutMs);
    killer.on("error", finish);
    killer.on("close", finish);
  } catch {
    killSelf();
  }
}

module.exports = { killTree, useSynchronousTreeKill };
