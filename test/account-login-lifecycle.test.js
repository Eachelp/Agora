"use strict";

// 계정 로그인·로그아웃 흐름의 전환 경계 lifecycle.
//
// 정책: provider 계정 변경(credential mutation)은 그 이전에 전환 경계(같은 provider의
// 겹침을 막는 in-memory 가드)를 연다. mutation이 확정되면 성공/실패와 무관하게 닫는다.
// 계정 전환(저장 복사본 바꿔 끼우기)은 없앴으므로(2026-11-30) 남은 mutation 경로는
//   - startProviderLogin("claude" | "agy"), startCodexLogin  — 공식 로그인으로 지금 계정 자리를 바꾼다
//   - logoutProvider, wipeAllAccounts                          — 이 PC의 라이브 로그인을 지운다
// 이다.
//
//   - AGY prepareLogin의 accountSwitchSafe 의미론: clear가 시도된 이후의 모든 실패(재시작 실패
//     포함)는 partial mutation 가능성이 있으므로 accountSwitchSafe를 갖지 않는다.
//   - boundary 설치 실패는 credential 무변경 실패(accountSwitchSafe=true)다.
//
// wiring 테스트는 실제 createAccountSwitching + 실제 switcher 구현을 통과하며,
// live 파일시스템 접근은 임시 HOME 리다이렉트로 격리한다. CLI 로그인은 가짜 러너로 흉내 낸다.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { AntigravityAccountSwitcher } = require("../src/antigravity-account-switcher");
const { createAccountSwitching } = require("../src/agora/account-switching");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { createClaudeFileStore } = require("../src/claude-live-credentials");

// ---- AGY prepareLogin의 accountSwitchSafe 의미론 (switcher 단위) ----

function makePrepSwitcher(t, over = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "agora-agy-prep-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const calls = [];
  const switcher = new AntigravityAccountSwitcher({
    home,
    read: async () => { calls.push("read"); return { token: { refresh_token: "r1" } }; },
    clear: over.clear || (async () => { calls.push("clear"); }),
    restart: over.restart || (async () => { calls.push("restart"); }),
  });
  return { switcher, calls };
}

test("prepareLogin 성공: 지금 로그인을 읽거나 옮기지 않고 clear → restart 순서로 완료된다", async (t) => {
  const { switcher, calls } = makePrepSwitcher(t);
  assert.equal(await switcher.prepareLogin(), true);
  assert.deepEqual(calls, ["clear", "restart"], "로그인 정보를 읽어 복사본으로 남기지 않는다");
});

test("prepareLogin: clear 자체 실패는 partial mutation 가능성이 있으므로 accountSwitchSafe가 아니다", async (t) => {
  const { switcher } = makePrepSwitcher(t, {
    clear: async () => { throw new Error("credential 삭제 실패"); },
  });
  await assert.rejects(
    () => switcher.prepareLogin(),
    (error) => {
      assert.notEqual(error.accountSwitchSafe, true, "clear가 시도된 이후에는 무변경을 증명할 수 없다");
      return true;
    }
  );
});

test("prepareLogin: clear 이후 restart 실패도 ambiguous/mutated이며 accountSwitchSafe가 아니다", async (t) => {
  const { switcher, calls } = makePrepSwitcher(t, {
    restart: async () => { throw new Error("AGY 재시작 실패"); },
  });
  await assert.rejects(
    () => switcher.prepareLogin(),
    (error) => {
      assert.notEqual(error.accountSwitchSafe, true);
      assert.equal(error.restartFailedAfterChange, true);
      return true;
    }
  );
  assert.ok(calls.includes("clear"), "live mutation이 이미 일어난 실패다");
});

// ---- 가짜 로그인 러너와 가짜 CLI ----

function fakeLoginRunner({ failStart = null } = {}) {
  const sessions = new Map();
  const runner = {
    starts: [],
    inputs: [],
    cancels: [],
    start(options) {
      if (failStart) throw new Error(failStart);
      if (sessions.has(options.provider)) throw new Error("이미 로그인이 진행 중입니다.");
      if (!options.command) throw new Error("로그인 명령을 찾지 못했습니다.");
      runner.starts.push(options);
      sessions.set(options.provider, { ...options, urls: [] });
      options.onEvent?.({ provider: options.provider, type: "started" });
      return { provider: options.provider };
    },
    input(provider, text) {
      if (!sessions.has(provider)) throw new Error("진행 중인 로그인이 없습니다.");
      runner.inputs.push([provider, text]);
      return true;
    },
    cancel(provider) {
      runner.cancels.push(provider);
      return sessions.has(provider);
    },
    isRunning: (provider) => sessions.has(provider),
    knowsUrl: (provider, url) => Boolean(sessions.get(provider)?.urls.includes(url)),
    // 테스트가 CLI의 출력과 종료를 흉내 낸다.
    emitUrl(provider, url) {
      const session = sessions.get(provider);
      session.urls.push(url);
      session.onEvent?.({ provider, type: "url", url });
    },
    async finish(provider, result) {
      const session = sessions.get(provider);
      sessions.delete(provider);
      const summary = { tail: [], ...result };
      await session.onExit?.({ provider, ...summary });
      session.onEvent?.({ provider, type: "exit", ...summary });
    },
  };
  return runner;
}

