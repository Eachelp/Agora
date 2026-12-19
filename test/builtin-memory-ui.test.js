"use strict";

// 내장 기억 화면(설계 11): 프로젝트 기록의 "기억" 탭, 메시지의 [기억하기], 기억 탭 채널(chat:memories:*), 새 CSS.
// 화면은 chat.js 묶음의 실제 함수를 격리된 컨텍스트에서 돌리고 DOM·IPC만 대체한다. 채널은 실제 처리기를 가짜 ctx에 달고
// 실제 store(임시 폴더)로 돌린다. AnchorMind 화면은 anchormind-ui.test.js가 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { UiNode, makeUiDocument } = require("./regress-ui-dom.cjs");
const { rendererSection: section, rendererDeclarations, parseScript } = require("./source-helpers.cjs");
const { registerWorkflowChannels } = require("../src/chat/ipc/channels-workflow");
const { createMemoryStore, scopeOf } = require("../src/agora/memory/store");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const plain = (value) => JSON.parse(JSON.stringify(value));
const button = (root, label) => root.find((node) => node.tagName === "BUTTON" && node.textContent === label);
const labels = (root) => root.findAll((node) => node.tagName === "BUTTON").map((node) => node.textContent);
const cls = (root, name) => root.byClass(name);
const press = (node) => node.dispatch("click", { stopPropagation() {} });
const DAY = 86_400_000;

// memory.js의 최상위 선언을 모두 싣는다(도우미가 늘어도 시험이 따라온다).
const MEMORY_NAMES = parseScript(read("src/renderer/chat/memory.js")).body.flatMap((statement) => (statement.type === "FunctionDeclaration"
  ? [statement.id.name]
  : statement.declarations.map((declaration) => declaration.id.name)));

function load(globals) {
  const popover = new UiNode("div");
  popover.rootMark = true;
  const notices = [];
  const context = {
    document: makeUiDocument(),
    popover,
    notices,
    flashNotice: (text, isError = true) => notices.push({ text, isError }),
    openPopover(_anchor, build) { popover.textContent = ""; popover.className = ""; build(popover); popover.hidden = false; },
    closePopover() { popover.textContent = ""; popover.hidden = true; },
    makeField(_label, control) { const field = new UiNode("label"); field.append(control); return field; },
    requestAnimationFrame: (fn) => fn(),
    ...globals,
  };
  vm.createContext(context);
  vm.runInContext([
    rendererDeclarations("call", "liftPopoverIntoView", "ANCHORMIND_TYPE_LABELS", "ANCHORMIND_MAX_CHARS", "anchorMindFields", "workflowTextarea", ...MEMORY_NAMES),
    section("function stripMarkdown(", "// 클릭하면 클립보드에 넣고"),
  ].join("\n"), context);
  return context;
}

// 서버가 돌려주는 목록 줄 모양(설계 11.2).
const row = (id, type, trust, text, extra = {}) => ({
  id, type, trust, text, status: "active", pinned: false, createdAt: Date.parse("2026-12-10T09:00:00+09:00"), updatedAt: 1, supersedes: null,
  source: { sessionId: null, messageId: null, author: "user" }, dormant: false, uses: 0, history: [], ...extra,
});
const ROWS = [
  row("a1", "preference", "user", "답변은 존댓말로 쓴다", { pinned: true, uses: 3 }),
  row("a2", "decision", "grounded", "배포는 금요일 오후에만 한다", {
    source: { sessionId: "room-1", messageId: "m1", author: "claude", quote: "배포는 금요일 오후에만 하자" },
    history: [{ text: "배포는 목요일에 한다", trust: "agent", createdAt: Date.parse("2026-12-01T09:00:00+09:00") }],
  }),
  row("a3", "fact", "agent", "회의록은 매주 공유 폴더에 올라온다", { source: { sessionId: null, messageId: null, author: "recorder" } }),
  row("a4", "summary", "agent", "토론에서 정한 것: 롤백은 바로 한다.", { dormant: true, source: { sessionId: null, messageId: null, author: "import" } }),
];

// 기억 탭을 연다. api는 채널 호출을 calls에 쌓고, 목록은 reply로 바꿀 수 있다.
function openTab(project, { reply = {}, confirmAnswer = true, box = { top: 100, bottom: 500 } } = {}) {
  const calls = [];
  const asked = [];
  const answer = { list: { ok: true, mode: "builtin", readOnly: false, records: ROWS, deletedCount: 2, pinnedCount: 1, ...reply }, confirm: confirmAnswer };
  const ui = load({
    sessionsByProject: { p: [{ id: "room-1", title: "배포 회의" }] },
    confirmInApp: async (message) => { asked.push(message); return answer.confirm; },
    window: { innerHeight: 760, chatApi: {
      memoriesList: async (...args) => { calls.push(["list", ...args]); return answer.list; },
      memoriesUpdate: async (...args) => { calls.push(["update", ...args]); return { ok: true }; },
      memoriesDelete: async (...args) => { calls.push(["delete", ...args]); return { ok: true }; },
      memoriesPurge: async (...args) => { calls.push(["purge", ...args]); return { ok: true, purged: 2 }; },
    } },
  });
  const panel = new UiNode("div");
  panel.rootMark = true;
  ui.popover.getBoundingClientRect = () => box;
  ui.loadMemoryPanel(panel, project);
  const cards = () => cls(panel, "workflow-card");
  const text = (name) => cls(panel, name).map((node) => node.textContent);
  return { ui, panel, calls, asked, answer, cards, text, search: () => panel.find((node) => node.tagName === "INPUT") };
}
const P = { id: "p", name: "P" };

