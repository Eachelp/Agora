"use strict";

// 기억 애드온 화면(채팅 창): AnchorMind 기억하기 팝오버, 방 머리줄, 프로젝트 설정 스위치, 프로젝트 기록의 AnchorMind 탭.
// 프로젝트 기록 팝오버 자체(Memory Bank 절의 방식별 노출, 탭을 옮길 때의 자리 올림)도 같은 로더로 본다.
// 기억하기 단추가 보이는 조건(is-memory)과 내장 팝오버는 builtin-memory-ui.test.js가 본다.
// chat.js의 실제 함수를 격리된 컨텍스트에서 돌리고 DOM·IPC만 대체한다. Google 호출은 없다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { UiNode, makeUiDocument } = require("./regress-ui-dom.cjs");
const { chatRendererSource, rendererSection: section, rendererDeclarations } = require("./source-helpers.cjs");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const source = chatRendererSource();

const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const plain = (value) => JSON.parse(JSON.stringify(value));
const button = (root, label) => root.find((node) => node.tagName === "BUTTON" && node.textContent === label);
const press = (node) => node.dispatch("click", { stopPropagation() {} });

// 실제 call()과 주어진 구간을 한 스크립트로 돌린다. 팝오버는 화면에 붙은 것으로 둔다(rootMark → isConnected).
function load(sections, globals) {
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
  vm.runInContext([rendererDeclarations("call"), ...sections].join("\n"), context);
  return context;
}

const REMEMBER = () => rendererDeclarations("ANCHORMIND_TYPE_LABELS", "ANCHORMIND_MAX_CHARS", "anchorMindFields", "openRememberPopover");
const WORKFLOW = () => rendererDeclarations(
  "WORKFLOW_STATUS_LABELS", "workflowAgentLabel", "workflowTextarea", "makeDeliveryBadge", "loadAnchorMindPanel", "liftPopoverIntoView",
  "workflowView", "workflowResume", "refreshWorkflowPopover", "openWorkflowPopover"
);
const TYPES = [["fact", "사실"], ["decision", "결정"], ["procedure", "절차"], ["error", "에러"], ["preference", "선호"]];