// 로그인 명령이 PATH에서 찾을 아무것도 하지 않는 가짜 CLI를 둔다. PATH 값을 돌려준다.
function fakeCliPath(home, commands) {
  const bin = path.join(home, "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const name of commands) {
    if (process.platform === "win32") fs.writeFileSync(path.join(bin, `${name}.cmd`), "@exit /b 0\r\n");
    else fs.writeFileSync(path.join(bin, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  }
  const system = process.platform === "win32"
    ? [path.join(process.env.SystemRoot || "C:\\Windows", "System32")]
    : ["/usr/bin", "/bin"];
  return { bin, PATH: [bin, ...system].join(path.delimiter) };
}

// ---- startProviderLogin / logout wiring (실제 createAccountSwitching 경유) ----

function makeSwitching(t, { chatFeature, agyAccessPaused = false, cliLogin, commands = ["codex"], desktopStopResult } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-acct-home-")));
  const userData = path.join(home, "userData");
  fs.mkdirSync(userData, { recursive: true });
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH };
  // 스위처 생성이 실제 계정 저장소 경로를 캡처하기 전에 HOME을 임시 폴더로 돌린다.
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  const { bin, PATH } = fakeCliPath(home, commands);
  process.env.PATH = PATH;
  t.after(() => {
    process.env.HOME = prev.HOME;
    process.env.USERPROFILE = prev.USERPROFILE;
    process.env.PATH = prev.PATH;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const notifications = [];
  const completes = [];
  const notices = [];
  const desktopCalls = { stopped: 0, launched: 0 };
  const runner = cliLogin || fakeLoginRunner();
  const switching = createAccountSwitching({
    // 실제 Codex Desktop을 끄고 켜지 않는다. 이 seam이 없으면 npm test가
    // 사용자의 Codex 앱을 종료·재실행한다(테스트 부작용).
    codexDesktop: {
      stop: async () => { desktopCalls.stopped += 1; return desktopStopResult; },
      launch: async () => { desktopCalls.launched += 1; return { skipped: true }; },
    },
    // macOS의 기본 Claude 저장소는 Keychain이라 파일을 지웠는지 볼 수 없다(실제 Keychain도 건드린다).
    claudeLiveStore: createClaudeFileStore(home),
    cliLogin: runner,
    agyAccessPaused,
    electron: {
      app: { getPath: () => userData },
      shell: { openPath: async () => "" },
    },
    openChatWindow: () => {},
    refreshTrayMenu: () => {},
    readSettings: () => ({}),
    writeSettings: () => {},
    getChatFeature: () => (chatFeature !== undefined ? chatFeature : {
      // 전환 handle 계약을 지키는 최소 double: begin에 해당하는 통지 + complete().
      notifyProviderAccountChanged: async (provider) => {
        notifications.push({ provider });
        return { providerId: provider, token: `t-${provider}`, complete: () => { completes.push(provider); return true; } };
      },
      showSystemNotice: (text) => notices.push(text),
    }),
  });
  return { switching, notifications, completes, notices, home, bin, desktopCalls, runner };
}

// AGY의 OS 자격 저장소·IDE 재시작을 건드리지 않게 막고 호출을 기록한다.
function stubAgy(switching, order, over = {}) {
  const agy = switching.antigravityAccountSwitcher;
  agy.read = async () => { order.push("credential:read"); return { token: { refresh_token: "live" } }; };
  agy.clear = over.clear || (async () => { order.push("credential:clear"); });
  agy.restart = over.restart || (async () => { order.push("provider:restart"); });
  return agy;
}

test("AGY 로그인 성공 → pre-mutation boundary 정확히 1회, 로그인 정보를 읽거나 저장하지 않는다", async (t) => {
  const { switching, notifications, completes, home } = makeSwitching(t);
  const mutations = [];
  stubAgy(switching, mutations);

  assert.equal(await switching.startProviderLogin("agy"), true);
  assert.deepEqual(mutations, ["credential:clear", "provider:restart"], "실제 prepareLogin 경로가 실행됐다");
  assert.deepEqual(notifications, [{ provider: "agy" }], "pre-mutation boundary는 정확히 1회 통지한다");
  assert.deepEqual(completes, ["agy"]);
  assert.equal(fs.existsSync(path.join(home, ".agora", "antigravity-switch")), false, "복사본을 만들지 않는다");
});

test("AGY: clear 이후 restart 실패에도 pre-mutation boundary 정확히 1회, 경계는 닫힌다", async (t) => {
  const { switching, notifications, completes } = makeSwitching(t);
  const mutations = [];
  stubAgy(switching, mutations, { restart: async () => { throw new Error("AGY 재시작 실패"); } });

  await assert.rejects(() => switching.startProviderLogin("agy"), /로그인 정보는 지웠지만[\s\S]*재시작 실패/);
  assert.deepEqual(mutations, ["credential:clear"], "mutation이 이미 시작된 실패다");
  assert.deepEqual(notifications, [{ provider: "agy" }]);
  assert.deepEqual(completes, ["agy"]);
});

test("AGY가 약관 때문에 멈춰 있으면 로그인은 경계도 열지 않고 로그인 정보를 건드리지 않은 채 거절한다", async (t) => {
  const { switching, notifications } = makeSwitching(t, { agyAccessPaused: true });
  const touched = [];
  stubAgy(switching, touched);

  await assert.rejects(() => switching.startProviderLogin("agy"), /일시 중지/);
  assert.deepEqual(touched, [], "read/clear/restart 모두 호출되지 않는다");
  assert.deepEqual(notifications, []);
  const menu = switching.buildProviderAccountSubmenu().find((item) => item.label === "AGY").submenu;
  assert.equal(menu.at(-1).enabled, false, "트레이의 AGY 로그인도 막힌다");
});

test("계정 메뉴와 정리 경로에는 저장 계정 전환·삭제가 없다", (t) => {
  const { switching } = makeSwitching(t);
  for (const name of ["switchProviderAccount", "switchCodexAccount", "deleteProviderAccount", "setCodexProxyMode"]) {
    assert.equal(typeof switching[name], "undefined", `${name}는 없다`);
  }
  const menu = switching.buildProviderAccountSubmenu();
  assert.deepEqual(menu.map((item) => item.label), ["Claude", "Codex", "AGY"]);
  for (const item of menu) {
    assert.ok(!item.submenu.some((entry) => entry.type === "radio"), `${item.label}: 계정 사이를 오가는 항목이 없다`);
  }
});

// ---- BLOCKER 1: 전환 경계는 credential mutation보다 먼저, 닫는 것은 mutation 이후 ----

// 실제 chat-ipc의 전환 가드를 쓰는 chat feature. order가 있으면 호출 순서를 기록한다.
function realBoundaryFeature(t, order = null) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-acct-chat-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const feature = createChatFeature({
    electron: {
      ipcMain: { handle() {}, on() {} },
      dialog: {},
      BrowserWindow: class BrowserWindow {},
      shell: {},
    },
    storeRoot: root,
    capabilities: { defs: [], getRecord: () => null, discover: async () => [] },
    harnessAdapter: { runTurn: () => ({ promise: Promise.resolve({ ok: true }), cancel: () => {} }) },
  });
  return {
    notifyProviderAccountChanged: async (provider) => {
      if (order) order.push(`boundary:start:${provider}`);
      const opened = await feature.notifyProviderAccountChanged(provider);
      if (order) order.push(`boundary:opened:${provider}`);
      return {
        ...opened,
        complete: () => {
          if (order) order.push(`boundary:complete:${provider}`);
          return opened.complete();
        },
      };
    },
    // 전환 gate가 열려 있는지: 열려 있으면 새 전환이 시작되고 곧바로 닫힌다.
    isOpen: async (provider) => {
      try {
        const probe = await feature.notifyProviderAccountChanged(provider);
        probe.complete();
        return true;
      } catch {
        return false;
      }
    },
    showSystemNotice: () => {},
  };
}

const tick = () => new Promise((r) => setImmediate(r));

test("BLOCKER1. AGY 로그인은 boundary를 연 뒤에만 credential을 지우고, 재시작이 끝난 뒤 닫는다", async (t) => {
  const order = [];
  const chatFeature = realBoundaryFeature(t, order);
  const { switching } = makeSwitching(t, { chatFeature });
  stubAgy(switching, order);

  assert.equal(await switching.startProviderLogin("agy"), true);
  assert.deepEqual(
    order,
    [
      "boundary:start:agy",
      "boundary:opened:agy",
      "credential:clear",
      "provider:restart",
      "boundary:complete:agy",
    ],
    "boundary -> credential mutation -> provider restart -> 전환 종료 순서"
  );
  assert.equal(await chatFeature.isOpen("agy"), true, "끝나면 gate가 열린다");
});

test("BLOCKER1-b. 로그아웃도 boundary를 연 뒤에 라이브 로그인을 지우고 닫는다", async (t) => {
  const order = [];
  const chatFeature = realBoundaryFeature(t, order);
  const { switching } = makeSwitching(t, { chatFeature });
  stubAgy(switching, order);

  await switching.logoutProvider("agy");
  assert.deepEqual(order, ["boundary:start:agy", "boundary:opened:agy", "credential:clear", "boundary:complete:agy"]);
  assert.equal(await chatFeature.isOpen("agy"), true);
});

// ---- BLOCKER 2: hard boundary 실패는 fail-closed(credential 무변경 + 실패 보고) ----

function failingBoundaryFeature(message = "boundary 설치 실패") {
  return {
    notifyProviderAccountChanged: async () => { throw new Error(message); },
    showSystemNotice: () => {},
  };
}

function seedClaudeLive(home) {
  const dir = path.join(home, ".claude");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, ".credentials.json"),
    JSON.stringify({ claudeAiOauth: { refreshToken: "r-live", accessToken: "a", expiresAt: Date.now() + 3600000 } }));
  return path.join(dir, ".credentials.json");
}

