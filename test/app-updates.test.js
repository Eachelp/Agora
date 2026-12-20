"use strict";

// 새 버전 알림(4-F). 실제 네트워크는 쓰지 않는다: fetch·Notification·shell·시계를 모두 가짜로 끼운다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createAppUpdates } = require("../src/app-updates");

const DAY = 24 * 60 * 60 * 1000;
const RELEASE_API = "https://api.github.com/repos/Eachelp/Agora/releases/latest";
const RELEASE_PAGE = "https://github.com/Eachelp/Agora/releases/latest";

function setup({ current = "1.8.0", settings = {}, release = { tag_name: "v1.9.0" }, supported = true } = {}) {
  const state = { ...settings };
  const calls = [];
  const shown = [];
  const opened = [];
  const clock = { time: 1_800_000_000_000 };
  const latest = { release, response: null };
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (latest.response) return latest.response();
    return { ok: true, json: async () => latest.release };
  };
  class FakeNotification {
    constructor(options) { this.options = options; }
    static isSupported() { return supported; }
    on(event, listener) { this[event] = listener; return this; }
    show() { shown.push(this); }
  }
  let changes = 0;
  const updates = createAppUpdates({
    currentVersion: current,
    readSettings: () => ({ ...state }),
    writeSettings: (patch) => Object.assign(state, patch),
    Notification: FakeNotification,
    shell: { openExternal: async (url) => { opened.push(url); } },
    onChange: () => { changes++; },
    fetchImpl,
    now: () => clock.time,
  });
  return { updates, state, calls, shown, opened, latest, clock, changes: () => changes };
}

test("처음에는 조회해서 새 버전을 알린다 — 요청에는 최신 릴리스 주소와 최소 머리글만 실린다", async () => {
  const app = setup();
  await app.updates.check();
  assert.equal(app.calls.length, 1);
  assert.equal(app.calls[0].url, RELEASE_API);
  assert.deepEqual(Object.keys(app.calls[0].options).sort(), ["headers", "signal"], "본문·방식·쿠키·인증 없이 머리글과 제한시간만");
  assert.deepEqual(Object.keys(app.calls[0].options.headers).sort(), ["Accept", "User-Agent"]);
  assert.equal(app.calls[0].options.headers["User-Agent"], "Agora", "앱 버전·계정 같은 사용자 정보를 싣지 않는다");
  assert.ok(app.calls[0].options.signal instanceof AbortSignal);
  assert.equal(app.shown.length, 1);
  assert.match(app.shown[0].options.title, /1\.9\.0/);
  assert.match(app.shown[0].options.body, /Agora-업데이트\.bat/);
  assert.equal(app.state.updateLatest, "1.9.0");
  assert.equal(app.state.updateCheckedAt, app.clock.time);
  assert.equal(app.changes(), 1, "트레이 메뉴를 다시 그리라고 알린다");
});

test("하루가 안 지났으면 다시 조회하지 않고, 지나면 조회한다", async () => {
  const app = setup();
  await app.updates.check();
  await app.updates.check();
  app.clock.time += DAY - 1;
  await app.updates.check();
  assert.equal(app.calls.length, 1);
  app.clock.time += 1;
  await app.updates.check();
  assert.equal(app.calls.length, 2);
});

test("끄면 조회하지 않고 알림·트레이 항목도 없다", async () => {
  const app = setup({ settings: { updateCheck: false, updateLatest: "1.9.0" } });
  await app.updates.check();
  assert.equal(app.calls.length, 0);
  assert.equal(app.shown.length, 0);
  assert.deepEqual(app.updates.trayItems(), []);
  app.state.updateCheck = true;
  assert.equal(app.updates.trayItems().length, 2, "다시 켜면 저장된 최신 번호로 항목이 돌아온다");
});

test("같은 새 버전은 한 번만 알리고, 더 새 버전이 나오면 다시 알린다(숫자로 비교한다)", async () => {
  const app = setup();
  await app.updates.check();
  app.clock.time += DAY;
  await app.updates.check();
  assert.equal(app.calls.length, 2);
  assert.equal(app.shown.length, 1, "이미 알린 버전은 다시 알리지 않는다");
  app.latest.release = { tag_name: "v1.10.0" };
  app.clock.time += DAY;
  await app.updates.check();
  assert.equal(app.shown.length, 2, "1.10.0은 1.9.0보다 새 버전이다");
  assert.equal(app.state.updateLatest, "1.10.0");
});

test("시험판을 쓰는 중이면 같은 번호의 안정판이 나왔을 때 알린다", async () => {
  const app = setup({ current: "1.9.0-beta.1", release: { tag_name: "v1.9.0" } });
  await app.updates.check();
  assert.equal(app.shown.length, 1);
  assert.equal(app.updates.trayItems().length, 2);
});