test("탭 전환·검색·고치기·고정·지우기·완전히 지우기가 맞는 채널을 부른다", async () => {
  const tab = openTab(P);
  await settle();
  assert.deepEqual(plain(tab.calls), [["list", "p", "project", ""]]);
  assert.equal(tab.text("popover-status")[0], "내장 기억 · 대화에 실림");
  assert.equal(tab.text("popover-hint")[0], "고정한 기억만 질문과 상관없이 늘 실립니다 · 고정 1건 / 한 번에 6건·1,500자까지");
  // 깨어 있는 카드 셋, 잠든 것은 접힌 칸에 따로. 유형 · 등급 · 고정 표시 · 글 · 날짜 · 쓰임.
  const awake = tab.cards().filter((card) => card.parent.className === "memory-list");
  assert.equal(awake.length, 3);
  assert.deepEqual(awake.map((card) => cls(card, "workflow-card-title")[0].textContent), ["선호 사용자고정", "결정 사용자 발언", "사실 AI 추정"]);
  assert.deepEqual(awake.map((card) => cls(card, "workflow-card-text")[0].textContent), ROWS.slice(0, 3).map((item) => item.text));
  assert.equal(cls(awake[0], "workflow-card-meta")[0].textContent, `${new Date(ROWS[0].createdAt).toLocaleDateString()} · 쓰임 3회`);
  assert.deepEqual(labels(awake[0]), ["고치기", "풀기", "지우기", "자세히"]);
  assert.deepEqual(labels(awake[1]), ["고치기", "고정", "지우기", "자세히"]);
  const dormant = tab.panel.find((node) => node.tagName === "DETAILS");
  assert.equal(dormant.find((node) => node.tagName === "SUMMARY").textContent, "잠든 기억 1건");
  assert.equal(cls(dormant, "workflow-card-title")[0].textContent, "요약 AI 추정");
  assert.equal(button(tab.panel, "지운 기억 완전히 지우기(2건)").hidden, false);

  // 범위 전환: 개인 범위는 한도가 다르다. 검색어는 서버로 보낸다.
  press(button(tab.panel, "내 기억"));
  await settle();
  assert.deepEqual(plain(tab.calls.at(-1)), ["list", "p", "user", ""]);
  assert.equal(tab.text("popover-hint")[0], "고정한 기억만 질문과 상관없이 늘 실립니다 · 고정 1건 / 한 번에 4건·900자까지");
  tab.search().type_("배포");
  await settle();
  assert.deepEqual(plain(tab.calls.at(-1)), ["list", "p", "user", "배포"]);
  press(button(tab.panel, "이 프로젝트"));
  await settle();
  assert.deepEqual(plain(tab.calls.at(-1)), ["list", "p", "project", "배포"], "검색어는 범위를 바꿔도 남는다");

  // 고정·풀기·지우기는 그 기억 하나만 바꾸고 목록을 다시 읽는다.
  const before = tab.calls.length;
  press(button(tab.cards()[0], "풀기"));
  await settle();
  press(button(tab.cards()[1], "고정"));
  await settle();
  press(button(tab.cards()[2], "지우기"));
  await settle();
  assert.deepEqual(plain(tab.calls.slice(before)), [
    ["update", "p", "project", "a1", { pinned: false }], ["list", "p", "project", "배포"],
    ["update", "p", "project", "a2", { pinned: true }], ["list", "p", "project", "배포"],
    ["delete", "p", "project", "a3"], ["list", "p", "project", "배포"],
  ]);

  // 고치기: 카드 안에서 유형·글을 바꿔 한 번만 보낸다. 안 바꾸면 보내지 않고, 취소하면 원래 카드로 돌아간다.
  const edit = () => tab.cards()[1];
  const VIEW = ["고치기", "고정", "지우기", "자세히"];
  press(button(edit(), "고치기"));
  const select = edit().find((node) => node.tagName === "SELECT");
  const area = edit().find((node) => node.tagName === "TEXTAREA");
  assert.equal(select.value, "decision");
  assert.equal(area.value, "배포는 금요일 오후에만 한다");
  assert.equal(area.maxLength, 300);
  assert.deepEqual(labels(edit()), ["저장", "취소"]);
  press(button(edit(), "저장"));
  await settle();
  assert.equal(tab.calls.filter((call) => call[0] === "update").length, 2, "바뀐 것이 없으면 보내지 않는다");
  assert.deepEqual(labels(edit()), VIEW, "바뀐 것이 없으면 원래 카드로 돌아간다");
  press(button(edit(), "고치기"));
  press(button(edit(), "취소"));
  assert.deepEqual(labels(edit()), VIEW);
  press(button(edit(), "고치기"));
  edit().find((node) => node.tagName === "SELECT").value = "procedure";
  edit().find((node) => node.tagName === "TEXTAREA").type_("배포는 목요일 오후에만 한다");
  const save = button(edit(), "저장");
  save.click();
  save.click();
  await settle();
  assert.deepEqual(plain(tab.calls.filter((call) => call[0] === "update").at(-1)), ["update", "p", "project", "a2", { type: "procedure", text: "배포는 목요일 오후에만 한다" }]);
  assert.equal(tab.calls.filter((call) => call[0] === "update").length, 3, "보내는 동안은 눌러도 한 번만 간다");

  // 요약은 유형을 바꾸지 못한다: 유형 칸 없이 글만 보낸다.
  const summary = cls(dormant, "workflow-card")[0];
  press(button(summary, "고치기"));
  assert.equal(summary.find((node) => node.tagName === "SELECT"), null);
  summary.find((node) => node.tagName === "TEXTAREA").type_("롤백은 바로 한다");
  press(button(summary, "저장"));
  await settle();
  assert.deepEqual(plain(tab.calls.filter((call) => call[0] === "update").at(-1)), ["update", "p", "project", "a4", { text: "롤백은 바로 한다" }]);

  // 완전히 지우기: 앱 안 확인을 거친 뒤에만 부른다.
  tab.answer.confirm = false;
  press(button(tab.panel, "지운 기억 완전히 지우기(2건)"));
  await settle();
  assert.equal(tab.calls.some((call) => call[0] === "purge"), false);
  assert.match(tab.asked[0], /지운 기억 2건을 파일에서 완전히 지울까요\?\n되돌릴 수 없습니다\./);
  tab.answer.confirm = true;
  press(button(tab.panel, "지운 기억 완전히 지우기(2건)"));
  await settle();
  assert.deepEqual(plain(tab.calls.filter((call) => call[0] === "purge")), [["purge", "p", "project"]]);
  assert.deepEqual(plain(tab.calls.at(-1)), ["list", "p", "project", "배포"]);
});

