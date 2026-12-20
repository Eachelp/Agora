"use strict";

// 질문 카드가 chat.js(렌더러)에 어떻게 이어져 있는지. 실제 chat.js 구간을 격리된 컨텍스트에서 돌리고
// DOM·IPC만 대체한다(room-isolation-ui.test.js와 같은 방식). 카드 자체의 동작은 question-card.test.js.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const questionCard = require("../src/question-card");
const { FakeNode, makeDocument } = require("./question-fake-dom.cjs");
const { rendererSection: section, rendererDeclarations } = require("./source-helpers.cjs");

const ROOT = path.join(__dirname, "..");
const html = fs.readFileSync(path.join(ROOT, "src", "chat.html"), "utf8");

// 대화 영역(chatScroll)의 크기 모델. 질문 카드가 떠 있으면 입력 영역이 커져 대화 영역이 455px에서 167px로 줄어든다
// (900x700 창에서 잰 값). 스크롤 위치는 브라우저처럼 범위 밖이면 끝으로 당겨진다(영역이 다시 커져도 바닥에 있던 사람은 바닥에 남는다).
function fakeScroller({ questionRow, typingRow, queueRow }) {
  let top = 0;
  return {
    get clientHeight() { return questionRow.hidden ? 455 : 167; },
    get scrollHeight() { return 2000 + 28 * typingRow.children.length + 30 * queueRow.children.length; },
    get scrollTop() { return Math.min(top, Math.max(0, this.scrollHeight - this.clientHeight)); },
    set scrollTop(value) { top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); },
  };
}

function loadUi() {
  const calls = [];
  const handlers = {};
  const questionRow = new FakeNode("div");
  questionRow.hidden = true; // chat.html에서 처음에는 숨겨져 있다.
  const typingRow = new FakeNode("div");
  const queueRow = new FakeNode("div");
  const context = {
    questionCard,
    document: makeDocument(),
    questionRow,
    chatScroll: fakeScroller({ questionRow, typingRow, queueRow }),
    activeSessionId: "room-a",
    agents: [{ id: "claude", name: "Claude", color: "#d97706" }],
    sessionMeta: null,
    typingAgents: new Set(),
    approvalQueue: [],
    activeApproval: null,
    roomTurnState: { current: null, running: [], queue: [], deferred: [] },
    composerInput: { focus() { context.composerFocused += 1; } },
    composerFocused: 0,
    messageList: new FakeNode("ul"),
    typingRow,
    liveRuns: new Map(),
    effortLabel: (value) => String(value),
    stopButton: new FakeNode("button"),
    interjectButton: new FakeNode("button"),
    queueRow,
    storeWarning: new FakeNode("div"),
    pendingAttachments: [],
    chatMessages: [],
    providers: [], diagnostics: [], discussionPresets: [], projects: [], workflow: {}, sessions: [], sessionsByProject: {},
    activeProjectId: null,
    noticeTimer: null,
    makeAgentAvatar: (agent, className) => { const node = new FakeNode("span"); node.className = className; return node; },
    clearTimeout() {},
    window: {
      chatApi: {
        onUserQuestion: (handler) => { handlers.userQuestion = handler; },
        questionAnswer: async (...args) => { calls.push({ name: "answer", args }); return { ok: true }; },
        questionCancel: async (...args) => { calls.push({ name: "cancel", args }); return { ok: true }; },
        turnCancel: async () => ({ ok: true }),
      },
    },
    switchActiveSession(id) { context.activeSessionId = id; },
    renderAllMessages() {}, showPendingNotices() {}, renderProjects() {}, renderHeader() {},
    renderAgents() {}, renderPendingAttachments() {}, showNextApproval() {}, syncComposerLock() {},
    renderOrchestrationStatus() {},
    addApproval() {}, call: async (promise) => promise,
    agentById(id) { return context.agents.find((agent) => agent.id === id) || null; },
  };
  vm.createContext(context);
  vm.runInContext([
    section("function isNearBottom()", "// 마크다운 기호를 걷어내"),
    section("const questionCards = questionCard.createQuestionCards({", "const typingAgents"),
    section("const LIVE_DISPLAY_LIMIT_CHARS", "// --- 타이핑 표시 ---"),
    section("function handleRunEvent(", "// 방이 바쁜지."),
    rendererDeclarations("roomIsBusy", "renderBusyControls", "makeStepsPanel", "addRunStep", "renderLiveSteps", "makeStepRow", "stepVerb", "makeDoneSteps", "formatWorkTime"),
    section("function buildSessionItem(", "function sessionMoreAnchor("),
    section("function applyFullState(", "// --- 이벤트 구독 ---"),
    section("window.chatApi.onUserQuestion?.(", "window.chatApi.onReset("),
  ].join("\n"), context);
  return { ui: context, calls, handlers, questionRow };
}

