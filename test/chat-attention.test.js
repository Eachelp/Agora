"use strict";

// 4단계 A: 알림·주의 표시. 방 메타의 attention(끝남·실패·승인 대기·질문 대기)이 색인에 실려 사이드바가 읽고,
// 채팅 창이 앞에 없을 때만 OS 알림 1건과 작업표시줄 깜박임을 낸다. 그 방을 열면 표시가 사라진다.
// 방은 실제 ChatRoom(reply-now-helpers의 가짜 러너)이라, 이벤트 순서는 읽은 대로가 아니라 시험이 정한다.
// 출처: CodePet src/main.js showChatAttentionNotification, src/chat/chat-ipc.js markAttention·clearAttention (0954842), MIT
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatStore } = require("../src/chat/chat-store");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { createAttention } = require("../src/chat/ipc/attention");
const { makeRoom, settle } = require("./reply-now-helpers.cjs");
const { consensusReply } = require("./discussion-helpers.cjs");
const { readSource } = require("./source-helpers.cjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// 마지막 답 뒤 잠깐(SETTLE_MS) 기다렸다가 그때도 쉬고 있어야 끝난 것으로 본다. 그보다 넉넉히 기다린다.
const PAST_SETTLE = 450;
const tmpRoot = (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-attention-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return root;
};

// ---- 저장소 ----

test("저장소: 주의 표시는 메타와 색인에 남고, 켜고 꺼도 updatedAt·목록 순서를 바꾸지 않는다", (t) => {
  let clock = 1000;
  const store = new ChatStore({ root: tmpRoot(t), now: () => (clock += 10) }).init();
  const older = store.createSession({ title: "먼저" });
  const newer = store.createSession({ title: "나중" });
  const snapshot = () => store.listSessions().map((entry) => [entry.id, entry.updatedAt]);
  const before = snapshot();

  assert.equal(store.setSessionAttention(older.id, "done"), true);
  assert.equal(store.readMeta(older.id).attention, "done");
  assert.equal(store.listSessions().find((entry) => entry.id === older.id).attention, "done");
  assert.equal("attention" in store.listSessions().find((entry) => entry.id === newer.id), false, "표시가 없는 방의 색인에는 칸이 없다");
  assert.equal(store.setSessionAttention(older.id, "done"), false, "같은 표시를 다시 달면 바뀐 것이 없다");
  assert.deepEqual(snapshot(), before, "표시를 달아도 열었을 때 순서가 바뀌지 않는다");

  for (const kind of ["failed", "approval", "question"]) assert.equal(store.setSessionAttention(older.id, kind), true, kind);
  assert.equal(store.setSessionAttention(older.id, "아무거나"), true, "모르는 값은 표시 없음으로 본다");
  assert.equal(store.readMeta(older.id).attention, undefined);
  assert.equal("attention" in store.listSessions().find((entry) => entry.id === older.id), false);
  assert.deepEqual(snapshot(), before);
});

test("저장소: 다시 켤 때 승인·질문 대기 표시는 걷고(카드가 없다), 끝남·실패 표시는 남긴다", (t) => {
  const root = tmpRoot(t);
  const first = new ChatStore({ root }).init();
  const [waiting, asking, done, failed] = ["approval", "question", "done", "failed"].map((kind) => {
    const meta = first.createSession({ title: kind });
    first.setSessionAttention(meta.id, kind);
    return meta.id;
  });
  const reopened = new ChatStore({ root }).init();
  const kinds = Object.fromEntries(reopened.listSessions().map((entry) => [entry.id, entry.attention || null]));
  assert.deepEqual([kinds[waiting], kinds[asking], kinds[done], kinds[failed]], [null, null, "done", "failed"]);
});

// ---- 알림 모듈(실제 방 + 가짜 창·알림) ----

function harness(t, { focused = false, active = "other", on = true } = {}) {
  const store = new ChatStore({ root: tmpRoot(t) }).init();
  const meta = store.createSession({ title: "점검 방" });
  const other = store.createSession({ title: "다른 방" });
  const state = { focused, active: active === "other" ? other.id : meta.id, on, windowOpen: true, notices: [], flashes: 0, flashStops: 0, opened: 0, broadcasts: [] };
  class FakeNotification {
    static isSupported() { return true; }
    constructor(options) { this.options = options; this.closed = false; this.handlers = {}; }
    once(event, handler) { this.handlers[event] = handler; }
    show() { state.notices.push(this); }
    close() { this.closed = true; }
  }
  const win = {
    isDestroyed: () => false, isVisible: () => true, isMinimized: () => false,
    isFocused: () => state.focused, flashFrame: (flag) => { if (flag) state.flashes += 1; else state.flashStops += 1; },
  };
  const rooms = new Map();
  const ctx = {
    options: { electron: { Notification: FakeNotification }, chatAttentionOn: () => state.on },
    store, rooms, shuttingDown: false,
    get chatWindow() { return state.windowOpen ? win : null; },
    getActiveSessionId: () => state.active,
    openWindow: () => { state.opened += 1; },
    broadcast: (channel, payload) => state.broadcasts.push({ channel, payload }),
    sessionsPayload: () => ({ sessions: store.listSessions() }),
  };
  const attention = createAttention(ctx);
  const watch = (room, sessionId = meta.id) => {
    rooms.set(sessionId, room);
    attention.watchAttention(room, sessionId, (event, listener) => room.on(event, listener));
  };
  const mark = (id = meta.id) => store.readMeta(id).attention || null;
  return { store, meta, other, state, attention, watch, mark };
}

test("두 에이전트가 한 메시지에 답하면 마지막 답 뒤에 알림 1건, 표시는 끝남이다", async (t) => {
  const h = harness(t);
  const { room, calls } = makeRoom({ ids: ["claude", "codex"] });
  h.watch(room);
  room.sendUserMessage("둘 다 답해 줘");
  await settle();
  calls[0].finish("첫 답");
  await settle();
  await sleep(PAST_SETTLE);
  assert.equal(h.state.notices.length, 0, "아직 한 에이전트가 일하는 동안에는 알리지 않는다");
  assert.equal(h.mark(), null);
  calls[1].finish("둘째 답");
  await settle();
  assert.equal(h.state.notices.length, 0, "마지막 답이 붙은 바로 그 순간이 아니라 잠깐 쉰 뒤에 본다");
  await sleep(PAST_SETTLE);
  assert.equal(h.state.notices.length, 1);
  assert.equal(h.state.notices[0].options.title, "점검 방 · 끝남");
  assert.match(h.state.notices[0].options.body, /codex/);
  assert.equal(h.mark(), "done");
  assert.equal(h.state.flashes, 1);
  assert.ok(h.state.broadcasts.some((entry) => entry.channel === "chat:sessions-changed"), "사이드바가 바로 다시 그려진다");
});

test("토론은 도는 동안 알리지 않고, 끝난 뒤 1건만 알린다", async (t) => {
  const h = harness(t);
  const { room, calls } = makeRoom({ ids: ["claude", "codex"] });
  h.watch(room);
  room.sendUserMessage("주제");
  await settle();
  calls[0].finish("주제 답");
  await settle();
  calls[1].finish("주제 답 2");
  await sleep(PAST_SETTLE);
  h.state.notices.length = 0; // 토론 앞의 일반 답에서 난 알림은 이 시험의 대상이 아니다
  const discussion = room.startDiscussion({ turnBudget: 6 });
  await settle();
  const answerNext = async () => {
    const call = calls.findLast((entry) => !entry.done);
    call.finish(consensusReply(call.prompt));
    await settle();
  };
  await answerNext();
  await sleep(PAST_SETTLE);
  assert.equal(h.state.notices.length, 0, "토론 한가운데에서 쉬는 듯 보여도 알리지 않는다");
  await answerNext();
  await discussion;
  assert.equal(h.state.notices.length, 0);
  await sleep(PAST_SETTLE);
  assert.equal(h.state.notices.length, 1);
  assert.equal(h.mark(), "done");
});

test("오케스트레이터 실행은 지휘 AI의 마지막 보고 뒤에 알림 1건이다", async (t) => {
  const h = harness(t);
  const { room, calls } = makeRoom({ ids: ["claude", "codex", "agy"], meta: { orchestrator: { enabled: true, leadId: "claude" } } });
  h.watch(room);
  room.sendUserMessage("claude에게 맡겨줘");
  await settle();
  calls[0].finish("@codex 검수해 줘");
  await settle();
  await sleep(PAST_SETTLE);
  assert.equal(h.state.notices.length, 0, "작업자가 일하는 동안");
  calls[1].finish("검수했습니다.");
  await settle();
  await sleep(PAST_SETTLE);
  assert.equal(h.state.notices.length, 0, "지휘 AI가 보고를 읽는 동안");
  calls[2].finish("모두 끝났습니다.\nDONE");
  await settle();
  await sleep(PAST_SETTLE);
  assert.equal(h.state.notices.length, 1);
  assert.equal(h.mark(), "done");
});

test("실패한 답이 섞이면 표시는 실패다", async (t) => {
  const h = harness(t);
  const { room, calls } = makeRoom({ ids: ["claude"] });
  h.watch(room);
  room.sendUserMessage("해 줘");
  await settle();
  calls[0].fail("권한 오류");
  await settle();
  await sleep(PAST_SETTLE);
  assert.equal(h.mark(), "failed");
  assert.equal(h.state.notices[0].options.title, "점검 방 · 실패");
});

test("창이 그 방을 보여 주고 있으면 표시도 알림도 없고, 다른 방을 보고 있으면 표시만 한다(알림·깜박임 없음)", async (t) => {
  const viewing = harness(t, { focused: true, active: "meta" });
  const first = makeRoom({ ids: ["claude"] });
  viewing.watch(first.room);
  first.room.sendUserMessage("해 줘");
  await settle();
  first.calls[0].finish("답");
  await settle();
  await sleep(PAST_SETTLE);
  assert.equal(viewing.mark(), null);
  assert.deepEqual([viewing.state.notices.length, viewing.state.flashes], [0, 0]);

  const elsewhere = harness(t, { focused: true, active: "other" });
  const second = makeRoom({ ids: ["claude"] });
  elsewhere.watch(second.room);
  second.room.sendUserMessage("해 줘");
  await settle();
  second.calls[0].finish("답");
  await settle();
  await sleep(PAST_SETTLE);
  assert.equal(elsewhere.mark(), "done");
  assert.deepEqual([elsewhere.state.notices.length, elsewhere.state.flashes], [0, 0], "창이 앞에 있으면 OS 알림은 없다");
});

test("설정에서 끄면 표시는 남고 OS 알림과 깜박임만 빠진다", async (t) => {
  const h = harness(t, { on: false });
  const { room, calls } = makeRoom({ ids: ["claude"] });
  h.watch(room);
  room.sendUserMessage("해 줘");
  await settle();
  calls[0].finish("답");
  await settle();
  await sleep(PAST_SETTLE);
  assert.equal(h.mark(), "done");
  assert.deepEqual([h.state.notices.length, h.state.flashes], [0, 0]);
});

test("방을 열면 표시가 사라지고, 승인·질문이 아직 떠 있으면 남는다", async (t) => {
  const h = harness(t);
  const { room, calls } = makeRoom({ ids: ["claude"] });
  h.watch(room);
  room.sendUserMessage("해 줘");
  await settle();
  calls[0].finish("답");
  await settle();
  await sleep(PAST_SETTLE);
  assert.equal(h.mark(), "done");
  assert.equal(h.attention.clearAttention(h.meta.id), true);
  assert.equal(h.mark(), null);
  assert.equal(h.attention.clearAttention(h.meta.id), false, "이미 없다");

  h.store.setSessionAttention(h.meta.id, "approval");
  room.pendingApprovals.set("a1", { resolve() {}, payload: { agentId: "claude" } });
  assert.equal(h.attention.clearAttention(h.meta.id), false);
  assert.equal(h.mark(), "approval");
  room.pendingApprovals.clear();
  assert.equal(h.attention.clearAttention(h.meta.id), true, "카드가 없어졌으면 낡은 표시는 걷는다");
});

test("창이 다시 앞으로 오면 보고 있는 방의 표시가 사라지고 사이드바가 다시 그려진다", async (t) => {
  const h = harness(t, { active: "meta" });
  const { room, calls } = makeRoom({ ids: ["claude"] });
  h.watch(room);
  room.sendUserMessage("해 줘");
  await settle();
  calls[0].finish("답");
  await settle();
  await sleep(PAST_SETTLE);
  assert.equal(h.mark(), "done", "창이 뒤에 있는 동안 끝났다");
  h.state.broadcasts.length = 0;
  h.attention.clearActiveAttention();
  assert.equal(h.state.flashStops, 1, "앞으로 오면 작업표시줄 깜박임도 멈춘다");
  assert.equal(h.mark(), null);
  assert.equal(h.state.broadcasts.at(-1).payload.sessions.find((entry) => entry.id === h.meta.id).attention, undefined);
});

test("지휘 AI가 사용자에게 되물으며 끝나도 알림 1건이다(오케스트레이션은 그 자리에서 닫힌다)", async (t) => {
  const h = harness(t);
  const { room, calls } = makeRoom({ ids: ["claude", "codex"], meta: { orchestrator: { enabled: true, leadId: "claude" } } });
  h.watch(room);
  room.sendUserMessage("claude에게 맡겨줘");
  await settle();
  calls[0].finish("범위를 알려 주세요.\nASK_USER: 어느 범위로 할까요?");
  await settle();
  await sleep(PAST_SETTLE);
  assert.equal(h.state.notices.length, 1);
  assert.equal(h.mark(), "done");
});

test("차례가 끝난 뒤에도 단위 정리(폴더 확인)가 300ms를 넘겨 이어지면, 쉬어진 때 다시 보고 표시한다", async (t) => {
  const h = harness(t);
  const { room, calls } = makeRoom({ ids: ["claude", "codex"], meta: { permissionMode: "workspace-write", workspace: tmpRoot(t) } });
  // 독립 발언 단위는 끝난 뒤 폴더 계약을 본다. 그동안 방은 쉬지 않고, 단위가 빠진 뒤에는 turn-state도 busy도 오지 않는다.
  room.reportFolderContractBreaches = () => sleep(600);
  h.watch(room);
  room.sendUserMessage({ text: "각자 따로 만들어 줘", independent: true });
  await settle();
  for (const call of calls) call.finish("답");
  await sleep(PAST_SETTLE);
  assert.equal(room.isIdle(), false, "시험이 만든 상황: 아직 단위 정리 중");
  assert.equal(h.state.notices.length, 0);
  await sleep(600);
  assert.equal(h.state.notices.length, 1);
  assert.equal(h.mark(), "done");
});

test("표시를 걷다 저장이 실패해도 방을 여는 길을 막지 않는다", (t) => {
  const h = harness(t);
  h.store.setSessionAttention(h.meta.id, "done");
  h.store.setSessionAttention = () => { throw new Error("disk full"); };
  const warn = t.mock.method(console, "warn", () => {});
  const { room } = makeRoom({ ids: ["claude"] });
  h.watch(room);
  assert.equal(h.attention.clearAttention(h.meta.id), false);
  assert.doesNotThrow(() => h.attention.clearActiveAttention());
  assert.ok(warn.mock.callCount() >= 1);
});

test("승인·질문을 기다리면 알림 1건과 표시를 내고, 풀리면 표시가 걷힌다(같은 상태가 되풀이돼도 알림은 늘지 않는다)", (t) => {
  const h = harness(t);
  const handlers = {};
  const fake = {
    pendingApprovals: new Map(), questions: [], activeRuns: 1, discussionActive: false, discussionRequested: false,
    on: (event, listener) => { (handlers[event] ||= []).push(listener); },
    emit: (event, ...args) => (handlers[event] || []).forEach((listener) => listener(...args)),
    isIdle: () => false, hasPendingQuestion: () => fake.questions.length > 0,
    pendingApprovalList: () => [...fake.pendingApprovals.values()].map((entry) => entry.payload),
    pendingUserQuestionList: () => fake.questions,
    findAgent: (id) => ({ id, name: id === "claude" ? "Claude" : id }),
  };
  h.watch(fake);

  fake.pendingApprovals.set("a1", { payload: { agentId: "claude" } });
  fake.emit("approval-request", { agentId: "claude" });
  fake.emit("approval-wait");
  fake.emit("approval-wait");
  assert.equal(h.mark(), "approval");
  assert.equal(h.state.notices.length, 1);
  assert.equal(h.state.notices[0].options.title, "점검 방 · 승인 대기");
  assert.match(h.state.notices[0].options.body, /Claude/);
  assert.equal(h.state.flashes, 1);

  fake.pendingApprovals.clear();
  fake.emit("approval-wait");
  assert.equal(h.mark(), null, "승인이 처리되면 표시가 걷힌다");

  fake.questions = [{ questionId: "q1", agentId: "codex", status: "pending" }];
  fake.emit("user-question", fake.questions[0]);
  fake.emit("user-question", fake.questions[0]);
  assert.equal(h.mark(), "question");
  assert.equal(h.state.notices.length, 2);
  assert.equal(h.state.notices[1].options.title, "점검 방 · 질문 대기");
  assert.equal(h.state.notices[0].closed, true, "같은 방의 새 알림은 앞 알림을 대신한다");
  fake.questions = [];
  fake.emit("user-question", { questionId: "q1", status: "answered" });
  assert.equal(h.mark(), null);
});

test("방이 아직 쉬지 않으면(토론 중·남은 차례) 끝났다고 하지 않고, 쉬어진 뒤 상태 알림에서 표시한다", async (t) => {
  const h = harness(t);
  const handlers = {};
  const fake = {
    pendingApprovals: new Map(), activeRuns: 0, discussionActive: true, discussionRequested: false,
    on: (event, listener) => { (handlers[event] ||= []).push(listener); },
    emit: (event, ...args) => (handlers[event] || []).forEach((listener) => listener(...args)),
    isIdle: () => true, hasPendingQuestion: () => false, findAgent: () => ({ name: "Claude" }),
    pendingApprovalList: () => [], pendingUserQuestionList: () => [],
  };
  h.watch(fake);
  fake.emit("message", { authorType: "agent", author: "claude", text: "답" });
  fake.emit("busy", false);
  await sleep(PAST_SETTLE);
  assert.equal(h.mark(), null, "토론이 아직 끝나지 않았다");
  fake.discussionActive = false;
  fake.emit("turn-state", {});
  await sleep(PAST_SETTLE);
  assert.equal(h.mark(), "done");
});

test("알림을 누르면 채팅 창을 연다", async (t) => {
  const h = harness(t);
  const { room, calls } = makeRoom({ ids: ["claude"] });
  h.watch(room);
  room.sendUserMessage("해 줘");
  await settle();
  calls[0].finish("답");
  await settle();
  await sleep(PAST_SETTLE);
  h.state.notices[0].handlers.click();
  assert.equal(h.state.opened, 1);
});

// ---- 실제 앱처럼(createChatFeature) ----

test("앱 전체: 창이 뒤에 있는 동안 끝난 방에 표시가 붙고, 방을 열거나 창이 앞으로 오면 사라진다", async (t) => {
  const records = ["claude"].map((id) => ({
    id, name: id, color: "#333333", aliases: [id], status: "cli", reason: "", commandPath: null, needsShell: false,
    version: "1.0.0", models: ["default"], modelOptions: [{ id: "default", label: "default", efforts: ["medium"] }],
    efforts: ["medium"], allowCustomModel: false, supportsImages: false,
    permissions: Object.fromEntries(["chat", "workspace-read", "workspace-write"].map((mode) => [mode, { supported: true, enforcement: "tool-policy" }])),
    guiInstalled: false, authStatus: "authenticated", authReason: "", installUrl: null, loginCommand: null,
  }));
  const handlers = new Map();
  const sent = [];
  const win = { focused: false, listeners: {}, flashes: 0 };
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { send: (channel, payload) => sent.push({ channel, payload }) };
      this.isDestroyed = () => false;
      this.isMinimized = () => false;
      this.isVisible = () => true;
      this.isFocused = () => win.focused;
      this.flashFrame = (flag) => { if (flag) win.flashes += 1; };
      this.on = (event, listener) => { (win.listeners[event] ||= []).push(listener); };
      for (const name of ["show", "focus", "restore", "once", "setMenuBarVisibility", "loadFile", "close"]) this[name] = () => {};
    }
  }
  const shown = [];
  class FakeNotification {
    static isSupported() { return true; }
    constructor(options) { this.options = options; }
    once() {}
    show() { shown.push(this.options); }
    close() {}
  }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-attention-ipc-")));
  const feature = createChatFeature({
    electron: {
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} },
      dialog: {}, BrowserWindow: FakeBrowserWindow, shell: {}, Notification: FakeNotification,
    },
    storeRoot: root,
    capabilities: { defs: records.map((record) => ({ id: record.id })), getRecord: (id) => records.find((record) => record.id === id) || null, discover: async () => records },
    runAgent: () => ({ promise: Promise.resolve({ ok: true, text: "끝냈습니다." }), cancel: () => {} }),
    chatAttentionOn: () => true,
  });
  feature.registerIpcHandlers();
  feature.openWindow();
  t.after(() => {
    feature.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const invoke = (channel, input = {}) => handlers.get(channel)({}, input);
  const rowOf = (payload, id) => Object.values(payload.sessionsByProject).flat().find((entry) => entry.id === id);
  const lastPayload = () => sent.filter((entry) => entry.channel === "chat:sessions-changed").at(-1).payload;
  const finishReply = async (sessionId, text) => {
    const answered = sent.filter((entry) => entry.channel === "chat:message" && entry.payload.message.authorType === "agent").length;
    const result = await invoke("chat:send", { sessionId, text });
    assert.equal(result.ok, true, result.error);
    for (let i = 0; i < 100 && sent.filter((entry) => entry.channel === "chat:message" && entry.payload.message.authorType === "agent").length === answered; i += 1) await sleep(20);
    await sleep(PAST_SETTLE);
  };

  const first = await invoke("chat:projects:create", { name: "하나" });
  const roomA = first.session.meta.id;
  const second = await invoke("chat:projects:create", { name: "둘" });
  const roomB = second.session.meta.id; // 지금 보는 방

  win.focused = true;
  await finishReply(roomA, "해 줘");
  assert.equal(rowOf(lastPayload(), roomA).attention, "done", "다른 방을 보는 동안 끝났다");
  assert.deepEqual([shown.length, win.flashes], [0, 0], "창이 앞에 있으면 OS 알림은 없다");
  const selected = await invoke("chat:sessions:select", { sessionId: roomA });
  assert.equal(rowOf(selected, roomA).attention, undefined, "방을 열면 표시가 사라진다");

  win.focused = false;
  await finishReply(roomA, "한 번 더");
  assert.equal(rowOf(lastPayload(), roomA).attention, "done", "창이 뒤에 있는 동안 보던 방이 끝났다");
  assert.equal(shown.length, 1);
  assert.equal(win.flashes, 1);
  win.focused = true;
  for (const listener of win.listeners.focus) listener();
  assert.equal(rowOf(lastPayload(), roomA).attention, undefined, "창이 앞으로 오면 보던 방의 표시가 사라진다");
  assert.notEqual(roomB, roomA);
});

