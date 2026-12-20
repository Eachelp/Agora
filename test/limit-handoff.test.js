"use strict";

// 4단계 H6 한도 넘기기 제안: 자유 대화에서 이름으로 부른 참가자가 사용 한도에 걸리면, 방이 "다른 참가자에게 넘길까요?"를
// 한 줄(시스템 메시지의 limitHandoff 칸)로 묻는다. 자동으로 부르지 않고, 사용자가 누르면 사용자가 직접 보낸 것과 같은 길
// (sendUserMessage)로 같은 요청을 그 참가자에게 보낸다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { ChatRoom } = require("../src/chat/chat-room");
const { GROUP_ALIASES } = require("../src/chat/chat-agents");
const { parseMentions, retargetMention } = require("../src/chat/chat-mention");

const LIMITED = { ok: false, rateLimited: true, stopReason: "PROVIDER_RATE_LIMITED", error: "사용 한도에 도달했습니다." };

function makeAgents(patch = {}) {
  return [
    { id: "claude", name: "Claude", aliases: ["claude"], available: true, enabled: true },
    { id: "codex", name: "GPT", aliases: ["gpt", "codex"], available: true, enabled: true },
    { id: "agy", name: "Gemini", aliases: ["gemini", "agy"], available: true, enabled: true },
  ].map((agent) => ({ ...agent, ...(patch[agent.id] || {}) }));
}

// replies[id]에 든 결과를 차례로 쓰고, 없으면 평범한 답을 한다.
function makeRoom(replies = {}, agents = makeAgents(), extra = {}) {
  const calls = [];
  const room = new ChatRoom({
    ...extra,
    agents,
    runAgent: ({ agent }) => {
      calls.push(agent.id);
      const next = replies[agent.id]?.shift() ?? { ok: true, text: `${agent.id} 답` };
      return { promise: Promise.resolve(next), cancel: () => {} };
    },
  });
  return { room, calls };
}

async function settle(room) {
  await room.waitForIdle();
  await new Promise((resolve) => setImmediate(resolve));
}

const noticesOf = (room) => room.messages.filter((message) => message.limitHandoff);

test("이름으로 부른 참가자가 한도에 걸리면 오류 말풍선 뒤에 넘길지 한 줄로 묻고, 자동으로 부르지 않는다", async () => {
  const { room, calls } = makeRoom({ claude: [LIMITED] });
  const request = room.sendUserMessage("@claude 이 로그를 정리해 줘");
  await settle(room);

  const [notice] = noticesOf(room);
  assert.equal(notice.authorType, "system");
  // 채팅 머리의 참가자 칩(renderer/chat/agents.js)과 같은 이름이다: 별칭 첫 번째(@gpt)가 아니라 @id(@codex).
  assert.equal(notice.text, "Claude가 한도에 걸렸습니다. @codex에게 넘길까요?");
  assert.deepEqual(notice.limitHandoff, { fromAgentId: "claude", toAgentId: "codex", requestId: request.id });
  const failure = room.messages.findIndex((message) => message.error && message.author === "claude");
  assert.ok(failure >= 0 && failure < room.messages.indexOf(notice), "한도 오류 말풍선이 먼저, 제안이 그 뒤에 온다");
  assert.deepEqual(calls, ["claude"], "누르기 전에는 아무도 더 부르지 않는다");
});

test("누르면 같은 요청이 그 참가자 한 명에게만, 첨부·스킬과 함께 사용자가 보낸 메시지로 간다", async () => {
  const { room, calls } = makeRoom({ claude: [LIMITED] });
  const attachment = { id: "abc", name: "a.txt", mime: "text/plain", size: 3, kind: "text" };
  const skill = { name: "review", provider: "claude" };
  room.sendUserMessage({ text: "@claude야 이 로그를 정리해 줘", attachments: [attachment], skills: [skill] });
  await settle(room);
  const [notice] = noticesOf(room);

  assert.deepEqual(room.sendLimitHandoff(notice.id), { ok: true });
  await settle(room);

  const resent = room.messages.filter((message) => message.authorType === "user").at(-1);
  assert.equal(resent.text, "@gpt야 이 로그를 정리해 줘");
  assert.deepEqual(parseMentions(resent.text, room.agents, GROUP_ALIASES), ["codex"]);
  assert.equal(resent.turnRootId, resent.id, "사용자가 직접 보낸 메시지와 같은 길(sendUserMessage)을 지났다");
  assert.deepEqual(resent.attachments, [attachment]);
  assert.deepEqual(resent.skills, [skill]);
  assert.deepEqual(calls, ["claude", "codex"]);
  assert.ok(room.messages.some((message) => message.author === "codex" && message.text === "codex 답"));
});

