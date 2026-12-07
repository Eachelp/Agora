"use strict";

// F124: 로그아웃/전체 지우기가 라이브 자격 증명 삭제 실패를 삼키고 성공으로 보고하던 문제.
// 실제 createAccountSwitching의 logoutProvider/wipeAllAccounts(=main.js IPC가 부르는 곳)에서 시작한다.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createAccountSwitching } = require("../src/agora/account-switching");

function makeSwitching(t, officialAuth = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-wipe-")));
  const userData = path.join(home, "userData");
  fs.mkdirSync(userData, { recursive: true });
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    process.env.HOME = prev.HOME;
    process.env.USERPROFILE = prev.USERPROFILE;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const calls = [];
  const switching = createAccountSwitching({
    codexDesktop: { stop: async () => {}, launch: async () => ({ skipped: true }) },
    electron: {
      app: { getPath: () => userData },
      shell: { openPath: async () => "", openExternal: async () => {} },
    },
    openChatWindow: () => {},
    refreshTrayMenu: () => {},
    readSettings: () => ({}),
    writeSettings: () => {},
    cliLogin: {},
    notifyAccountLogin: () => {},
    // 실제 CLI 대신 가짜 공식 명령. 실제 로그아웃은 테스트에서 절대 부르지 않는다.
    officialAuth: {
      claudeStatus: async () => ({ loggedIn: true, email: "a@example.com" }),
      claudeLogout: async () => { calls.push("claude logout"); },
      codexAccount: async () => ({ ok: true, result: { account: null } }),
      codexLogout: async () => { calls.push("codex logout"); },
      ...officialAuth,
    },
    getChatFeature: () => ({
      notifyProviderAccountChanged: async (provider) => ({ providerId: provider, token: `t-${provider}`, complete: () => true }),
      showSystemNotice: () => {},
    }),
  });
  return { switching, home, calls };
}

// 예전 계정 전환이 남긴 사본 하나를 흉내 낸다(이제 앱은 사본을 만들지 않는다).
function seedLegacyCopy(store) {
  fs.mkdirSync(store.dir, { recursive: true });
  fs.writeFileSync(path.join(store.dir, "0123456789abcdef.json"), JSON.stringify({ key: "0123456789abcdef", secret: {} }));
  return store;
}

test("Claude 로그아웃: 공식 로그아웃이 실패하면 실패를 던지고 예전 사본도 남긴다", async (t) => {
  const { switching } = makeSwitching(t, { claudeLogout: async () => { throw new Error("Claude 로그아웃에 실패했습니다."); } });
  const store = seedLegacyCopy(switching.claudeAccountSwitcher.store);
  await assert.rejects(switching.logoutProvider("claude"), /Claude 로그아웃에 실패했습니다/);
  assert.equal(store.count(), 1, "아직 로그인 상태이므로 사본은 그대로다");
});

test("AGY 로그아웃은 없다: Agora는 agy 로그인을 건드리지 않고 agy에서 직접 하라고 안내한다", async (t) => {
  const { switching } = makeSwitching(t);
  await assert.rejects(switching.logoutProvider("agy"), /agy를 실행해 직접/);
  await assert.rejects(switching.startProviderLogin("agy"), /agy를 실행해 직접/);
});

test("전체 지우기: Claude 공식 로그아웃 실패를 failures로 알리고, 예전 사본은 계속 지운다. AGY는 사본만 지운다", async (t) => {
  const { switching, calls } = makeSwitching(t, { claudeLogout: async () => { throw new Error("Claude 로그아웃에 실패했습니다."); } });
  const claudeStore = seedLegacyCopy(switching.claudeAccountSwitcher.store);
  const agyStore = seedLegacyCopy(switching.antigravityAccountSwitcher.store);

  const { failures, results } = await switching.wipeAllAccounts();
  assert.equal(failures.length, 1, JSON.stringify(failures));
  assert.match(failures[0], /^claude: Claude 로그아웃에 실패했습니다/);
  assert.deepEqual(calls, ["codex logout"], "실패한 공급자가 있어도 Codex는 공식 로그아웃을 한다");
  assert.ok(results.codex);
  assert.deepEqual(results.agy, { live: false, removedProfiles: 1 }, "AGY 로그인은 그대로, 사본만 지운다");
  assert.equal(claudeStore.count(), 0, "예전 사본은 계속 지운다");
  assert.equal(agyStore.count(), 0);
});

test("전체 지우기: 모두 성공하면 failures가 비어 있고, Claude·Codex 공식 로그아웃만 부른다", async (t) => {
  const { switching, calls } = makeSwitching(t);
  const { failures } = await switching.wipeAllAccounts();
  assert.deepEqual(failures, []);
  assert.deepEqual(calls, ["claude logout", "codex logout"]);
});

test("테스트에서 가짜를 주입하지 않으면 실제 로그아웃 명령은 실행되지 않고 거절된다(안전장치)", async (t) => {
  const { switching } = makeSwitching(t, {
    claudeLogout: undefined, codexLogout: undefined, claudeStatus: undefined, codexAccount: undefined,
  });
  await assert.rejects(switching.logoutProvider("codex"), /테스트에서는 실제 codex logout/);
  await assert.rejects(switching.logoutProvider("claude"), /테스트에서는 실제 claude auth logout/);
});
