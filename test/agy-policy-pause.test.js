"use strict";

// Antigravity 이용 정책 스위치(src/providers/agy-policy.js).
// 2026-12-02에 다시 읽은 약관은 고치지 않은 agy를 헤드리스 모드(`agy -p`)로 부르는 것을 허용하므로 스위치는 꺼져 있다.
// 스위치는 약관이 다시 바뀔 때를 위한 비상 정지로 남는다. 켜면(시험에서는 주입) 예전처럼:
// - AGY를 채팅·지휘·토론에서 부를 수 없고, `agy models`도 돌리지 않는다. `--version`만 확인한다.
// - 사용량 조회도 agy를 띄우지 않고, 로그인 정보를 읽거나 서버에 접속하지 않는다.
// AGY 로그인·로그아웃은 스위치와 상관없이 Agora가 하지 않는다(2026-12-07, agy에서 직접).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const winPath = path.win32;
const { agyAccessPaused, AGY_PAUSED_STATUS, AGY_PAUSED_REASON } = require("../src/providers/agy-policy");
const { createCapabilityService, toPublicProviders } = require("../src/providers/provider-capabilities");
const { toDiagnostics } = require("../src/providers/provider-diagnostics");
const { createProviderSnapshots } = require("../src/provider-usage");
const { buildAgentInvocation } = require("../src/chat/chat-argv");

const WIN_ENV = { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", ProgramFiles: "C:\\Program Files" };
const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");

test("정책 스위치는 지금 꺼져 있고(약관 변경, 2026-12-02 확인), 실제 앱의 조립 지점은 여전히 그 값을 넘긴다", () => {
  assert.equal(agyAccessPaused(), false);
  // 탐지 서비스(chat-ipc)와 사용량 묶음(main.js)이 정책을 받는다. 다시 켜면 두 곳이 함께 멈춘다.
  // 계정 모듈은 받지 않는다: AGY 로그인은 스위치와 상관없이 Agora가 건드리지 않는다(2026-12-07).
  assert.match(read("src/chat/chat-ipc.js"), /createCapabilityService\(\{\s*agyAccessPaused: agyAccessPaused\(\),/);
  assert.equal((read("src/main.js").match(/agyAccessPaused: agyAccessPaused\(\),/g) || []).length, 1);
  // 다시 켰을 때 보일 까닭이다. 약관 때문이라는 것과 빠져나갈 길(API 모드)을 함께 적는다.
  assert.match(AGY_PAUSED_REASON, /약관/);
  assert.match(AGY_PAUSED_REASON, /API 모드/);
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
      if (file === agyPath) calls.push(args.join(" "));
      if (file === agyPath && args[0] === "--version") return { ok: true, stdout: "1.5.20\n", stderr: "" };
      if (file === agyPath && args[0] === "models") return { ok: true, stdout: "gemini-4-neon-high\tGemini 4 Neon (High)\n", stderr: "" };
      return { ok: false, stdout: "", stderr: "" };
    },
  });
  return { service, calls };
}

test("스위치를 켜면 AGY는 설치만 확인하고 부를 수 없는 상태가 되며, 모델 목록 조회를 하지 않는다", async () => {
  const { service, calls } = agyService(true);
  const records = await service.discover();
  const agy = records.find((record) => record.id === "agy");
  assert.equal(agy.status, AGY_PAUSED_STATUS);
  assert.match(agy.reason, /약관/);
  assert.deepEqual(calls, ["--version"], "`agy models`를 돌리지 않는다");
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

test("스위치가 꺼져 있으면(지금) AGY는 CLI로 탐지되고 채팅 실행 인자가 만들어진다. 로그인 확인은 아무것도 읽거나 띄우지 않는다", async () => {
  const { service, calls } = agyService(false);
  const agy = (await service.discover()).find((record) => record.id === "agy");
  assert.equal(agy.status, "cli");
  // agy에는 로그인 확인 명령이 없다. --version과 models만 띄우고 로그인 상태는 "모름"으로 둔다(토큰을 읽지 않는다).
  assert.deepEqual(calls, ["--version", "models"]);
  assert.equal(agy.authStatus, "unknown");
  // 도구를 쓰는 읽기·쓰기 방의 인자다. 대화만 차례는 CLI 모드에서 만들지 않는다(agy-cli-chat-guard.test.js).
  const invocation = buildAgentInvocation({ provider: agy, permissionMode: "workspace-read", workspace: "C:\\w", chatCwd: "C:\\x" });
  assert.equal(invocation.ok, true);
  assert.ok(invocation.argv.includes("stream-json"), invocation.argv.join(" "));
});

test("스위치를 켜면 사용량 묶음은 agy를 띄우지 않고 로그인 정보도 읽지 않으며 서버에 접속하지 않는다", async (t) => {
  const originalFetch = global.fetch;
  const requests = [];
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async (url) => {
    requests.push(url);
    throw new Error(`예상하지 못한 주소: ${url}`);
  };
  let agyUsageCalls = 0;
  const snapshots = createProviderSnapshots({
    officialUsage: { claude: async () => [], codex: async () => [], agy: async () => { agyUsageCalls += 1; return []; } },
    claudeAccountSwitcher: { refresh: async () => [] },
    antigravityAccountSwitcher: { listProfiles: () => [{ id: "agy-profile" }] },
    agyAccessPaused: true,
  });
  const usage = await snapshots.getUsageData();
  const agy = usage.find((entry) => entry.id === "agy");
  assert.deepEqual([agy.error, agy.gauges], ["조회 중지(약관)", []]);
  assert.equal(agyUsageCalls, 0, "agy /usage를 띄우지 않는다");
  assert.deepEqual(requests, [], "어떤 서버에도 접속하지 않는다");
  // 지금 계정 표시(이 PC의 계정 파일)는 그대로 보인다.
  const { agy: agySnapshot } = await snapshots.loadProviderSnapshots(false);
  assert.deepEqual(agySnapshot.accounts, [{ id: "agy-profile" }]);
});

test("AGY 로그인은 스위치와 상관없이 거절하고, 계정 모듈에는 AGY 로그인 정보를 읽거나 지우는 길이 없다", () => {
  const source = read("src/agora/account-switching.js");
  assert.match(source, /if \(provider === "agy"\) throw new Error\(AGY_SELF_MANAGED_HINT\);/);
  assert.doesNotMatch(source, /antigravityAccountSwitcher\.(read|clear|prepareLogin|logout)\b/, "AGY 로그인을 읽거나 지우지 않는다");
  assert.doesNotMatch(source, /readCredential|deleteCredential|writeCredential/, "계정 모듈은 자격 증명 저장소를 다루지 않는다");
});
