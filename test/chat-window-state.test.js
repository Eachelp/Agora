"use strict";

// 3-E1: 채팅 창의 크기·위치·최대화를 settings.json의 chatWindow 칸에 기억하고 다음에 그대로 연다.
// 저장된 값은 믿지 않는다(숫자·범위), 지금 연결된 화면 밖이면 기본 크기로 가운데에 연다(x·y를 안 주면 Electron이 가운데에 둔다).
const test = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createChatWindow } = require("../src/chat/chat-window");
const { readSettingsFile, writeSettingsFile } = require("../src/settings-file");
const { readSource } = require("./source-helpers.cjs");

const SCREEN = { x: 0, y: 0, width: 1920, height: 1040 };
const SECOND = { x: 1920, y: 0, width: 1280, height: 1024 };
const SAVED = { x: 100, y: 80, width: 1000, height: 640, maximized: false };

class FakeWindow extends EventEmitter {
  constructor(options) {
    super();
    this.options = options;
    this.maximized = false;
    this.destroyed = false;
    this.normal = { x: options.x ?? 0, y: options.y ?? 0, width: options.width, height: options.height };
    this.sent = [];
    // 문서를 싣는 중에 보낸 메시지는 renderer가 듣기 전이라 사라진다(window-navigation.js의 설명).
    this.loading = false;
    this.webContents = Object.assign(new EventEmitter(), {
      send: (...args) => { if (!this.loading) this.sent.push(args); },
      setWindowOpenHandler() {},
      isLoading: () => this.loading,
      isDestroyed: () => false,
    });
  }
  setMenuBarVisibility() {}
  loadFile() {}
  show() {}
  focus() {}
  maximize() { this.maximized = true; this.emit("maximize"); }
  isMaximized() { return this.maximized; }
  getNormalBounds() { return this.normal; }
  isDestroyed() { return this.destroyed; }
}

function open(saved, workAreas = [SCREEN]) {
  const writes = [];
  const state = { read: () => saved, write: (value) => writes.push(value), workAreas: () => workAreas };
  let win;
  class Capture extends FakeWindow {
    constructor(options) { super(options); win = this; }
  }
  createChatWindow({ BrowserWindow: Capture, windowState: state });
  return { win, writes };
}

test("저장된 크기·위치로 열고, 최소 크기는 그대로다", () => {
  const { win } = open(SAVED);
  assert.deepEqual(
    { x: win.options.x, y: win.options.y, width: win.options.width, height: win.options.height },
    { x: 100, y: 80, width: 1000, height: 640 }
  );
  assert.equal(win.options.minWidth, 560);
  assert.equal(win.options.minHeight, 480);
  win.emit("ready-to-show");
  assert.equal(win.maximized, false);
});

test("최대화해 두었으면 그림 그릴 준비가 된 뒤 최대화하고 제목 줄에 알린다", () => {
  const { win } = open({ ...SAVED, maximized: true });
  assert.equal(win.maximized, false, "창을 만들 때 바로 최대화하면 그리기 전에 보인다");
  win.emit("ready-to-show");
  assert.equal(win.maximized, true);
  assert.deepEqual(win.sent.at(-1), ["chat:maximized-state", true]);
  assert.equal(win.options.width, 1000, "최대화 전의 크기를 연다(창을 되돌릴 때 쓰인다)");
});

test("문서가 다 실리기 전에 최대화해도 제목 줄에는 다 실린 뒤에 알린다", () => {
  const { win } = open({ ...SAVED, maximized: true });
  win.loading = true;
  win.emit("ready-to-show");
  assert.equal(win.maximized, true);
  assert.deepEqual(win.sent, [], "실리는 중에 보낸 알림은 사라진다");
  win.loading = false;
  win.webContents.emit("did-finish-load");
  assert.deepEqual(win.sent, [["chat:maximized-state", true]]);
});

test("문서가 실리는 사이에 최대화를 풀었으면 다 실린 뒤에는 푼 상태를 알린다", () => {
  const { win } = open({ ...SAVED, maximized: true });
  win.loading = true;
  win.emit("ready-to-show");
  win.maximized = false;
  win.loading = false;
  win.webContents.emit("did-finish-load");
  assert.deepEqual(win.sent, [["chat:maximized-state", false]]);
});

test("저장된 것이 없으면 기본 크기로 열고, 화면이 둘이면 두 번째 화면의 자리도 되살린다", () => {
  for (const saved of [undefined, null]) {
    const { win } = open(saved);
    assert.equal(win.options.x, undefined);
    assert.equal(win.options.y, undefined);
    assert.deepEqual([win.options.width, win.options.height], [900, 700]);
  }
  const second = { ...SAVED, x: 2000 };
  assert.equal(open(second, [SCREEN, SECOND]).win.options.x, 2000);
});

test("저장된 자리가 지금 화면들과 겹치지 않으면(모니터를 뺐을 때) 기본 크기로 가운데에 연다", () => {
  const away = [
    { ...SAVED, x: 2000 }, // 뺀 두 번째 모니터
    { ...SAVED, x: 1850 }, // 폭 70px만 걸침
    { ...SAVED, y: -300 }, // 제목 줄이 화면 위로 나가 끌 수 없음
    { ...SAVED, y: 1030 }, // 제목 줄이 화면 아래로 나감
    { ...SAVED, x: -2000 },
  ];
  for (const saved of away) {
    const { win } = open(saved);
    assert.equal(win.options.x, undefined, JSON.stringify(saved));
    assert.equal(win.options.y, undefined, JSON.stringify(saved));
    assert.deepEqual([win.options.width, win.options.height], [900, 700], JSON.stringify(saved));
    win.emit("ready-to-show");
    assert.equal(win.maximized, false, "자리를 잃은 창은 최대화도 되살리지 않는다");
  }
  // 최대화해 두었어도 자리를 잃었으면 최대화하지 않는다(화면이 달라졌으니 기본 크기로 연다).
  const lost = open({ ...SAVED, maximized: true, x: 5000 }).win;
  lost.emit("ready-to-show");
  assert.equal(lost.maximized, false);
  assert.equal(lost.options.width, 900);
});

