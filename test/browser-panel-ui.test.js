"use strict";

// 6-3b 브라우저 탭의 화면(src/renderer/browser-panel.js): 가짜 DOM에서 주소 열기·뒤로·앞으로·새로 고침·오류, 웹 영역 자리를 main에 알리는 것과 숨기는 규칙(탭·패널·겹치는 화면),
// 방을 옮겨도 그대로인 것, 끄면 웹 뷰를 닫는 것, 싣기(shell.js)와 main·preload·설정·CSS 배선. 켜진 동안에만 스크립트를 싣는 틀은 side-panel-ui.test.js, 실제 그림은 scripts/smoke.js가 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readSource } = require("./source-helpers.cjs");
const { FakeElement, loadSidePanel } = require("./fake-dom.cjs");

const tick = () => new Promise((resolve) => setImmediate(resolve));
const AREA = { left: 640, top: 120, width: 360, height: 400 };
const BOUNDS = { x: 640, y: 120, width: 360, height: 400 };

function loadBrowser({ go = async () => ({ ok: true }) } = {}) {
  const handlers = [];
  const calls = [];
  const app = loadSidePanel({
    chatApi: {
      browserGo: async (address) => { calls.push(["go", address]); return go(address); },
      browserNav: async (action) => { calls.push(["nav", action]); return { ok: true }; },
      browserPlace: async (bounds) => { calls.push(["place", bounds && { ...bounds }]); return { ok: true }; }, // vm 안의 객체는 다른 realm이라 복사해 비교한다
      browserClose: async () => { calls.push(["close"]); return { ok: true }; },
      onBrowserUpdate: (handler) => { handlers.push(handler); return () => handlers.splice(handlers.indexOf(handler), 1); },
    },
  });
  app.load("src/renderer/browser-panel.js");
  const api = app.context.window.browserPanel;
  const part = (className) => app.panel().querySelector(`.${className}`);
  const places = () => calls.filter(([kind]) => kind === "place").map(([, bounds]) => bounds);
  const page = (over = {}) => ({ url: "http://localhost:3000/", canGoBack: false, canGoForward: false, error: "", ...over });
  const area = () => { const node = part("browser-area"); node.rect ||= AREA; return node; };
  const nav = () => part("browser-bar").children.filter((node) => node.tag === "button");
  // 켜고 패널을 연 상태(웹 영역에 자리를 준다).
  const open = async () => { api.setEnabled(true); area(); await app.button().fire("click"); };
  return { ...app, api, handlers, calls, part, places, page, area, nav, open, push: (value) => handlers[0](value) };
}
const submit = async (app, address) => {
  app.part("browser-address").value = address;
  await app.part("browser-bar").fire("submit");
  await tick();
};

test("꺼짐: 켜지 않으면 아무것도 만들지 않고, 파일을 싣는 순간 하는 일은 window.browserPanel을 두는 것뿐이다", () => {
  const app = loadBrowser();
  assert.deepEqual(Object.keys(app.api), ["setEnabled"]);
  assert.deepEqual([app.panel(), app.button(), app.handlers.length, app.windowListeners.length, app.observers.length], [undefined, undefined, 0, 0, 0]);
  assert.deepEqual(app.calls, []);
});

test("켬: 브라우저 탭이 서고(탭이 하나라 탭 줄은 숨고), 안내와 비활성 단추로 시작하며, 보이기 전에는 main에 아무것도 보내지 않는다", () => {
  const app = loadBrowser();
  app.api.setEnabled(true);
  assert.equal(app.panel().hidden, true);
  assert.equal(app.panel().querySelector(".side-panel-tabs").hidden, true);
  assert.match(app.part("side-panel-note").textContent, /주소를 입력하고 Enter/);
  assert.match(app.part("side-panel-note").textContent, /다운로드·알림·카메라 같은 권한과 새 창은 막습니다/);
  assert.deepEqual(app.nav().map((node) => [node.attrs["aria-label"], node.disabled]), [["뒤로", true], ["앞으로", true], ["새로 고침", true]]);
  assert.equal(app.part("browser-address").attrs["aria-label"], "열 주소");
  assert.equal(app.part("browser-bar").tag, "form");
  assert.deepEqual(app.calls, [], "처음 숨김은 main이 이미 아는 상태라 보내지 않는다");
  app.api.setEnabled(true);
  assert.equal(app.handlers.length, 1, "두 번 켜도 한 번만 만든다");
});