function seedCodexLive(home) {
  const dir = path.join(home, ".codex");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "auth.json"), JSON.stringify({ tokens: { refresh_token: "r-codex" } }));
  return path.join(dir, "auth.json");
}

test("BLOCKER2. boundary 설치 실패는 credential을 건드리지 않고 실패로 보고한다(로그인·로그아웃)", async (t) => {
  const { switching, home, runner } = makeSwitching(t, { chatFeature: failingBoundaryFeature() });
  const touched = [];
  stubAgy(switching, touched);
  const claudeLive = seedClaudeLive(home);
  const codexLive = seedCodexLive(home);

  await assert.rejects(() => switching.startProviderLogin("agy"), /boundary 설치 실패/);
  await assert.rejects(() => switching.logoutProvider("agy"), /boundary 설치 실패/);
  assert.deepEqual(touched, [], "AGY clear/restart가 호출되지 않는다");

  await assert.rejects(() => switching.logoutProvider("claude"), /boundary 설치 실패/);
  assert.ok(fs.existsSync(claudeLive), "Claude 라이브 로그인은 그대로다");
  await assert.rejects(() => switching.logoutProvider("codex"), /boundary 설치 실패/);
  assert.ok(fs.existsSync(codexLive), "Codex 라이브 auth.json은 그대로다");

  assert.equal(await switching.startCodexLogin(), false, "Codex 로그인은 시작하지 않고 실패로 보고한다");
  assert.deepEqual(runner.starts, [], "codex login 프로세스를 띄우지 않는다");
});

