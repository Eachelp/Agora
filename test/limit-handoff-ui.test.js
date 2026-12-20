"use strict";

// 4단계 H6의 화면과 연결: 제안 메시지(limitHandoff)에 단추가 달리고, 누르면 제안 id만 main으로 가며, preload가 채널을 열고
// 채널이 방에 넘긴다. 화면 선언은 격리된 컨텍스트에서 돌리고 DOM만 대체한다(run-steps-ui.test.js와 같은 방식).
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { rendererDeclarations, readSource } = require("./source-helpers.cjs");
const { makeUiDocument } = require("./regress-ui-dom.cjs");
const { registerConversationChannels } = require("../src/chat/ipc/channels-conversation");

const NOTICE = {
  id: "m7", authorType: "system", author: "system", ts: 1,
  text: "Claude가 한도에 걸렸습니다. @codex에게 넘길까요?",
  limitHandoff: { fromAgentId: "claude", toAgentId: "codex", requestId: "m6" },
};

function load(limitHandoff) {
  const sent = [];
  const notices = [];
  const context = {
    document: makeUiDocument(),
    sessionMeta: { id: "room-1" },
    flashNotice: (text) => notices.push(text),
    window: { chatApi: { limitHandoff: (...args) => { sent.push(args); return limitHandoff(...args); } } },
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("call", "makeLimitHandoffActions", "renderMessage"), context);
  return { context, sent, notices };
}

test("제안 메시지에는 넘기기 단추가 달리고, 합치기·접기가 남겨 두는 알림 단추 클래스를 쓴다", () => {
  const { context } = load(async () => ({ ok: true }));
  const item = context.renderMessage(NOTICE);
  assert.match(item.className, /is-system/);
  const [button] = item.byClass("discussion-summary-button");
  assert.equal(button.textContent, "넘기기");
  assert.equal(item.byClass("bubble")[0].children[0].textContent, NOTICE.text);
  // 칸이 없는 보통 알림에는 단추가 없다.
  const plain = context.renderMessage({ ...NOTICE, limitHandoff: undefined });
  assert.equal(plain.byClass("discussion-summary-button").length, 0);
});

test("누르면 제안 메시지 id만 보내고 눌린 단추는 잠긴다", async () => {
  const { context, sent } = load(async () => ({ ok: true }));
  const [button] = context.renderMessage(NOTICE).byClass("discussion-summary-button");
  button.dispatch("click", { stopPropagation() {} });
  assert.equal(button.disabled, true, "보내는 동안 다시 누를 수 없다");
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(sent, [["room-1", "m7"]]);
  assert.equal(button.textContent, "넘겼습니다");
  assert.equal(button.disabled, true);
});

test("넘기지 못하면 까닭을 알리고 단추를 다시 열어 둔다", async () => {
  const { context, notices } = load(async () => { throw new Error("넘길 참가자를 사용할 수 없습니다."); });
  const [button] = context.renderMessage(NOTICE).byClass("discussion-summary-button");
  button.dispatch("click", { stopPropagation() {} });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(notices, ["넘길 참가자를 사용할 수 없습니다."]);
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, "넘기기");
});

test("preload가 채널을 열고, 채널은 쓰기 가능한 방에서만 제안 id를 방에 넘기며 거절은 오류로 올린다", async () => {
  const preload = readSource("src/chat-preload.js");
  assert.match(preload, /LIMIT_HANDOFF: "chat:limit-handoff"/);
  assert.match(preload, /limitHandoff: \(sessionId, messageId\) => ipcRenderer\.invoke\(INVOKE\.LIMIT_HANDOFF, \{ sessionId, messageId \}\)/);

  const handlers = new Map();
  const asked = [];
  const answers = [{ ok: true }, { ok: false, error: "이미 넘긴 요청입니다." }];
  const room = { sendLimitHandoff: (id) => { asked.push(id); return answers.shift(); } };
  registerConversationChannels({
    ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) },
    wrap: (handler) => async (_event, input) => {
      try { return { ok: true, ...((await handler(input || {})) || {}) }; } catch (error) { return { ok: false, error: error.message }; }
    },
    requireWritableSession: (id) => { if (id !== "r1") throw new Error("쓸 수 없는 방입니다."); },
    getRoom: () => room,
  });
  const invoke = handlers.get("chat:limit-handoff");
  assert.deepEqual(await invoke({}, { sessionId: "r1", messageId: "m7" }), { ok: true });
  assert.deepEqual(await invoke({}, { sessionId: "r1", messageId: "m7" }), { ok: false, error: "이미 넘긴 요청입니다." });
  assert.equal((await invoke({}, { sessionId: "r2", messageId: "m7" })).ok, false);
  assert.deepEqual(asked, ["m7", "m7"], "쓸 수 없는 방은 방에 닿기 전에 막힌다");
});
