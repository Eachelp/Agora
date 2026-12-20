"use strict";

// 4단계 G: 일반 대화 차례의 Claude는 CLI 세션을 이어받고(Codex는 test/cli-sessions-codex.test.js), 두 번째 차례부터 프롬프트에는 달라진 것만 싣는다.
// 지문이 하나라도 다르거나 방 기록이 바뀌었으면 세션을 버리고 지금처럼 전체를 보낸다. 이어받기가 실패하면 그 자리에서 전체 프롬프트로 한 번 더 돈다.

const test = require("node:test");
const assert = require("node:assert/strict");

const { buildAgentPrompt } = require("../src/chat/chat-prompt");
const { createCliSessions, withResumeFallback } = require("../src/chat/cli-sessions");
const { ChatRoom } = require("../src/chat/chat-room");

const SESSION = "6b33e44c-41a4-4692-a633-2f52c6b99a41";
const AGENTS = [
  { id: "claude", name: "Claude", aliases: ["claude"], available: true, enabled: true },
  { id: "codex", name: "Codex", aliases: ["codex"], available: true, enabled: true },
];
const CLAUDE = AGENTS[0];

function fakeStore(initial = {}) {
  let meta = { id: "room-1", ...initial };
  return {
    readMeta: () => meta,
    updateMeta: (id, patch) => { meta = { ...meta, ...patch }; return meta; },
    get meta() { return meta; },
  };
}

const user = (id, text, extra = {}) => ({ id, authorType: "user", author: "user", authorName: "User", text, ...extra });
const agentMsg = (id, author, text, extra = {}) => ({ id, authorType: "agent", author, text, ...extra });

function argsFor(messages, overrides = {}) {
  return {
    agent: { ...CLAUDE, model: "haiku", effort: "low" },
    agents: AGENTS,
    messages,
    permissionMode: "chat",
    rulesContext: "문서는 한국어로 쓴다",
    projectContext: "프로젝트: 시험용",
    ...overrides,
  };
}

function setup({ on = true, meta } = {}) {
  const store = fakeStore(meta);
  const sessions = createCliSessions({ store, roomId: "room-1", isOn: () => on });
  return { store, sessions };
}

const plan = (sessions, messages, overrides, raw = messages, workspace = "D:/work") => sessions.plan(argsFor(messages, overrides), { rawMessages: raw, workspace });

test("이어받기 대상이 아닌 차례는 계획이 없다(끈 설정, Claude·Codex 아닌 공급자, 토론·지휘·전달·종합·쉽게 설명)", () => {
  const messages = [user("m1", "안녕")];
  const { sessions } = setup();
  assert.ok(plan(sessions, messages), "일반 대화 차례는 계획이 있다");
  assert.equal(plan(setup({ on: false }).sessions, messages), null);
  assert.equal(plan(sessions, messages, { agent: { id: "agy", name: "AGY" } }), null);
  assert.equal(plan(sessions, messages, { agent: { id: "gemini", name: "Gemini" } }), null);
  for (const extra of [
    { discussion: { turn: 1, maxTurns: 3 } },
    { discussionSummary: { record: false } },
    { simplifyMeta: { fromAgentId: "codex", text: "x" } },
    { orchestration: { role: "lead", leadId: "claude" } },
    { orchestration: { role: "worker", leadId: "codex" } },
    { handoff: { intent: "REVIEW_OPINION", text: "x" } },
  ]) assert.equal(plan(sessions, messages, extra), null, Object.keys(extra)[0]);
});

