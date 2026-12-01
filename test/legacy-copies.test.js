"use strict";
// 앱을 켤 때 예전 계정 전환이 남긴 로그인 사본을 지운다(사용자 결정, 2026-12-01). 지금 쓰는 로그인 파일은 그대로다.
// 실제 홈·자격 증명 저장소에는 닿지 않는다(임시 홈과 AGORA_HOME, 가짜 Claude·AGY 라이브 저장소).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { removeLegacyAccountCopies } = require("../src/agora/legacy-copies");
const { CodexAccountSwitcher } = require("../src/codex-account-switcher");
const { ClaudeAccountSwitcher } = require("../src/claude-account-switcher");
const { AntigravityAccountSwitcher } = require("../src/antigravity-account-switcher");
const { createClaudeFileStore } = require("../src/claude-live-credentials");
const { readSource } = require("./source-helpers.cjs");

function plant(file, text = "{\"fake\":true}") {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function setup(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-legacy-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const agoraHome = path.join(home, ".agora");
  const prev = process.env.AGORA_HOME;
  process.env.AGORA_HOME = agoraHome;
  t.after(() => { if (prev === undefined) delete process.env.AGORA_HOME; else process.env.AGORA_HOME = prev; });
  const agyLive = { clears: 0 };
  const switchers = {
    claude: new ClaudeAccountSwitcher({ home, liveStore: createClaudeFileStore(home) }),
    codex: new CodexAccountSwitcher({ homeDir: home }),
    antigravity: new AntigravityAccountSwitcher({ home, read: async () => ({}), clear: async () => { agyLive.clears += 1; }, restart: async () => {} }),
  };
  return { home, agoraHome, switchers, agyLive };
}

test("앱을 켤 때 세 공급자의 예전 사본 폴더를 지우고, 지금 쓰는 로그인 파일은 그대로 둔다", (t) => {
  const { home, agoraHome, switchers, agyLive } = setup(t);
  plant(path.join(agoraHome, "claude-switch", "profiles", "x.json"));
  plant(path.join(agoraHome, "claude-switch", "active"), "x");
  plant(path.join(agoraHome, "codex-switch", "profiles", "old", "auth.json"));
  plant(path.join(agoraHome, "codex-switch", "backups", "b1", "auth.json"));
  plant(path.join(agoraHome, "antigravity-switch", "profiles", "x.json"));
  const claudeLive = path.join(home, ".claude", ".credentials.json");
  const codexLive = path.join(home, ".codex", "auth.json");
  plant(claudeLive, "{\"claudeAiOauth\":{\"accessToken\":\"fake\"}}");
  plant(codexLive, "{\"tokens\":{\"access_token\":\"fake\"}}");
  plant(path.join(agoraHome, "sessions", "keep.txt"), "대화 기록");

  const result = removeLegacyAccountCopies(switchers);
  assert.deepEqual(result, { removed: ["claude", "codex", "antigravity"], failures: [] });
  for (const name of ["claude-switch", "codex-switch", "antigravity-switch"]) {
    assert.equal(fs.existsSync(path.join(agoraHome, name)), false, name);
  }
  assert.equal(fs.readFileSync(claudeLive, "utf8"), "{\"claudeAiOauth\":{\"accessToken\":\"fake\"}}");
  assert.equal(fs.readFileSync(codexLive, "utf8"), "{\"tokens\":{\"access_token\":\"fake\"}}");
  assert.equal(agyLive.clears, 0, "AGY 라이브 자격 증명(gemini:antigravity)을 지우지 않는다");
  assert.ok(fs.existsSync(path.join(agoraHome, "sessions", "keep.txt")), "대화 기록은 그대로");
});

test("지울 사본이 없으면 아무것도 만들지 않는다(~/.agora 아래 새 폴더 없음)", (t) => {
  const { home, agoraHome, switchers } = setup(t);
  assert.deepEqual(removeLegacyAccountCopies(switchers), { removed: [], failures: [] });
  assert.equal(fs.existsSync(agoraHome), false);
  assert.deepEqual(fs.readdirSync(home), []);
});

test("지우기가 던져도(파일 잠김 등) 시작 함수는 던지지 않고 나머지는 계속 지운다", (t) => {
  const { agoraHome, switchers } = setup(t);
  plant(path.join(agoraHome, "claude-switch", "profiles", "x.json"));
  plant(path.join(agoraHome, "antigravity-switch", "profiles", "x.json"));
  switchers.claude.store.clearAll = () => { throw new Error("EBUSY: 잠김"); };
  const logs = [];
  const result = removeLegacyAccountCopies({ ...switchers, log: (line) => logs.push(line) });
  assert.deepEqual(result, { removed: ["antigravity"], failures: ["claude"] });
  assert.ok(logs.some((line) => /claude copy cleanup failed: EBUSY/.test(line)));
});

test("main.js는 시작할 때 프록시 설정 정리 다음에 사본을 지운다", () => {
  const main = readSource("src/main.js");
  assert.match(main, /cleanupCodexProxyConfig\(\);\s*\n(?:\s*\/\/.*\n)*\s*removeLegacyAccountCopies\(\);/);
});
