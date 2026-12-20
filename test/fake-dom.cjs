"use strict";

const vm = require("node:vm");
const { readSource } = require("./source-helpers.cjs");

// 패널 화면 파일(side-panel.js, git-panel.js, command-panel.js, browser-panel.js)을 vm에서 돌릴 때 쓰는 가짜 DOM. 파일이 쓰는 만큼만 흉내 낸다.
class FakeElement {
  constructor(tag, id = "") {
    Object.assign(this, { tag, id, className: "", textContent: "", title: "", hidden: false, tabIndex: -1, parent: null, children: [], listeners: {}, attrs: {}, dataset: {}, styles: {}, focused: 0, type: "" });
    this.style = { setProperty: (name, value) => { this.styles[name] = value; } };
    const classes = () => this.className.split(/\s+/).filter(Boolean);
    this.classList = {
      contains: (name) => classes().includes(name),
      toggle: (name, force) => { this.className = [...classes().filter((c) => c !== name), ...(force ? [name] : [])].join(" "); },
    };
  }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { for (const child of this.children) child.parent = null; this.children = []; this.append(...nodes); }
  before(node) { node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this), 0, node); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); this.parent = null; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  async fire(type, event = {}) { for (const handler of this.listeners[type] || []) await handler({ key: "", preventDefault() {}, ...event }); }
  focus() { this.focused += 1; }
  walk() { return [this, ...this.children.flatMap((child) => child.walk())]; }
  all(className) { return this.walk().filter((node) => node.classList.contains(className)); }
  querySelector(selector) { return this.all(selector.slice(1))[0] || null; }
  getBoundingClientRect() { return this.rect || { right: 1000, left: 0 }; }
}

// 패널 틀(side-panel.js)을 올린 가짜 화면. chatApi는 기능 파일이 부르는 것만 담아 넘기고, load(파일)로 기능 파일을 더 싣는다.
function loadSidePanel({ shellWidth = 1000, sidebarWidth = 220, savedWidth, legacyWidth, chatApi = {} } = {}) {
  const roomMenu = new FakeElement("button", "btn-room-menu");
  const actions = new FakeElement("div");
  actions.append(roomMenu);
  const shell = new FakeElement("div", "workspace-shell");
  shell.clientWidth = shellWidth;
  const sidebar = new FakeElement("aside", "sidebar");
  sidebar.offsetWidth = sidebarWidth;
  shell.append(sidebar);
  const byId = { "btn-room-menu": roomMenu, "workspace-shell": shell, sidebar };
  // 웹 뷰를 숨기게 하는 겹치는 화면(chat.html의 팝오버·환경 진단·도구 권한 요청·확인 창)은 처음에 닫혀 있다.
  const overlays = Object.fromEntries(["popover", "doctor-backdrop", "approval-backdrop", "confirm-backdrop"].map((id) => [id, Object.assign(new FakeElement("div", id), { hidden: true, watchers: [] })]));
  Object.assign(byId, overlays);
  const observers = [];
  const windowListeners = [];
  const store = { ...(savedWidth && { "agora.chat.sidePanelWidth": String(savedWidth) }), ...(legacyWidth && { "agora.chat.gitPanelWidth": String(legacyWidth) }) };
  const context = {
    document: { getElementById: (id) => byId[id] || null, createElement: (tag) => new FakeElement(tag) },
    localStorage: { getItem: (key) => store[key] ?? null, setItem: (key, value) => { store[key] = String(value); } },
    ResizeObserver: class { constructor(callback) { this.callback = callback; this.watching = []; observers.push(this); } observe(node) { this.watching.push(node); } disconnect() { this.disconnected = true; } },
    MutationObserver: class { constructor(callback) { this.callback = callback; } observe(node) { node.watchers.push(this); } disconnect() { for (const node of Object.values(overlays)) node.watchers = node.watchers.filter((watcher) => watcher !== this); } },
    window: { chatApi, addEventListener: (type, handler) => windowListeners.push([type, handler]), removeEventListener: (type, handler) => windowListeners.splice(windowListeners.findIndex((entry) => entry[0] === type && entry[1] === handler), 1) },
  };
  vm.createContext(context);
  vm.runInContext("let activeSessionId = 'r1';", context);
  const load = (file) => vm.runInContext(readSource(file), context);
  load("src/renderer/side-panel.js");
  return {
    context, load, shell, roomMenu, actions, observers, store, side: context.window.sidePanel,
    panel: () => shell.children.find((child) => child.id === "side-panel"),
    button: () => actions.children.find((child) => child.id === "btn-side-panel"),
    setSession: (id) => vm.runInContext(`activeSessionId = ${JSON.stringify(id)}`, context),
    // 겹치는 화면을 열고 닫는다(hidden이 바뀌면 지켜보던 쪽이 불린다). 창 크기 변화는 resizeWindow가 흉내 낸다.
    setOverlay: (id, open) => { overlays[id].hidden = !open; for (const watcher of overlays[id].watchers) watcher.callback(); },
    resizeWindow: () => { for (const [type, handler] of [...windowListeners]) if (type === "resize") handler(); },
    windowListeners,
  };
}

module.exports = { FakeElement, loadSidePanel };
