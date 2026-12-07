"use strict";

// F128(AGY 로그인이 자격 증명을 지운 뒤 IDE 재시작에 실패하던 경로)은 AGY 로그인을 Agora가 건드리지 않게 되며 사라졌다(2026-12-07).
// F129 Codex 로그인으로 auth.json이 바뀌면 Codex Desktop을 다시 띄우고, 실패하면 직접 열라고 알린다.
// (계정 전환은 없앴다. 다른 계정은 공식 로그인으로 지금 계정 자리를 바꾼다.)

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createAccountSwitching } = require("../src/agora/account-switching");

// 실제 CLI를 띄우지 않는 로그인 러너. finish로 CLI 종료를 흉내 낸다.
function fakeLoginRunner() {
  const sessions = new Map();
  return {
    starts: [],
    start(options) {
      if (sessions.has(options.provider)) throw new Error("이미 로그인이 진행 중입니다.");
      this.starts.push(options);
      sessions.set(options.provider, options);
      return { provider: options.provider };
    },
    isRunning: (provider) => sessions.has(provider),
    async finish(provider, result) {
      const session = sessions.get(provider);
      sessions.delete(provider);
      await session.onExit?.({ provider, tail: [], ...result });
    },
  };
}

// 로그인 명령이 찾을 가짜 codex를 PATH 맨 앞에 둔다(실제 Codex CLI는 건드리지 않는다).
function fakeCodexOnPath(home) {
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin, { recursive: true });
  if (process.platform === "win32") {
    fs.writeFileSync(path.join(bin, "codex.cmd"), "@exit /b 0\r\n");
    return [bin, path.join(process.env.SystemRoot || "C:\\Windows", "System32")].join(path.delimiter);
  }
  fs.writeFileSync(path.join(bin, "codex"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  return [bin, "/usr/bin", "/bin"].join(path.delimiter);
}

function makeSwitching(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-partial-")));
  const userData = path.join(home, "userData");
  fs.mkdirSync(userData, { recursive: true });
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.PATH = fakeCodexOnPath(home);
  t.after(() => {
    process.env.HOME = prev.HOME;
    process.env.USERPROFILE = prev.USERPROFILE;
    process.env.PATH = prev.PATH;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const state = { notices: [], trayRefreshes: 0, stopped: 0, launched: 0, launchFails: false };
  const cliLogin = fakeLoginRunner();
  const switching = createAccountSwitching({
    codexDesktop: {
      stop: async () => { state.stopped += 1; },
      launch: async () => {
        state.launched += 1;
        if (state.launchFails) throw new Error("실행 불가");
        return { skipped: false };
      },
    },
    cliLogin,
    officialAuth: {
      claudeStatus: async () => ({ loggedIn: false }),
      claudeLogout: async () => {},
      codexAccount: async () => ({ ok: true, result: { account: null } }),
      codexLogout: async () => {},
    },
    electron: { app: { getPath: () => userData }, shell: { openPath: async () => "" } },
    openChatWindow: () => {},
    refreshTrayMenu: () => { state.trayRefreshes += 1; },
    readSettings: () => ({}),
    writeSettings: () => {},
    getChatFeature: () => ({
      notifyProviderAccountChanged: async (provider) => ({ providerId: provider, token: "t", complete: () => true }),
      showSystemNotice: (text) => state.notices.push(text),
    }),
  });
  return { switching, state, cliLogin, home };
}

test("AGY 계정 추가는 agy 로그인을 건드리지 않고 agy에서 직접 하라고 안내한다(예전 F128 경로는 없다)", async (t) => {
  const { switching, state } = makeSwitching(t);
  await assert.rejects(() => switching.startProviderLogin("agy"), /agy를 실행해 직접/);
  assert.equal(state.trayRefreshes, 0);
});

test("F129: Codex 로그인이 성공하면 옛 계정을 들고 있는 Codex Desktop을 다시 띄우고 안내한다", async (t) => {
  const { switching, state, cliLogin, home } = makeSwitching(t);
  assert.equal(await switching.startCodexLogin(), true);
  assert.deepEqual(cliLogin.starts[0].args, ["login"]);
  assert.equal(cliLogin.starts[0].env.CODEX_HOME, undefined, "별도 CODEX_HOME 없이 기본 ~/.codex에 로그인한다");
  assert.equal(fs.existsSync(path.join(home, ".agora", "codex-switch")), false, "pending 복사본 폴더를 만들지 않는다");
  assert.deepEqual([state.stopped, state.launched], [0, 0], "로그인이 끝나기 전에는 앱을 건드리지 않는다");

  await cliLogin.finish("codex", { ok: true, code: 0 });
  assert.deepEqual([state.stopped, state.launched], [1, 1]);
  assert.ok(state.notices.some((text) => /새 계정으로 바뀌었습니다[\s\S]*다시 실행했습니다/.test(text)));
});

test("F129: 다시 띄우기가 실패하면 직접 열라고 알린다", async (t) => {
  const { switching, state, cliLogin } = makeSwitching(t);
  state.launchFails = true;
  await switching.startCodexLogin();
  await cliLogin.finish("codex", { ok: true, code: 0 });
  assert.ok(state.notices.some((text) => /직접 다시 열어 주세요[\s\S]*실행 불가/.test(text)));
});

test("F129: Codex 로그인이 실패하거나 취소되면 앱을 건드리지 않고 기존 계정이 그대로라고 알린다", async (t) => {
  const { switching, state, cliLogin } = makeSwitching(t);
  await switching.startCodexLogin();
  await cliLogin.finish("codex", { ok: false, code: 1, tail: ["denied"] });
  assert.deepEqual([state.stopped, state.launched], [0, 0]);
  assert.ok(state.notices.some((text) => /끝나지 않았습니다\. 기존 계정은 그대로입니다[\s\S]*denied/.test(text)));

  await switching.startCodexLogin();
  await cliLogin.finish("codex", { ok: false, code: null, cancelled: true });
  assert.deepEqual([state.stopped, state.launched], [0, 0]);
  assert.equal(state.notices.filter((text) => /끝나지 않았습니다/.test(text)).length, 1, "취소는 실패 안내를 내지 않는다");
});

test("Claude 로그아웃은 공식 명령으로만 한다: 로그인 파일·Keychain을 직접 지우는 길이 없다(macOS도 같다)", async (t) => {
  const calls = [];
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-kc-")));
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  t.after(() => {
    process.env.HOME = prev.HOME;
    process.env.USERPROFILE = prev.USERPROFILE;
    fs.rmSync(home, { recursive: true, force: true });
  });
  const switching = createAccountSwitching({
    officialAuth: { claudeLogout: async () => { calls.push("claude auth logout"); } },
    electron: { app: { getPath: () => home }, shell: { openPath: async () => "" } },
    openChatWindow: () => {},
    refreshTrayMenu: () => {},
    readSettings: () => ({}),
    writeSettings: () => {},
    getChatFeature: () => ({
      notifyProviderAccountChanged: async (provider) => ({ providerId: provider, token: "t", complete: () => true }),
      showSystemNotice: () => {},
    }),
  });
  assert.equal(switching.claudeLiveStore, undefined, "로그인 저장소를 다루는 객체를 내보내지 않는다");
  const result = await switching.logoutProvider("claude");
  assert.equal(result.live, true);
  assert.deepEqual(calls, ["claude auth logout"]);
});