test("기억하기: 오류가 아닌 AI 답과 사용자 말에 있고, 고른 유형과 다듬은 글을 그 방·메시지로 한 번만 보낸다", async () => {
  const calls = [];
  const ui = load([
    section("function stripMarkdown(", "// 클릭하면 클립보드에 넣고"),
    section("function workflowTextarea(", "function makeDeliveryBadge("),
    section("function makeCopyButton(", "// 같은 시스템 알림이 연달아 오면"),
    REMEMBER(),
  ], {
    activeSessionId: "room-a", sessionMeta: { id: "room-a" }, activeProjectEntry: () => ({ id: "p", memoryMode: "anchormind" }), agentById: () => null, chatOnlyBlock: () => null, formatTime: () => "12:00",
    renderTextWithMentions: (bubble, text) => { bubble.textContent = text; },
    renderAgentMessageContent: (bubble, message) => { bubble.textContent = message.text; },
    renderFailedMessage: (bubble, message) => { bubble.textContent = message.text; },
    makeAgentAvatar: () => new UiNode("span"),
    window: { chatApi: { anchorMindRemember: async (...args) => {
      calls.push(args);
      return calls.length === 1 ? { ok: false, error: "저장하지 못했습니다." } : { ok: true };
    } } },
  });
  const long = "**배포는** 승인 뒤에만 한다. ".repeat(40);
  const labels = (item) => item.findAll((node) => node.tagName === "BUTTON").map((node) => node.textContent);

  assert.deepEqual(labels(ui.renderMessage({ id: "a1", authorType: "agent", author: "claude", text: long, ts: 1 })),
    ["복사", "서식 없이 복사", "쉽게 설명", "다른 AI에게 전달", "기억하기"]);
  assert.deepEqual(labels(ui.renderMessage({ id: "a2", authorType: "agent", author: "claude", text: "실패", error: true, ts: 1 })),
    ["복사", "서식 없이 복사", "쉽게 설명", "다른 AI에게 전달"], "오류 메시지에는 기억하기가 없다");
  const user = ui.renderMessage({ id: "u1", authorType: "user", text: long, ts: 1 });
  assert.deepEqual(labels(user), ["기억하기"]);

  press(button(user, "기억하기"));
  const select = ui.popover.find((node) => node.tagName === "SELECT");
  const text = ui.popover.find((node) => node.tagName === "TEXTAREA");
  assert.deepEqual(plain(select.children.map((option) => [option.value, option.textContent])), TYPES);
  assert.equal(text.value, ui.stripMarkdown(long).slice(0, 300));
  assert.equal(text.maxLength, 300);
  assert.equal(ui.popover.byClass("workflow-count")[0].textContent, "300 / 300");

  const save = button(ui.popover, "저장");
  save.click();
  save.click(); // 보내는 동안은 꺼져 있어 두 번째는 반응하지 않는다
  await settle();
  assert.equal(calls.length, 1);
  assert.equal(save.disabled, false, "실패하면 다시 누를 수 있다");
  assert.equal(ui.popover.hidden, false, "실패하면 팝오버가 남는다");
  assert.equal(ui.notices.at(-1).text, "저장하지 못했습니다.");

  select.value = "decision";
  text.type_("배포는 별도 승인 뒤에만 한다.");
  assert.equal(ui.popover.byClass("workflow-count")[0].textContent, "17 / 300");
  save.click();
  await settle();
  assert.deepEqual(plain(calls[1]), ["room-a", "u1", "decision", "배포는 별도 승인 뒤에만 한다."]);
  assert.equal(ui.popover.hidden, true);
  assert.deepEqual(plain(ui.notices.at(-1)), { text: "AnchorMind에 기억했습니다.", isError: false });
});

test("방 머리줄: 앱 전체 스위치와 이 프로젝트의 스위치가 모두 켜졌을 때만 AnchorMind 상태를 보인다", async () => {
  const statusEl = new UiNode("span");
  let project = { id: "p", anchorMindEnabled: true };
  let push = null;
  const ui = load([
    rendererDeclarations("anchorMindStatus", "ANCHORMIND_STATE_LABELS", "renderAnchorMindStatus"),
    section("window.chatApi.onAnchorMindStatus?.(", 'approvalApprove.addEventListener("click"'),
  ], {
    anchorMindStatusEl: statusEl, activeProjectEntry: () => project,
    window: { chatApi: {
      anchorMindStatus: async () => ({ ok: true, status: { enabled: true, state: "starting" } }),
      onAnchorMindStatus: (handler) => { push = handler; },
    } },
  });
  const shown = () => !statusEl.hidden;
  ui.renderAnchorMindStatus(); // 상태를 아직 모를 때의 첫 그림은 던지지 않고 숨는다
  assert.equal(statusEl.hidden, true);
  assert.equal(statusEl.textContent, "기억 · 꺼짐");
  await settle();
  assert.equal(statusEl.textContent, "기억 · 켜는 중");
  assert.equal(shown(), true);

  push({ enabled: true, state: "connected" });
  assert.equal(statusEl.textContent, "기억 · 연결됨");
  push({ enabled: false, state: "off" }); // 앱 전체 스위치가 꺼지면 프로젝트 스위치가 켜져 있어도 숨는다
  assert.equal(statusEl.hidden, true);
  push({ enabled: true, state: "error" });
  assert.equal(statusEl.textContent, "기억 · 오류");
  assert.equal(shown(), true);

  project = { id: "p" }; // 이 프로젝트에서 기억을 끔
  ui.renderAnchorMindStatus();
  assert.equal(statusEl.hidden, true);
  assert.match(section("function renderHeader()", "const orchestrator = sessionMeta?.orchestrator"), /renderAnchorMindStatus\(\);/);
});