test("새 버전이 아니면 알리지 않는다 — 같은 번호·더 낮은 번호·시험판", async () => {
  for (const tag of ["v1.9.0", "1.9.0", "v1.8.9", "v1.9.0-beta.1", "v2.0.0-rc.1"]) {
    const app = setup({ current: "1.9.0", release: { tag_name: tag } });
    await app.updates.check();
    assert.equal(app.shown.length, 0, tag);
    assert.deepEqual(app.updates.trayItems(), [], tag);
  }
});

test("조회 실패·깨진 응답·초안·시험판은 조용히 넘기고 기록하지 않아 다음 확인 때 다시 시도한다", async () => {
  const failures = [
    () => { throw new Error("offline"); },
    () => ({ ok: false, status: 403, json: async () => ({ tag_name: "v9.9.9" }) }),
    () => ({ ok: true, json: async () => { throw new SyntaxError("bad json"); } }),
    () => ({ ok: true, json: async () => ({ tag_name: "latest" }) }),
    () => ({ ok: true, json: async () => ({ tag_name: "v9.9.9", draft: true }) }),
    () => ({ ok: true, json: async () => ({ tag_name: "v9.9.9", prerelease: true }) }),
    () => ({ ok: true, json: async () => null }),
  ];
  for (const response of failures) {
    const app = setup();
    app.latest.response = response;
    await app.updates.check();
    assert.deepEqual(app.state, {}, "실패는 기록을 남기지 않는다");
    assert.equal(app.shown.length, 0);
    assert.equal(app.changes(), 0);
    app.latest.response = null;
    await app.updates.check();
    assert.equal(app.calls.length, 2, "하루를 기다리지 않고 다음 확인에서 다시 조회한다");
    assert.equal(app.shown.length, 1);
  }
});

test("트레이 항목은 저장된 최신 번호가 지금 버전보다 새로울 때만 있고, 누르면 릴리스 쪽을 연다", async () => {
  const app = setup({ settings: { updateLatest: "1.9.0" } });
  const [item, separator] = app.updates.trayItems();
  assert.match(item.label, /1\.9\.0/);
  assert.deepEqual(separator, { type: "separator" });
  item.click();
  assert.deepEqual(app.opened, [RELEASE_PAGE]);
  assert.deepEqual(setup({ current: "1.9.0", settings: { updateLatest: "1.9.0" } }).updates.trayItems(), []);
  assert.deepEqual(setup().updates.trayItems(), [], "아직 조회한 적이 없으면 항목이 없다");
});

test("알림을 누르면 릴리스 쪽을 열고, 알림을 못 띄우는 환경에서도 기록과 트레이 항목은 남는다", async () => {
  const app = setup();
  await app.updates.check();
  app.shown[0].click();
  assert.deepEqual(app.opened, [RELEASE_PAGE]);

  const quiet = setup({ supported: false });
  await quiet.updates.check();
  assert.equal(quiet.shown.length, 0);
  assert.equal(quiet.state.updateLatest, "1.9.0");
  assert.equal(quiet.updates.trayItems().length, 2);
});

test("start는 바로 한 번 확인하고 6시간마다 다시 확인한다", async (t) => {
  t.mock.timers.enable({ apis: ["setInterval"] });
  const app = setup();
  app.updates.start();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.calls.length, 1);
  app.clock.time += DAY;
  t.mock.timers.tick(6 * 60 * 60 * 1000);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.calls.length, 2, "6시간 뒤 확인이 돌고 하루가 지났으니 조회한다");
});

function source(rel) {
  return fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
}

test("끄는 스위치는 설정 창 일반 탭 '시작' 구역 끝에 있고 main이 저장·되돌려 준다", () => {
  const html = source("src/settings.html");
  const startup = html.slice(html.indexOf('aria-labelledby="startup-title"'), html.indexOf("</footer>"));
  assert.ok(startup.indexOf('id="autostart"') < startup.indexOf('id="update-check"'), "자동 실행 줄 다음, 구역 끝");
  assert.match(startup, /id="update-check"[\s\S]*<\/section>/);
  assert.doesNotMatch(startup.slice(startup.indexOf('id="update-check"')), /class="switch-row"/, "구역의 마지막 줄이다");
  assert.match(source("src/settings.js"), /updateCheck: \$\("#update-check"\)\.checked/);
  assert.match(source("src/settings.js"), /\$\("#update-check"\)\.checked = state\.updateCheck !== false/);
  const main = source("src/main.js");
  assert.match(main, /patch\.updateCheck = next\.updateCheck/);
  assert.match(main, /updateCheck: settings\.updateCheck !== false/);
  assert.match(main, /appUpdates\.start\(\)/);
  assert.match(main, /\.\.\.appUpdates\.trayItems\(\)/);
});

test("스모크는 실제 GitHub를 조회하지 않게 새 버전 확인을 끈 설정으로 띄운다", () => {
  assert.match(source("scripts/smoke.js"), /geminiApiMode: true, updateCheck: false/);
});