test("BLOCKER2-b. boundary 실패 오류는 credential 무변경(accountSwitchSafe) fact를 갖는다", async (t) => {
  const { switching } = makeSwitching(t, { chatFeature: failingBoundaryFeature() });
  stubAgy(switching, []);
  for (const run of [() => switching.startProviderLogin("agy"), () => switching.logoutProvider("agy")]) {
    await assert.rejects(run, (error) => {
      assert.equal(error.accountSwitchSafe, true, "boundary 실패 시점에는 credential 무변경이 증명된다");
      return true;
    });
  }
});

test("BLOCKER2-d. chat feature가 없는 구성은 명시적 immediately-safe 성공이다", async (t) => {
  // getChatFeature가 null(= 채팅 기능 없음)이면 무효화할 native session도,
  // 기다릴 inflight turn도 없다. 예외를 삼킨 결과가 아니라 명시적 안전 상태다.
  const { switching, runner } = makeSwitching(t, { chatFeature: null });
  const touched = [];
  stubAgy(switching, touched);

  assert.equal(await switching.startProviderLogin("agy"), true);
  assert.deepEqual(touched, ["credential:clear", "provider:restart"]);
  assert.equal(await switching.startCodexLogin(), true);
  assert.equal(runner.starts.length, 1);
});

test("BLOCKER2-e. chat feature는 있는데 boundary seam이 없으면 wiring 결함으로 fail-closed한다", async (t) => {
  // "채팅 기능 없음"으로 오분류해 통과시키면 fail-open이다.
  const { switching, runner } = makeSwitching(t, { chatFeature: { showSystemNotice: () => {} } });
  const touched = [];
  stubAgy(switching, touched);

  await assert.rejects(() => switching.startProviderLogin("agy"), /계정 세션 경계 seam이 없습니다/);
  assert.deepEqual(touched, [], "credential을 건드리지 않는다");
  assert.equal(await switching.startCodexLogin(), false);
  assert.deepEqual(runner.starts, []);
});

// ---- BLOCKER3: 트랜잭션이 끝날 때까지 같은 provider의 새 변경은 막혀 있어야 한다 ----

test("BLOCKER3. AGY 로그인의 mutation 구간(clear 대기 중)에는 같은 provider의 새 변경이 거부된다", async (t) => {
  const chatFeature = realBoundaryFeature(t);
  const { switching } = makeSwitching(t, { chatFeature });

  let releaseClear;
  const held = new Promise((resolve) => { releaseClear = resolve; });
  let clearEntered = false;
  const mutations = [];
  stubAgy(switching, mutations, {
    clear: async () => { clearEntered = true; await held; mutations.push("credential:clear"); },
  });

  const loginPromise = switching.startProviderLogin("agy");
  await tick();
  await tick();
  assert.equal(clearEntered, true, "mutation 구간에 진입했다");
  assert.equal(await chatFeature.isOpen("agy"), false, "이 구간에서 같은 provider의 새 변경은 거부된다");
  assert.equal(await chatFeature.isOpen("codex"), true, "다른 provider는 막지 않는다");

  releaseClear();
  assert.equal(await loginPromise, true);
  assert.deepEqual(mutations, ["credential:clear", "provider:restart"]);
  assert.equal(await chatFeature.isOpen("agy"), true, "gate가 해제된다");
});

test("BLOCKER3-c. 같은 provider의 변경이 겹치면 두 번째는 fail-closed이고 두 번째 mutation이 없다", async (t) => {
  const chatFeature = realBoundaryFeature(t);
  const { switching } = makeSwitching(t, { chatFeature });

  let releaseClear;
  const held = new Promise((resolve) => { releaseClear = resolve; });
  let clears = 0;
  stubAgy(switching, [], { clear: async () => { clears += 1; await held; } });

  const first = switching.startProviderLogin("agy");
  await tick();
  await tick();

  // 첫 로그인이 mutation 구간에 있는 동안 로그아웃 시도.
  await assert.rejects(
    () => switching.logoutProvider("agy"),
    (error) => {
      assert.match(error.message, /계정 전환이 이미 진행 중/);
      assert.equal(error.accountSwitchSafe, true);
      return true;
    }
  );

  releaseClear();
  assert.equal(await first, true);
  assert.equal(clears, 1, "credential mutation은 정확히 한 번");
  assert.equal(await chatFeature.isOpen("agy"), true);
});

