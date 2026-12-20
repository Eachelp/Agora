"use strict";

// 6-3b 내장 브라우저의 웹 뷰(src/chat/browser-view.js): 주소 정규화(스킴 붙이기, http·https만), 격리 설정 값, 권한·다운로드·새 창·이동 거부 처리기,
// 웹 영역 자리와 숨김, 뒤로·앞으로·새로 고침, 이동 상태 알림, 닫기. 진짜 Electron 없이 가짜 WebContentsView(test/fake-browser.cjs)로 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createBrowserView, normalizeAddress } = require("../src/chat/browser-view");
const { fakeElectron, fakeWindow } = require("./fake-browser.cjs");

function setup() {
  const electron = fakeElectron();
  const window = fakeWindow();
  const updates = [];
  const browser = createBrowserView({ electron, window, onUpdate: (state) => updates.push(state) });
  const view = electron.views[0];
  return { electron, window, updates, browser, view, contents: view.webContents };
}
const bounds = { x: 640, y: 120, width: 360, height: 400 };

test("주소: ://가 없으면 로컬 호스트는 http://, 나머지는 https://를 붙이고, 앞뒤 공백은 뗀다", () => {
  assert.equal(normalizeAddress("localhost:3000"), "http://localhost:3000/");
  assert.equal(normalizeAddress("  127.0.0.1:8080/app?x=1 "), "http://127.0.0.1:8080/app?x=1");
  assert.equal(normalizeAddress("[::1]:5173"), "http://[::1]:5173/");
  assert.equal(normalizeAddress("localhost"), "http://localhost/");
  assert.equal(normalizeAddress("example.com/docs"), "https://example.com/docs");
  assert.equal(normalizeAddress("localhost.example.com"), "https://localhost.example.com/", "localhost로 시작해도 호스트가 localhost가 아니면 https다");
  assert.equal(normalizeAddress("http://example.com"), "http://example.com/", "스킴이 있으면 그대로 연다");
  assert.equal(normalizeAddress("HTTPS://Example.com/a"), "https://example.com/a");
});

test("주소: file:·javascript:·data:와 http·https가 아닌 스킴, 읽히지 않는 글은 거부한다(://가 있는 것도 같다)", () => {
  for (const input of [
    "", "   ", null, undefined, 3,
    "file:///C:/Windows/win.ini", "file://localhost/etc/passwd", "file:C:/x",
    "javascript:alert(1)", "javascript://%0aalert(1)", "JavaScript:alert(1)",
    "data:text/html,<script>alert(1)</script>", "data://text/html,x",
    "ftp://example.com", "about:blank", "chrome://settings", "ws://localhost:3000",
    "hello world", "http://", "https://exa mple.com",
  ]) assert.equal(normalizeAddress(input), null, String(input));
});

test("격리: 메모리에만 있는 전용 partition, sandbox, contextIsolation, nodeIntegration 끔, preload 없음이고 창에 붙되 첫 주소 전에는 숨겨 둔다", () => {
  const { view, window } = setup();
  const prefs = view.options.webPreferences;
  assert.match(prefs.partition, /^\S+$/);
  assert.doesNotMatch(prefs.partition, /^persist:/, "persist:가 아니라 디스크에 남지 않는다");
  assert.deepEqual({ ...prefs, partition: "-" }, { partition: "-", sandbox: true, contextIsolation: true, nodeIntegration: false });
  assert.deepEqual(window.children, [view]);
  assert.equal(view.visible, false);
});

