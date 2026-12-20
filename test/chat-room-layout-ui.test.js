"use strict";

// 4단계 H4의 사이드바: 방 행의 고정 표시, 보관함 줄, 끌어서 순서 바꾸기, 방 메뉴의 고정·보관.
// 실제 sidebar.js·sidebar-layout.js 선언을 격리된 컨텍스트에서 돌리고 DOM만 대체한다(chat-attention-ui.test.js와 같은 방식).
// 실제 마우스 끌기는 여기서 볼 수 없다(이벤트를 직접 낸다). 끌기 자체는 앱에서 한 번 해 봐야 한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { FakeNode, makeDocument } = require("./question-fake-dom.cjs");
const { rendererDeclarations, readSource } = require("./source-helpers.cjs");

function load({ byProject = {}, stored = {}, renaming = null } = {}) {
  const calls = [];
  const api = (name) => (...args) => { calls.push([name, ...args]); return Promise.resolve({ ok: true }); };
  const list = new FakeNode("ul");
  list.querySelector = () => list.byClass("is-dragging")[0] || null;
  const context = {
    document: makeDocument(),
    projectListEl: list,
    projects: Object.keys(byProject).map((id) => ({ id, name: id })),
    activeProjectId: null,
    activeSessionId: null,
    revealedSessionId: null,
    closedProjects: new Set(),
    sessionsByProject: byProject,
    renamingSessionId: renaming,
    localStorage: { getItem: (key) => stored[key] ?? null, setItem: (key, value) => { stored[key] = value; } },
    window: { chatApi: { sessionsPin: api("pin"), sessionsArchive: api("archive"), sessionsReorder: api("reorder") } },
    call: (promise) => promise,
    formatRelativeTime: () => "방금",
    selectSession() {}, startSessionRename() {}, setProjectOpen() {}, sessionMoreAnchor: () => null, pointRect: () => ({}),
    openSessionMovePopover() {}, deleteSession() {}, closePopover() {}, renderProjects() { calls.push(["render"]); },
    requestAnimationFrame: (fn) => fn(),
    openPopoverAt: (rect, build) => { context.menu = new FakeNode("div"); build(context.menu); },
    buildPopoverMenu: (target, items) => { target.items = items; },
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations(
    "attentionLabel", "rowDotClass", "attentionOf", "blockedKind", "projectActivity", "buildSessionItem", "openSessionMenu", "revealActiveSession", "sessionOwnerProjectId",
    "appendRoomRows", "buildArchiveHead", "roomMoveItems", "archiveOpenKey", "archiveOpenProjects", "setArchiveOpen", "attachSessionDrag", "toggleSessionPinned", "toggleSessionArchived",
  ), context);
  return { ui: context, calls, stored };
}

const room = (id, extra) => ({ id, title: id, updatedAt: 1, status: "idle", ...extra });
const names = (list) => list.children.map((item) => item.byClass("session-name")[0]?.textContent ?? item.byClass("session-archive-head")[0].textContent);

test("방 행: 고정한 방에만 '고정' 표시가 붙고, 보관한 방은 흐린 행이다", () => {
  const { ui } = load();
  assert.equal(ui.buildSessionItem(room("a")).byClass("session-pin").length, 0, "칸을 안 쓴 방은 옛 모양 그대로다");
  const pinned = ui.buildSessionItem(room("a", { pinned: true }));
  assert.equal(pinned.byClass("session-pin")[0].textContent, "고정");
  assert.equal(pinned.byClass("session-meta").length, 0, "'고정' 표시가 시각 자리를 대신해 제목이 짧아지지 않는다");
  assert.equal(ui.buildSessionItem(room("a", { archived: true })).byClass("session-meta").length, 1, "보관한 방은 시각이 그대로다");
  assert.equal(ui.buildSessionItem(room("a")).className.includes("is-archived"), false);
  assert.equal(ui.buildSessionItem(room("a", { archived: true })).className.includes("is-archived"), true);
});