test("BLOCKER3-d. mutation이 실패해도 gate는 해제되고 재시도할 수 있다(영구히 막힌 provider 금지)", async (t) => {
  const chatFeature = realBoundaryFeature(t);
  const { switching } = makeSwitching(t, { chatFeature });
  const agy = stubAgy(switching, [], { clear: async () => { throw new Error("credential 삭제 실패"); } });

  await assert.rejects(() => switching.startProviderLogin("agy"), /삭제 실패/);
  assert.equal(await chatFeature.isOpen("agy"), true, "실패해도 gate 해제");
  await assert.rejects(() => switching.logoutProvider("agy"), /삭제 실패/);
  assert.equal(await chatFeature.isOpen("agy"), true);

  agy.clear = async () => {};
  assert.equal(await switching.startProviderLogin("agy"), true, "재시도 가능");
  assert.equal(await chatFeature.isOpen("agy"), true);
});

test("BLOCKER3-f. Codex 로그인은 로그인이 도는 동안 gate를 닫아 두고, 끝나거나 시작에 실패하면 해제한다", async (t) => {
  const chatFeature = realBoundaryFeature(t);
  const { switching, runner } = makeSwitching(t, { chatFeature });

  assert.equal(await switching.startCodexLogin(), true);
  assert.equal(await chatFeature.isOpen("codex"), false, "auth.json이 바뀔 수 있는 동안 Codex 턴·변경을 막는다");
  await runner.finish("codex", { ok: false, code: 1 });
  assert.equal(await chatFeature.isOpen("codex"), true, "실패로 끝나도 해제");

  // 프로세스를 띄우지 못하면 열어 둔 경계를 바로 닫는다.
  const brokenFeature = realBoundaryFeature(t);
  const broken = makeSwitching(t, { chatFeature: brokenFeature, cliLogin: fakeLoginRunner({ failStart: "EPERM" }) });
  assert.equal(await broken.switching.startCodexLogin(), false);
  assert.equal(await brokenFeature.isOpen("codex"), true, "시작 실패도 gate 해제");
});

test("BLOCKER3-g. complete()를 지키지 않는 seam은 fail-closed다(닫을 수 없는 전환 금지)", async (t) => {
  // 전환을 열어 놓고 닫을 방법이 없으면 provider admission이 영원히 잠긴다.
  // 그런 handle로는 credential을 바꾸지 않는다.
  const { switching, runner } = makeSwitching(t, {
    chatFeature: {
      notifyProviderAccountChanged: async (provider) => ({ providerId: provider, token: "t" }), // complete 없음
      showSystemNotice: () => {},
    },
  });
  const touched = [];
  stubAgy(switching, touched);

  await assert.rejects(() => switching.startProviderLogin("agy"), /complete\(\)가 없습니다/);
  await assert.rejects(() => switching.logoutProvider("agy"), /complete\(\)가 없습니다/);
  assert.deepEqual(touched, [], "credential을 건드리지 않는다");
  assert.equal(await switching.startCodexLogin(), false);
  assert.deepEqual(runner.starts, []);
});

// npm test가 사용자의 Codex Desktop을 실제로 종료·재실행하던 부작용을 막는다.
// stop/launch가 직접 박혀 있으면 로그인 러너만 모킹해도 진짜 앱이 꺼졌다 켜진다.
test("Codex 로그인 뒤 재시작은 실제 Codex Desktop이 아니라 주입된 seam으로만 간다", async (t) => {
  const { switching, desktopCalls, runner } = makeSwitching(t);
  await switching.startCodexLogin();
  await runner.finish("codex", { ok: true, code: 0 });
  assert.deepEqual(desktopCalls, { stopped: 1, launched: 1 });

  const source = fs.readFileSync(
    path.join(__dirname, "..", "src", "agora", "account-switching.js"), "utf8"
  );
  const body = source.slice(source.indexOf("async function restartCodexDesktopText"));
  const fn = body.slice(0, body.indexOf("\n  }\n") + 4);
  assert.ok(fn.includes("codexDesktop.stop()") && fn.includes("codexDesktop.launch()"));
  assert.ok(!fn.includes("stopCodexDesktopApp()"), "운영 함수를 직접 부르면 모킹이 무의미해집니다");
  assert.ok(!fn.includes("launchCodexDesktopApp()"), "운영 함수를 직접 부르면 모킹이 무의미해집니다");
});