test("첫 차례는 전체 프롬프트로 새 세션을 만들고, 답이 기록된 뒤 저장하면 다음 차례는 차이만 싣는다", () => {
  const { store, sessions } = setup();
  const first = [user("m1", "첫 질문")];
  const p1 = plan(sessions, first);
  assert.equal(p1.resume, null);
  assert.equal(p1.prompt, buildAgentPrompt(argsFor(first)), "전체 프롬프트는 지금과 글자 하나 다르지 않다");
  assert.equal(p1.lastMessageId, "m1");
  assert.equal(store.meta.cliSessions, undefined, "저장은 답이 기록된 뒤에 한다");

  sessions.save("claude", { sessionId: SESSION, lastMessageId: p1.lastMessageId, fingerprint: p1.fingerprint, runId: "r-1" });
  assert.deepEqual(store.meta.cliSessions.claude, { sessionId: SESSION, lastMessageId: "m1", fingerprint: p1.fingerprint, runId: "r-1" });

  const second = [
    user("m1", "첫 질문"),
    agentMsg("m2", "claude", "첫 답", { runId: "r-1" }),
    agentMsg("m3", "codex", "다른 참가자의 말"),
    user("m4", "둘째 질문", { skills: [{ block: "=== 스킬 지침 ===" }] }),
  ];
  const p2 = plan(sessions, second, { memoryBlock: "- [결정] 한국어로 쓴다" });
  assert.equal(p2.resume.sessionId, SESSION);
  const delta = p2.resume.prompt;
  assert.match(delta, /\[@codex\] 다른 참가자의 말/, "그 사이 다른 참가자의 발언");
  assert.match(delta, /\[User\] 둘째 질문/);
  assert.match(delta, /=== 스킬 지침 ===/, "스킬 지침");
  assert.match(delta, /- \[결정\] 한국어로 쓴다/, "이번 차례에 고른 기억");
  assert.doesNotMatch(delta, /첫 질문|첫 답/, "세션이 이미 아는 것은 다시 싣지 않는다");
  assert.doesNotMatch(delta, /문서는 한국어로 쓴다|프로젝트: 시험용|참가자:/, "규칙·프로젝트 맥락·명단은 다시 싣지 않는다");
  assert.match(delta, /지금 "@claude"로서 답할 차례입니다\./);
  assert.ok(p2.prompt.includes("첫 질문") && p2.prompt.includes("문서는 한국어로 쓴다"), "전체 프롬프트도 함께 있다(이어받기가 실패했을 때)");
  assert.equal(p2.lastMessageId, "m4");
});

test("답이 오는 사이 끼어든 다른 참가자의 발언은 다음 차례의 차이에 들어간다(자기 답만 뺀다)", () => {
  const { sessions } = setup();
  const p1 = plan(sessions, [user("m1", "질문")]);
  sessions.save("claude", { sessionId: SESSION, lastMessageId: p1.lastMessageId, fingerprint: p1.fingerprint, runId: "r-1" });
  // claude가 도는 사이 codex의 답(m2)이 먼저 끝났고 claude의 답(m3)이 그 뒤에 기록됐다.
  const next = [user("m1", "질문"), agentMsg("m2", "codex", "먼저 끝난 codex 답"), agentMsg("m3", "claude", "claude 답", { runId: "r-1" }), user("m4", "다음")];
  const delta = plan(sessions, next).resume.prompt;
  assert.match(delta, /먼저 끝난 codex 답/);
  assert.doesNotMatch(delta, /claude 답/);
});

test("계획을 세우면 저장된 세션을 꺼낸다: 답이 기록되지 못한 차례(중지·실패·승인 대기)는 세션을 남기지 않는다", () => {
  const { store, sessions } = setup();
  const p1 = plan(sessions, [user("m1", "질문")]);
  sessions.save("claude", { sessionId: SESSION, lastMessageId: "m1", fingerprint: p1.fingerprint, runId: "r-1" });
  const messages = [user("m1", "질문"), agentMsg("m2", "claude", "답", { runId: "r-1" }), user("m3", "다음")];
  assert.ok(plan(sessions, messages).resume);
  assert.equal(store.meta.cliSessions.claude, undefined);
  assert.equal(plan(sessions, messages).resume, null, "저장 없이 다시 계획하면 전체 프롬프트다");
});

