"use strict";
// macOS 앱 종료 도우미(account-switching.js가 쓴다). 앱이 떠 있었는지를 함께 알려, 꺼져 있던 앱을
// "다시 띄우기"로 새로 켜지 않게 한다.
const { execFile } = require("node:child_process");

// osascript가 "was-running" 또는 "not-running"을 출력한다. 떠 있을 때만 종료를 요청한다.
function quitMacAppScriptArgs(appName) {
  return [
    "-e", `if application "${appName}" is running then`,
    "-e", `quit app "${appName}"`,
    "-e", `return "was-running"`,
    "-e", "end if",
    "-e", `return "not-running"`,
  ];
}

// 돌려주는 값: { ok, wasRunning, stdout, stderr }. wasRunning은 출력을 읽지 못하면 null이다.
function quitMacApp(appName, timeoutMs = 15000, execFileFn = execFile) {
  return new Promise((resolve) => {
    execFileFn("osascript", quitMacAppScriptArgs(appName), { timeout: timeoutMs }, (error, stdout, stderr) => {
      const out = String(stdout || "").trim();
      const wasRunning = out === "was-running" ? true : out === "not-running" ? false : null;
      resolve({ ok: !error, wasRunning, stdout: out, stderr: String(stderr || "").trim() });
    });
  });
}

// Codex 로그인 뒤 다시 띄우기의 정지 단계 결과. 떠 있지 않았으면 skipped로 알려 launch()를 부르지 않게 한다.
// osascript 실패(자동화 권한 거부·시간 초과)는 성공으로 보고하지 않는다(멈추지 않은 앱을 멈춘 것으로 오인하지 않게).
function codexMacStopResult(result) {
  if (!result.ok) throw new Error(result.stderr || "Codex Desktop 종료에 실패했습니다. (자동화 권한을 확인하세요)");
  if (result.wasRunning === false) return { ok: true, skipped: true, stdout: "Codex Desktop was not running." };
  return { ok: true, skipped: false, stdout: result.stderr || "Codex Desktop quit requested." };
}

module.exports = { codexMacStopResult, quitMacApp, quitMacAppScriptArgs };
