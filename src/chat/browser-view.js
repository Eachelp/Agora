"use strict";

// 내장 브라우저(6-3b, 선택 기능)의 웹 뷰 하나: 채팅 창에 붙는 WebContentsView와 그 격리, 주소 정규화.
// 격리: 메모리에만 있는 전용 partition(로그인·쿠키는 앱을 끄면 사라진다), sandbox, contextIsolation, nodeIntegration 끔, preload 없음.
// 권한 요청·확인은 모두 거부, 다운로드는 취소, 새 창은 거부, 이동과 리다이렉트는 http·https만 받는다.
// 꺼져 있으면 아무도 이 파일을 불러오지 않는다(channels-browser.js가 켜졌을 때 처음 쓰는 순간에만 require한다).
// 채팅 창 자체의 보안 설정(chat-window.js)은 건드리지 않는다.

const { LOCAL_HOSTS } = require("../optional-features");

const PARTITION = "agora-browser-panel"; // "persist:"로 시작하지 않아 디스크에 남지 않는다.
// 세션의 거부 처리기는 세션마다 한 번만 건다(뷰를 다시 만들어도 같은 partition은 같은 세션이다).
const secured = new WeakSet();

function isWebUrl(value) {
  try {
    return /^https?:$/.test(new URL(value).protocol);
  } catch {
    return false;
  }
}

// 주소 칸의 글을 열 주소로 바꾼다. "://"가 없으면 호스트가 localhost·127.0.0.1·[::1]일 때 http://, 아니면 https://를 붙인다.
// 결과가 http·https가 아니면(file:·javascript:·data: 등) null이다.
function normalizeAddress(input) {
  const text = typeof input === "string" ? input.trim() : "";
  if (!text) return null;
  let candidate = text;
  if (!text.includes("://")) {
    let host = "";
    try {
      host = new URL(`http://${text}`).hostname;
    } catch {
      // 호스트로 읽히지 않으면(javascript:alert(1) 등) https로 붙이고, 아래 검사가 거른다.
    }
    candidate = `${LOCAL_HOSTS.has(host) ? "http" : "https"}://${text}`;
  }
  return isWebUrl(candidate) ? new URL(candidate).href : null;
}

const isBounds = (rect) => Boolean(rect) && ["x", "y", "width", "height"].every((key) => Number.isInteger(rect[key])) && rect.width > 0 && rect.height > 0;

// 채팅 창에 웹 뷰를 붙이고 돌려주는 조종기. onUpdate({ url, canGoBack, canGoForward, error })는 주소나 기록이 바뀔 때 부른다.
function createBrowserView({ electron: { WebContentsView }, window, onUpdate }) {
  const view = new WebContentsView({ webPreferences: { partition: PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false } });
  const contents = view.webContents;
  const { session } = contents;
  if (!secured.has(session)) {
    secured.add(session);
    session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
    session.setPermissionCheckHandler(() => false);
    session.on("will-download", (event) => event.preventDefault());
  }
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  const guard = (event) => {
    if (!isWebUrl(event.url)) event.preventDefault();
  };
  contents.on("will-navigate", guard);
  contents.on("will-redirect", guard);

  let error = "";
  let started = false; // 첫 주소를 열기 전에는 빈 뷰가 화면을 덮지 않게 숨겨 둔다.
  let wanted = null; // 화면이 알려 준 웹 영역의 자리. 없으면 숨긴다.
  const state = () => ({ url: contents.getURL(), canGoBack: contents.navigationHistory.canGoBack(), canGoForward: contents.navigationHistory.canGoForward(), error });
  const emit = () => onUpdate(state());
  contents.on("did-start-loading", () => {
    error = "";
    emit();
  });
  contents.on("did-navigate", emit);
  contents.on("did-navigate-in-page", emit);
  contents.on("did-fail-load", (_event, code, description, _url, isMainFrame) => {
    // -3(ABORTED)은 새 이동이 앞의 이동을 대신한 것이라 실패로 보이지 않는다.
    if (!isMainFrame || code === -3) return;
    error = description;
    emit();
  });

  function apply() {
    view.setVisible(Boolean(wanted && started));
    if (wanted) view.setBounds(wanted);
  }
  view.setVisible(false);
  window.contentView.addChildView(view);

  return {
    go(address) {
      const url = normalizeAddress(address);
      if (!url) throw new Error("http·https 주소만 열 수 있습니다. 예: localhost:3000");
      started = true;
      apply();
      // 연결 실패 같은 오류는 did-fail-load가 화면에 알린다.
      contents.loadURL(url).catch(() => {});
    },
    nav(action) {
      if (action === "back") contents.navigationHistory.goBack();
      else if (action === "forward") contents.navigationHistory.goForward();
      else if (action === "reload") contents.reload();
    },
    place(rect) {
      // 화면이 보낸 자리는 CSS 픽셀이고 뷰의 자리는 창의 DIP다. 채팅 창을 확대·축소했으면(기본 메뉴의 Ctrl+±) 그 배율만큼 다르다.
      // 렌더러 값은 믿지 않는다: 창 안쪽 영역과 겹치는 부분만 남기고, 겹치는 곳이 없으면 숨긴다.
      wanted = null;
      if (isBounds(rect)) {
        const zoom = window.webContents.getZoomFactor();
        const [x, y, width, height] = ["x", "y", "width", "height"].map((key) => Math.round(rect[key] * zoom));
        const content = window.getContentBounds();
        const [left, top, right, bottom] = [Math.max(0, x), Math.max(0, y), Math.min(content.width, x + width), Math.min(content.height, y + height)];
        if (right > left && bottom > top) wanted = { x: left, y: top, width: right - left, height: bottom - top };
      }
      apply();
    },
    destroy() {
      // 창이 닫힌 뒤에는 창이 가진 자식 목록을 건드리지 않는다. 웹 내용은 창이 닫혀도 저절로 끝나지 않아 직접 닫는다.
      if (!window.isDestroyed()) window.contentView.removeChildView(view);
      if (!contents.isDestroyed()) contents.close();
    },
  };
}

module.exports = { createBrowserView, normalizeAddress };