test("지문이 다르면 세션을 버리고 전체를 보낸다(규칙·맥락·모델·노력·권한·작업 폴더·명단·질문 도구·바로 답하기)", () => {
  const messages = [user("m1", "질문"), agentMsg("m2", "claude", "답", { runId: "r-1" }), user("m3", "다음")];
  const cases = [
    ["규칙", { rulesContext: "다른 규칙" }],
    ["프로젝트 맥락", { projectContext: "다른 맥락" }],
    ["확정된 결정", { workflowContext: "새 결정" }],
    ["모델", { agent: { ...CLAUDE, model: "opus", effort: "low" } }],
    ["노력", { agent: { ...CLAUDE, model: "haiku", effort: "high" } }],
    ["권한 모드", { permissionMode: "workspace-read" }],
    ["명단", { agents: [...AGENTS, { id: "agy", name: "Antigravity" }] }],
    ["질문 도구", { userQuestionTool: true, permissionMode: "chat" }],
    ["바로 답하기", { replyTarget: "다음" }],
    ["동시에 도는 턴", { concurrentWork: ["codex"] }],
  ];
  for (const [label, overrides] of cases) {
    const { sessions } = setup();
    const p1 = plan(sessions, [user("m1", "질문")]);
    sessions.save("claude", { sessionId: SESSION, lastMessageId: "m1", fingerprint: p1.fingerprint, runId: "r-1" });
    const p2 = plan(sessions, messages, overrides);
    assert.equal(p2.resume, null, label);
    assert.equal(p2.prompt, buildAgentPrompt(argsFor(messages, overrides)), `${label}: 전체 프롬프트`);
  }
  // 작업 폴더만 다른 경우.
  const { sessions } = setup();
  const p1 = plan(sessions, [user("m1", "질문")]);
  sessions.save("claude", { sessionId: SESSION, lastMessageId: "m1", fingerprint: p1.fingerprint, runId: "r-1" });
  assert.equal(plan(sessions, messages, {}, messages, "D:/other").resume, null, "작업 폴더");
});

test("@all 차례의 브로드캐스트 순서는 지문에 들지 않는다: 순서만 바뀐 다음 차례도 이어받고, 이번 차례의 순서 줄은 차이 프롬프트에 싣는다", () => {
  const { sessions } = setup();
  const first = [user("m1", "다 같이 답해 줘")];
  // 첫 차례는 2번째(순서 줄이 있다), 다음 차례는 순서가 섞여 3번째, 그다음은 1번째(순서 줄이 없다).
  const p1 = plan(sessions, first, { broadcast: { position: 2, total: 3 } });
  assert.match(p1.prompt, /2번째입니다/);
  sessions.save("claude", { sessionId: SESSION, lastMessageId: "m1", fingerprint: p1.fingerprint, runId: "r-1" });
  const second = [first[0], agentMsg("m2", "claude", "답", { runId: "r-1" }), user("m3", "또 같이 답해 줘")];
  const p2 = plan(sessions, second, { broadcast: { position: 3, total: 3 } });
  assert.equal(p2.resume?.sessionId, SESSION, "순서만 달라도 이어받는다");
  assert.match(p2.resume.prompt, /당신은 3번째입니다/, "이번 차례의 순서 줄");
  assert.match(p2.prompt, /당신은 3번째입니다/, "전체 프롬프트의 순서 줄은 그대로");
  sessions.save("claude", { sessionId: SESSION, lastMessageId: "m3", fingerprint: p2.fingerprint, runId: "r-2" });
  const third = [...second, agentMsg("m4", "claude", "답2", { runId: "r-2" }), user("m5", "마지막")];
  const p3 = plan(sessions, third, { broadcast: { position: 1, total: 3 } });
  assert.ok(p3.resume, "1번째(순서 줄 없음)도 이어받는다");
  assert.doesNotMatch(p3.resume.prompt, /번째입니다/);
});

