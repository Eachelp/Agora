"use strict";

// 채팅 창의 프로젝트 팝오버 화면: 메시지의 [기억하기] 단추, 프로젝트 설정의 기억 방식, 프로젝트 기록의 탭.
// 내장 기억 탭과 [기억하기] 팝오버 자체는 builtin-memory-ui.test.js가 본다.
// chat.js의 실제 함수를 격리된 컨텍스트에서 돌리고 DOM·IPC만 대체한다.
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
const labelsOf = (root) => root.findAll((node) => node.tagName === "BUTTON").map((node) => node.textContent);

// 실제 call()과 주어진 구간을 한 스크립트로 돌린다. 팝오버는 화면에 붙은 것으로 둔다(rootMark → isConnected).
function load(sections, globals) {
  const popover = new UiNode("div");
  popover.rootMark = true;
  const context = {
    document: makeUiDocument(),
    popover,
    flashNotice() {},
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

test("기억하기 단추는 오류가 아닌 AI 답과 사용자 말에만 있다", () => {
  const ui = load([
    section("function makeCopyButton(", "// 같은 시스템 알림이 연달아 오면"),
    rendererDeclarations("makeMessageMenuButton"),
  ], {
    activeSessionId: "room-a", sessionMeta: { id: "room-a" }, activeProjectEntry: () => ({ id: "p", memoryMode: "builtin" }), agentById: () => null, chatOnlyBlock: () => null, formatTime: () => "12:00",
    renderTextWithMentions: (bubble, text) => { bubble.textContent = text; },
    renderAgentMessageContent: (bubble, message) => { bubble.textContent = message.text; },
    renderFailedMessage: (bubble, message) => { bubble.textContent = message.text; },
    makeAgentAvatar: () => new UiNode("span"),
  });
  assert.deepEqual(labelsOf(ui.renderMessage({ id: "a1", authorType: "agent", author: "claude", text: "답", ts: 1 })),
    ["복사", "서식 없이 복사", "쉽게 설명", "다른 AI에게 전달", "기억하기", "⋯"]);
  assert.deepEqual(labelsOf(ui.renderMessage({ id: "a2", authorType: "agent", author: "claude", text: "실패", error: true, ts: 1 })),
    ["복사", "서식 없이 복사", "쉽게 설명", "다른 AI에게 전달"], "오류 메시지에는 기억하기가 없다");
  assert.deepEqual(labelsOf(ui.renderMessage({ id: "u1", authorType: "user", text: "말", ts: 1 })), ["기억하기", "⋯"]);
});

test("프로젝트 설정: '기억 방식'은 내장·끔이고, 바꿨을 때만 memoryOff를 보내며, 삭제 확인은 내장 기억도 지운다고 알린다", async () => {
  const patches = [];
  const asked = [];
  const open = (project) => {
    const ui = load([section("function openProjectSettings(", "function openNewProjectPopover(")], {
      agents: [], applyFullState() {}, confirmInApp: async (message) => { asked.push(message); return false; },
      window: { chatApi: { projectsUpdate: async (_id, patch) => { patches.push(plain(patch)); return {}; } } },
    });
    ui.openProjectSettings({}, { name: "P", context: "", defaultPermissionMode: "chat", defaultAgents: {}, ...project });
    return ui;
  };
  const select = (ui) => ui.popover.find((node) => node.tagName === "SELECT" && node.children.some((option) => option.value === "builtin"));
  const options = (ui) => select(ui).children.map((option) => [option.value, option.textContent]);
  // 고른 값으로 저장하고 보낸 기억 칸(memoryOff)만 돌려준다.
  const save = async (ui, value) => {
    if (value) select(ui).value = value;
    button(ui.popover, "저장").click();
    await settle();
    const patch = patches.at(-1);
    return "memoryOff" in patch ? { memoryOff: patch.memoryOff } : {};
  };

  assert.deepEqual(options(open({ id: "p" })), [["builtin", "내장"], ["off", "끔"]]);
  assert.deepEqual(options(open({ id: "uncategorized" })), [["builtin", "내장"], ["off", "끔"]]);
  // 설정 창의 내장 기억이 꺼져 있으면(builtinMemoryOn) 내장 선택지에 그렇게 적는다. 읽기 전용이라 실효 방식이 끔인 것과는 다르다.
  for (const stored of [{}, { memoryOff: true }]) {
    assert.deepEqual(options(open({ id: "p", builtinMemoryOn: false, ...stored }))[0], ["builtin", "내장(설정에서 꺼짐)"], JSON.stringify(stored));
  }
  assert.deepEqual(options(open({ id: "p", builtinMemoryOn: true, memoryMode: "off" }))[0], ["builtin", "내장"]);

  assert.deepEqual(await save(open({ id: "p" })), {}, "건드리지 않으면 보내지 않는다");
  assert.deepEqual(await save(open({ id: "p" }), "off"), { memoryOff: true });
  assert.deepEqual(await save(open({ id: "p", memoryOff: true }), "builtin"), { memoryOff: false });

  // 프로젝트를 지우면 내장 기억 범위도 지우므로(2.6) 삭제 확인에 적는다(11.3).
  button(open({ id: "p" }).popover, "프로젝트 삭제").click();
  await settle();
  assert.deepEqual(asked, ["\"P\" 프로젝트를 삭제할까요?\n포함된 대화는 분류되지 않음으로 이동합니다. 이 프로젝트의 내장 기억도 함께 지워집니다."]);
});

// 프로젝트 기록 팝오버를 실제 chat.js 구간으로 연다.
// box는 팝오버가 화면에서 차지하는 자리(getBoundingClientRect)다. 시험이 바꿔 탭이 자라는 것을 흉내 낸다.
function loadWorkflow(project, { box = { top: 72, bottom: 700 } } = {}) {
  const reads = [];
  const ui = load([rendererDeclarations(
    "WORKFLOW_STATUS_LABELS", "workflowAgentLabel", "workflowTextarea", "makeDeliveryBadge", "liftPopoverIntoView",
    "workflowView", "workflowResume", "refreshWorkflowPopover", "openWorkflowPopover"
  )], {
    activeProjectEntry: () => project,
    workflow: { decisions: [], tasks: [], statuses: [] }, agents: [], chatMessages: [], activeSessionId: "s", applyFullState() {},
    confirmInApp: async () => true,
    window: { innerHeight: 760, chatApi: {
      rulesRead: async () => ({ rules: "", history: "" }),
      memoryRead: async (projectId) => { reads.push(projectId); return { content: "" }; },
    } },
  });
  ui.popover.getBoundingClientRect = () => box;
  ui.openWorkflowPopover({ getBoundingClientRect: () => ({}) });
  return { ui, box, reads };
}

test("프로젝트 기록: 탭은 개요·규칙, 기억, 결정, 작업이고, 개요·규칙 탭에 누적 요약 절은 없다", async () => {
  for (const project of [{ id: "p", name: "P", memoryMode: "builtin" }, { id: "p", name: "P", memoryMode: "off" }]) {
    const view = loadWorkflow(project);
    await settle();
    assert.deepEqual(view.ui.popover.byClass("workflow-tab-button").map((tab) => tab.textContent), ["개요·규칙", "기억", "결정", "작업"]);
    assert.equal(view.ui.popover.findAll((node) => node.tagName === "SECTION" && node.textContent.startsWith("누적 요약")).length, 0);
    assert.deepEqual(view.reads, [], "Memory Bank를 읽지 않는다");
  }
});

test("프로젝트 기록: 탭을 옮겨 팝오버가 자라 창 아래로 넘치면 어느 탭이든 넘친 만큼 위로 올린다", () => {
  // 내장·끔 프로젝트는 첫 탭이 짧아 팝오버가 단추 아래에 잡히는데, 긴 결정·작업 탭으로 옮기면 창 밖으로 자란다(자리는 열 때 한 번만 잡힌다).
  for (const tab of ["결정", "작업"]) {
    const view = loadWorkflow({ id: "p", name: "P", memoryMode: "builtin" }, { box: { top: 125, bottom: 521 } });
    assert.equal(view.ui.popover.style.top, undefined, "열 때는 건드리지 않는다");
    view.box.bottom = 805; // 창 높이 760에서 53px 넘친다
    button(view.ui.popover, tab).click();
    assert.equal(view.ui.popover.style.top, "72px", tab);
  }
  const fits = loadWorkflow({ id: "p", name: "P", memoryMode: "builtin" }, { box: { top: 125, bottom: 521 } });
  fits.box.bottom = 740;
  button(fits.ui.popover, "결정").click();
  assert.equal(fits.ui.popover.style.top, undefined, "넘치지 않으면 그대로 둔다");
});

test("기억 화면 연결: 꺼 두면 [기억하기]를 숨기는 CSS 규칙과 버튼 클래스, 팝오버 변형이 서로 맞는다", () => {
  assert.match(read("src/chat.css"), /\.message-list:not\(\.is-memory\) \.message-remember-button \{\s*display: none;/);
  assert.match(source, /rememberBtn\.className = "message-remember-button"/);
  assert.match(source, /const POPOVER_VARIANTS = \[[^\]]*"is-remember"/);
});