test("프로젝트의 방 목록: 보관한 방은 목록에서 빠지고, 있을 때만 '보관함 N' 줄이 끝에 붙어 펼치면 그 밑에 보인다", () => {
  const entries = [room("p", { pinned: true }), room("n1"), room("k1", { archived: true }), room("k2", { archived: true })];
  const closed = load();
  const list = new FakeNode("ul");
  closed.ui.appendRoomRows(list, "proj", entries);
  assert.deepEqual(names(list), ["p", "n1", "보관함 2"]);
  assert.equal(list.byClass("session-archive-head")[0].attributes["aria-expanded"], "false");

  const opened = load({ stored: { "agora.chat.archiveOpen": JSON.stringify(["proj"]) } });
  const openList = new FakeNode("ul");
  opened.ui.appendRoomRows(openList, "proj", entries);
  assert.deepEqual(names(openList), ["p", "n1", "보관함 2", "k1", "k2"]);
  assert.equal(openList.byClass("session-archive-head")[0].attributes["aria-expanded"], "true");

  const none = new FakeNode("ul");
  closed.ui.appendRoomRows(none, "proj", entries.slice(0, 2));
  assert.equal(none.byClass("session-archive").length, 0, "보관한 방이 없으면 줄도 없다");
  assert.deepEqual(names(none), ["p", "n1"]);
});

test("보관함 줄: 누르면 펼침이 프로젝트별로 저장되고 사이드바를 다시 그린다", () => {
  const { ui, calls, stored } = load();
  const list = new FakeNode("ul");
  ui.appendRoomRows(list, "proj", [room("k", { archived: true })]);
  list.byClass("session-archive-head")[0].click();
  assert.deepEqual(JSON.parse(stored["agora.chat.archiveOpen"]), ["proj"]);
  assert.deepEqual(calls.at(-1), ["render"]);
  const again = new FakeNode("ul");
  ui.appendRoomRows(again, "proj", [room("k", { archived: true })]);
  again.byClass("session-archive-head")[0].click();
  assert.deepEqual(JSON.parse(stored["agora.chat.archiveOpen"]), []);
  const broken = load({ stored: { "agora.chat.archiveOpen": "{깨짐" } });
  assert.equal(broken.ui.archiveOpenProjects().size, 0, "저장값이 깨졌어도 닫힌 것으로 본다");
});

test("접힌 프로젝트의 활동 점은 보관한 방의 끝남·실패·실행 중은 세지 않고, 승인·질문 대기는 센다", () => {
  const { ui } = load();
  const activity = (entries) => vm.runInContext(`projectActivity(${JSON.stringify(entries)})`, ui);
  assert.equal(activity([{ archived: true, attention: "failed" }, { archived: true, attention: "done" }, { archived: true, status: "running" }]), null);
  assert.equal(activity([{ archived: true, attention: "failed" }, { attention: "done" }]), "done");
  assert.equal(activity([{ archived: true, attention: "approval", status: "running" }]), "approval", "보관한 방이 승인을 기다리면 일이 막힌 것이다");
  assert.equal(activity([{ archived: true, waitingQuestion: true }, { attention: "failed" }]), "question");
});

test("보관함 줄: 안의 방이 승인·질문을 기다리면 닫혀 있을 때 호박색 점이 붙고, 열려 있거나 기다리는 방이 없으면 붙지 않는다", () => {
  const headOf = (stored, entries) => {
    const list = new FakeNode("ul");
    load({ stored }).ui.appendRoomRows(list, "proj", entries);
    return list.byClass("session-archive-head")[0];
  };
  const closed = headOf({}, [room("k1", { archived: true, attention: "done" }), room("k2", { archived: true, attention: "approval", status: "running" })]);
  const dot = closed.byClass("session-status")[0];
  assert.equal(dot.className.includes("is-waiting"), true);
  assert.equal(dot.title, "보관함: 승인 대기");
  assert.equal(closed.attributes["aria-label"], "보관함 2, 승인 대기");
  assert.equal(headOf({}, [room("k", { archived: true, waitingQuestion: true })]).byClass("session-status")[0].title, "보관함: 질문 대기");
  assert.equal(headOf({}, [room("k", { archived: true, attention: "failed" }), room("r", { archived: true, status: "running" })]).byClass("session-status").length, 0, "끝남·실패·실행 중은 알리지 않는다");
  const opened = headOf({ "agora.chat.archiveOpen": JSON.stringify(["proj"]) }, [room("k", { archived: true, attention: "approval" })]);
  assert.equal(opened.byClass("session-status").length, 0, "열려 있으면 방 행이 자기 점을 보인다");
  assert.equal(opened.attributes["aria-label"], undefined);
});