test("지문에 자동 승인이 든다: 켜고 만든 쓰기 세션은 끈 뒤에 이어받지 않고, 쓰기가 아닌 방에서는 자동 승인이 지문을 바꾸지 않는다", () => {
  const messages = [user("m1", "질문"), agentMsg("m2", "claude", "답", { runId: "r-1" }), user("m3", "다음")];
  const overrides = (permissionMode, autoApprove) => ({ permissionMode, agent: { ...CLAUDE, model: "haiku", effort: "low", autoApprove } });
  const resumedAfter = (savedWith, nowWith) => {
    const { sessions } = setup();
    const p1 = plan(sessions, [user("m1", "질문")], overrides(...savedWith));
    sessions.save("claude", { sessionId: SESSION, lastMessageId: "m1", fingerprint: p1.fingerprint, runId: "r-1" });
    return plan(sessions, messages, overrides(...nowWith)).resume;
  };
  assert.equal(resumedAfter(["workspace-write", true], ["workspace-write", false]), null, "켰다가 끔");
  assert.equal(resumedAfter(["workspace-write", false], ["workspace-write", true]), null, "껐다가 켬");
  assert.ok(resumedAfter(["workspace-write", true], ["workspace-write", true]), "그대로면 이어받는다");
  assert.ok(resumedAfter(["chat", true], ["chat", false]), "쓰기 모드가 아니면 자동 승인은 실행에 닿지 않는다");
});

test("방 기록이 바뀌었으면(비우기) 세션을 버린다", () => {
  const { sessions } = setup();
  const p1 = plan(sessions, [user("m1", "질문")]);
  sessions.save("claude", { sessionId: SESSION, lastMessageId: "m1", fingerprint: p1.fingerprint, runId: "r-1" });
  assert.equal(plan(sessions, [user("m9", "새 방의 첫 질문")]).resume, null);
});

test("차이가 한 번에 너무 많으면(창 크기 초과) 전체를 보낸다", () => {
  const { sessions } = setup();
  const p1 = plan(sessions, [user("m1", "질문")]);
  sessions.save("claude", { sessionId: SESSION, lastMessageId: "m1", fingerprint: p1.fingerprint, runId: "r-1" });
  const many = [user("m1", "질문"), ...Array.from({ length: 6 }, (_, i) => user(`n${i}`, `말${i}`))];
  assert.equal(plan(sessions, many, { maxMessages: 5 }).resume, null);
  assert.ok(plan(setup().sessions, many, { maxMessages: 5 }), "계획 자체는 있다");
});

test("프롬프트에 든 메시지가 방 기록의 앞부분이 아니면(사이에 못 본 메시지가 있으면) 저장할 기준이 없어, 이어받을 세션도 없는 차례는 계획을 세우지 않는다", () => {
  const { store, sessions } = setup();
  const list = [user("m1", "질문"), agentMsg("m3", "codex", "같은 뿌리의 답")];
  const raw = [user("m1", "질문"), user("m2", "이 차례가 못 본 다른 뿌리의 말"), agentMsg("m3", "codex", "같은 뿌리의 답")];
  // 저장하지도 못할 세션을 사용자의 Claude 기록에 남기지 않도록 지금처럼 기록 없는 새 실행으로 둔다.
  assert.equal(plan(sessions, list, {}, raw), null);
  // 이어받은 차례가 앞부분이 아니어서 기준이 없을 때도 저장은 받지 않는다.
  sessions.save("claude", { sessionId: SESSION, lastMessageId: null, fingerprint: "fp", runId: "r-1" });
  assert.equal(store.meta.cliSessions, undefined);
  // 시스템 안내와 오류 말풍선은 프롬프트에 안 들어가므로 앞부분 판정에서 센다.
  const withNotice = [user("m1", "질문"), { id: "s1", authorType: "system", text: "안내" }, agentMsg("e1", "claude", "실패", { error: true }), user("m2", "다음")];
  assert.equal(plan(sessions, [user("m1", "질문"), user("m2", "다음")], {}, withNotice).lastMessageId, "m2");
});