test("같은 제안은 한 번만 보낸다(방을 옮겼다 돌아오거나 앱을 다시 켜 기록에서 되살린 방에서도 같은 요청이 두 번 가지 않는다)", async () => {
  const { room, calls } = makeRoom({ claude: [LIMITED] });
  room.sendUserMessage("@claude 해 줘");
  await settle(room);
  const [notice] = noticesOf(room);
  assert.deepEqual(room.sendLimitHandoff(notice.id), { ok: true });
  const again = room.sendLimitHandoff(notice.id);
  assert.equal(again.ok, false);
  assert.match(again.error, /이미 넘긴/);
  await settle(room);
  assert.equal(room.messages.filter((message) => message.authorType === "user").length, 2);
  assert.deepEqual(calls, ["claude", "codex"]);

  const restored = makeRoom({}, makeAgents(), { initialMessages: room.messages });
  const afterRestart = restored.room.sendLimitHandoff(notice.id);
  assert.equal(afterRestart.ok, false);
  assert.match(afterRestart.error, /이미 넘긴/);
  assert.deepEqual(restored.calls, [], "다시 켠 뒤에도 같은 요청을 다시 보내지 않는다");
});

test("한도에서 풀려 답한 참가자는 곧바로 다시 권할 수 있다", async () => {
  // claude 한도 -> claude가 다시 정상 답 -> gpt 한도: claude는 방금 답했으니 gpt의 넘길 곳이 된다.
  const { room } = makeRoom({ claude: [LIMITED, { ok: true, text: "claude 답" }], codex: [LIMITED] }, makeAgents({ agy: { available: false } }));
  room.sendUserMessage("@claude A");
  await settle(room);
  room.sendUserMessage("@claude B");
  await settle(room);
  assert.ok(room.messages.some((message) => message.author === "claude" && message.text === "claude 답"), "claude가 풀려 답했다");
  room.sendUserMessage("@gpt C");
  await settle(room);
  const last = noticesOf(room).at(-1);
  assert.equal(last.limitHandoff.fromAgentId, "codex");
  assert.equal(last.limitHandoff.toAgentId, "claude");
});

test("지휘 AI가 켜진 방에서 지휘 AI가 한도에 걸린 것은 제안하지 않는다(지휘를 일으킨 요청은 사용자가 이름으로 부른 한 번이 아니다)", async () => {
  const meta = { orchestrator: { enabled: true, leadId: "claude" } };
  for (const text of ["@claude 이거 해 줘", "이거 해 줘"]) {
    const { room } = makeRoom({ claude: [LIMITED] }, makeAgents(), { meta });
    room.sendUserMessage(text);
    await settle(room);
    assert.ok(room.messages.some((message) => message.error && message.author === "claude"), `${text}: 지휘 AI가 한도에 걸렸다`);
    assert.deepEqual(noticesOf(room), [], text);
  }
});

test("제안하지 않는 경우: 모두를 부른 메시지, 둘 이상을 부른 메시지, 넘길 참가자가 없을 때", async () => {
  const cases = [
    ["멘션 없는 메시지(전원이 이미 받았다)", "이거 봐줘", makeAgents()],
    ["@모두", "@모두 이거 봐줘", makeAgents()],
    ["둘을 부른 메시지(나머지가 이미 답한다)", "@claude @gpt 의견 줘", makeAgents()],
    ["꺼졌거나 쓸 수 없는 참가자뿐", "@claude 이거 봐줘", makeAgents({ codex: { enabled: false }, agy: { available: false } })],
  ];
  for (const [label, text, agents] of cases) {
    const { room } = makeRoom({ claude: [LIMITED] }, agents);
    room.sendUserMessage(text);
    await settle(room);
    assert.deepEqual(noticesOf(room), [], label);
  }
});

