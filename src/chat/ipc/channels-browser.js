"use strict";

// 내장 브라우저(6-3b, 선택 기능)의 채널: 패널의 주소 칸에서 연 http·https 주소를 채팅 창에 붙은 웹 뷰 하나로 열고, 뒤로·앞으로·새로 고침, 웹 영역의 자리, 닫기를 받는다.
// 여기에는 채널 등록과 닫기 손잡이만 있고, 웹 뷰(browser-view.js)는 켜져 있을 때 처음 쓰는 순간에만 불러온다.
// 주소 정규화와 검사는 browser-view.js가 한다(화면이 보낸 글을 믿지 않는다). 웹 영역의 자리는 정수 네 칸이 아니면 숨기는 것으로 본다.
// 페이지 이동 상태(주소·뒤로·앞으로·오류)는 chat:browser:update로 화면에 보내기만 한다. ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다.

const UPDATE_CHANNEL = "chat:browser:update";
const ACTIONS = ["back", "forward", "reload"];

// 앱에 하나인 웹 뷰. 설정을 끌 때와 창을 닫을 때(chat-ipc.js) 닫고, 다음에 쓸 때 현재 창에 새로 만든다.
let current = null;

function destroyBrowser() {
  current?.destroy();
  current = null;
}

function registerBrowserChannels(ctx) {
  // 스위치는 부를 때마다 읽는다(설정 저장이 바로 반영된다). 켜진 뒤 처음 부를 때 웹 뷰 코드를 불러온다.
  function ensure() {
    if (ctx.options.browserPanelOn?.() !== true) throw new Error("내장 브라우저가 꺼져 있습니다. 설정 > 일반 > 선택 기능에서 켤 수 있습니다.");
    const window = ctx.chatWindow;
    if (!window || window.isDestroyed()) throw new Error("채팅 창이 없습니다.");
    current ||= require("../browser-view").createBrowserView({ electron: ctx.options.electron, window, onUpdate: (state) => ctx.broadcast(UPDATE_CHANNEL, state) });
    return current;
  }

  ctx.ipcMain.handle("chat:browser:go", ctx.wrap(async ({ address }) => ensure().go(address)));

  ctx.ipcMain.handle(
    "chat:browser:nav",
    ctx.wrap(async ({ action }) => {
      if (!ACTIONS.includes(action)) throw new Error("알 수 없는 동작입니다.");
      ensure().nav(action);
    })
  );

  // 숨기는 것(자리가 없음)은 스위치를 보지 않고 웹 뷰를 새로 만들지도 않는다: 끄는 중에도 보이는 뷰를 숨길 수 있어야 한다.
  ctx.ipcMain.handle("chat:browser:place", ctx.wrap(async ({ bounds }) => (bounds ? ensure() : current)?.place(bounds)));

  ctx.ipcMain.handle("chat:browser:close", ctx.wrap(async () => destroyBrowser()));
}

module.exports = { registerBrowserChannels, destroyBrowser };