test("저장은 UUID 모양의 세션 id만 받고, 손댄 메타의 id로는 이어받지 않는다", () => {
  const { store, sessions } = setup();
  for (const bad of ["abc", `${SESSION}; calc`, "", null]) {
    sessions.save("claude", { sessionId: bad, lastMessageId: "m1", fingerprint: "f", runId: "r" });
  }
  assert.equal(store.meta.cliSessions, undefined);
  const p1 = plan(sessions, [user("m1", "질문")]);
  store.updateMeta("room-1", { cliSessions: { claude: { sessionId: "x; calc", lastMessageId: "m1", fingerprint: p1.fingerprint, runId: "r-1" } } });
  assert.equal(plan(sessions, [user("m1", "질문"), user("m2", "다음")]).resume, null);
});

// ---- 실행기 쪽: 이어받기 실패는 그 자리에서 전체 프롬프트로 한 번 더, 오류를 사용자에게 보이지 않는다 ----

function fakeRunOnce(outcomes) {
  const calls = [];
  const runOnce = (request) => {
    calls.push({ prompt: request.prompt, cliSession: request.cliSession });
    const next = outcomes.shift();
    return { promise: Promise.resolve(next), cancel() { calls.at(-1).cancelled = true; }, setWaitingUser() {} };
  };
  return { runOnce, calls };
}
const planOf = (resume) => ({ prompt: "전체", resume, lastMessageId: "m3", fingerprint: "fp" });

test("이어받기가 실패하면 전체 프롬프트로 새 세션을 한 번 더 만들고 그 결과를 돌려준다", async () => {
  const { runOnce, calls } = fakeRunOnce([
    { ok: false, error: "No conversation found with session ID" },
    { ok: true, text: "답", cliSessionId: "11111111-2222-3333-4444-555555555555" },
  ]);
  const result = await withResumeFallback(runOnce)({ prompt: "전체", cliSession: planOf({ sessionId: SESSION, prompt: "차이" }) }).promise;
  assert.deepEqual(calls.map((call) => [call.prompt, call.cliSession]), [["차이", { resumeId: SESSION }], ["전체", { resumeId: null }]]);
  assert.equal(result.ok, true);
  assert.deepEqual(result.cliSession, { sessionId: "11111111-2222-3333-4444-555555555555", lastMessageId: "m3", fingerprint: "fp" });
});

test("이어받기 실패가 두 번 겹치면 두 번째 실패를 그대로 돌려주고 더 하지 않는다", async () => {
  const { runOnce, calls } = fakeRunOnce([{ ok: false, error: "a" }, { ok: false, error: "b" }]);
  const result = await withResumeFallback(runOnce)({ prompt: "전체", cliSession: planOf({ sessionId: SESSION, prompt: "차이" }) }).promise;
  assert.equal(calls.length, 2);
  assert.equal(result.error, "b");
  assert.equal(result.cliSession, undefined);
});

test("중지·승인 대기·한도·시간 초과·출력 한도·받은 글이 있는 실패는 다시 돌리지 않는다", async () => {
  for (const failure of [{ cancelled: true }, { approvalRequired: true }, { rateLimited: true }, { timedOut: true }, { outputLimited: true }, { partialText: "쓰던 글" }]) {
    const { runOnce, calls } = fakeRunOnce([{ ok: false, error: "x", ...failure }]);
    const result = await withResumeFallback(runOnce)({ prompt: "전체", cliSession: planOf({ sessionId: SESSION, prompt: "차이" }) }).promise;
    assert.equal(calls.length, 1, Object.keys(failure)[0]);
    assert.equal(result.error, "x");
  }
});

