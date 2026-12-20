"use strict";

// 4단계 B의 화면: 사이드바 검색 칸(입력이 멈춘 뒤 찾기, 결과 목록이 프로젝트 트리를 대신함, Ctrl+K·Esc)과 방 머리의 메뉴.
// 실제 src/renderer/chat/search.js·header.js의 선언을 격리된 컨텍스트에서 돌리고 DOM·타이머·IPC만 대체한다(chat-attention-ui.test.js와 같은 방식).
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { FakeNode, makeDocument } = require("./question-fake-dom.cjs");
const { readSource, rendererDeclarations } = require("./source-helpers.cjs");

function loadSearch({ hits = [], collapsed = false } = {}) {
  const input = new FakeNode("input");
  const results = new FakeNode("ul");
  results.hidden = true;
  const log = { focused: 0, selected: 0, blurred: 0, picked: [], searched: [], expanded: [] };
  input.focus = () => { log.focused += 1; };
  input.select = () => { log.selected += 1; };
  input.blur = () => { log.blurred += 1; };
  const timers = [];
  const windowListeners = {};
  const pending = [];
  const context = {
    document: { ...makeDocument(), getElementById: (id) => ({ "chat-search": input, "search-results": results })[id] },
    window: {
      addEventListener: (type, handler) => { windowListeners[type] = handler; },
      chatApi: { sessionsSearch: (query) => { log.searched.push(query); return new Promise((resolve) => pending.push(() => resolve({ ok: true, results: typeof hits === "function" ? hits(query) : hits }))); } },
    },
    projectListEl: new FakeNode("ul"),
    appEl: new FakeNode("div"),
    call: (promise) => promise,
    formatRelativeTime: () => "방금",
    selectSession: (id) => { log.picked.push(id); },
    setSidebarCollapsed: (...args) => { log.expanded.push(args); },
    setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
    clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].fn = null; },
  };
  if (collapsed) context.appEl.classList.add("is-sidebar-collapsed");
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("buildSearchHit", "bindSidebarSearch"), context);
  context.bindSidebarSearch();
  const flush = async () => { while (pending.length) pending.shift()(); await new Promise((resolve) => setImmediate(resolve)); };
  const type = (text) => { input.type_(text); };
  // 입력이 멈춘 뒤에야 찾는다: 마지막 타이머만 돈다.
  const settle = async () => { const last = [...timers].reverse().find((timer) => timer.fn); const fn = last?.fn; if (last) last.fn = null; fn?.(); await flush(); };
  return { ui: context, input, results, log, windowListeners, timers, type, settle, flush };
}

const hit = (id, title, snippet = "", ts = 5) => ({ sessionId: id, title, snippet, ts });

test("두 글자 이상을 입력이 멈춘 뒤에 찾고, 결과가 프로젝트 트리를 대신한다", async () => {
  const s = loadSearch({ hits: [hit("r1", "릴리스 방", "…태그를 만들고 공개…"), hit("r2", "기억 설계")] });
  s.type("공");
  assert.equal(s.timers.some((timer) => timer.fn), false, "한 글자는 찾지 않는다");
  s.type("공개");
  assert.equal(s.log.searched.length, 0, "입력 직후에는 아직 찾지 않는다");
  assert.ok(s.timers.at(-1).ms >= 200, "입력이 멈출 시간을 둔다");
  await s.settle();
  assert.deepEqual(s.log.searched, ["공개"]);
  assert.equal(s.results.hidden, false);
  assert.equal(s.ui.projectListEl.hidden, true);
  const rows = s.results.byClass("search-hit");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].byClass("search-hit-title")[0].textContent, "릴리스 방");
  assert.equal(rows[0].byClass("search-hit-time")[0].textContent, "방금");
  assert.equal(rows[0].byClass("search-hit-text")[0].textContent, "…태그를 만들고 공개…");
  assert.equal(rows[1].byClass("search-hit-text").length, 0, "제목만 맞은 결과에는 글줄이 없다");
});

test("연달아 입력하면 앞 타이머는 취소되고, 늦게 온 앞 질의의 응답은 화면에 쓰지 않는다", async () => {
  const s = loadSearch({ hits: (query) => [hit(query, `방 ${query}`)] });
  s.type("가나");
  const first = s.timers.at(-1);
  s.type("가나다");
  assert.equal(first.fn, null, "앞 타이머를 취소한다");
  s.timers.at(-1).fn(); // 둘째 질의를 보낸다
  s.type("가나다라");
  s.timers.at(-1).fn(); // 셋째 질의
  assert.deepEqual(s.log.searched, ["가나다", "가나다라"]);
  await s.flush();
  assert.deepEqual(s.results.byClass("search-hit-title").map((node) => node.textContent), ["방 가나다라"], "마지막 질의의 결과만 남는다");
});

test("결과가 없으면 그렇게 알리고, 입력을 다시 한 글자로 줄이면 트리로 돌아온다", async () => {
  const s = loadSearch({ hits: [] });
  s.type("없는글");
  await s.settle();
  assert.equal(s.results.hidden, false);
  assert.equal(s.results.byClass("search-empty")[0].textContent, "찾은 대화가 없습니다.");
  s.type("없");
  assert.equal(s.results.hidden, true);
  assert.equal(s.ui.projectListEl.hidden, false);
});