test("프로젝트 설정: '기억 방식'은 내장·AnchorMind·끔이고, AnchorMind는 앱 전체 스위치를 켰거나 이미 쓰는 프로젝트에만 두며 미분류에는 두지 않고, 바꿨을 때 달라진 칸만 보낸다. 삭제 확인은 내장 기억도 지운다고 알린다", async () => {
  const patches = [];
  const asked = [];
  const open = (project, status = { enabled: true }) => {
    const ui = load([section("function openProjectSettings(", "function openNewProjectPopover(")], {
      anchorMindStatus: status, agents: [], applyFullState() {}, confirmInApp: async (message) => { asked.push(message); return false; },
      window: { chatApi: { projectsUpdate: async (_id, patch) => { patches.push(plain(patch)); return {}; } } },
    });
    ui.openProjectSettings({}, { name: "P", context: "", defaultPermissionMode: "chat", defaultAgents: {}, ...project });
    return ui;
  };
  const select = (ui) => ui.popover.find((node) => node.tagName === "SELECT" && node.children.some((option) => option.value === "builtin"));
  const options = (ui) => select(ui).children.map((option) => [option.value, option.textContent]);
  // 고른 값으로 저장하고 보낸 기억 칸(memoryOff·anchorMindEnabled)만 돌려준다.
  const save = async (ui, value) => {
    if (value) select(ui).value = value;
    button(ui.popover, "저장").click();
    await settle();
    const patch = patches.at(-1);
    return Object.fromEntries(["memoryOff", "anchorMindEnabled"].filter((key) => key in patch).map((key) => [key, patch[key]]));
  };
  const WITHOUT = [["builtin", "내장"], ["off", "끔"]];

  assert.deepEqual(options(open({ id: "uncategorized" })), WITHOUT);
  assert.deepEqual(options(open({ id: "p" }, { enabled: false })), WITHOUT, "앱 전체 스위치가 꺼져 있으면 없다");
  assert.deepEqual(options(open({ id: "p" }, null)), WITHOUT, "상태를 아직 모르면 없다");
  assert.deepEqual(options(open({ id: "p" })), [["builtin", "내장"], ["anchormind", "AnchorMind"], ["off", "끔"]]);
  // 설정 창의 내장 기억이 꺼져 있으면(builtinMemoryOn) 어느 방식을 골라 두었든 내장 선택지에 그렇게 적는다. 읽기 전용이라 실효 방식이 끔인 것과는 다르다.
  for (const stored of [{}, { memoryOff: true }, { anchorMindEnabled: true }]) {
    assert.deepEqual(options(open({ id: "p", builtinMemoryOn: false, ...stored }))[0], ["builtin", "내장(설정에서 꺼짐)"], JSON.stringify(stored));
  }
  assert.deepEqual(options(open({ id: "p", builtinMemoryOn: true, memoryMode: "off" }))[0], ["builtin", "내장"]);

  assert.deepEqual(await save(open({ id: "p" })), {}, "건드리지 않으면 보내지 않는다");
  assert.deepEqual(await save(open({ id: "p" }), "anchormind"), { anchorMindEnabled: true });
  assert.deepEqual(await save(open({ id: "p", anchorMindEnabled: true }), "off"), { memoryOff: true, anchorMindEnabled: false });
  assert.deepEqual(await save(open({ id: "p", memoryOff: true }), "builtin"), { memoryOff: false });
  const kept = open({ id: "p", anchorMindEnabled: true }, { enabled: false });
  assert.deepEqual(options(kept)[1], ["anchormind", "AnchorMind(애드온 꺼짐)"]);
  assert.equal(select(kept).value, "anchormind");
  assert.deepEqual(await save(kept), {}, "전역이 꺼진 동안 저장해도 AnchorMind 프로젝트의 값은 그대로다");

  // 프로젝트를 지우면 내장 기억 범위도 지우므로(2.6) 삭제 확인에 적는다(11.3).
  button(open({ id: "p" }).popover, "프로젝트 삭제").click();
  await settle();
  assert.deepEqual(asked, ["\"P\" 프로젝트를 삭제할까요?\n포함된 대화는 분류되지 않음으로 이동합니다. 이 프로젝트의 내장 기억도 함께 지워집니다."]);
});