test("거부 처리기: 권한 요청·확인은 모두 거부하고, 다운로드는 취소하고, 새 창은 거부한다", () => {
  const { contents } = setup();
  const { session } = contents;
  for (const permission of ["media", "notifications", "geolocation", "clipboard-read", "fullscreen", "openExternal"]) {
    let answer = "not called";
    session.requestHandler(contents, permission, (value) => { answer = value; });
    assert.equal(answer, false, permission);
    assert.equal(session.checkHandler(contents, permission), false, permission);
  }
  let prevented = 0;
  session.emit("will-download", { preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 1);
  assert.deepEqual(contents.openHandler({ url: "https://example.com/popup" }), { action: "deny" });
});

test("이동과 리다이렉트: http·https만 지나고 file:·javascript:·data: 등은 막는다. 세션 처리기는 뷰를 다시 만들어도 한 번만 건다", () => {
  const { contents, electron, window } = setup();
  for (const name of ["will-navigate", "will-redirect"]) {
    for (const [url, blocked] of [["http://localhost:3000/", false], ["https://example.com/a", false], ["file:///C:/x", true], ["javascript:alert(1)", true], ["data:text/html,x", true], ["not a url", true]]) {
      let prevented = false;
      contents.emit(name, { url, preventDefault: () => { prevented = true; } });
      assert.equal(prevented, blocked, `${name} ${url}`);
    }
  }
  createBrowserView({ electron, window, onUpdate() {} });
  assert.equal(electron.views.length, 2);
  assert.equal(electron.sessions.size, 1, "같은 partition은 같은 세션이다");
  assert.equal(contents.session.listenerCount("will-download"), 1);
});

test("자리와 숨김: 첫 주소를 열기 전에는 자리가 있어도 숨고, 주소를 열면 보이며, 자리가 없거나 정수 네 칸·양수 크기가 아니면 숨는다", () => {
  const { browser, view } = setup();
  browser.place(bounds);
  assert.deepEqual([view.bounds, view.visible], [bounds, false], "자리는 잡되 열 페이지가 없으면 숨어 있다");
  browser.go("localhost:3000");
  assert.equal(view.visible, true);
  browser.place(null);
  assert.equal(view.visible, false);
  browser.place({ ...bounds, width: 400 });
  assert.deepEqual([view.bounds.width, view.visible], [400, true]);
  for (const bad of [{ ...bounds, x: 1.5 }, { ...bounds, width: 0 }, { ...bounds, height: -1 }, { ...bounds, y: "1" }, { x: 1, y: 1, width: 5 }, 7, "자리"]) {
    browser.place(bounds);
    browser.place(bad);
    assert.equal(view.visible, false, JSON.stringify(bad));
  }
});

test("자리의 배율: 채팅 창을 확대·축소했으면 CSS 픽셀로 온 자리에 그 배율을 곱한 정수 DIP로 둔다", () => {
  const { browser, view, window } = setup();
  browser.go("localhost:3000");
  window.zoom = 1.25;
  browser.place(bounds);
  assert.deepEqual(view.bounds, { x: 800, y: 150, width: 450, height: 500 });
  window.zoom = 0.9;
  browser.place({ x: 101, y: 33, width: 359, height: 401 });
  assert.deepEqual(view.bounds, { x: 91, y: 30, width: 323, height: 361 });
});

test("자리의 자르기: 창 안쪽 영역 밖으로 나간 부분은 잘라 내고, 겹치는 곳이 없거나 값이 터무니없으면 숨긴다", () => {
  const { browser, view, window } = setup();
  window.content = { x: 0, y: 0, width: 1000, height: 700 };
  browser.go("localhost:3000");
  browser.place({ x: 900, y: 600, width: 1e9, height: 1e9 });
  assert.deepEqual([view.bounds, view.visible], [{ x: 900, y: 600, width: 100, height: 100 }, true], "오른쪽·아래로 넘친 부분은 창 크기까지만 남는다");
  browser.place({ x: -40, y: -10, width: 300, height: 200 });
  assert.deepEqual(view.bounds, { x: 0, y: 0, width: 260, height: 190 }, "음수 자리는 0으로 자르고 넓이도 그만큼 줄인다");
  window.zoom = 1.25;
  browser.place({ x: 700, y: 0, width: 400, height: 100 });
  assert.deepEqual(view.bounds, { x: 875, y: 0, width: 125, height: 125 }, "배율을 곱한 뒤에 자른다");
  window.zoom = 1;
  for (const outside of [{ x: 1000, y: 0, width: 10, height: 10 }, { x: -50, y: 0, width: 50, height: 10 }, { x: 0, y: 700, width: 10, height: 10 }, { x: -1e9, y: -1e9, width: 5, height: 5 }]) {
    browser.place({ x: 0, y: 0, width: 10, height: 10 });
    browser.place(outside);
    assert.equal(view.visible, false, JSON.stringify(outside));
  }
});

test("열기: 정규화한 주소로 열고, 열 수 없는 주소는 던지며 뷰를 보이게 하지 않고, 연결 실패(거부된 loadURL)는 처리되지 않은 거부가 되지 않는다", async () => {
  const { browser, contents, view } = setup();
  browser.place(bounds);
  assert.throws(() => browser.go("javascript:alert(1)"), /http·https 주소만/);
  assert.throws(() => browser.go("file:///C:/x"), /http·https 주소만/);
  assert.deepEqual([contents.loaded, view.visible], [[], false]);
  browser.go("localhost:3000");
  assert.deepEqual(contents.loaded, ["http://localhost:3000/"]);
  contents.rejectLoad = "ERR_CONNECTION_REFUSED";
  browser.go("127.0.0.1:9");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(contents.loaded.length, 2);
});

test("이동 상태: 시작·이동·제자리 이동·메인 프레임 실패마다 주소·뒤로·앞으로·오류를 알리고, 새 이동은 오류를 지우며, 중단(-3)과 하위 프레임 실패는 무시한다", () => {
  const { updates, contents } = setup();
  contents.url = "http://localhost:3000/";
  contents.history.canBack = true;
  contents.emit("did-navigate");
  assert.deepEqual(updates.at(-1), { url: "http://localhost:3000/", canGoBack: true, canGoForward: false, error: "" });
  contents.history.canForward = true;
  contents.emit("did-navigate-in-page");
  assert.equal(updates.at(-1).canGoForward, true);
  const before = updates.length;
  contents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "http://x/", true);
  contents.emit("did-fail-load", {}, -105, "ERR_NAME_NOT_RESOLVED", "http://x/", false);
  assert.equal(updates.length, before);
  contents.emit("did-fail-load", {}, -102, "ERR_CONNECTION_REFUSED", "http://localhost:3000/", true);
  assert.equal(updates.at(-1).error, "ERR_CONNECTION_REFUSED");
  contents.emit("did-start-loading");
  assert.equal(updates.at(-1).error, "");
});

test("뒤로·앞으로·새로 고침은 웹 내용에 전하고, 모르는 동작은 아무것도 하지 않는다", () => {
  const { browser, contents } = setup();
  browser.nav("back");
  browser.nav("forward");
  browser.nav("forward");
  browser.nav("reload");
  browser.nav("close");
  assert.deepEqual([contents.history.back, contents.history.forward, contents.reloads], [1, 2, 1]);
});

test("닫기: 창에서 떼고 웹 내용을 닫으며, 창이 이미 닫혔으면 창의 자식 목록을 건드리지 않고 웹 내용만 닫는다", () => {
  const first = setup();
  first.browser.destroy();
  assert.deepEqual([first.window.children, first.contents.closed], [[], true]);
  first.browser.destroy();

  const second = setup();
  second.window.destroyed = true;
  second.window.contentView.removeChildView = () => { throw new Error("닫힌 창의 contentView를 건드렸다"); };
  second.browser.destroy();
  assert.equal(second.contents.closed, true);
});