const pendingQuestion = (extra = {}) => ({
  questionId: "q1", sessionId: "room-a", agentId: "claude", runId: "r1", turnId: "t1", status: "pending", createdAt: 1,
  questions: [{ question: "어느 쪽?", options: ["가", "나"], multiSelect: false }],
  ...extra,
});
const snapshot = (sessionId, userQuestions) => ({ activeSessionId: sessionId, session: { meta: { id: sessionId }, agents: [], typing: [], messages: [], userQuestions } });
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("상태 스냅숏의 질문 기록으로 카드가 되살아나고, 처리된 기록은 카드가 되지 않는다", () => {
  const { ui, questionRow } = loadUi();
  ui.applyFullState(snapshot("room-a", [
    pendingQuestion(),
    pendingQuestion({ questionId: "q0", status: "interrupted", reason: "app-restart" }),
    pendingQuestion({ questionId: "q9", status: "answered" }),
  ]));
  assert.equal(questionRow.children.length, 1);
  assert.equal(questionRow.children[0].dataset.questionId, "q1");
  assert.equal(questionRow.hidden, false);
});

test("방을 고르면 그 방의 질문만 보인다(다른 방 카드는 사라지고, 돌아오면 스냅숏으로 되살아난다)", () => {
  const { ui, questionRow } = loadUi();
  ui.applyFullState(snapshot("room-a", [pendingQuestion()]));
  assert.equal(questionRow.children.length, 1);
  ui.applyFullState(snapshot("room-b", []));
  assert.equal(questionRow.children.length, 0, "B에는 A의 카드가 없다");
  assert.equal(questionRow.hidden, true);
  ui.applyFullState(snapshot("room-a", [pendingQuestion()]));
  assert.equal(questionRow.children.length, 1);
});

test("실시간 알림: 지금 방 것만 받고, 처리됨 알림이 오면 카드가 거두어진다", () => {
  const { handlers, questionRow } = loadUi();
  handlers.userQuestion({ sessionId: "room-b", question: pendingQuestion({ sessionId: "room-b" }) });
  assert.equal(questionRow.children.length, 0, "다른 방 알림은 무시한다");
  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion() });
  assert.equal(questionRow.children.length, 1);
  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion({ status: "cancelled", reason: "stopped" }) });
  assert.equal(questionRow.children.length, 0, "중지로 닫히면 카드도 사라진다");
});

test("카드의 보내기·건너뛰기는 그 질문이 속한 방과 질문 id로 IPC를 부른다", async () => {
  const { calls, handlers, questionRow } = loadUi();
  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion() });
  const radio = questionRow.find((node) => node.type === "radio" && node.value === "나");
  radio.click();
  questionRow.byClass("question-send")[0].click();
  await settle();
  assert.deepEqual(calls, [{ name: "answer", args: ["room-a", "q1", [{ selected: ["나"] }]] }]);

  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion({ questionId: "q2" }) });
  questionRow.byClass("question-skip")[0].click();
  await settle();
  assert.deepEqual(calls[1], { name: "cancel", args: ["room-a", "q2"] });
});