test("Codex 로그인 뒤 떠 있던 Codex Desktop이 없으면 새로 켜지 않는다", async (t) => {
  for (const stopResult of [{ ok: true, stdout: "Stopped 0 Codex Desktop process(es)." }, { ok: true, skipped: true }]) {
    await t.test(JSON.stringify(stopResult), async (st) => {
      const { switching, desktopCalls, runner } = makeSwitching(st, { desktopStopResult: stopResult });
      await switching.startCodexLogin();
      await runner.finish("codex", { ok: true, code: 0 });
      assert.deepEqual(desktopCalls, { stopped: 1, launched: 0 });
    });
  }
  // 실제로 멈춘 앱이 있으면 다시 띄운다.
  const { switching, desktopCalls, runner } = makeSwitching(t, { desktopStopResult: { ok: true, stdout: "Stopped 2 Codex Desktop process(es)." } });
  await switching.startCodexLogin();
  await runner.finish("codex", { ok: true, code: 0 });
  assert.deepEqual(desktopCalls, { stopped: 1, launched: 1 });
});

// ---- 앱 안 CLI 로그인 (cli-login 러너 주입) ----
//
// 예전에는 [계정 추가]가 로그인 명령을 담은 스크립트를 터미널 창으로 열었고, 그
// 창에서 무슨 일이 일어나는지 앱은 알 수 없어 계정 경계도 실행 직후 닫아야 했다.
// 이제 로그인 프로세스는 앱이 직접 돌리므로 끝나는 순간까지 지켜본다.

function makeInAppSwitching(t, { cliLogin, commands = ["claude", "codex"] } = {}) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-inapp-login-")));
  const userData = path.join(home, "userData");
  fs.mkdirSync(userData, { recursive: true });
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PATH: process.env.PATH };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  // 가짜 CLI가 먼저 잡히되, resolveCommand가 쓰는 which 자체는 찾을 수 있어야 한다.
  const { bin, PATH } = fakeCliPath(home, commands);
  process.env.PATH = PATH;
  t.after(() => {
    process.env.HOME = prev.HOME;
    process.env.USERPROFILE = prev.USERPROFILE;
    process.env.PATH = prev.PATH;
    fs.rmSync(home, { recursive: true, force: true });
  });

  const notifications = [];
  const completes = [];
  const notices = [];
  const loginEvents = [];
  const opened = [];
  const desktopCalls = { stopped: 0, launched: 0 };
  const switching = createAccountSwitching({
    codexDesktop: {
      stop: async () => { desktopCalls.stopped += 1; },
      launch: async () => { desktopCalls.launched += 1; return { skipped: true }; },
    },
    // macOS의 기본 Claude 저장소는 Keychain이라 파일을 지웠는지 볼 수 없다(실제 Keychain도 건드린다).
    // 어느 OS에서든 같은 동작을 검증하도록 파일 저장소를 주입한다.
    claudeLiveStore: createClaudeFileStore(home),
    electron: {
      app: { getPath: () => userData },
      shell: { openPath: async () => "", openExternal: async (url) => { opened.push(url); } },
    },
    openChatWindow: () => {},
    refreshTrayMenu: () => {},
    readSettings: () => ({}),
    writeSettings: () => {},
    cliLogin,
    notifyAccountLogin: (event) => loginEvents.push(event),
    getChatFeature: () => ({
      notifyProviderAccountChanged: async (provider) => {
        notifications.push(provider);
        return { providerId: provider, token: `t-${provider}`, complete: () => { completes.push(provider); return true; } };
      },
      showSystemNotice: (text) => notices.push(text),
    }),
  });
  return { switching, notifications, completes, notices, loginEvents, opened, home, bin, desktopCalls };
}

test("Claude 로그인은 터미널 없이 앱 안에서 돌고, 계정 경계는 로그인이 끝난 뒤에 닫힌다", async (t) => {
  if (process.platform === "win32") return t.skip("Windows는 Claude 설치 후보 경로가 가짜 CLI보다 먼저 잡힌다");
  const runner = fakeLoginRunner();
  const { switching, notifications, completes, notices, loginEvents, opened, bin, home } = makeInAppSwitching(t, { cliLogin: runner });

  assert.equal(await switching.startProviderLogin("claude"), true, "프로세스를 띄웠으면 바로 true다");
  assert.equal(runner.starts.length, 1);
  assert.equal(runner.starts[0].command, path.join(bin, "claude"));
  assert.deepEqual(runner.starts[0].args, ["auth", "login"]);
  assert.ok(String(runner.starts[0].env.PATH).includes(bin), "로그인 명령은 같은 PATH에서 CLI를 찾는다");
  assert.deepEqual(notifications, ["claude"], "credential이 바뀌기 전에 경계를 설치한다");
  assert.deepEqual(completes, [], "로그인이 도는 동안에는 경계를 닫지 않는다");
  assert.equal(switching.isProviderLoginRunning("claude"), true);
  assert.equal(loginEvents[0].type, "started");

  // 브라우저 주소는 이 로그인이 출력한 것만 연다.
  runner.emitUrl("claude", "https://claude.com/cai/oauth/authorize?code=true");
  await assert.rejects(() => switching.openProviderLoginUrl("claude", "https://evil.example/"), /이 로그인이 연 주소가 아닙니다/);
  await switching.openProviderLoginUrl("claude", "https://claude.com/cai/oauth/authorize?code=true");
  assert.deepEqual(opened, ["https://claude.com/cai/oauth/authorize?code=true"]);

  // 붙여 넣은 인증 코드는 CLI로 간다.
  assert.equal(switching.submitProviderLoginInput("claude", "abc#123"), true);
  assert.deepEqual(runner.inputs, [["claude", "abc#123"]]);

  await runner.finish("claude", { ok: true, code: 0, tail: ["Login successful"] });
  assert.deepEqual(completes, ["claude"], "로그인이 끝난 뒤에야 경계를 닫는다");
  assert.equal(switching.isProviderLoginRunning("claude"), false);
  assert.ok(notices.some((text) => /Claude 로그인이 끝났습니다[\s\S]*새 계정으로 바뀌었습니다/.test(text)));
  assert.equal(loginEvents.at(-1).type, "exit");
  assert.equal(loginEvents.at(-1).ok, true);
  assert.throws(() => switching.submitProviderLoginInput("claude", "late"), /진행 중인 로그인이 없습니다/);
  assert.equal(fs.existsSync(path.join(home, ".agora", "claude-switch")), false, "로그인 전후로 복사본을 만들지 않는다");
});