test("깨진 값이면 기본 크기로 연다", () => {
  const broken = [
    "x", 5, [], { ...SAVED, x: "100" }, { ...SAVED, y: NaN }, { ...SAVED, width: Infinity }, { ...SAVED, height: null },
    { ...SAVED, width: 559 }, { ...SAVED, height: 100 }, { ...SAVED, width: 1e9 }, { ...SAVED, x: 1.5 }, { x: 1, y: 1 },
  ];
  for (const saved of broken) {
    const { win } = open(saved);
    assert.equal(win.options.x, undefined, JSON.stringify(saved));
    assert.deepEqual([win.options.width, win.options.height], [900, 700], JSON.stringify(saved));
  }
  // maximized가 불리언이 아니면 최대화하지 않는다(위치·크기는 멀쩡하니 그대로 연다).
  const { win } = open({ ...SAVED, maximized: "yes" });
  win.emit("ready-to-show");
  assert.equal(win.maximized, false);
  assert.equal(win.options.width, 1000);
});

test("옮기거나 크기를 바꾸면 짧게 모아 한 번 저장하고, 최대화 중에는 되돌릴 크기를 저장한다", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { win, writes } = open(SAVED);
  win.emit("ready-to-show");
  for (const event of ["move", "move", "resize", "move"]) {
    win.normal = { x: 200, y: 90, width: 1100, height: 700 };
    win.emit(event);
    t.mock.timers.tick(100);
  }
  assert.equal(writes.length, 0, "끌어 옮기는 동안은 쓰지 않는다");
  t.mock.timers.tick(1000);
  assert.deepEqual(writes, [{ x: 200, y: 90, width: 1100, height: 700, maximized: false }]);
  win.maximized = true;
  win.emit("maximize");
  t.mock.timers.tick(1000);
  assert.deepEqual(writes.at(-1), { x: 200, y: 90, width: 1100, height: 700, maximized: true });
});

test("move·resize·maximize·unmaximize 각각이 저장 계기다", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const event of ["move", "resize", "maximize", "unmaximize"]) {
    const { win, writes } = open(SAVED);
    win.emit(event);
    t.mock.timers.tick(499);
    assert.equal(writes.length, 0, event);
    t.mock.timers.tick(1);
    assert.equal(writes.length, 1, event);
  }
});

test("닫을 때는 바로 저장하고 기다리던 저장을 남기지 않는다", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { win, writes } = open(SAVED);
  win.normal = { x: 10, y: 20, width: 800, height: 600 };
  win.emit("resize");
  win.emit("close");
  assert.deepEqual(writes, [{ x: 10, y: 20, width: 800, height: 600, maximized: false }]);
  win.destroyed = true;
  win.emit("closed");
  t.mock.timers.tick(5000);
  assert.equal(writes.length, 1, "파괴된 창에서 다시 읽거나 쓰지 않는다");
});

test("창 상태 저장소를 주지 않아도(기존 호출) 기본 크기로 열린다", () => {
  let options;
  class Bare extends FakeWindow {
    constructor(value) { super(value); options = value; }
  }
  createChatWindow({ BrowserWindow: Bare });
  assert.deepEqual([options.width, options.height, options.minWidth, options.minHeight], [900, 700, 560, 480]);
});

test("창을 띄울 때의 바탕색을 받아 그대로 쓴다(어두운 화면의 흰 깜박임을 막는다)", () => {
  let options;
  class Bare extends FakeWindow {
    constructor(value) { super(value); options = value; }
  }
  createChatWindow({ BrowserWindow: Bare, backgroundColor: "#0f1624" });
  assert.equal(options.backgroundColor, "#0f1624");
});

test("설정 창의 저장(settings:save)은 chatWindow 칸을 지우지 않는다", () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agora-chatwin-")), "settings.json");
  writeSettingsFile(file, { chatWindow: SAVED });
  // settings:save가 만드는 patch와 같은 모양(핸들러는 보낸 칸만 patch에 담아 writeSettings로 합친다).
  writeSettingsFile(file, { fontSize: 15, uiTheme: { accent: "#123456" }, showAwaiting: false });
  assert.deepEqual(readSettingsFile(file).chatWindow, SAVED);
  const main = readSource("src/main.js");
  const handler = main.slice(main.indexOf('ipcMain.handle("settings:save"'), main.indexOf('ipcMain.handle("settings:account"'));
  assert.match(handler, /const patch = \{\};/);
  assert.equal(handler.split("writeSettings(").length - 1, 1, "핸들러의 쓰기는 patch 한 번뿐이다");
  assert.match(handler, /writeSettings\(patch\)/);
  assert.doesNotMatch(handler, /chatWindow/, "설정 창이 이 칸을 건드리지 않는다");
});

test("main.js가 설정 읽기·쓰기와 화면 작업 영역을 채팅 창까지 이어 준다", () => {
  const main = readSource("src/main.js");
  assert.match(main, /read: \(\) => readSettings\(\)\.chatWindow/);
  assert.match(main, /write: \(value\) => writeSettings\(\{ chatWindow: value \}\)/);
  assert.match(main, /workAreas: \(\) => screen\.getAllDisplays\(\)\.map\(\(display\) => display\.workArea\)/);
  assert.match(readSource("src/chat/chat-ipc.js"), /createChatWindow\(\{\s*BrowserWindow,\s*windowState,/);
});