test("질문 카드가 떠 있는 동안은 방이 바쁘다: 실행 중 표시가 없어도 중지·잠깐 버튼이 남는다", () => {
  const { ui, handlers } = loadUi();
  assert.equal(ui.roomIsBusy(), false);
  ui.renderBusyControls();
  assert.equal(ui.stopButton.hidden, true);

  // 창이 다시 붙어 스냅숏만 받은 경우: 턴 상태가 비어 있어도 카드가 있으면 멈출 길을 둔다.
  ui.applyFullState(snapshot("room-a", [pendingQuestion()]));
  ui.renderBusyControls();
  assert.equal(ui.roomIsBusy(), true);
  assert.equal(ui.stopButton.hidden, false);
  assert.equal(ui.interjectButton.hidden, false);

  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion({ status: "cancelled" }) });
  assert.equal(ui.roomIsBusy(), false, "카드가 사라지면 다시 한가하다");
  assert.equal(ui.stopButton.hidden, true, "onChange가 버튼 표시를 맞춘다");
});

test("카드가 떠 있어도 입력창은 잠기지 않는다(승인 카드와 다르다)", () => {
  const lockComposer = section("function lockComposer(", "// 승인 카드는 그 요청이");
  const syncComposerLock = rendererDeclarations("syncComposerLock");
  assert.doesNotMatch(lockComposer + syncComposerLock, /question/i);
});

test("연결 지점: 방을 비우는 reset과 방 전환 알림도 카드를 맞추고, html·preload가 같은 이름을 쓴다", () => {
  assert.match(section("window.chatApi.onReset(", "window.chatApi.onSystemNotice("), /questionCards\.replaceAll\(\[\]\)/);
  assert.match(section("window.chatApi.onSessionsChanged(", "window.chatApi.onWorkflowChanged("), /questionCards\.render\(\)/);
  assert.match(html, /id="question-row"/);
  assert.ok(html.indexOf("./question-card.js") > 0 && html.indexOf("./question-card.js") < html.indexOf("./chat.js"), "카드 스크립트는 chat.js보다 먼저 불러온다");
  // 카드는 입력창 안이 아니라 위에 있고, 답변 대기 줄과 같은 영역(composer) 안이다.
  assert.ok(html.indexOf('id="question-row"') < html.indexOf('id="composer-box"'));
  const preload = fs.readFileSync(path.join(ROOT, "src", "chat-preload.js"), "utf8");
  assert.match(preload, /questionAnswer: /);
  assert.match(preload, /questionCancel: /);
  assert.match(preload, /onUserQuestion: /);
});

// ---- 답을 기다리는 동안의 표시, 키보드 초점, 사이드바 표시 ----
const runStart = (extra = {}) => ({ sessionId: "room-a", runId: "r1", agentId: "claude", kind: "run-start", model: "m", effort: "low", ...extra });

test("질문 카드가 답을 기다리는 동안 입력 중 표시는 점 없는 '답변 대기 중'이 되고, 처리되면 원래대로 돌아온다", () => {
  const { ui, handlers } = loadUi();
  ui.agents.push({ id: "codex", name: "Codex", color: "#111" });
  ui.typingAgents.add("claude");
  ui.typingAgents.add("codex");
  ui.renderTyping();
  const pills = () => ui.typingRow.children;
  assert.deepEqual(pills().map((pill) => pill.textContent), ["Claude 입력 중", "Codex 입력 중"]);
  assert.equal(pills()[0].byClass("dots").length, 1);

  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion() });
  assert.deepEqual(pills().map((pill) => pill.textContent), ["Claude 답변 대기 중", "Codex 입력 중"], "질문한 쪽만 바뀐다");
  assert.equal(pills()[0].byClass("dots").length, 0, "움직이는 점이 없다");
  assert.ok(pills()[0].classList.contains("is-waiting"));
  assert.equal(pills()[1].byClass("dots").length, 1);

  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion({ status: "cancelled", reason: "user-skip" }) });
  assert.deepEqual(pills().map((pill) => pill.textContent), ["Claude 입력 중", "Codex 입력 중"]);
  assert.equal(pills()[0].byClass("dots").length, 1);
});