test("기억 탭: 자세히는 출처·근거·대화 이름·이전 판을 한 번에 펼치고, 읽기 전용·끔·미분류·실패·빈 목록을 구분해 보인다", async () => {
  const tab = openTab(P);
  await settle();
  const detail = (index) => cls(tab.cards()[index], "memory-detail")[0];
  assert.equal(detail(1).hidden, true);
  press(button(tab.cards()[1], "자세히"));
  assert.equal(detail(1).hidden, false);
  const lines = detail(1).textContent.split("\n");
  assert.deepEqual(lines.slice(1), ['근거 · "배포는 금요일 오후에만 하자"', "대화 · 배포 회의", `이전 판 · ${new Date(Date.parse("2026-12-01T09:00:00+09:00")).toLocaleDateString()} · AI 추정 · 배포는 목요일에 한다`]);
  assert.match(lines[0], /^출처 · @claude · /);
  press(button(tab.cards()[1], "자세히"));
  assert.equal(detail(1).hidden, true, "다시 누르면 접힌다");
  press(button(tab.cards()[0], "자세히"));
  assert.match(detail(0).textContent, /^출처 · 직접 작성 · /);
  assert.equal(detail(0).textContent.includes("\n"), false);
  press(button(tab.cards()[2], "자세히"));
  assert.match(detail(2).textContent, /^출처 · 기록 담당 · /);
  assert.match(cls(tab.panel.find((node) => node.tagName === "DETAILS"), "memory-detail")[0].textContent, /^출처 · Memory Bank에서 들여옴/);

  // 방식이 끔이어도 보고 지울 수 있다. 줄은 경고로 바뀐다. 읽기 전용이면 보기만 한다.
  const off = openTab(P, { reply: { mode: "off" } });
  await settle();
  assert.equal(off.text("popover-status")[0], "지금은 대화에 실리지 않음 · 프로젝트 설정의 기억 방식과 설정의 내장 기억을 확인하세요");
  assert.equal(cls(off.panel, "popover-status")[0].classList.contains("is-warning"), true);
  assert.deepEqual(labels(off.cards()[0]), ["고치기", "풀기", "지우기", "자세히"]);
  // AnchorMind 프로젝트는 사용자가 고칠 일이 없으므로 경고가 아니라 안내로 보인다.
  const anchorMind = openTab(P, { reply: { mode: "anchormind" } });
  await settle();
  assert.equal(anchorMind.text("popover-status")[0], "AnchorMind 방식이라 내장 기억은 대화에 싣지 않음");
  assert.equal(cls(anchorMind.panel, "popover-status")[0].classList.contains("is-warning"), false);
  const readOnly = openTab(P, { reply: { readOnly: true } });
  await settle();
  assert.deepEqual(labels(readOnly.cards()[0]), ["자세히"]);
  assert.equal(button(readOnly.panel, "지운 기억 완전히 지우기(2건)").hidden, true, "읽기 전용이면 완전히 지우기를 숨긴다");
  const none = openTab(P, { reply: { deletedCount: 0 } });
  await settle();
  assert.equal(button(none.panel, "지운 기억 완전히 지우기(0건)").hidden, true, "지운 것이 없으면 숨긴다");

  // 미분류에는 내 기억만 있고 한도가 6건·1,500자다.
  const bare = openTab({ id: "uncategorized", name: "분류되지 않음" });
  await settle();
  assert.deepEqual(plain(bare.calls), [["list", "uncategorized", "user", ""]]);
  assert.equal(button(bare.panel, "이 프로젝트"), null);
  assert.equal(bare.text("popover-hint")[0], "고정한 기억만 질문과 상관없이 늘 실립니다 · 고정 1건 / 한 번에 6건·1,500자까지");

  // 목록이 길어 팝오버가 열 때보다 자라면 창 아래로 넘친 만큼 위로 올린다(자리는 열 때 한 번만 잡힌다).
  const grown = openTab(P, { box: { top: 125, bottom: 805 } });
  await settle();
  assert.equal(grown.ui.popover.style.top, "72px");
  const fits = openTab(P, { box: { top: 125, bottom: 740 } });
  await settle();
  assert.equal(fits.ui.popover.style.top, undefined);

  const empty = openTab(P, { reply: { records: [], deletedCount: 0, pinnedCount: 0 } });
  await settle();
  assert.equal(empty.text("workflow-empty")[0], "아직 저장한 기억이 없습니다.");
  empty.search().type_("없는 말");
  await settle();
  assert.equal(empty.text("workflow-empty")[0], "찾은 기억이 없습니다.");
  const failing = openTab(P, { reply: { ok: false, error: "연결하지 못했습니다." } });
  await settle();
  assert.equal(failing.text("workflow-empty")[0], "기억을 불러오지 못했습니다.");
  assert.equal(failing.ui.notices.at(-1).text, "연결하지 못했습니다.");
});