test("자리: 패널을 열면 웹 영역의 자리를 알리고, 닫으면 숨기며, 같은 자리는 다시 보내지 않고, 크기나 창 너비가 바뀌면 다시 보낸다", async () => {
  const app = loadBrowser();
  await app.open();
  assert.deepEqual(app.places(), [BOUNDS]);
  assert.equal(app.part("browser-address").focused, 1, "페이지가 없으면 열 때 주소 칸에 초점이 간다");

  const resize = app.observers.find((observer) => observer.watching.includes(app.area()));
  resize.callback();
  app.resizeWindow();
  assert.equal(app.places().length, 1, "같은 자리는 보내지 않는다");
  app.area().rect = { left: 600.4, top: 120, width: 400.2, height: 380.6 };
  resize.callback();
  assert.deepEqual(app.places().at(-1), { x: 600, y: 120, width: 400, height: 381 }, "정수로 보낸다");
  app.area().rect = { ...AREA, left: 700 };
  app.resizeWindow();
  assert.equal(app.places().at(-1).x, 700, "크기는 그대로고 자리만 옮겨 가도(창 너비 변화) 다시 알린다");

  await app.button().fire("click");
  assert.equal(app.places().at(-1), null, "패널을 닫으면 숨긴다");
  await app.button().fire("click");
  assert.equal(app.places().at(-1).x, 700);
});

test("숨기는 규칙 하나: 탭이 보이지 않거나 겹치는 화면(팝오버·환경 진단·도구 권한 요청·확인 창)이 열려 있는 동안은 자리를 비운다", async () => {
  const app = loadBrowser();
  await app.open();
  for (const id of ["popover", "doctor-backdrop", "approval-backdrop", "confirm-backdrop"]) {
    const count = app.places().length;
    app.setOverlay(id, true);
    assert.equal(app.places().at(-1), null, `${id}가 열리면 숨긴다`);
    app.setOverlay(id, false);
    assert.deepEqual(app.places().at(-1), BOUNDS, `${id}가 닫히면 다시 보인다`);
    assert.equal(app.places().length, count + 2);
  }
  app.setOverlay("popover", true);
  app.setOverlay("confirm-backdrop", true);
  app.setOverlay("popover", false);
  assert.equal(app.places().at(-1), null, "둘이 열려 있으면 하나가 닫혀도 숨은 채다");
  app.setOverlay("confirm-backdrop", false);
  assert.deepEqual(app.places().at(-1), BOUNDS);

  // 다른 탭으로 가면 숨기고, 돌아오면 다시 보인다. 겹치는 화면이 열린 채 탭이 보이게 돼도 숨은 채다.
  const other = new FakeElement("div");
  app.side.addTab({ id: "git", label: "변경", pane: other });
  const tabs = app.panel().querySelector(".side-panel-tabs").children; // 변경, 브라우저 순서
  await tabs[0].fire("click");
  assert.equal(app.places().at(-1), null);
  app.setOverlay("popover", true);
  await tabs[1].fire("click");
  assert.equal(app.places().at(-1), null, "겹치는 화면이 열려 있으면 탭이 보여도 숨은 채다");
  const count = app.places().length;
  app.setOverlay("popover", false);
  assert.deepEqual(app.places().at(-1), BOUNDS);
  assert.equal(app.places().length, count + 1);
});