// ---- 연결(main·설정 창) ----

test("끄는 스위치: 설정 창 일반 탭의 채팅 구역 끝에 한 줄, settings.json 맨 위의 chatAttention(없으면 켜짐)", () => {
  const main = readSource("src/main.js");
  const html = readSource("src/settings.html");
  const settings = readSource("src/settings.js");
  assert.match(main, /chatAttentionOn: \(\) => readSettings\(\)\.chatAttention !== false/);
  assert.match(main, /typeof next\.chatAttention === "boolean"\) patch\.chatAttention = next\.chatAttention/);
  assert.match(main, /chatAttention: settings\.chatAttention !== false/);
  assert.match(main, /electron: \{[^}]*\bNotification\b[^}]*\}/);
  assert.match(settings, /\$\("#chat-attention"\)\.checked = state\.chatAttention !== false/);
  assert.match(settings, /chatAttention: \$\("#chat-attention"\)\.checked/);
  const section = html.slice(html.indexOf('aria-labelledby="chat-behavior-title"'));
  const chatSection = section.slice(0, section.indexOf("</section>"));
  assert.match(chatSection, /id="show-awaiting"/);
  assert.ok(chatSection.indexOf('id="chat-attention"') > chatSection.indexOf('id="show-awaiting"'), "답변 대기 표시 아래, 구역 끝에 놓는다");
  assert.equal((chatSection.match(/class="switch-row"/g) || []).length, 3, "답변 대기 표시, 알림, CLI 세션 이어 쓰기(4단계 G)");
});