test("기억 탭: 범위·자세히 단추가 상태를 알리고, 깨어 있는 기억이 없으면 안내하며, 출처 칸이 없는 줄도 그린다", async () => {
  const tab = openTab(P);
  await settle();
  const pressed = () => ["이 프로젝트", "내 기억"].map((label) => button(tab.panel, label).getAttribute("aria-pressed"));
  assert.deepEqual(pressed(), ["true", "false"]);
  press(button(tab.panel, "내 기억"));
  await settle();
  assert.deepEqual(pressed(), ["false", "true"]);
  const more = button(tab.cards()[0], "자세히");
  assert.equal(more.getAttribute("aria-expanded"), "false");
  press(more);
  assert.equal(more.getAttribute("aria-expanded"), "true");
  press(more);
  assert.equal(more.getAttribute("aria-expanded"), "false");

  // 모든 기억이 잠들어 있으면 위 목록이 비어 보이지 않게 아래 칸을 가리킨다. 찾은 것도 저장한 것도 없는 경우와 구분한다.
  const asleep = openTab(P, { reply: { records: [row("d1", "error", "agent", "오래된 에러", { dormant: true })] } });
  await settle();
  assert.equal(asleep.text("workflow-empty")[0], "깨어 있는 기억이 없습니다. 아래 잠든 기억을 확인하세요.");
  assert.equal(cls(asleep.panel.find((node) => node.tagName === "DETAILS"), "workflow-card").length, 1);

  // source는 store가 모양을 보지 않는 칸이라 없거나 null인 줄이 있어도 목록 전체가 비면 안 된다.
  const bare = openTab(P, { reply: { records: [row("n1", "fact", "agent", "출처가 null인 기억", { source: null }), row("n2", "fact", "agent", "출처 칸이 없는 기억", { source: undefined })] } });
  await settle();
  assert.deepEqual(bare.cards().map((card) => cls(card, "workflow-card-text")[0].textContent), ["출처가 null인 기억", "출처 칸이 없는 기억"]);
  press(button(bare.cards()[1], "자세히"));
  assert.match(cls(bare.cards()[1], "memory-detail")[0].textContent, /^출처 · 알 수 없음 · /);
});