test("주소 열기: 입력 칸의 글만 main에 보내고(빈 칸은 보내지 않는다), 거절 이유는 안내 줄에 오류 색으로 보이며, 이동 상태가 오면 주소 칸과 단추를 따른다", async () => {
  const app = loadBrowser({ go: async (address) => (address.startsWith("file:") ? { ok: false, error: "http·https 주소만 열 수 있습니다. 예: localhost:3000" } : { ok: true }) });
  await app.open();
  await submit(app, "   ");
  assert.deepEqual(app.calls.filter(([kind]) => kind === "go"), []);
  await submit(app, "  file:///C:/x ");
  assert.deepEqual(app.calls.filter(([kind]) => kind === "go"), [["go", "file:///C:/x"]], "앞뒤 공백은 뗀다");
  assert.match(app.part("side-panel-note").textContent, /http·https 주소만/);
  assert.equal(app.part("side-panel-note").classList.contains("is-error"), true);

  await submit(app, "localhost:3000");
  app.push(app.page({ canGoBack: true }));
  assert.equal(app.part("browser-address").value, "http://localhost:3000/", "주소 칸은 이동한 주소로 바뀐다");
  assert.deepEqual([app.part("side-panel-note").hidden, app.part("side-panel-note").classList.contains("is-error")], [true, false], "새 상태가 오면 이전 거절 이유와 안내는 지운다");
  assert.deepEqual(app.nav().map((node) => node.disabled), [false, true, false]);
  app.part("browser-address").value = "exam";
  app.push(app.page({ canGoBack: true }));
  assert.equal(app.part("browser-address").value, "exam", "같은 주소의 알림은 적는 중인 글을 덮지 않는다");
  app.push(app.page({ url: "http://localhost:3000/next", canGoBack: true, canGoForward: true }));
  assert.equal(app.part("browser-address").value, "http://localhost:3000/next");
  assert.deepEqual(app.nav().map((node) => node.disabled), [false, false, false]);

  for (const button of app.nav()) await button.fire("click");
  assert.deepEqual(app.calls.filter(([kind]) => kind === "nav"), [["nav", "back"], ["nav", "forward"], ["nav", "reload"]]);

  app.push(app.page({ error: "ERR_CONNECTION_REFUSED" }));
  assert.equal(app.part("side-panel-note").textContent, "페이지를 열지 못했습니다: ERR_CONNECTION_REFUSED");
  assert.equal(app.part("side-panel-note").classList.contains("is-error"), true);
  app.push(app.page());
  assert.equal(app.part("side-panel-note").hidden, true);
});

test("방을 옮겨도 페이지는 그대로다(main에 아무것도 보내지 않는다). 끄면 자리를 비우고 웹 뷰를 닫고 모든 구독을 걷으며, 다시 켜면 새로 시작한다", async () => {
  const app = loadBrowser();
  await app.open();
  app.push(app.page());
  const before = app.calls.length;
  app.setSession("r2");
  app.side.sync();
  assert.equal(app.calls.length, before);
  assert.equal(app.part("browser-address").value, "http://localhost:3000/");

  app.api.setEnabled(false);
  assert.deepEqual(app.calls.slice(before), [["place", null], ["close"]], "보이는 뷰를 숨긴 뒤 닫는다");
  assert.deepEqual([app.panel(), app.button(), app.handlers.length, app.windowListeners.length], [undefined, undefined, 0, 0]);
  assert.equal(app.observers.every((observer) => observer.disconnected), true);
  app.setOverlay("popover", true);
  app.resizeWindow();
  assert.equal(app.calls.length, before + 2, "꺼진 뒤에는 겹치는 화면이나 창 크기가 바뀌어도 보내지 않는다");

  app.api.setEnabled(true);
  assert.ok(!app.part("browser-address").value);
  assert.match(app.part("side-panel-note").textContent, /주소를 입력하고 Enter/);
  app.setOverlay("popover", false);
});