test("Claude 로그인이 실패로 끝나면 경계를 닫고 사유를 알리되, 취소는 조용히 끝난다", async (t) => {
  if (process.platform === "win32") return t.skip("Windows는 Claude 설치 후보 경로가 가짜 CLI보다 먼저 잡힌다");
  const runner = fakeLoginRunner();
  const { switching, completes, notices } = makeInAppSwitching(t, { cliLogin: runner });
  await switching.startProviderLogin("claude");
  await runner.finish("claude", { ok: false, code: 1, tail: ["Failed to authenticate"] });
  assert.deepEqual(completes, ["claude"]);
  assert.ok(notices.some((text) => /끝나지 않았습니다[\s\S]*Failed to authenticate/.test(text)));

  await switching.startProviderLogin("claude");
  assert.equal(switching.cancelProviderLogin("claude"), true);
  await runner.finish("claude", { ok: false, code: null, cancelled: true });
  assert.deepEqual(completes, ["claude", "claude"]);
  assert.equal(notices.filter((text) => /끝나지 않았습니다/.test(text)).length, 1, "취소는 실패 안내를 내지 않는다");
});

test("Claude 로그인을 시작하지 못하면 경계를 닫고 던진다 — 같은 제공자의 동시 로그인은 거부", async (t) => {
  if (process.platform === "win32") return t.skip("Windows는 Claude 설치 후보 경로가 가짜 CLI보다 먼저 잡힌다");
  const failing = fakeLoginRunner({ failStart: "EPERM" });
  const broken = makeInAppSwitching(t, { cliLogin: failing });
  await assert.rejects(() => broken.switching.startProviderLogin("claude"), /EPERM/);
  assert.deepEqual(broken.completes, ["claude"], "시작 실패도 열어 둔 경계를 닫는다");

  const runner = fakeLoginRunner();
  const { switching, notifications } = makeInAppSwitching(t, { cliLogin: runner });
  await switching.startProviderLogin("claude");
  await assert.rejects(() => switching.startProviderLogin("claude"), /이미 Claude 로그인이 진행 중/);
  assert.deepEqual(notifications, ["claude"], "거부된 두 번째 시도는 경계를 다시 설치하지 않는다");
});

test("Codex 로그인은 기본 ~/.codex에서 앱 안으로 돌고, 경계는 로그인이 끝난 뒤에 닫힌다", async (t) => {
  const runner = fakeLoginRunner();
  const { switching, notifications, completes, notices, home, desktopCalls } = makeInAppSwitching(t, { cliLogin: runner });

  assert.equal(await switching.startCodexLogin(), true);
  assert.equal(runner.starts.length, 1);
  assert.equal(path.basename(runner.starts[0].command).replace(/\.cmd$/i, ""), "codex");
  assert.deepEqual(runner.starts[0].args, ["login"]);
  assert.equal(runner.starts[0].env.CODEX_HOME, process.env.CODEX_HOME, "별도 CODEX_HOME(pending 복사본 폴더)을 쓰지 않는다");
  assert.equal(fs.existsSync(path.join(home, ".agora", "codex-switch")), false, "복사본 폴더를 만들지 않는다");
  assert.deepEqual(notifications, ["codex"], "라이브 auth.json이 바뀌므로 로그인 전에 경계를 설치한다");
  assert.deepEqual(completes, [], "로그인이 도는 동안에는 경계를 닫지 않는다");
  assert.equal(await switching.startCodexLogin(), false, "진행 중이면 다시 시작하지 않는다");
  assert.deepEqual(notifications, ["codex"], "거부된 두 번째 시도는 경계를 다시 설치하지 않는다");

  await runner.finish("codex", { ok: true, code: 0 });
  assert.deepEqual(completes, ["codex"], "로그인이 끝난 뒤에야 경계를 닫는다");
  assert.deepEqual(desktopCalls, { stopped: 1, launched: 1 }, "새 계정을 읽도록 Codex Desktop을 seam으로 다시 띄운다");
  assert.ok(notices.some((text) => /Codex 로그인이 끝났습니다[\s\S]*새 계정으로 바뀌었습니다/.test(text)));
  assert.equal(switching.isProviderLoginRunning("codex"), false);
});