// 프로젝트 기록 팝오버를 실제 chat.js 구간으로 연다. 목록·지우기·고치기 호출은 calls에 쌓는다.
// box는 팝오버가 화면에서 차지하는 자리(getBoundingClientRect)다. 시험이 바꿔 탭이 자라는 것을 흉내 낸다.
function loadWorkflow(project, { status = { enabled: true }, items = [], confirmAnswer = true, box = { top: 72, bottom: 700 } } = {}) {
  const calls = [];
  const memoryReads = [];
  const confirm = { asked: [], answer: confirmAnswer };
  const ui = load([REMEMBER(), WORKFLOW()], {
    activeProjectEntry: () => project, anchorMindStatus: status,
    workflow: { decisions: [], tasks: [], statuses: [] }, agents: [], chatMessages: [], activeSessionId: "s", applyFullState() {},
    confirmInApp: async (message) => { confirm.asked.push(message); return confirm.answer; },
    window: { innerHeight: 760, chatApi: {
      rulesRead: async () => ({ rules: "", history: "" }),
      memoryRead: async (projectId) => { memoryReads.push(projectId); return { content: "" }; },
      anchorMindList: async (projectId) => { calls.push(["list", projectId]); return { ok: true, items }; },
      anchorMindForget: async (projectId, id) => { calls.push(["forget", projectId, id]); return { ok: true }; },
      anchorMindAmend: async (...args) => { calls.push(["amend", ...args]); return { ok: true }; },
    } },
  });
  ui.popover.getBoundingClientRect = () => box;
  ui.openWorkflowPopover({ getBoundingClientRect: () => ({}) });
  const tabs = () => ui.popover.byClass("workflow-tab-button").map((tab) => tab.textContent);
  const cards = () => ui.popover.byClass("workflow-card");
  const labels = (card) => card.findAll((node) => node.tagName === "BUTTON").map((node) => node.textContent);
  const open = async () => { button(ui.popover, "AnchorMind").click(); await settle(); };
  return { ui, calls, memoryReads, box, confirm, tabs, cards, labels, open };
}
const ON = { id: "p", name: "P", context: "", anchorMindEnabled: true };
const ITEMS = [
  { id: "f1", type: "decision", content: "배포는 별도 승인 뒤에만 한다.", createdAt: "2026-10-24T01:02:03.000Z" },
  { id: "e1", type: "episode", content: "토론 요약입니다.", createdAt: "2026-10-23T00:00:00.000Z" },
];