test("[기억하기]는 방식에 따라 팝오버가 갈리고 is-memory로 보인다", async () => {
  // 목록의 is-memory: 이 프로젝트의 기억 방식이 끔이 아닐 때만. 프로젝트가 없거나 방식을 모르면 숨는다.
  const messageList = new UiNode("ol");
  let project = null;
  const ui = load({ messageList, activeProjectEntry: () => project });
  const shown = () => messageList.classList.contains("is-memory");
  ui.renderMemoryButtons();
  assert.equal(shown(), false, "프로젝트가 없으면 숨는다");
  for (const [memoryMode, expected] of [["builtin", true], ["anchormind", true], ["off", false], [undefined, false]]) {
    project = { id: "p", memoryMode };
    ui.renderMemoryButtons();
    assert.equal(shown(), expected, String(memoryMode));
  }
  assert.match(section("function renderHeader()", "const orchestrator = sessionMeta?.orchestrator"), /renderMemoryButtons\(\);/);
  assert.match(section("window.chatApi.onSessionsChanged(", "window.chatApi.onWorkflowChanged("), /renderMemoryButtons\(\);/, "설정 창 스위치는 머리줄을 거치지 않고 목록만 보낸다");

  // 단추 하나가 방식에 따라 다른 팝오버를 연다. 방식은 누르는 때의 프로젝트에서 읽는다.
  const added = [];
  const remember = [];
  let entry = { id: "p", memoryMode: "anchormind" };
  let result = { ok: true, action: "added" };
  const bubble = load({
    activeProjectEntry: () => entry, activeProjectId: "p", activeSessionId: "room-a", sessionMeta: { id: "room-a" }, agentById: () => null, chatOnlyBlock: () => null,
    formatTime: () => "12:00", renderTextWithMentions: (node, text) => { node.textContent = text; }, renderAgentMessageContent: (node, message) => { node.textContent = message.text; },
    renderFailedMessage: (node, message) => { node.textContent = message.text; }, makeAgentAvatar: () => new UiNode("span"),
    window: { chatApi: {
      anchorMindRemember: async (...args) => { remember.push(args); return { ok: true }; },
      memoriesAdd: async (...args) => { added.push(args); return result; },
    } },
  });
  vm.runInContext([
    section("function makeCopyButton(", "// 같은 시스템 알림이 연달아 오면"),
    rendererDeclarations("openRememberPopover"),
  ].join("\n"), bubble);
  const message = { id: "a1", authorType: "agent", author: "claude", text: "**배포는** 승인 뒤에만 한다. ".repeat(40), ts: 1 };
  const open = () => { press(button(bubble.renderMessage(message), "기억하기")); };
  assert.equal(button(bubble.renderMessage(message), "기억하기").title, "이 메시지를 다듬어 기억으로 저장");
  open();
  assert.equal(cls(bubble.popover, "popover-head")[0].textContent, "AnchorMind에 기억하기", "AnchorMind 프로젝트는 v1.6.1 팝오버를 그대로 연다");

  entry = { id: "p", memoryMode: "builtin" };
  open();
  assert.equal(cls(bubble.popover, "popover-head")[0].textContent, "기억하기");
  assert.equal(bubble.popover.classList.contains("is-remember"), true);
  const selects = bubble.popover.findAll((node) => node.tagName === "SELECT");
  assert.deepEqual(plain(selects[0].children.map((option) => [option.value, option.textContent])), [["fact", "사실"], ["decision", "결정"], ["procedure", "절차"], ["error", "에러"], ["preference", "선호"]]);
  assert.deepEqual(plain(selects[1].children.map((option) => [option.value, option.textContent])), [["project", "이 프로젝트"], ["user", "개인(모든 프로젝트)"]]);
  assert.deepEqual(cls(bubble.popover, "popover-hint").map((node) => node.textContent), [
    "몇 달 뒤 다른 대화에서 봐도 알 수 있게 한두 문장으로 다듬어 주세요.",
    "고정한 기억만 질문과 상관없이 늘 실립니다. 개인 선호는 고정으로 들어갑니다.",
  ]);
  const area = bubble.popover.find((node) => node.tagName === "TEXTAREA");
  assert.equal(area.value, bubble.stripMarkdown(message.text).slice(0, 300), "글은 메시지 앞 300자로 미리 채운다");
  selects[0].value = "preference";
  selects[1].value = "user";
  area.type_("답변은 존댓말로 쓴다");
  const save = button(bubble.popover, "저장");
  save.click();
  save.click();
  await settle();
  assert.deepEqual(plain(added), [["p", "user", "preference", "답변은 존댓말로 쓴다", "room-a", "a1"]]);
  assert.equal(bubble.popover.hidden, true);
  assert.deepEqual(plain(bubble.notices.at(-1)), { text: "기억했습니다.", isError: false });
  assert.deepEqual(remember, []);

  // 이미 있는 글이면 새로 만들지 않고 쓰임만 늘었다고 알린다. 실패하면 고친 글을 둔 채 다시 누를 수 있다.
  result = { ok: true, action: "deduped" };
  open();
  press(button(bubble.popover, "저장"));
  await settle();
  assert.equal(bubble.notices.at(-1).text, "이미 있는 기억입니다.");
  result = { ok: false, error: "저장하지 못했습니다." };
  open();
  const failing = button(bubble.popover, "저장");
  failing.click();
  await settle();
  assert.equal(failing.disabled, false);
  assert.equal(bubble.popover.hidden, false);
  assert.equal(bubble.notices.at(-1).text, "저장하지 못했습니다.");

  // 미분류에는 프로젝트 범위가 없어 개인만 고른다.
  bubble.activeProjectId = "uncategorized";
  open();
  assert.deepEqual(plain(bubble.popover.findAll((node) => node.tagName === "SELECT")[1].children.map((option) => option.value)), ["user"]);
});