test("AI가 이어 부른 차례(연쇄 호출)가 한도에 걸린 것은 사용자의 요청이 아니라서 제안하지 않는다", async () => {
  // claude -> gpt -> claude로 돌아온 두 번째 claude 차례의 뿌리 메시지는 `@claude` 하나만 부른 사용자 메시지다. 연쇄라서 제안하지 않는다.
  const { room } = makeRoom({
    claude: [{ ok: true, text: "@gpt 이어서 확인해 줘" }, LIMITED],
    codex: [{ ok: true, text: "@claude 마무리해 줘" }],
  });
  room.sendUserMessage("@claude 시작해 줘");
  await settle(room);
  assert.ok(room.messages.some((message) => message.error && message.author === "claude"), "연쇄로 다시 불린 claude가 한도에 걸렸다");
  assert.deepEqual(noticesOf(room), []);
});

test("한도에 걸린 참가자는 한동안 다시 제안하지 않아 둘이 서로를 권하지 않는다", async () => {
  // 셋: claude 한도 -> gpt 제안 -> 누르면 gpt도 한도 -> claude가 아니라 gemini를 권한다.
  const three = makeRoom({ claude: [LIMITED], codex: [LIMITED] });
  three.room.sendUserMessage("@claude 해 줘");
  await settle(three.room);
  three.room.sendLimitHandoff(noticesOf(three.room)[0].id);
  await settle(three.room);
  const second = noticesOf(three.room)[1];
  assert.equal(second.limitHandoff.fromAgentId, "codex");
  assert.equal(second.limitHandoff.toAgentId, "agy");

  // 둘뿐이면 다시 권할 곳이 없다.
  const two = makeRoom({ claude: [LIMITED], codex: [LIMITED] }, makeAgents({ agy: { available: false } }));
  two.room.sendUserMessage("@claude 해 줘");
  await settle(two.room);
  two.room.sendLimitHandoff(noticesOf(two.room)[0].id);
  await settle(two.room);
  assert.equal(noticesOf(two.room).length, 1);
});

test("넘길 수 없으면 오류만 돌려주고 아무것도 보내지 않는다", async () => {
  const { room, calls } = makeRoom({ claude: [LIMITED] });
  room.sendUserMessage("@claude 해 줘");
  await settle(room);
  const [notice] = noticesOf(room);
  const before = room.messages.length;

  assert.equal(room.sendLimitHandoff("nope").ok, false);
  assert.equal(room.sendLimitHandoff(room.messages[0].id).ok, false, "제안이 아닌 메시지는 거절한다");
  room.findAgent("codex").enabled = false;
  const refused = room.sendLimitHandoff(notice.id);
  assert.equal(refused.ok, false);
  assert.match(refused.error, /사용할 수 없습니다/);
  assert.equal(room.messages.length, before);
  assert.deepEqual(calls, ["claude"]);
});

const AGENTS = makeAgents();

test("retargetMention: 한도에 걸린 참가자를 부른 자리만 새 참가자의 별칭으로 바꾼다", () => {
  assert.equal(retargetMention("@claude 이거 봐줘", AGENTS, "claude", "codex"), "@gpt 이거 봐줘");
  assert.equal(retargetMention("@claude야 이거 봐줘", AGENTS, "claude", "codex"), "@gpt야 이거 봐줘", "조사는 남긴다");
  assert.equal(retargetMention("먼저 @claude 가 보고 @claude 가 고쳐 줘", AGENTS, "claude", "agy"), "먼저 @gemini 가 보고 @gemini 가 고쳐 줘");
  assert.equal(retargetMention("@gpt 와 @claude 비교", AGENTS, "claude", "agy"), "@gpt 와 @gemini 비교", "다른 참가자의 호출은 건드리지 않는다");
});

test("retargetMention: 코드 속 @claude와 이메일은 호출이 아니므로 그대로 둔다", () => {
  const text = "`@claude` 와 me@claude.com\n```\n@claude\n```\n@claude 해 줘";
  assert.equal(retargetMention(text, AGENTS, "claude", "codex"), "`@claude` 와 me@claude.com\n```\n@claude\n```\n@gpt 해 줘");
  assert.equal(retargetMention("@claudette 안녕", AGENTS, "claude", "codex"), "@claudette 안녕");
});
