"use strict";

// 6-3b 내장 브라우저 채널(chat:browser:go·nav·place·close)의 배선: 설정이 꺼져 있으면(options.browserPanelOn) browser-view.js를 불러오지 않고 웹 뷰도 만들지 않고 거절하며,
// 켜져 있으면 채팅 창에 웹 뷰를 하나 붙여 열기·이동·자리·숨김을 전하고 이동 상태를 chat:browser:update로 보낸다. 창을 닫거나 [닫기]를 받으면 웹 뷰를 없앤다.
// 첫 시험(꺼짐)이 browser-view.js를 불러오기 전의 모듈 캐시를 본다. node --test는 파일마다 따로 돌고 이 파일은 그 모듈을 직접 불러오지 않는다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { destroyBrowser } = require("../src/chat/ipc/channels-browser");
const { fakeElectron, fakeWindow } = require("./fake-browser.cjs");
const { readSource, jsFilesUnder } = require("./source-helpers.cjs");

const loadedView = () => Object.keys(require.cache).filter((file) => /chat[\\/]browser-view\.js$/.test(file));
const bounds = { x: 640, y: 120, width: 360, height: 400 };

function makeApp(t, options = {}) {
  const handlers = new Map();
  const sent = [];
  const windowEvents = {};
  const webEvents = {};
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-browser-ipc-")));
  const electron = fakeElectron();
  const windows = [];
  class FakeBrowserWindow {
    constructor() {
      const window = fakeWindow();
      Object.assign(this, window, { webContents: { ...window.webContents, send: (channel, payload) => sent.push([channel, payload]), on: (name, handler) => { (webEvents[name] ||= []).push(handler); } } });
      this.on = (name, handler) => { (windowEvents[name] ||= []).push(handler); };
      for (const name of ["show", "focus", "restore", "once", "setMenuBarVisibility", "loadFile", "close"]) this[name] = () => {};
      this.isMinimized = () => false;
      windows.push(this);
    }
  }
  const feature = createChatFeature({
    electron: { ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} }, dialog: {}, BrowserWindow: FakeBrowserWindow, shell: {}, WebContentsView: electron.WebContentsView },
    storeRoot: root,
    capabilities: { defs: [], getRecord: () => null, discover: async () => [] },
    runAgent: () => ({ promise: Promise.resolve({ ok: true, text: "네." }), cancel: () => {} }),
    ...options,
  });
  feature.registerIpcHandlers();
  feature.openWindow();
  t.after(() => {
    destroyBrowser();
    feature.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return {
    feature, electron, windows, windowEvents, webEvents,
    invoke: (channel, input = {}) => handlers.get(channel)({}, input),
    updates: () => sent.filter(([channel]) => channel === "chat:browser:update").map(([, payload]) => payload),
  };
}

test("꺼짐: 열기·이동·자리는 거절하고(웹 뷰를 만들지 않는다) browser-view.js는 모듈 캐시에 없으며, 숨김과 닫기는 스위치와 상관없이 받는다", async (t) => {
  for (const options of [{}, { browserPanelOn: () => false }]) {
    const app = makeApp(t, options);
    for (const [channel, input] of [["chat:browser:go", { address: "localhost:3000" }], ["chat:browser:nav", { action: "reload" }], ["chat:browser:place", { bounds }]]) {
      const result = await app.invoke(channel, input);
      assert.equal(result.ok, false, channel);
      assert.match(result.error, /꺼져 있습니다/);
    }
    assert.deepEqual(await app.invoke("chat:browser:place", { bounds: null }), { ok: true });
    assert.deepEqual(await app.invoke("chat:browser:close"), { ok: true });
    assert.equal(app.electron.views.length, 0);
  }
  assert.deepEqual(loadedView(), []);
});

test("켬: 처음 쓰는 순간 채팅 창에 웹 뷰를 하나 붙이고, 주소 열기·거절·이동 상태 알림·자리·숨김을 전한다", async (t) => {
  let on = true;
  const app = makeApp(t, { browserPanelOn: () => on });
  const [win] = app.windows;
  assert.equal(loadedView().length, 0, "켜 두기만 해서는 불러오지 않는다");

  assert.deepEqual(await app.invoke("chat:browser:place", { bounds }), { ok: true });
  assert.equal(loadedView().length, 1, "켜진 뒤 처음 쓸 때 불러온다");
  const [view] = app.electron.views;
  assert.deepEqual(win.children, [view]);
  assert.deepEqual([view.bounds, view.visible], [bounds, false], "열 페이지가 없으면 자리만 잡고 숨어 있다");

  assert.deepEqual(await app.invoke("chat:browser:go", { address: "localhost:3000" }), { ok: true });
  assert.deepEqual(view.webContents.loaded, ["http://localhost:3000/"]);
  assert.equal(view.visible, true);
  view.webContents.url = "http://localhost:3000/";
  view.webContents.emit("did-navigate");
  assert.deepEqual(app.updates().at(-1), { url: "http://localhost:3000/", canGoBack: false, canGoForward: false, error: "" });

  for (const input of [{ address: "file:///C:/x" }, { address: "javascript:alert(1)" }, { address: "" }, {}, { address: 7 }]) {
    const result = await app.invoke("chat:browser:go", input);
    assert.equal(result.ok, false, JSON.stringify(input));
    assert.match(result.error, /http·https 주소만/);
  }
  assert.equal(view.webContents.loaded.length, 1, "거절한 주소는 열지 않는다");

  await app.invoke("chat:browser:nav", { action: "back" });
  await app.invoke("chat:browser:nav", { action: "reload" });
  assert.deepEqual([view.webContents.history.back, view.webContents.reloads], [1, 1]);
  assert.match((await app.invoke("chat:browser:nav", { action: "close" })).error, /알 수 없는 동작/);
  assert.match((await app.invoke("chat:browser:nav", {})).error, /알 수 없는 동작/);

  await app.invoke("chat:browser:place", { bounds: null });
  assert.equal(view.visible, false);
  await app.invoke("chat:browser:place", { bounds });
  on = false;
  await app.invoke("chat:browser:place", { bounds: null });
  assert.equal(view.visible, false, "끄는 중에도 보이는 뷰를 숨길 수 있다");
  assert.match((await app.invoke("chat:browser:go", { address: "localhost:3000" })).error, /꺼져 있습니다/);
  assert.equal(app.electron.views.length, 1);
});

test("닫기와 창 닫기: 웹 뷰를 창에서 떼고 웹 내용을 닫으며, 다음에 쓰면 현재 창에 새로 만든다", async (t) => {
  const app = makeApp(t, { browserPanelOn: () => true });
  const [win] = app.windows;
  await app.invoke("chat:browser:go", { address: "localhost:3000" });
  const [first] = app.electron.views;
  assert.deepEqual(await app.invoke("chat:browser:close"), { ok: true });
  assert.deepEqual([win.children, first.webContents.closed], [[], true]);
  assert.deepEqual(await app.invoke("chat:browser:close"), { ok: true }, "없는 뷰를 닫아도 괜찮다");

  await app.invoke("chat:browser:go", { address: "example.com" });
  const second = app.electron.views[1];
  assert.notEqual(second, first);
  assert.deepEqual(win.children, [second]);
  win.destroyed = true;
  for (const handler of app.windowEvents.closed) handler();
  assert.equal(second.webContents.closed, true, "창을 닫으면 웹 내용도 닫는다");
  assert.equal(win.children.length, 1, "닫힌 창의 자식 목록은 건드리지 않는다");

  app.feature.openWindow();
  const [, next] = app.windows;
  await app.invoke("chat:browser:go", { address: "example.com" });
  assert.equal(app.electron.views.length, 3);
  assert.deepEqual(next.children, [app.electron.views[2]], "새 창에 새 뷰가 붙는다");
});

test("채팅 화면이 새로 실리면(새로 고침·렌더러 재시작) 화면은 모르는 웹 뷰를 닫는다", async (t) => {
  const app = makeApp(t, { browserPanelOn: () => true });
  const [win] = app.windows;
  await app.invoke("chat:browser:go", { address: "localhost:3000" });
  const [view] = app.electron.views;
  assert.equal(app.webEvents["did-start-loading"].length, 1);
  for (const handler of app.webEvents["did-start-loading"]) handler();
  assert.deepEqual([win.children, view.webContents.closed], [[], true], "예전 자리에 남아 대화를 덮지 않는다");
  for (const handler of app.webEvents["did-start-loading"]) handler();
});

test("구조: 웹 뷰는 채널 모듈 하나만 불러오고, WebContentsView는 main이 넘기기만 하며, 채팅 창(chat-window.js)의 보안 설정은 그대로이고, 웹 뷰에는 preload·저장·개발자 도구가 없다", () => {
  const sources = jsFilesUnder("src").map((file) => [file, readSource(file)]);
  assert.deepEqual(sources.filter(([file, text]) => file !== "src/chat/browser-view.js" && /browser-view/.test(text)).map(([file]) => file), ["src/chat/ipc/channels-browser.js"]);
  assert.deepEqual(sources.filter(([file, text]) => file !== "src/chat/browser-view.js" && /WebContentsView/.test(text)).map(([file]) => file), ["src/main.js"]);
  assert.doesNotMatch(readSource("src/chat/chat-window.js"), /WebContentsView|browser-view|browserPanel/);
  assert.match(readSource("src/chat/chat-window.js"), /sandbox: true/);
  assert.match(readSource("src/chat/chat-window.js"), /setWindowOpenHandler\?\.\(\(\) => \(\{ action: "deny" \}\)\)/);
  assert.match(readSource("src/chat/chat-window.js"), /on\?\.\("will-navigate", \(event\) => event\.preventDefault\(\)\)/);
  const view = readSource("src/chat/browser-view.js").replace(/\/\/.*$/gm, ""); // 주석은 뺀다
  assert.doesNotMatch(view, /preload|persist:|executeJavaScript|insertCSS|openDevTools|require\("electron"\)/);
});