// 채널 처리기를 가짜 ctx에 달고 실제 store로 돌린다. 프로젝트는 p(일반)와 uncategorized뿐이다.
function makeChannels(t, { projectReadOnly = false, start = Date.parse("2026-12-19T09:00:00+09:00") } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-memories-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = start;
  const store = createMemoryStore({ dir: path.join(dir, "builtin"), now: () => clock });
  const handlers = new Map();
  registerWorkflowChannels({
    ipcMain: { handle: (channel, handler) => handlers.set(channel, handler) },
    wrap: (handler) => async (_event, input) => {
      try { return { ok: true, ...(await handler(input || {})) }; } catch (error) { return { ok: false, error: error.message }; }
    },
    store: { readOnly: false },
    getActiveProjectId: () => "p",
    requireProject: (id, { forRead = false } = {}) => {
      if (id !== "p" && id !== "uncategorized") throw new Error("프로젝트를 찾을 수 없습니다.");
      if (!forRead && id === "p" && projectReadOnly) throw new Error("이 프로젝트는 더 새로운 버전에서 만들어져 읽기 전용입니다.");
      return { id, readOnly: id === "p" && projectReadOnly };
    },
    builtinScopeOf: (projectId, which = "project") => (which === "user" ? { store, scope: "user" }
      : projectId === "uncategorized" ? null : { store, scope: scopeOf(projectId) }),
    memoryModeOf: () => "builtin",
  });
  return {
    dir: path.join(dir, "builtin"),
    store,
    advance: (ms) => { clock += ms; },
    invoke: (channel, input) => handlers.get(channel)({}, input),
    send: async (channel, input) => {
      const result = await handlers.get(channel)({}, { projectId: "p", scope: "project", ...input });
      assert.equal(result.ok, true, `${channel}: ${result.error}`);
      return result;
    },
  };
}
const SOURCE = { sessionId: null, messageId: null, author: "claude" };

test("chat:memories:add는 개인 범위 선호를 고정으로 넣고, list는 레코드마다 history를, 응답에 pinnedCount를 단다", async (t) => {
  const app = makeChannels(t);
  // 읽기는 파일도 폴더도 만들지 않는다.
  const empty = await app.send("chat:memories:list", { scope: "user" });
  assert.deepEqual(plain(empty), { ok: true, mode: "builtin", readOnly: false, records: [], deletedCount: 0, pinnedCount: 0 });
  assert.equal(fs.existsSync(app.dir), false);

  const preference = (await app.send("chat:memories:add", { scope: "user", type: "preference", text: "답변은 존댓말로 쓴다", sessionId: "room-1", messageId: "m1" })).record;
  assert.deepEqual([preference.trust, preference.pinned, preference.source], ["user", true, { sessionId: "room-1", messageId: "m1", author: "user" }]);
  app.advance(1000); // 고정하지 않은 기억이 더 늦게 만들어져야 "고정이 먼저"가 정렬 키로만 가려진다
  assert.equal((await app.send("chat:memories:add", { scope: "user", type: "fact", text: "내 이름은 길동이다" })).record.pinned, false, "선호가 아니면 고정하지 않는다");
  assert.equal((await app.send("chat:memories:add", { type: "preference", text: "보고서는 표로 쓴다" })).record.pinned, false, "프로젝트 범위의 선호도 고정하지 않는다");
  assert.equal((await app.send("chat:memories:add", { type: "fact", text: "x", trust: "agent", pinned: true, source: { author: "claude" } })).record.pinned, false,
    "등급·고정·출처는 서버가 정한다");
  assert.equal((await app.send("chat:memories:add", { scope: "user", type: "preference", text: "답변은 존댓말로 쓴다" })).action, "deduped");

  // 목록: 고정이 먼저, 그다음 최근 순. 각 레코드에 잠듦·쓰임·이전 판이 붙는다.
  app.advance(1000);
  const listed = await app.send("chat:memories:list", { scope: "user" });
  assert.deepEqual(listed.records.map((record) => record.text), ["답변은 존댓말로 쓴다", "내 이름은 길동이다"]);
  assert.deepEqual([listed.pinnedCount, listed.deletedCount, listed.mode, listed.readOnly], [1, 0, "builtin", false]);
  assert.deepEqual([listed.records[0].history, listed.records[0].dormant], [[], false]);
  assert.equal(listed.records[0].uses, 1, "같은 글을 다시 넣으면 쓰임이 늘었다");

  const project = (await app.send("chat:memories:list", {})).records;
  assert.deepEqual(project.map((record) => [record.trust, record.text]), [["user", "보고서는 표로 쓴다"], ["user", "x"]]);
  const target = project.find((record) => record.text === "보고서는 표로 쓴다");
  app.advance(1000);
  const edited = (await app.send("chat:memories:update", { id: target.id, text: "보고서는 표로 정리한다", pinned: true })).record;
  assert.deepEqual([edited.supersedes, edited.pinned, edited.trust], [target.id, true, "user"], "글을 고치면서 고정하면 새 레코드가 고정된다");
  const after = (await app.send("chat:memories:list", {})).records;
  assert.deepEqual(after.map((record) => record.text), ["보고서는 표로 정리한다", "x"], "대체된 옛 판은 목록에 없다");
  assert.deepEqual(plain(after[0].history), [{ text: "보고서는 표로 쓴다", trust: "user", createdAt: target.createdAt }]);

  // 검색은 접은 글(대소문자·띄어쓰기·부호 무시)의 부분 문자열이고, 상한 전에 거른다.
  await app.send("chat:memories:add", { type: "decision", text: "Deploy Friday-Only 배포" });
  for (const query of ["deploy fri", "FRIDAYONLY", "배 포"]) assert.deepEqual((await app.send("chat:memories:list", { query })).records.map((record) => record.text), ["Deploy Friday-Only 배포"], query);
  assert.deepEqual((await app.send("chat:memories:list", { query: "없는말" })).records, []);
  const narrowed = await app.send("chat:memories:list", { scope: "user", query: "길동" });
  assert.deepEqual([narrowed.records.map((record) => record.text), narrowed.pinnedCount], [["내 이름은 길동이다"], 1], "고정 기억이 검색에서 빠져도 건수는 범위 전체로 센다");
  assert.equal((await app.send("chat:memories:list", { query: "!!!" })).records.length, 3, "글자가 없는 검색어는 거르지 않는다");
});