test("방 메뉴: 일반 방은 고정·보관, 고정한 방은 고정 해제, 보관한 방은 고정 없이 보관 해제만 보인다", () => {
  const { ui, calls } = load({ byProject: { proj: [room("a"), room("b", { pinned: true }), room("c", { archived: true })] } });
  const labels = (entry) => { ui.openSessionMenu({}, entry); return Array.from(ui.menu.items, (item) => item.label); };
  assert.deepEqual(labels(room("a")), ["이름 바꾸기", "맨 위에 고정", "다른 프로젝트로 이동", "보관", "휴지통으로 이동"]);
  assert.deepEqual(labels(room("b", { pinned: true })), ["이름 바꾸기", "고정 해제", "다른 프로젝트로 이동", "보관", "휴지통으로 이동"]);
  assert.deepEqual(labels(room("c", { archived: true })), ["이름 바꾸기", "다른 프로젝트로 이동", "보관 해제", "휴지통으로 이동"]);
  ui.openSessionMenu({}, room("a")); ui.menu.items[1].run();
  ui.openSessionMenu({}, room("b", { pinned: true })); ui.menu.items[1].run();
  assert.deepEqual(calls.filter((call) => call[0] === "pin"), [["pin", "a", true], ["pin", "b", false]]);
  ui.openSessionMenu({}, room("a")); ui.menu.items[3].run();
  assert.deepEqual(calls.filter((call) => call[0] === "archive"), [["archive", "a", true]]);
  assert.deepEqual(JSON.parse(ui.localStorage.getItem("agora.chat.archiveOpen")), ["proj"], "보관한 방이 간 곳이 보이게 보관함을 펼쳐 둔다");
  ui.openSessionMenu({}, room("c", { archived: true })); ui.menu.items[2].run();
  assert.deepEqual(calls.filter((call) => call[0] === "archive").at(-1), ["archive", "c", false]);
});

test("방 메뉴: 키보드로 순서를 바꿀 수 있게, 같은 목록(같은 프로젝트·같은 고정 여부)에 이웃이 있는 쪽의 '위로·아래로 옮기기'가 보인다", () => {
  const rooms = [room("p", { pinned: true }), room("x"), room("y"), room("z"), room("k", { archived: true })];
  const { ui, calls } = load({ byProject: { proj: rooms, other: [room("o")] } });
  const items = (entry) => { ui.openSessionMenu({}, entry); return Array.from(ui.menu.items); };
  const moves = (entry) => items(entry).map((item) => item.label).filter((label) => label.endsWith("옮기기"));
  assert.deepEqual(moves(rooms[1]), ["아래로 옮기기"], "맨 위 방은 올릴 곳이 없다");
  assert.deepEqual(moves(rooms[2]), ["위로 옮기기", "아래로 옮기기"]);
  assert.deepEqual(moves(rooms[3]), ["위로 옮기기"], "맨 아래 방은 내릴 곳이 없다");
  assert.deepEqual(moves(rooms[0]), [], "고정한 방은 일반 방 쪽으로 옮기지 않는다");
  assert.deepEqual(moves(rooms[4]), [], "보관한 방은 순서가 없다");
  assert.deepEqual(moves(room("o")), [], "다른 프로젝트의 방과는 이웃이 아니다");
  const pick = (entry, label) => items(entry).find((item) => item.label === label).run();
  pick(rooms[2], "위로 옮기기");
  pick(rooms[2], "아래로 옮기기");
  assert.deepEqual(calls.filter((call) => call[0] === "reorder"), [["reorder", "y", "x", true], ["reorder", "y", "z", false]]);
});

test("보관한 방이 지금 방이면 그 프로젝트의 보관함을 펼쳐 방 행이 보이게 한다", () => {
  const { ui, stored } = load({ byProject: { proj: [room("a"), room("k", { archived: true })] } });
  vm.runInContext('activeSessionId = "a"', ui);
  ui.revealActiveSession();
  assert.equal(stored["agora.chat.archiveOpen"], undefined, "보관하지 않은 방이면 건드리지 않는다");
  vm.runInContext('activeSessionId = "k"', ui);
  ui.revealActiveSession();
  assert.deepEqual(JSON.parse(stored["agora.chat.archiveOpen"]), ["proj"]);
});

