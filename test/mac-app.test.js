"use strict";
// macOS에서 Codex 로그인 뒤 "다시 띄우기"가 꺼져 있던 Codex Desktop을 새로 켜지 않는다(독립 검수 2026-12-01).
// 실제 mac에서는 확인하지 못했다. osascript는 가짜 execFile로 대신한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { codexMacStopResult, quitMacApp, quitMacAppScriptArgs } = require("../src/agora/mac-app");
const { readSource } = require("./source-helpers.cjs");

const fakeExecFile = (stdout, error = null) => (file, args, options, callback) => callback(error, stdout, "");

test("osascript는 앱이 떠 있을 때만 종료를 요청하고 떠 있었는지를 출력한다", async () => {
  const args = quitMacAppScriptArgs("Codex");
  assert.ok(args.join(" ").includes('if application "Codex" is running then'));
  assert.deepEqual(await quitMacApp("Codex", 1000, fakeExecFile("was-running\n")), { ok: true, wasRunning: true, stdout: "was-running", stderr: "" });
  assert.equal((await quitMacApp("Codex", 1000, fakeExecFile("not-running"))).wasRunning, false);
  assert.equal((await quitMacApp("Codex", 1000, fakeExecFile(""))).wasRunning, null);
});

test("떠 있지 않던 Codex Desktop은 정지 결과가 skipped라 다시 띄우지 않고, 실패는 성공으로 보고하지 않는다", async () => {
  assert.equal(codexMacStopResult({ ok: true, wasRunning: false }).skipped, true);
  assert.equal(codexMacStopResult({ ok: true, wasRunning: true }).skipped, false);
  assert.equal(codexMacStopResult({ ok: true, wasRunning: null }).skipped, false, "모르면 예전처럼 다시 띄운다");
  assert.throws(() => codexMacStopResult({ ok: false, stderr: "not authorized" }), /not authorized/);
  // 계정 모듈의 darwin 정지 경로가 이 결과를 그대로 쓴다. restartCodexDesktopText는 skipped면 launch()를 부르지 않는다.
  const source = readSource("src/agora/account-switching.js");
  assert.match(source, /return codexMacStopResult\(await quitMacApp\("Codex", CODEX_DESKTOP_RESTART_CONFIG\.timeoutMs\)\);/);
  assert.match(source, /if \(stopped\?\.skipped \|\|/);
});