test("AnchorMind 탭: 앱 전체와 프로젝트에서 모두 기억을 켰을 때만 맨 뒤에 생기고, 고를 때 그 프로젝트의 목록을 읽는다", async () => {
  const base = ["개요·규칙", "기억", "결정", "작업"];
  assert.deepEqual(loadWorkflow({ ...ON, anchorMindEnabled: false }).tabs(), base);
  assert.deepEqual(loadWorkflow(ON, { status: { enabled: false } }).tabs(), base, "앱 전체 스위치가 꺼져 있으면 없다");
  assert.deepEqual(loadWorkflow(ON, { status: null }).tabs(), base, "상태를 아직 모르면 없다");

  const view = loadWorkflow(ON, { items: ITEMS });
  assert.deepEqual(view.tabs(), [...base, "AnchorMind"]);
  assert.deepEqual(view.calls, [], "탭을 고르기 전에는 읽지 않는다");
  await view.open();
  assert.deepEqual(plain(view.calls), [["list", "p"]]);
  const cards = view.cards();
  assert.deepEqual(cards.map((card) => card.find((node) => node.className === "workflow-card-title").textContent), ["결정", "요약"]);
  assert.deepEqual(cards.map((card) => card.find((node) => node.className === "workflow-card-text").textContent),
    ["배포는 별도 승인 뒤에만 한다.", "토론 요약입니다."]);
  for (const card of cards) assert.doesNotMatch(card.find((node) => node.className === "workflow-card-meta").textContent, /Invalid Date/);
  assert.deepEqual(view.labels(cards[0]), ["고치기", "지우기"]);
  assert.deepEqual(view.labels(cards[1]), ["지우기"], "기록관 요약은 지우기만 있다");

  // 탭을 보던 중 앱 전체 스위치가 꺼진 뒤 팝오버가 다시 만들어져도, 없어진 탭 대신 메모리 탭이 열린다
  view.ui.anchorMindStatus = { enabled: false };
  view.ui.refreshWorkflowPopover({ getBoundingClientRect: () => ({}) });
  const active = view.ui.popover.byClass("workflow-tab-button").filter((tab) => tab.classList.contains("is-active"));
  assert.deepEqual(active.map((tab) => tab.textContent), ["개요·규칙"]);

  const lastPanel = (v) => v.ui.popover.byClass("workflow-tab-panel").at(-1).textContent;
  const empty = loadWorkflow(ON, { items: [] });
  await empty.open();
  assert.match(lastPanel(empty), /아직 저장한 기억이 없습니다/);
  const failing = loadWorkflow(ON);
  failing.ui.window.chatApi.anchorMindList = async () => ({ ok: false, error: "연결하지 못했습니다." });
  await failing.open();
  assert.match(lastPanel(failing), /기억을 불러오지 못했습니다/);
});

test("개요·규칙 탭: 누적 요약(Memory Bank) 절은 기억 방식이 AnchorMind일 때만 보이고 그때만 읽는다", async () => {
  for (const [memoryMode, shown] of [["anchormind", true], ["builtin", false], ["off", false]]) {
    const view = loadWorkflow({ ...ON, memoryMode });
    await settle();
    const bank = view.ui.popover.findAll((node) => node.tagName === "SECTION" && node.textContent.startsWith("누적 요약"));
    assert.equal(bank.length, 1, memoryMode);
    assert.deepEqual([bank[0].hidden, view.memoryReads], [!shown, shown ? ["p"] : []], memoryMode);
  }
});

test("프로젝트 기록: 탭을 옮겨 팝오버가 자라 창 아래로 넘치면 어느 탭이든 넘친 만큼 위로 올린다", () => {
  // 내장·끔 프로젝트는 첫 탭이 짧아 팝오버가 단추 아래에 잡히는데, 긴 결정·작업 탭으로 옮기면 창 밖으로 자란다(자리는 열 때 한 번만 잡힌다).
  for (const tab of ["결정", "작업"]) {
    const view = loadWorkflow({ ...ON, memoryMode: "builtin" }, { box: { top: 125, bottom: 521 } });
    assert.equal(view.ui.popover.style.top, undefined, "열 때는 건드리지 않는다");
    view.box.bottom = 805; // 창 높이 760에서 53px 넘친다
    button(view.ui.popover, tab).click();
    assert.equal(view.ui.popover.style.top, "72px", tab);
  }
  const fits = loadWorkflow({ ...ON, memoryMode: "builtin" }, { box: { top: 125, bottom: 521 } });
  fits.box.bottom = 740;
  button(fits.ui.popover, "결정").click();
  assert.equal(fits.ui.popover.style.top, undefined, "넘치지 않으면 그대로 둔다");
});

test("AnchorMind 탭: 지우기는 확인을 받은 뒤 그 프로젝트의 그 기억만 지우고 목록을 다시 읽는다", async () => {
  const view = loadWorkflow(ON, { items: ITEMS, confirmAnswer: false });
  await view.open();
  button(view.cards()[0], "지우기").click();
  await settle();
  assert.deepEqual(plain(view.calls), [["list", "p"]], "아니라고 하면 지우지 않는다");
  assert.deepEqual(view.confirm.asked, ["이 기억을 지울까요?\nAnchorMind에서 지우며 되돌릴 수 없습니다."]);

  view.confirm.answer = true;
  button(view.cards()[0], "지우기").click();
  await settle();
  assert.deepEqual(plain(view.calls), [["list", "p"], ["forget", "p", "f1"], ["list", "p"]]);
});