// ---- 끌어서 순서 바꾸기 ----

function dragSetup(options) {
  const { ui, calls } = load(options);
  const list = ui.projectListEl;
  const rows = new FakeNode("ul");
  list.append(rows);
  ui.appendRoomRows(rows, "proj", [room("pin", { pinned: true }), room("x"), room("y"), room("k", { archived: true })]);
  const row = (id) => rows.children.find((item) => item.dataset.sessionId === id);
  for (const item of rows.children) item.getBoundingClientRect = () => ({ top: 100, height: 20 });
  const transfer = () => ({ data: {}, setData(type, value) { this.data[type] = value; } });
  const start = (id) => row(id).dispatch("dragstart", { dataTransfer: transfer() });
  return { ui, calls, rows, row, start };
}

test("끌기: 보관하지 않은 방 행만 끌 수 있고, 끌기 시작은 그 행에 표지를 단다", () => {
  const { row, start } = dragSetup({ stored: { "agora.chat.archiveOpen": JSON.stringify(["proj"]) } });
  assert.equal(row("x").draggable, true);
  assert.equal(row("k").draggable, undefined, "보관한 방은 끌지 않는다");
  const started = start("x");
  assert.equal(row("x").className.includes("is-dragging"), true);
  assert.deepEqual(started.dataTransfer.data, { "application/x-agora-room": "x" }, "text/plain으로 싣지 않는다: 위의 검색 칸·입력창이 글로 받아 간다");
  assert.equal(started.dataTransfer.effectAllowed, "move");
});

test("끌기: 같은 목록(같은 프로젝트·같은 고정 여부) 행에서만 놓을 수 있고, 위 절반이면 앞·아래 절반이면 뒤 표시가 선다", () => {
  const { row, start } = dragSetup();
  start("x");
  const over = (id, clientY) => row(id).dispatch("dragover", { clientY });
  assert.equal(over("y", 105).prevented, true);
  assert.equal(row("y").className.includes("is-drop-before"), true);
  assert.equal(over("y", 115).prevented, true);
  assert.deepEqual([row("y").className.includes("is-drop-before"), row("y").className.includes("is-drop-after")], [false, true]);
  assert.equal(over("pin", 105).prevented, undefined, "고정한 방 쪽은 받지 않는다");
  assert.equal(row("pin").className.includes("is-drop"), false);
  assert.equal(over("x", 105).prevented, undefined, "자기 자신 위는 받지 않는다");
  row("y").dispatch("dragleave");
  assert.equal(row("y").className.includes("is-drop"), false);
});

test("끌기: 놓으면 (끈 방, 놓은 방, 앞인지)를 보내고, 아무것도 안 끌고 있으면 보내지 않는다", () => {
  const { calls, row, start } = dragSetup();
  row("y").dispatch("dragover", { clientY: 105 });
  row("y").dispatch("drop", { clientY: 105 });
  assert.deepEqual(calls.filter((call) => call[0] === "reorder"), [], "끌지 않은 채 놓인 것(바깥에서 온 끌기)은 무시한다");
  start("x");
  row("y").dispatch("dragover", { clientY: 115 });
  const dropped = row("y").dispatch("drop", { clientY: 115 });
  assert.equal(dropped.prevented, true);
  assert.deepEqual(calls.filter((call) => call[0] === "reorder"), [["reorder", "x", "y", false]]);
  assert.equal(row("y").className.includes("is-drop"), false, "놓으면 표시가 걷힌다");
  row("x").dispatch("dragend");
  assert.equal(row("x").className.includes("is-dragging"), false);
});

test("끌기: 이름을 고치는 중이면 끌기를 막아 입력 칸의 글자 선택이 끌기가 되지 않게 한다", () => {
  const { row, start } = dragSetup({ renaming: "x" });
  const started = start("x");
  assert.equal(started.prevented, true);
  assert.equal(row("x").className.includes("is-dragging"), false);
});

test("연결: chat.html이 sidebar.js 다음에 새 화면 파일을 싣는다", () => {
  const html = readSource("src/chat.html");
  assert.ok(html.indexOf("./renderer/chat/sidebar.js") < html.indexOf("./renderer/chat/sidebar-layout.js"));
});