test("결과를 누르면 그 방을 열고 검색을 닫는다", async () => {
  const s = loadSearch({ hits: [hit("r7", "일곱째 방", "글")] });
  s.type("글자");
  await s.settle();
  s.results.byClass("search-hit")[0].click();
  assert.deepEqual(s.log.picked, ["r7"]);
  assert.equal(s.input.value, "");
  assert.equal(s.results.hidden, true);
  assert.equal(s.ui.projectListEl.hidden, false);
});

test("Esc는 칸을 비우고 닫는다. 한글을 조합하는 중의 Esc는 건드리지 않는다", async () => {
  const s = loadSearch({ hits: [hit("r1", "방")] });
  s.type("글자");
  await s.settle();
  s.input.dispatch("keydown", { key: "Escape", isComposing: true });
  assert.equal(s.input.value, "글자");
  const esc = s.input.dispatch("keydown", { key: "Escape", isComposing: false });
  assert.equal(esc.prevented, true);
  assert.equal(s.input.value, "");
  assert.equal(s.results.hidden, true);
  assert.equal(s.ui.projectListEl.hidden, false);
  assert.equal(s.log.blurred, 1);
  s.type("다시");
  s.type("");
  assert.equal(s.timers.at(-1).fn, null, "비운 뒤에 남은 타이머는 찾지 않는다");
});

test("Ctrl·⌘+K는 칸에 포커스하고, 접힌 사이드바는 펼친다. 다른 조합은 건드리지 않는다", () => {
  const closed = loadSearch({ collapsed: true });
  const press = (s, event) => s.windowListeners.keydown({ preventDefault() { event.prevented = true; }, ...event });
  const plain = { key: "k", ctrlKey: true };
  press(closed, plain);
  assert.equal(plain.prevented, true);
  assert.equal(closed.log.focused, 1);
  assert.equal(closed.log.selected, 1);
  assert.deepEqual(closed.log.expanded, [[false, false]], "펼치되 저장된 접힘 상태는 바꾸지 않는다");
  const open = loadSearch();
  press(open, { key: "K", metaKey: true });
  assert.equal(open.log.focused, 1);
  assert.deepEqual(open.log.expanded, []);
  for (const other of [{ key: "k" }, { key: "k", ctrlKey: true, shiftKey: true }, { key: "k", ctrlKey: true, altKey: true }, { key: "n", ctrlKey: true }]) {
    const before = open.log.focused;
    press(open, other);
    assert.equal(open.log.focused, before, JSON.stringify(other));
  }
});

test("방 머리의 ⋯ 메뉴: '프로젝트 기록'은 ⋯ 단추 자리에서 기록 팝오버를 열고, 'Markdown으로 저장'은 지금 방을 내보내고 결과를 알린다", async () => {
  const menus = [];
  const notices = [];
  const button = new FakeNode("button");
  const exported = [];
  const context = {
    document: { ...makeDocument(), getElementById: (id) => (id === "btn-room-menu" ? button : null) },
    activeSessionId: "r1",
    call: (promise) => promise,
    openPopover: (anchor, build) => { const target = new FakeNode("div"); build(target); menus.push({ anchor, target }); },
    buildPopoverMenu: (target, items) => { target.items = items; },
    closePopover: () => { menus.closed = true; },
    openWorkflowPopover: (anchor) => { menus.workflowAnchor = anchor; },
    flashNotice: (...args) => notices.push(args),
    window: { chatApi: { sessionsExport: async (id) => { exported.push(id); return context.reply; } } },
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("bindRoomMenu", "exportActiveRoom"), context);
  context.bindRoomMenu();
  button.click();
  assert.equal(menus[0].anchor, button);
  const [record, item] = menus[0].target.items;
  assert.equal(record.label, "프로젝트 기록");
  record.run();
  assert.equal(menus.workflowAnchor, button, "머리줄에서 옮겨 온 기록 팝오버는 ⋯ 단추를 기준 자리로 삼는다");
  assert.equal(menus.closed, undefined, "메뉴 팝오버는 기록 팝오버가 그 자리에서 대신한다");
  assert.equal(item.label, "Markdown으로 저장");

  context.reply = { ok: true, saved: true, name: "방-2026-12-20.md" };
  await item.run();
  assert.deepEqual(exported, ["r1"]);
  assert.equal(menus.closed, true);
  assert.deepEqual(notices.at(-1), ["저장했습니다: 방-2026-12-20.md", false]);

  context.reply = { ok: true, saved: false };
  await item.run();
  assert.equal(notices.length, 1, "저장 창을 취소하면 알릴 것이 없다");
});

test("chat.html은 검색 칸·결과 목록·방 메뉴 단추와 검색 스크립트를 싣고, chat.js는 한 줄로 이어 준다", () => {
  const html = readSource("src/chat.html");
  assert.match(html, /id="chat-search"/);
  assert.match(html, /id="search-results"/);
  assert.match(html, /id="btn-room-menu"/);
  assert.ok(html.indexOf("renderer/chat/search.js") > html.indexOf("renderer/chat/sidebar.js"));
  assert.ok(html.indexOf("renderer/chat/search.js") < html.indexOf('src="./chat.js"'));
  assert.match(readSource("src/chat.js"), /^bindSidebarSearch\(\); bindRoomMenu\(\);$/m);
});