test("도구나 명령을 이미 돌린 뒤 실패했으면 같은 일을 다시 하지 않도록 다시 돌리지 않는다", async () => {
  const idle = { tools: { started: 0 }, commands: { total: 0 } };
  for (const [label, runMetrics, reruns] of [["읽기·편집 도구", { tools: { started: 2 }, commands: { total: 0 } }, false], ["명령", { tools: { started: 0 }, commands: { total: 1 } }, false], ["아무것도 안 함", idle, true], ["지표 없음", undefined, true]]) {
    const { runOnce, calls } = fakeRunOnce([{ ok: false, error: "x", runMetrics }, { ok: true, text: "답" }]);
    await withResumeFallback(runOnce)({ prompt: "전체", cliSession: planOf({ sessionId: SESSION, prompt: "차이" }) }).promise;
    assert.equal(calls.length, reruns ? 2 : 1, label);
  }
});

test("이어받기가 아닌 첫 실행의 실패는 다시 돌리지 않고, 계획이 없는 요청은 그대로 지나간다", async () => {
  const first = fakeRunOnce([{ ok: false, error: "x" }]);
  await withResumeFallback(first.runOnce)({ prompt: "전체", cliSession: planOf(null) }).promise;
  assert.equal(first.calls.length, 1);
  assert.deepEqual(first.calls[0].cliSession, { resumeId: null });

  const plain = fakeRunOnce([{ ok: true, text: "답" }]);
  const request = { prompt: "전체" };
  const result = await withResumeFallback(plain.runOnce)(request).promise;
  assert.equal(plain.calls[0].cliSession, undefined);
  assert.deepEqual(result, { ok: true, text: "답" });
});

test("첫 시도가 끝나기 전에 중지하면 두 번째 시도를 시작하지 않는다", async () => {
  const { runOnce, calls } = fakeRunOnce([{ ok: false, error: "x" }]);
  const run = withResumeFallback(runOnce)({ prompt: "전체", cliSession: planOf({ sessionId: SESSION, prompt: "차이" }) });
  run.cancel();
  const result = await run.promise;
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cancelled, true);
  assert.equal(result.ok, false);
});

// ---- 방 연결: 계획은 방이 세우고, 저장은 답이 기록된 뒤에만 한다 ----

async function settle(room) {
  await room.waitForIdle();
  await new Promise((resolve) => setImmediate(resolve));
}

function roomWith({ store, on = true }) {
  const requests = [];
  const sessions = createCliSessions({ store, roomId: "room-1", isOn: () => on });
  const room = new ChatRoom({
    sessionId: "room-1",
    agents: AGENTS,
    cliSessions: sessions,
    runAgent: (request) => {
      requests.push(request);
      const plan = request.cliSession;
      const reply = { ok: true, text: `답${requests.length}`, ...(plan ? { cliSession: { sessionId: SESSION, lastMessageId: plan.lastMessageId, fingerprint: plan.fingerprint } } : {}) };
      return { promise: Promise.resolve(reply), cancel() {} };
    },
  });
  return { room, requests };
}

test("방: 일반 대화는 두 번째 차례부터 차이만 싣고, 토론은 세션과 상관없이 지금처럼 돈다", async () => {
  const store = fakeStore();
  const { room, requests } = roomWith({ store });
  room.sendUserMessage("@claude 첫 질문");
  await settle(room);
  assert.equal(requests[0].cliSession.resume, null);
  assert.equal(store.meta.cliSessions.claude.sessionId, SESSION, "답이 기록된 뒤 저장");
  assert.equal(store.meta.cliSessions.claude.runId, room.messages.findLast((message) => message.author === "claude").runId);

  room.sendUserMessage("@claude 둘째 질문");
  await settle(room);
  assert.equal(requests[1].cliSession.resume.sessionId, SESSION);
  assert.match(requests[1].cliSession.resume.prompt, /둘째 질문/);
  assert.doesNotMatch(requests[1].cliSession.resume.prompt, /첫 질문/);
  assert.match(requests[1].prompt, /첫 질문/, "방이 싣는 프롬프트는 전체(실패하면 이걸로 다시 돈다)");

  const before = requests.length;
  await room.startDiscussion({ rounds: 1 });
  await settle(room);
  assert.ok(requests.length > before);
  for (const request of requests.slice(before)) assert.equal(request.cliSession, undefined, "토론 차례는 세션을 쓰지 않는다");
});