test("진행 중 응답 말풍선도 답을 기다리는 동안은 '응답 중' 대신 사실대로 알리고, 처리되면 되돌린다", () => {
  const { ui, handlers } = loadUi();
  ui.handleRunEvent(runStart());
  const live = ui.liveRuns.get("r1");
  assert.match(live.nameEl.textContent, /· 응답 중$/);
  assert.equal(live.statusEl.textContent, "…");

  ui.handleRunEvent({ sessionId: "room-a", runId: "r1", agentId: "claude", kind: "status", label: "생각하는 중" });
  assert.equal(live.statusEl.textContent, "생각하는 중");

  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion() });
  assert.match(live.nameEl.textContent, /· 답변 대기 중$/);
  assert.equal(live.statusEl.textContent, "질문에 답하면 이어서 합니다");
  // 기다리는 사이 도착한 상태 글이 이 안내를 덮지 않는다.
  ui.handleRunEvent({ sessionId: "room-a", runId: "r1", agentId: "claude", kind: "status", label: "도구 호출 중" });
  assert.equal(live.statusEl.textContent, "질문에 답하면 이어서 합니다");

  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion({ status: "submitting" }) });
  assert.match(live.nameEl.textContent, /· 응답 중$/);
  assert.equal(live.statusEl.textContent, "도구 호출 중", "기다리는 동안 온 마지막 상태 글로 돌아온다");

  // 다른 에이전트의 말풍선은 건드리지 않는다.
  ui.handleRunEvent(runStart({ runId: "r2", agentId: "codex" }));
  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion({ questionId: "q2" }) });
  assert.match(ui.liveRuns.get("r2").nameEl.textContent, /· 응답 중$/);
});

test("보내기·건너뛰기로 카드가 사라지면 키보드 초점은 입력창으로 가고, 실패해서 카드가 남으면 옮기지 않는다", async () => {
  const { ui, handlers, questionRow } = loadUi();
  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion() });
  questionRow.find((node) => node.type === "radio" && node.value === "가").click();
  questionRow.byClass("question-send")[0].click();
  await settle();
  assert.equal(questionRow.children.length, 0);
  assert.equal(ui.composerFocused, 1);

  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion({ questionId: "q2" }) });
  questionRow.byClass("question-skip")[0].click();
  await settle();
  assert.equal(ui.composerFocused, 2);

  // 서버가 거절하면 카드가 남고 초점도 그대로다.
  ui.window.chatApi.questionCancel = async () => ({ ok: false, error: "이미 처리되었습니다" });
  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion({ questionId: "q3" }) });
  questionRow.byClass("question-skip")[0].click();
  await settle();
  assert.equal(questionRow.children.length, 1);
  assert.equal(ui.composerFocused, 2);
});

test("다른 방에서 답을 기다리는 질문은 사이드바에서 '질문 대기'로 보이고, 평소 방과 구분된다", () => {
  const { ui } = loadUi();
  ui.formatRelativeTime = () => "방금";
  ui.selectSession = () => {};
  ui.startSessionRename = () => {};
  ui.openSessionMenu = () => {};
  ui.pointRect = () => ({});
  const row = (extra) => ui.buildSessionItem({ id: "room-b", title: "다른 방", updatedAt: 1, status: "running", ...extra });
  const waiting = row({ waitingQuestion: true });
  assert.equal(waiting.byClass("session-wait")[0].textContent, "질문 대기");
  assert.equal(waiting.byClass("is-waiting").length, 1);
  assert.equal(waiting.byClass("is-running").length, 0, "'실행 중' 점과 겹치지 않는다");
  assert.match(waiting.children[0].title, /질문에 답을 기다리고 있습니다/, "목록 항목의 툴팁");
  const plain = row({});
  assert.equal(plain.byClass("session-wait").length, 0);
  assert.equal(plain.byClass("is-running").length, 1);
});

test("'질문 대기' 표시가 붙은 방은 상대 시각을 줄에서 뺀다(점·표시·시각·⋯이 다 있으면 제목이 대여섯 글자로 줄어든다)", () => {
  const { ui } = loadUi();
  ui.formatRelativeTime = () => "방금";
  ui.selectSession = () => {};
  ui.startSessionRename = () => {};
  ui.openSessionMenu = () => {};
  ui.pointRect = () => ({});
  const row = (extra) => ui.buildSessionItem({ id: "room-b", title: "다른 방", updatedAt: 1, status: "running", ...extra });
  const waiting = row({ waitingQuestion: true });
  assert.equal(waiting.byClass("session-wait").length, 1);
  assert.equal(waiting.byClass("session-meta").length, 0, "시각이 제목 자리를 먹지 않는다");
  assert.equal(waiting.byClass("session-name")[0].textContent, "다른 방", "제목은 그대로다");
  const plain = row({});
  assert.equal(plain.byClass("session-meta").length, 1, "평소 방은 시각이 그대로 붙는다");
  assert.equal(plain.byClass("session-meta")[0].textContent, "방금");
});