test("기억 탭 목록: 잠든 기억도 dormant로 싣고, 300건에서 자르되 건수는 범위 전체로 센다", async (t) => {
  // 목록의 선명도는 지금 시각으로 계산하므로, 60일 전 시계로 만든 에러 기억(44일이면 잠든다, 7절)이 잠들어 있다.
  const app = makeChannels(t, { start: Date.now() - 60 * DAY });
  app.store.add("project-p", { type: "error", text: "오래된 에러 기억", trust: "agent", source: SOURCE });
  app.advance(60 * DAY);
  for (let i = 0; i < 305; i += 1) app.store.add("project-p", { type: "fact", text: `사실 ${i}번`, trust: "user", source: SOURCE });
  const gone = app.store.add("project-p", { type: "fact", text: "지울 기억", trust: "user", source: SOURCE }).record;
  app.store.markDeleted("project-p", gone.id);
  const listed = await app.send("chat:memories:list", {});
  assert.equal(listed.records.length, 300);
  assert.deepEqual([listed.pinnedCount, listed.deletedCount], [0, 1]);
  const filtered = await app.send("chat:memories:list", { query: "오래된" });
  assert.deepEqual(filtered.records.map((record) => [record.text, record.dormant]), [["오래된 에러 기억", true]], "상한 전에 검색으로 거른다");
});

test("기억 탭 채널은 렌더러가 보낸 값을 믿지 않고 읽기 전용·없는 기억은 오류로 돌려준다", async (t) => {
  const app = makeChannels(t);
  const bad = async (channel, input, pattern) => {
    const result = await app.invoke(channel, input);
    assert.equal(result.ok, false, `${channel} ${JSON.stringify(input)}`);
    assert.match(result.error, pattern);
  };
  const base = { projectId: "p", scope: "project" };
  const record = (await app.send("chat:memories:add", { type: "fact", text: "배포는 금요일에 한다" })).record;
  const log = () => (fs.existsSync(path.join(app.dir, "project-p.jsonl")) ? fs.readFileSync(path.join(app.dir, "project-p.jsonl"), "utf8") : "");
  const fixed = log();

  for (const scope of ["projects", "constructor", undefined, 5, ["user"]]) {
    for (const channel of ["list", "add", "update", "delete", "purge"]) await bad(`chat:memories:${channel}`, { ...base, scope, type: "fact", text: "글", id: record.id }, /범위/);
  }
  for (const type of ["summary", "constructor", "__proto__", 5, null, undefined]) await bad("chat:memories:add", { ...base, type, text: "글" }, /유형/);
  for (const type of ["summary", "constructor", 5, null]) await bad("chat:memories:update", { ...base, id: record.id, type }, /유형/);
  for (const text of [5, null, undefined, {}]) await bad("chat:memories:add", { ...base, type: "fact", text }, /내용/);
  await bad("chat:memories:add", { ...base, type: "fact", text: "   " }, /내용/);
  await bad("chat:memories:update", { ...base, id: record.id, text: 5 }, /내용/);
  await bad("chat:memories:update", { ...base, id: record.id, pinned: "yes" }, /고정/);
  for (const id of [undefined, 5, "없는 id"]) {
    await bad("chat:memories:update", { ...base, id, text: "글" }, /찾을 수 없습니다/);
    await bad("chat:memories:update", { ...base, id, pinned: true }, /찾을 수 없습니다/);
    await bad("chat:memories:delete", { ...base, id }, /찾을 수 없습니다/);
  }
  await bad("chat:memories:add", { projectId: "없음", scope: "project", type: "fact", text: "글" }, /프로젝트/);
  await bad("chat:memories:add", { projectId: "uncategorized", scope: "project", type: "fact", text: "글" }, /분류되지 않음/);
  assert.equal((await app.send("chat:memories:add", { projectId: "uncategorized", scope: "user", type: "fact", text: "미분류에서도 내 기억은 있다" })).action, "added");
  assert.equal(log(), fixed, "거절한 요청은 로그에 아무것도 쓰지 않는다");

  // 고치면 새 레코드가 되고 옛 id는 대체됨이라 다시 고칠 수 없다. 지운 것도 같다.
  const edited = (await app.send("chat:memories:update", { id: record.id, text: "배포는 목요일에 한다" })).record;
  await bad("chat:memories:update", { ...base, id: record.id, text: "또" }, /찾을 수 없습니다/);
  assert.equal((await app.send("chat:memories:update", { id: edited.id, type: "decision" })).record.type, "decision", "유형만 고쳐도 대체다");
  await app.send("chat:memories:delete", { id: (await app.send("chat:memories:list", {})).records[0].id });
  const purged = await app.send("chat:memories:purge", {});
  assert.equal(purged.purged, 3, "지운 기억과 옛 판들이 함께 빠진다");
  assert.deepEqual((await app.send("chat:memories:list", {})).deletedCount, 0);
});

