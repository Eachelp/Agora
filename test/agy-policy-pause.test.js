"use strict";

// Antigravity 약관 6조·FAQ 때문에 Agora에서 AGY 호출을 멈춘 동안(2026-11-30, src/providers/agy-policy.js):
// - agy의 OAuth 토큰으로 Google 한도·계정 서버를 부르지 않는다(사용량 조회, 로그인 전 계정 확인).
// - AGY를 채팅·지휘·토론에서 부를 수 없고, `agy models`(서버 접속)도 돌리지 않는다. `--version`만 확인한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const winPath = path.win32;
const { agyAccessPaused, AGY_PAUSED_STATUS } = require("../src/providers/agy-policy");
const { createCapabilityService, toPublicProviders } = require("../src/providers/provider-capabilities");
const { toDiagnostics } = require("../src/providers/provider-diagnostics");
const { createProviderSnapshots, clearUsageCache } = require("../src/provider-usage");
const { buildAgentInvocation } = require("../src/chat/chat-argv");

const WIN_ENV = { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", ProgramFiles: "C:\\Program Files" };
const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

test("정책 스위치는 지금 AGY 호출을 멈춘 상태이고, 실제 앱의 조립 지점이 그 값을 넘긴다", () => {
  assert.equal(agyAccessPaused(), true);
  // 탐지 서비스(chat-ipc), 사용량 묶음과 계정 전환(main.js)이 모두 정책을 받는다.
  assert.match(read("src/chat/chat-ipc.js"), /createCapabilityService\(\{\s*agyAccessPaused: agyAccessPaused\(\),/);
  assert.equal((read("src/main.js").match(/agyAccessPaused: agyAccessPaused\(\),/g) || []).length, 2);
});

function agyService(paused) {
  const agyPath = winPath.join(WIN_ENV.LOCALAPPDATA, "agy", "bin", "agy.exe");
  const calls = [];
  const service = createCapabilityService({
    platform: "win32",
    env: WIN_ENV,
    home: "C:\\Users\\u",
    agyAccessPaused: paused,
    fs: { existsSync: (file) => file === agyPath, statSync: () => ({ mtimeMs: 1, size: 2 }) },
    runCommand: async (file, args) => {
      calls.push(args.join(" "));
      if (file === agyPath && args[0] === "--version") return { ok: true, stdout: "1.5.11\n", stderr: "" };
      if (file === agyPath && args[0] === "models") return { ok: true, stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\n", stderr: "" };
      return { ok: false, stdout: "", stderr: "" };
    },
  });
  return { service, calls };
}

test("멈춘 동안 AGY는 설치만 확인하고 부를 수 없는 상태가 되며, 모델 목록 조회(서버 접속)를 하지 않는다", async () => {
  const { service, calls } = agyService(true);
  const records = await service.discover();
  const agy = records.find((record) => record.id === "agy");
  assert.equal(agy.status, AGY_PAUSED_STATUS);
  assert.match(agy.reason, /약관/);
  assert.deepEqual(calls.filter((args) => args.startsWith("models")), [], "`agy models`를 돌리지 않는다");
  assert.ok(calls.includes("--version"));
  // 화면·진단에서는 설치됐지만 쓸 수 없는 상태로 보인다.
  const publicAgy = toPublicProviders(records).find((record) => record.id === "agy");
  assert.equal(publicAgy.available, false);
  assert.match(publicAgy.reason, /약관/);
  const diagnostic = toDiagnostics(records).find((entry) => entry.provider === "agy");
  assert.deepEqual([diagnostic.installed, diagnostic.errorCode], [true, "policy-paused"]);
  // 실행 인자 조립도 거절한다(어느 경로로 와도 agy가 뜨지 않는다).
  const invocation = buildAgentInvocation({ provider: agy, permissionMode: "chat", chatCwd: "C:\\x" });
  assert.equal(invocation.ok, false);
});

test("정책을 넘기지 않은 탐지(시험·도구용 기본값)는 예전처럼 AGY를 탐지한다", async () => {
  const { service, calls } = agyService(false);
  const agy = (await service.discover()).find((record) => record.id === "agy");
  assert.equal(agy.status, "cli");
  assert.ok(calls.some((args) => args.startsWith("models")));
});

test("멈춘 동안 사용량 묶음은 AGY 토큰을 읽지 않고 Google 서버에 접속하지 않는다", async (t) => {
  const originalFetch = global.fetch;
  const requests = [];
  clearUsageCache();
  t.after(() => { global.fetch = originalFetch; clearUsageCache(); });
  global.fetch = async (url) => {
    requests.push(url);
    if (url === "https://api.anthropic.com/api/oauth/usage") {
      return { ok: true, status: 200, json: async () => ({ five_hour: { utilization: 30 } }) };
    }
    throw new Error(`예상하지 못한 주소: ${url}`);
  };
  let tokenReads = 0;
  const snapshots = createProviderSnapshots({
    codexAccountSwitcher: { async fetchCurrentUsage() { return { rateLimits: {} }; } },
    claudeAccountSwitcher: { listProfiles: () => [] },
    antigravityAccountSwitcher: {
      async read() { tokenReads += 1; return { token: { access_token: "agy-access" } }; },
      listProfiles: () => [{ id: "agy-profile" }],
    },
    claudeLiveStore: { read: () => ({ claudeAiOauth: { accessToken: "c", refreshToken: "r" } }) },
    getClaudeAuthStatus: async () => ({}),
    providerVersion: () => "1.5.11",
    agyAccessPaused: true,
  });
  const usage = await snapshots.getUsageData();
  const agy = usage.find((entry) => entry.id === "agy");
  assert.deepEqual([agy.error, agy.gauges], ["조회 중지(약관)", []]);
  assert.equal(tokenReads, 0, "agy 로그인 토큰을 읽지 않는다");
  assert.equal(requests.some((url) => /googleapis\.com/.test(url)), false, "Google 한도·계정 서버에 접속하지 않는다");
  // 지금 계정 표시(이 PC의 계정 파일)는 그대로 보인다.
  const { agy: agySnapshot } = await snapshots.loadProviderSnapshots(false);
  assert.deepEqual(agySnapshot.accounts, [{ id: "agy-profile" }]);
});

test("멈춘 동안 AGY 로그인은 로그인 정보를 건드리지 않고 거절한다", () => {
  const source = read("src/agora/account-switching.js");
  assert.match(source, /if \(ui\.agyAccessPaused\) throw new Error\("AGY는 Antigravity 약관 때문에 일시 중지돼 있어/);
  assert.doesNotMatch(source, /antigravityAccountSwitcher\.read\(\)/, "계정 모듈은 AGY 토큰을 읽지 않는다");
});