// ---- 카드가 대화 영역을 줄여도 가장 새 줄이 보인다 ----
// 카드가 뜨면 입력 영역이 커져 대화 영역이 줄어든다. 스크롤 위치는 그대로라서 바닥을 보던 사람의 화면에서 가장 새 줄
// ('답변 대기 중' 표시, 방금 보낸 메시지의 '대기 ×')이 아래로 밀려나 보이지 않던 것을 막는다.
const gap = (ui) => ui.chatScroll.scrollHeight - ui.chatScroll.scrollTop - ui.chatScroll.clientHeight;

test("질문 카드가 떠 대화 영역이 줄어도, 바닥을 보던 사람은 가장 새 줄('답변 대기 중' 표시)을 계속 본다", () => {
  const { ui, handlers } = loadUi();
  ui.typingAgents.add("claude");
  ui.renderTyping();
  ui.chatScroll.scrollTop = 1e9;
  assert.equal(gap(ui), 0);

  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion() });
  assert.equal(ui.chatScroll.clientHeight, 167, "카드가 떠서 대화 영역이 줄었다");
  assert.equal(ui.typingRow.children[0].textContent, "Claude 답변 대기 중");
  assert.equal(gap(ui), 0, "맨 아래 줄이 그대로 보인다");
});

test("위로 올려 읽던 사람의 스크롤은 카드가 떠도 움직이지 않는다", () => {
  const { ui, handlers } = loadUi();
  ui.chatScroll.scrollTop = 500;
  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion() });
  assert.equal(ui.chatScroll.clientHeight, 167);
  assert.equal(ui.chatScroll.scrollTop, 500);
});

test("카드가 떠 있는 동안 보낸 메시지가 대기열에 들어가도 그 '대기 ×' 줄은 화면 밖으로 밀리지 않는다", () => {
  const { ui, handlers } = loadUi();
  handlers.userQuestion({ sessionId: "room-a", question: pendingQuestion() });
  ui.chatScroll.scrollTop = 1e9;
  assert.equal(gap(ui), 0);

  const queued = (...ids) => ({ current: "claude", running: ["claude"], queue: ids.map((turnId) => ({ turnId, agentId: "claude", discussion: false })), deferred: [] });
  ui.roomTurnState = queued("t2");
  ui.renderBusyControls();
  assert.equal(ui.queueRow.children.length, 1);
  assert.match(ui.queueRow.children[0].textContent, /^Claude 대기/);
  assert.equal(gap(ui), 0, "대기 줄까지 보인다");

  // 위로 올려 읽던 사람은 건드리지 않는다.
  ui.chatScroll.scrollTop = 300;
  ui.roomTurnState = queued("t2", "t3");
  ui.renderBusyControls();
  assert.equal(ui.queueRow.children.length, 2);
  assert.equal(ui.chatScroll.scrollTop, 300);
});

test("실행이 실패로 끝나면 끝나지 않은 단계는 실패로 접히고, 성공으로 끝나면 완료로 접힌다(run-end의 ok가 접기까지 이어진다)", () => {
  const foldedStatuses = (ok) => {
    const { ui } = loadUi();
    ui.handleRunEvent(runStart());
    ui.handleRunEvent({ sessionId: "room-a", runId: "r1", agentId: "claude", kind: "step", step: { id: "s1", type: "command", tool: null, target: "npm test", detail: null, status: "running" } });
    ui.handleRunEvent({ sessionId: "room-a", runId: "r1", agentId: "claude", kind: "run-end", ok });
    return ui.makeDoneSteps(ui.liveRuns.get("r1")).byClass("run-step-item").map((row) => row.dataset.stepStatus);
  };
  assert.deepEqual(foldedStatuses(false), ["failed"]);
  assert.deepEqual(foldedStatuses(true), ["done"]);
});