test("싣기(shell.js): 브라우저만 켜지면 틀과 browser-panel.js만 싣고, 꺼져 있으면 싣지 않으며, chat.html에는 패널 파일이 없다", async () => {
  const head = new FakeElement("head");
  const created = [];
  const context = {
    document: {
      head,
      getElementById: (id) => head.children.find((child) => child.id === id) || null,
      createElement: (tag) => { const node = new FakeElement(tag); created.push(node); return node; },
    },
  };
  vm.createContext(context);
  vm.runInContext(readSource("src/renderer/chat/shell.js"), context);
  context.syncPanelFeatures({ gitPanel: false, commandRunner: false, browserPanel: false });
  assert.equal(created.length, 0, "꺼진 채로는 <script>를 만들지 않는다");
  context.syncPanelFeatures({ browserPanel: true });
  created[0].listeners.load[0]();
  await tick();
  assert.deepEqual(created.map((script) => script.id), ["side-panel-script", "browser-panel-script"]);
  assert.equal(created[1].src, "./renderer/browser-panel.js");
  assert.equal(created[1].async, false);
  const calls = [];
  context.browserPanel = { setEnabled: (on) => calls.push(on) };
  created[1].listeners.load[0]();
  await tick();
  context.syncPanelFeatures({ browserPanel: false });
  assert.deepEqual(calls, [true, false]);
  assert.doesNotMatch(readSource("src/chat.html"), /browser-panel/);
  assert.match(readSource("src/renderer/side-panel.js"), /TAB_ORDER = \["git", "command", "browser"\]/);
});

test("배선: 겹치는 화면 네 곳이 chat.html에 있고, main은 스위치와 화면 신호만 이어 주며, preload 채널이 채널 모듈과 맞고, 설정 표·CSS에 이 기능이 있다", () => {
  const html = readSource("src/chat.html");
  for (const id of ["popover", "doctor-backdrop", "approval-backdrop", "confirm-backdrop"]) assert.match(html, new RegExp(`id="${id}"`), id);
  const main = readSource("src/main.js");
  assert.match(main, /browserPanelOn: \(\) => optionalState\(readSettings\(\)\)\.browserPanel,/);
  assert.match(main, /commandRunner: optionalState\(settings\)\.commandRunner,\n\s+browserPanel: optionalState\(settings\)\.browserPanel,/);
  assert.match(main, /electron: \{ ipcMain, dialog, BrowserWindow, shell, Notification, WebContentsView \}/);
  assert.doesNotMatch(main, /browser-view/, "main.js는 웹 뷰를 직접 불러오지 않는다");
  assert.doesNotMatch(readSource("src/chat/chat-ipc.js"), /browser-view/, "채널 모듈만 켜졌을 때 지연 require한다");
  assert.match(readSource("src/chat/ipc/channels-browser.js"), /require\("\.\.\/browser-view"\)/);
  const host = readSource("src/chat/chat-ipc.js");
  assert.match(host, /registerBrowserChannels\(ctx\);/);
  assert.match(host, /stopCommand\(\);\n\s+destroyBrowser\(\);/, "창을 닫을 때 웹 뷰도 닫는다");
  const preload = readSource("src/chat-preload.js");
  for (const [name, channel] of [["BROWSER_GO", "go"], ["BROWSER_NAV", "nav"], ["BROWSER_PLACE", "place"], ["BROWSER_CLOSE", "close"]]) {
    assert.match(preload, new RegExp(`${name}: "chat:browser:${channel}"`));
    assert.ok(readSource("src/chat/ipc/channels-browser.js").includes(`"chat:browser:${channel}"`), channel);
  }
  assert.match(preload, /browserGo: \(address\) => ipcRenderer\.invoke\(INVOKE\.BROWSER_GO, \{ address \}\)/);
  assert.match(preload, /browserNav: \(action\) => ipcRenderer\.invoke\(INVOKE\.BROWSER_NAV, \{ action \}\)/);
  assert.match(preload, /browserPlace: \(bounds\) => ipcRenderer\.invoke\(INVOKE\.BROWSER_PLACE, \{ bounds \}\)/);
  assert.match(preload, /browserClose: \(\) => ipcRenderer\.invoke\(INVOKE\.BROWSER_CLOSE, \{\}\)/);
  assert.match(preload, /onBrowserUpdate: \(handler\) => subscribe\("chat:browser:update", handler\)/);
  assert.match(readSource("src/chat/ipc/channels-browser.js"), /UPDATE_CHANNEL = "chat:browser:update"/);
  assert.match(readSource("src/settings-optional.js"), /key: "browserPanel",\n\s+title: "내장 브라우저"/);
  const css = readSource("src/chat.css");
  for (const selector of [".browser-bar", ".browser-nav:disabled", ".browser-address", ".browser-area"]) assert.ok(css.includes(`${selector} {`), selector);
});