test("방: 비우면 다음 차례는 전체 프롬프트로 새 세션을 만든다", async () => {
  const store = fakeStore();
  const { room, requests } = roomWith({ store });
  room.sendUserMessage("@claude 첫 질문");
  await settle(room);
  room.clear();
  room.sendUserMessage("@claude 새 방의 질문");
  await settle(room);
  assert.equal(requests[1].cliSession.resume, null);
});

test("방: 설정이 꺼져 있으면 계획을 세우지 않는다", async () => {
  const { room, requests } = roomWith({ store: fakeStore(), on: false });
  room.sendUserMessage("@claude 질문");
  await settle(room);
  assert.equal(requests[0].cliSession, undefined);
});

test("방: 답이 실패한 차례는 세션을 남기지 않아 다음 차례가 전체 프롬프트로 새로 시작한다", async () => {
  const store = fakeStore();
  const requests = [];
  const outcomes = [true, false, true];
  const room = new ChatRoom({
    sessionId: "room-1",
    agents: AGENTS,
    cliSessions: createCliSessions({ store, roomId: "room-1", isOn: () => true }),
    runAgent: (request) => {
      requests.push(request);
      const ok = outcomes.shift();
      const plan = request.cliSession;
      return {
        promise: Promise.resolve(ok ? { ok, text: "답", cliSession: { sessionId: SESSION, lastMessageId: plan.lastMessageId, fingerprint: plan.fingerprint } } : { ok, error: "실패" }),
        cancel() {},
      };
    },
  });
  for (const text of ["@claude 하나", "@claude 둘", "@claude 셋"]) {
    room.sendUserMessage(text);
    await settle(room);
  }
  assert.equal(requests[1].cliSession.resume.sessionId, SESSION, "둘째 차례는 이어받는다");
  assert.equal(requests[2].cliSession.resume, null, "둘째 차례가 실패해 세션이 꺼내진 채 남지 않았다");
  assert.ok(store.meta.cliSessions.claude, "셋째 차례가 새 세션을 저장했다");
});

test("방: 승인 뒤 재실행은 세션을 쓰지 않는 새 실행이고, 승인을 기다린 차례는 세션을 남기지 않는다", async () => {
  const store = fakeStore();
  const requests = [];
  const room = new ChatRoom({
    sessionId: "room-1",
    agents: AGENTS,
    meta: { permissionMode: "workspace-write" },
    cliSessions: createCliSessions({ store, roomId: "room-1", isOn: () => true }),
    runAgent: (request) => {
      requests.push(request);
      const result = request.autoApprove
        ? { ok: true, text: "승인 후 완료" }
        : { ok: false, approvalRequired: true, approval: { summary: "명령 권한" } };
      return { promise: Promise.resolve(result), cancel() {} };
    },
  });
  room.once("approval-request", ({ approvalId }) => room.resolveApproval(approvalId, "approve"));
  room.sendUserMessage("@claude 실행해줘");
  await settle(room);
  assert.equal(requests.length, 2);
  assert.ok(requests[0].cliSession, "첫 실행은 이어받기 계획이 있다");
  assert.equal(requests[1].cliSession, undefined, "승인 뒤 재실행은 늘 새 실행");
  assert.equal(requests[1].prompt, requests[0].cliSession.prompt, "전체 프롬프트로 돈다");
  assert.equal(store.meta.cliSessions, undefined, "세션이 남지 않는다");
});