test("AnchorMind 탭: 고치기는 카드 안에서 유형·내용을 바꿔 한 번만 보내고, 취소하면 원래 카드로 돌아간다", async () => {
  const view = loadWorkflow(ON, { items: [{ id: "f1", type: "procedure", content: "원래 내용입니다.", createdAt: "2026-10-24T01:02:03.000Z" }] });
  await view.open();
  const card = () => view.cards()[0];
  button(card(), "고치기").click();
  const select = card().find((node) => node.tagName === "SELECT");
  const text = card().find((node) => node.tagName === "TEXTAREA");
  assert.equal(select.value, "procedure");
  assert.deepEqual(view.labels(card()), ["저장", "취소"], "고치기 화면에는 보기 화면의 버튼이 남지 않는다");
  assert.deepEqual(plain(select.children.map((option) => [option.value, option.textContent])), TYPES);
  assert.equal(text.value, "원래 내용입니다.");
  assert.equal(text.maxLength, 300);
  button(card(), "취소").click();
  assert.equal(card().find((node) => node.className === "workflow-card-text").textContent, "원래 내용입니다.");
  assert.deepEqual(view.labels(card()), ["고치기", "지우기"]);

  button(card(), "고치기").click();
  card().find((node) => node.tagName === "SELECT").value = "preference";
  card().find((node) => node.tagName === "TEXTAREA").type_("고친 내용입니다");
  const save = button(card(), "저장");
  save.click();
  save.click();
  await settle();
  assert.deepEqual(plain(view.calls), [["list", "p"], ["amend", "p", "f1", "preference", "고친 내용입니다"], ["list", "p"]]);
});

test("기억 애드온 화면 연결: 꺼 두면 숨기는 CSS 규칙과 버튼 클래스, 기억하기 팝오버 변형, 설정 창이 찾는 id가 서로 맞는다", () => {
  assert.match(read("src/chat.css"), /\.message-list:not\(\.is-memory\) \.message-remember-button,\s*\.message-list:not\(\.is-memory\) \.message\.is-user \.message-actions \{\s*display: none;/);
  assert.doesNotMatch(source + read("src/chat.css"), /is-anchormind/, "단추가 보이는 조건은 is-memory 하나다(builtin-memory-ui 시험)");
  assert.match(source, /rememberBtn\.className = "message-remember-button"/);
  assert.match(source, /const POPOVER_VARIANTS = \[[^\]]*"is-remember"/);
  const settingsHtml = read("src/settings.html");
  const ids = [...read("src/settings.js").matchAll(/\$\("#(anchormind-[\w-]+)"\)/g)].map((match) => match[1]);
  assert.ok(ids.length >= 8, "설정 창이 쓰는 기억 애드온 id를 찾지 못했습니다");
  for (const id of ids) assert.match(settingsHtml, new RegExp('id="' + id + '"'), "settings.html에 #" + id + "가 없습니다");
});

test("기억 애드온 화면이 부르는 API는 preload가 모두 내놓는다", () => {
  const preload = read("src/chat-preload.js");
  const used = [...new Set([...source.matchAll(/chatApi\.((?:on)?[aA]nchorMind\w*)/g)].map((match) => match[1]))].sort();
  assert.deepEqual(used, ["anchorMindAmend", "anchorMindForget", "anchorMindList", "anchorMindRemember", "anchorMindStatus", "onAnchorMindStatus"]);
  for (const name of used) assert.match(preload, new RegExp(`\\b${name}: \\(`), `chat-preload.js에 ${name}이 없습니다`);
  const settings = read("src/settings.js");
  for (const action of ["check", "choose-folder"]) assert.match(settings, new RegExp(`action: "${action}"`));
  assert.match(settings, /api\.anchorMind\b/);
  assert.match(read("src/settings-preload.js"), /anchorMind: \(/);
});