test("기억 탭 채널: 읽기 전용 프로젝트·읽기 전용 로그는 보기만 되고 쓰기는 오류다", async (t) => {
  const readOnlyProject = makeChannels(t, { projectReadOnly: true });
  const listed = await readOnlyProject.send("chat:memories:list", {});
  assert.equal(listed.readOnly, true);
  for (const [channel, extra] of [["add", { type: "fact", text: "글" }], ["update", { id: "x", pinned: true }], ["delete", { id: "x" }], ["purge", {}]]) {
    assert.equal((await readOnlyProject.invoke(`chat:memories:${channel}`, { projectId: "p", scope: "project", ...extra })).ok, false, channel);
  }
  assert.equal((await readOnlyProject.invoke("chat:memories:add", { projectId: "p", scope: "user", type: "fact", text: "개인 범위도 그 프로젝트 탭에서는 막힌다" })).ok, false);

  // 더 새로운 앱이 쓴 로그(v가 1보다 큼)는 읽기 전용이다. 읽기는 되고 그 범위의 쓰기는 모두 막힌다.
  const future = makeChannels(t);
  fs.mkdirSync(future.dir, { recursive: true });
  fs.writeFileSync(path.join(future.dir, "project-p.jsonl"), `${JSON.stringify({ v: 2, ts: 1, op: "put", record: { novel: true } })}\n`);
  const result = await future.send("chat:memories:list", {});
  assert.deepEqual([result.readOnly, result.records], [true, []]);
  const attempt = await future.invoke("chat:memories:add", { projectId: "p", scope: "project", type: "fact", text: "글" });
  assert.deepEqual([attempt.ok, /읽기 전용/.test(attempt.error)], [false, true]);
  for (const [channel, extra] of [["update", { id: "x", pinned: true }], ["delete", { id: "x" }], ["purge", {}]]) {
    const refusal = await future.invoke(`chat:memories:${channel}`, { projectId: "p", scope: "project", ...extra });
    assert.deepEqual([refusal.ok, /읽기 전용/.test(refusal.error)], [false, true], channel);
  }
});

test("chat:memories:update는 바꿀 칸이 없으면 오류이고 요약의 유형은 바꾸지 못하며, add의 출처 id는 길이를 자른다", async (t) => {
  const app = makeChannels(t);
  const summary = app.store.add("project-p", { type: "summary", text: "토론에서 정한 것: 롤백은 바로 한다.", trust: "agent", source: SOURCE }).record;
  const base = { projectId: "p", scope: "project" };
  for (const id of [summary.id, "없는 id"]) {
    const empty = await app.invoke("chat:memories:update", { ...base, id });
    assert.deepEqual([empty.ok, /바꿀 내용/.test(empty.error)], [false, true], `칸이 없으면 없는 id에도 성공하지 않는다: ${id}`);
  }
  const retyped = await app.invoke("chat:memories:update", { ...base, id: summary.id, type: "fact" });
  assert.deepEqual([retyped.ok, /요약/.test(retyped.error)], [false, true]);
  assert.equal(app.store.get("project-p", summary.id).status, "active", "거절한 요청은 대체하지 않는다");
  const edited = (await app.send("chat:memories:update", { id: summary.id, text: "토론에서 정한 것: 롤백은 신중히 한다." })).record;
  assert.deepEqual([edited.type, edited.supersedes], ["summary", summary.id], "글은 고칠 수 있고 유형은 그대로다");

  const long = "s".repeat(1000);
  const added = (await app.send("chat:memories:add", { type: "fact", text: "출처 id가 긴 기억", sessionId: long, messageId: 5 })).record;
  assert.deepEqual([added.source.sessionId, added.source.messageId], [long.slice(0, 160), null]);
});

test("새 CSS에 색 리터럴과 px 글자 크기가 없다", () => {
  const css = read("src/chat.css");
  const rules = css.match(/^\.memory-[^{}]*\{[^}]*\}/gm) || [];
  assert.ok(rules.length >= 4, ".memory-* 규칙을 찾지 못했습니다");
  const block = rules.join("\n");
  assert.doesNotMatch(block, /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/, "색 리터럴");
  assert.doesNotMatch(block, /font-size:\s*[\d.]+px/, "px 글자 크기");
  const defined = new Set([...read("src/app-theme.css").matchAll(/(--[\w-]+):/g)].map((match) => match[1]));
  for (const [, name] of block.matchAll(/var\((--[\w-]+)/g)) assert.ok(defined.has(name), `${name}은 app-theme.css에 없는 변수입니다`);
});
