"use strict";

// 4단계 E1: 자유 토론의 합의 규칙. CONCLUDE는 제안이고 나머지 전원이 AGREE해야 끝난다.
// PASS는 동의가 아니고, 새 의견 없이 한 바퀴가 돌면 결론 없이 끝낸다. 구조화 토론은 이 규칙을 쓰지 않는다.
// 출처: CodePet 커밋 db2f01d (MIT)의 규칙을 Agora의 자유 토론(턴 예산·사용 한도 제외)에 맞춘 것.

const test = require("node:test");
const assert = require("node:assert/strict");
const { ChatRoom } = require("../src/chat/chat-room");
const { AGREE, CONCLUDE, PROPOSAL_LINE } = require("./discussion-helpers.cjs");

const PASS = "[[CODEPET_DISCUSSION:PASS]]";
const CONTINUE = "[[CODEPET_DISCUSSION:CONTINUE]]";
const ids = ["claude", "codex", "agy"];

// replies[id]는 그 참가자의 차례별 답 목록이다. 다 쓰면 마지막 답을 되풀이한다.
async function discuss(replies, { count = 2, turnBudget = 10 } = {}) {
  const queues = Object.fromEntries(Object.entries(replies).map(([id, list]) => [id, [...list]]));
  const calls = [];
  let started = false;
  const room = new ChatRoom({
    agents: ids.slice(0, count).map((id) => ({ id, name: id, aliases: [id], available: true, enabled: true })),
    runAgent: ({ agent, prompt }) => {
      if (!started) return { promise: Promise.resolve({ ok: true, text: "주제 답" }), cancel: () => {} };
      const queue = queues[agent.id];
      const text = queue.length > 1 ? queue.shift() : queue[0];
      calls.push({ agentId: agent.id, prompt });
      const value = typeof text === "object" ? text : { ok: true, text };
      return { promise: Promise.resolve(value), cancel: () => {} };
    },
  });
  room.sendUserMessage("주제");
  await room.waitForIdle();
  started = true;
  const result = await room.startDiscussion({ turnBudget });
  const meta = room.messages.findLast((message) => message.discussionMeta).discussionMeta;
  const notice = room.messages.findLast((message) => message.discussionMeta).text;
  return { result, meta, notice, calls };
}

test("CONCLUDE 한 번으로는 끝나지 않고, 나머지가 AGREE하면 그때 끝난다", async () => {
  const { result, meta, calls } = await discuss({ claude: [`결론입니다 ${CONCLUDE}`], codex: [`동의 ${AGREE}`] });
  assert.equal(result.completed, 2);
  assert.equal(result.concluded, true);
  assert.equal(meta.reason, "concluded");
  assert.equal(meta.incomplete, false);
  assert.doesNotMatch(calls[0].prompt, new RegExp(PROPOSAL_LINE));
  assert.match(calls[1].prompt, new RegExp(PROPOSAL_LINE), "제안이 걸린 뒤의 차례에는 동의·수정을 고르라고 알린다");
});

test("PASS는 동의로 세지 않는다: 참가자 한 명이 PASS하면 제안이 있어도 끝나지 않는다", async () => {
  const { result, meta } = await discuss(
    { claude: [`결론 ${CONCLUDE}`, `동의 ${AGREE}`], codex: [`동의 ${AGREE}`], agy: [PASS] },
    { count: 3 },
  );
  assert.equal(result.concluded, false);
  assert.equal(meta.reason, "no-consensus");
});

test("CONTINUE가 나오면 제안과 동의가 모두 지워지고, 다시 제안해 전원이 동의해야 끝난다", async () => {
  const { result, calls } = await discuss({
    claude: [`결론 ${CONCLUDE}`, `다시 결론 ${CONCLUDE}`],
    codex: [`아니요 ${CONTINUE}`, `동의 ${AGREE}`],
  });
  assert.equal(result.completed, 4);
  assert.equal(result.concluded, true);
  assert.doesNotMatch(calls[2].prompt, new RegExp(PROPOSAL_LINE), "수정이 나온 뒤에는 제안이 걸려 있지 않다");
});

test("새 의견 없이 한 바퀴가 돌면 결론 없이 끝낸다(예산이 남아 있어도)", async () => {
  const { result, meta, notice } = await discuss({ claude: [`의견 ${CONTINUE}`, PASS], codex: [PASS] });
  assert.equal(result.completed, 3);
  assert.equal(result.concluded, false);
  assert.equal(meta.reason, "no-consensus");
  assert.equal(result.truncated, false);
  assert.equal(meta.concluded, false);
  assert.equal(meta.incomplete, true, "결론이 없으니 결론 종합에는 미완성으로 알린다");
  assert.match(notice, /결론 없이/);
});

test("사용 한도로 빠진 참가자는 합의에서 뺀다: 남은 둘이 제안과 동의를 마치면 끝난다", async () => {
  const limited = { ok: false, error: "rate limit", stopReason: "PROVIDER_RATE_LIMITED" };
  const { result, meta } = await discuss(
    { claude: [`결론 ${CONCLUDE}`], codex: [`동의 ${AGREE}`], agy: [limited] },
    { count: 3 },
  );
  assert.equal(result.completed, 3, "한도로 빠진 세 번째 차례까지 돈 뒤에 끝난다");
  assert.equal(result.concluded, true);
  assert.equal(meta.reason, "concluded");
});

test("한도가 아닌 이유로 연달아 실패하는 참가자가 있으면 새 의견이 없는 것으로 보고 예산 전에 결론 없이 끝낸다", async () => {
  const broken = { ok: false, error: "auth failed" };
  const { result, meta } = await discuss(
    { claude: [`결론 ${CONCLUDE}`, `동의 ${AGREE}`], codex: [`동의 ${AGREE}`], agy: [broken] },
    { count: 3, turnBudget: 12 },
  );
  assert.equal(result.concluded, false);
  assert.equal(meta.reason, "no-consensus");
  assert.equal(meta.incomplete, true, "응답 실패가 있으니 미완성으로 알린다");
  assert.equal(result.completed, 6, "agy가 두 번 연달아 실패한 차례에서 한 바퀴가 돈 것으로 보고 끝난다(예산 12 전)");
});

test("제안 없이 모두 AGREE만 해도 합의가 아니다: 한 바퀴가 돌면 결론 없이 끝난다", async () => {
  const { result, meta, notice } = await discuss({ claude: [`동의 ${AGREE}`], codex: [`동의 ${AGREE}`] });
  assert.equal(result.completed, 2);
  assert.equal(result.concluded, false);
  assert.equal(meta.reason, "no-consensus");
  assert.match(notice, /결론 없이/);
});
