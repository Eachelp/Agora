"use strict";

const { EventEmitter } = require("node:events");

// 내장 브라우저(browser-view.js)를 진짜 Electron 없이 돌리는 가짜: WebContentsView, 그 webContents, partition마다 하나인 세션, 채팅 창.
// 부른 것은 각 객체에 남겨 시험이 본다. 주소를 열면(loadURL) 바로 열린 것으로 치고 did-navigate를 내지 않는다(시험이 직접 낸다).
class FakeSession extends EventEmitter {
  constructor() {
    super();
    Object.assign(this, { requestHandler: null, checkHandler: null });
  }
  setPermissionRequestHandler(handler) { this.requestHandler = handler; }
  setPermissionCheckHandler(handler) { this.checkHandler = handler; }
}

class FakeContents extends EventEmitter {
  constructor(session) {
    super();
    Object.assign(this, { session, url: "", loaded: [], reloads: 0, closed: false, openHandler: null, history: { back: 0, forward: 0 }, rejectLoad: null });
    this.navigationHistory = {
      canGoBack: () => this.history.canBack === true,
      canGoForward: () => this.history.canForward === true,
      goBack: () => { this.history.back += 1; },
      goForward: () => { this.history.forward += 1; },
    };
  }
  setWindowOpenHandler(handler) { this.openHandler = handler; }
  getURL() { return this.url; }
  loadURL(url) {
    this.loaded.push(url);
    return this.rejectLoad ? Promise.reject(new Error(this.rejectLoad)) : Promise.resolve();
  }
  reload() { this.reloads += 1; }
  close() { this.closed = true; }
  isDestroyed() { return this.closed; }
}

// WebContentsView 클래스와 만든 뷰 목록(views), 세션 목록(sessions)을 돌려준다. 같은 partition은 같은 세션이다.
function fakeElectron() {
  const sessions = new Map();
  const views = [];
  class WebContentsView {
    constructor(options) {
      if (!sessions.has(options.webPreferences.partition)) sessions.set(options.webPreferences.partition, new FakeSession());
      Object.assign(this, { options, bounds: null, visible: true, webContents: new FakeContents(sessions.get(options.webPreferences.partition)) });
      views.push(this);
    }
    setBounds(bounds) { this.bounds = bounds; }
    setVisible(visible) { this.visible = visible; }
    getVisible() { return this.visible; }
  }
  return { WebContentsView, views, sessions };
}

function fakeWindow() {
  const children = [];
  const window = {
    children,
    destroyed: false,
    zoom: 1,
    content: { x: 0, y: 0, width: 1600, height: 900 },
    getContentBounds() { return this.content; },
    webContents: { getZoomFactor: () => window.zoom },
    isDestroyed() { return this.destroyed; },
    contentView: {
      addChildView: (view) => children.push(view),
      removeChildView: (view) => { const index = children.indexOf(view); if (index >= 0) children.splice(index, 1); },
    },
  };
  return window;
}

module.exports = { fakeElectron, fakeWindow };