test("Codex 로그인 프로세스를 띄우지 못하면 열어 둔 경계를 바로 닫고 false를 돌려준다", async (t) => {
  const runner = fakeLoginRunner({ failStart: "EPERM" });
  const { switching, notifications, completes, notices, desktopCalls } = makeInAppSwitching(t, { cliLogin: runner });
  assert.equal(await switching.startCodexLogin(), false);
  assert.deepEqual(notifications, ["codex"]);
  assert.deepEqual(completes, ["codex"], "시작 실패도 경계를 닫는다");
  assert.deepEqual(desktopCalls, { stopped: 0, launched: 0 });
  assert.ok(notices.some((text) => /Codex 로그인을 시작하지 못했어요[\s\S]*EPERM/.test(text)));
});

// ---- 로그아웃 / 이 PC 전체 지우기 (라이브 인증 삭제) ----
//
// 로그아웃은 이 PC의 라이브 인증과 예전에 남은 복사본을 지우되 다른 기기 세션은
// 건드리지 않는다. 라이브 자격 증명 삭제이므로 계정 경계 뒤에서 한다.

function seedLegacyCopy(home, provider) {
  const file = path.join(home, ".agora", `${provider}-switch`, "profiles", "0123456789abcdef.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ key: "0123456789abcdef", secret: { copied: true } }));
  return file;
}

test("Claude 로그아웃은 라이브 자격 증명과 예전 복사본을 지우고, 경계 뒤에서 실행된다", async (t) => {
  const runner = fakeLoginRunner();
  const { switching, notifications, completes, home } = makeInAppSwitching(t, { cliLogin: runner });
  const liveFile = seedClaudeLive(home);
  const legacy = seedLegacyCopy(home, "claude");
  assert.equal(switching.claudeAccountSwitcher.listProfiles().length, 1);

  const result = await switching.logoutProvider("claude");
  assert.equal(result.live, true, "라이브 자격 증명 파일을 지웠다");
  assert.equal(result.removedProfile, true);
  assert.equal(fs.existsSync(liveFile), false);
  assert.equal(fs.existsSync(legacy), false, "예전 복사본도 지웠다");
  assert.deepEqual(switching.claudeAccountSwitcher.listProfiles(), []);
  assert.deepEqual(notifications, ["claude"], "경계를 설치한다(credential mutation)");
  assert.deepEqual(completes, ["claude"], "끝나면 경계를 닫는다");
});

test("Codex 로그아웃은 라이브 auth.json을 지운다", async (t) => {
  const runner = fakeLoginRunner();
  const { switching, notifications, completes, home } = makeInAppSwitching(t, { cliLogin: runner });
  const liveFile = seedCodexLive(home);
  assert.ok(fs.existsSync(liveFile));

  const result = await switching.logoutProvider("codex");
  assert.equal(result.live, true);
  assert.equal(fs.existsSync(liveFile), false);
  assert.deepEqual(notifications, ["codex"]);
  assert.deepEqual(completes, ["codex"]);
});

test("이 PC 전체 지우기는 세 CLI 라이브 인증을 모두 지우고, provider마다 경계를 세운다", async (t) => {
  const runner = fakeLoginRunner();
  const { switching, notifications, completes, home } = makeInAppSwitching(t, { cliLogin: runner });
  const claudeLive = seedClaudeLive(home);
  const codexLive = seedCodexLive(home);
  const agyLegacy = seedLegacyCopy(home, "antigravity");
  // agy clear는 실제 OS 자격 저장소를 건드리므로 막아 둔다(삭제 실패는 failures로 보고된다).
  switching.antigravityAccountSwitcher.clear = async () => {};

  const { failures } = await switching.wipeAllAccounts();
  assert.equal(fs.existsSync(claudeLive), false, "Claude 라이브 인증이 지워졌다");
  assert.equal(fs.existsSync(codexLive), false, "Codex 라이브 인증이 지워졌다");
  assert.equal(fs.existsSync(agyLegacy), false, "AGY 예전 복사본이 지워졌다");
  assert.deepEqual(notifications, ["claude", "codex", "agy"], "provider마다 경계를 세운다");
  assert.deepEqual(completes, ["claude", "codex", "agy"], "provider마다 경계를 닫는다");
  assert.deepEqual(failures, [], "세 provider 모두 정리에 성공한다");
});

test("이 PC 전체 지우기는 한 provider가 실패해도 나머지를 계속 지운다", async (t) => {
  const runner = fakeLoginRunner();
  const { switching, completes, home } = makeInAppSwitching(t, { cliLogin: runner });
  const claudeLive = seedClaudeLive(home);
  const codexLive = seedCodexLive(home);
  // Codex wipeAll이 던지게 만든다.
  switching.codexAccountSwitcher.wipeAll = () => { throw new Error("codex 정리 실패"); };
  switching.antigravityAccountSwitcher.clear = async () => {};

  const { failures } = await switching.wipeAllAccounts();
  assert.equal(fs.existsSync(claudeLive), false, "실패한 provider가 있어도 Claude는 지운다");
  assert.ok(fs.existsSync(codexLive), "던진 provider의 라이브는 그대로다");
  assert.equal(failures.length, 1);
  assert.match(failures[0], /codex.*정리 실패/);
  assert.deepEqual(completes, ["claude", "codex", "agy"], "실패한 provider의 경계도 닫는다");
});
