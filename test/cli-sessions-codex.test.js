"use strict";

// CLI 세션 이어받기(4단계 G)를 일반 대화의 Codex 참가자에게도 연다: 계획·저장·이어받기·실패 시 전체로 다시가 Claude와 같은 규칙으로 돈다.
// 실제 codex는 부르지 않는다: 인자는 만들기만 하고, 출력은 가짜 프로세스(node -e)가 낸다.

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("node:os");
const path = require("node:path");

const { codexArgv } = require("../src/providers/codex");
const { buildAgentPrompt } = require("../src/chat/chat-prompt");
const { createCliSessions, withResumeFallback } = require("../src/chat/cli-sessions");
const { ChatRoom } = require("../src/chat/chat-room");

const SESSION = "6b33e44c-41a4-4692-a633-2f52c6b99a41";
const NEW_SESSION = "11111111-2222-3333-4444-555555555555";

const plan = (resume) => ({ prompt: "전체", resume, lastMessageId: "m3", fingerprint: "fp" });

// ---- 계획·저장·이어받기: Claude와 같은 규칙으로 Codex 참가자도 돈다 ----

const AGENTS = [
  { id: "claude", name: "Claude", aliases: ["claude"], available: true, enabled: true },
  { id: "codex", name: "Codex", aliases: ["codex"], available: true, enabled: true },
];
const CODEX = { ...AGENTS[1], model: "gpt-6-luna", effort: "high" };
const user = (id, text) => ({ id, authorType: "user", author: "user", authorName: "User", text });
const agentMsg = (id, author, text, extra = {}) => ({ id, authorType: "agent", author, text, ...extra });

function fakeStore(initial = {}) {
  let meta = { id: "room-1", ...initial };
  return {
    readMeta: () => meta,
    updateMeta: (id, patch) => { meta = { ...meta, ...patch }; return meta; },
    get meta() { return meta; },
  };
}

function argsFor(messages, overrides = {}) {
  return { agent: CODEX, agents: AGENTS, messages, permissionMode: "workspace-write", rulesContext: "문서는 한국어로 쓴다", projectContext: "프로젝트: 시험용", ...overrides };
}

test("Codex 참가자도 계획·저장·이어받기를 하고, Claude의 세션과 섞이지 않는다", () => {
  const store = fakeStore();
  const sessions = createCliSessions({ store, roomId: "room-1", isOn: () => true });
  const plan1 = sessions.plan(argsFor([user("m1", "첫 질문")]), { rawMessages: [user("m1", "첫 질문")], workspace: "D:/work" });
  assert.equal(plan1.resume, null);
  assert.equal(plan1.prompt, buildAgentPrompt(argsFor([user("m1", "첫 질문")])), "전체 프롬프트는 지금과 글자 하나 다르지 않다");
  sessions.save("codex", { sessionId: SESSION, lastMessageId: "m1", fingerprint: plan1.fingerprint, runId: "r-1" });
  assert.deepEqual(Object.keys(store.meta.cliSessions), ["codex"]);

  const second = [user("m1", "첫 질문"), agentMsg("m2", "codex", "답", { runId: "r-1" }), user("m3", "둘째 질문")];
  const plan2 = sessions.plan(argsFor(second), { rawMessages: second, workspace: "D:/work" });
  assert.equal(plan2.resume.sessionId, SESSION);
  assert.match(plan2.resume.prompt, /둘째 질문/);
  assert.doesNotMatch(plan2.resume.prompt, /첫 질문/);

  // 같은 방의 Claude 차례는 Codex의 세션을 이어받지 않는다(참가자 id별로 따로 저장한다).
  sessions.save("codex", { sessionId: SESSION, lastMessageId: "m1", fingerprint: plan1.fingerprint, runId: "r-1" });
  const claude = sessions.plan(argsFor(second, { agent: { ...AGENTS[0], model: "haiku", effort: "low" } }), { rawMessages: second, workspace: "D:/work" });
  assert.equal(claude.resume, null);
});

test("Codex도 지문이 다르면(권한·모델·노력·작업 폴더·자동 승인) 세션을 버리고 전체를 보낸다", () => {
  const messages = [user("m1", "첫 질문"), agentMsg("m2", "codex", "답", { runId: "r-1" }), user("m3", "다음")];
  const planWith = (overrides = {}, workspace = "D:/work") => {
    const store = fakeStore();
    const sessions = createCliSessions({ store, roomId: "room-1", isOn: () => true });
    const first = sessions.plan(argsFor(messages.slice(0, 1)), { rawMessages: messages.slice(0, 1), workspace: "D:/work" });
    sessions.save("codex", { sessionId: SESSION, lastMessageId: "m1", fingerprint: first.fingerprint, runId: "r-1" });
    return sessions.plan(argsFor(messages, overrides), { rawMessages: messages, workspace });
  };
  assert.ok(planWith().resume, "바뀐 것이 없으면 이어받는다");
  for (const [label, overrides, workspace] of [
    ["권한", { permissionMode: "workspace-read" }],
    ["모델", { agent: { ...CODEX, model: "gpt-6-sol" } }],
    ["노력", { agent: { ...CODEX, effort: "low" } }],
    ["자동 승인", { agent: { ...CODEX, autoApprove: true } }],
    ["작업 폴더", {}, "D:/other"],
  ]) assert.equal(planWith(overrides, workspace).resume, null, label);
});

test("이어받기 대상이 아닌 차례는 Codex라도 계획이 없다(끈 설정, 토론·지휘·작업자·전달·종합·쉽게 설명), AGY·Gemini는 여전히 대상이 아니다", () => {
  const messages = [user("m1", "안녕")];
  const run = (overrides, on = true) => createCliSessions({ store: fakeStore(), roomId: "room-1", isOn: () => on }).plan(argsFor(messages, overrides), { rawMessages: messages, workspace: "D:/work" });
  assert.ok(run({}), "일반 대화 차례는 계획이 있다");
  assert.equal(run({}, false), null);
  for (const extra of [
    { discussion: { turn: 1, maxTurns: 3 } },
    { discussionSummary: { record: false } },
    { simplifyMeta: { fromAgentId: "claude", text: "x" } },
    { orchestration: { role: "lead", leadId: "codex" } },
    { orchestration: { role: "worker", leadId: "claude" } },
    { handoff: { intent: "REVIEW_OPINION", text: "x" } },
  ]) assert.equal(run(extra), null, Object.keys(extra)[0]);
  for (const id of ["agy", "gemini"]) assert.equal(run({ agent: { id, name: id } }), null, id);
});

test("실패한 이어받기는 Claude와 같은 규칙으로 전체 프롬프트로 다시 돈다(중지·승인·한도·시간 초과·출력 상한·받은 글이 있으면 다시 돌리지 않는다)", async () => {
  const run = async (first, second = { ok: true, text: "답", cliSessionId: NEW_SESSION }) => {
    const calls = [];
    const outcomes = [first, second];
    const runOnce = (request) => {
      calls.push(request.cliSession);
      return { promise: Promise.resolve(outcomes.shift()), cancel() {} };
    };
    const result = await withResumeFallback(runOnce)({ prompt: "전체", cliSession: plan({ sessionId: SESSION, prompt: "차이" }) }).promise;
    return { calls, result };
  };
  const retried = await run({ ok: false, error: "no rollout found for thread id" });
  assert.deepEqual(retried.calls, [{ resumeId: SESSION }, { resumeId: null }]);
  assert.equal(retried.result.cliSession.sessionId, NEW_SESSION);
  for (const failure of [{ cancelled: true }, { approvalRequired: true }, { rateLimited: true }, { timedOut: true }, { outputLimited: true }, { partialText: "쓰던 글" }]) {
    assert.equal((await run({ ok: false, error: "x", ...failure })).calls.length, 1, Object.keys(failure)[0]);
  }
});

async function settle(room) {
  await room.waitForIdle();
  await new Promise((resolve) => setImmediate(resolve));
}

test("방: Codex 일반 대화는 두 번째 차례부터 차이만 싣고, 토론은 세션과 상관없이 지금처럼 돈다", async () => {
  const store = fakeStore();
  const requests = [];
  const room = new ChatRoom({
    sessionId: "room-1",
    agents: AGENTS,
    cliSessions: createCliSessions({ store, roomId: "room-1", isOn: () => true }),
    runAgent: (request) => {
      requests.push(request);
      const reply = { ok: true, text: `답${requests.length}`, ...(request.cliSession ? { cliSession: { sessionId: SESSION, lastMessageId: request.cliSession.lastMessageId, fingerprint: request.cliSession.fingerprint } } : {}) };
      return { promise: Promise.resolve(reply), cancel() {} };
    },
  });
  room.sendUserMessage("@codex 첫 질문");
  await settle(room);
  assert.equal(requests[0].cliSession.resume, null);
  assert.equal(store.meta.cliSessions.codex.sessionId, SESSION, "답이 기록된 뒤 저장");
  room.sendUserMessage("@codex 둘째 질문");
  await settle(room);
  assert.equal(requests[1].cliSession.resume.sessionId, SESSION);
  assert.match(requests[1].cliSession.resume.prompt, /둘째 질문/);
  assert.doesNotMatch(requests[1].cliSession.resume.prompt, /첫 질문/);

  const before = requests.length;
  await room.startDiscussion({ rounds: 1 });
  await settle(room);
  assert.ok(requests.length > before);
  for (const request of requests.slice(before)) assert.equal(request.cliSession, undefined, "토론 차례는 세션을 쓰지 않는다");
});

test("방: 승인한 폴더(--add-dir)가 생기는 차례는 이어받지 않는다: 승인 뒤 재실행은 늘 새 실행이고 폴더는 새 실행 인자로만 간다", async () => {
  const store = fakeStore();
  const requests = [];
  const dir = path.resolve(os.tmpdir(), "agora-granted-dir");
  const room = new ChatRoom({
    sessionId: "room-1",
    agents: AGENTS,
    meta: { permissionMode: "workspace-write" },
    cliSessions: createCliSessions({ store, roomId: "room-1", isOn: () => true }),
    runAgent: (request) => {
      requests.push(request);
      const result = request.grantDirs
        ? { ok: true, text: "승인 후 완료" }
        : { ok: false, approvalRequired: true, approval: { summary: "폴더 쓰기 권한", target: { type: "path", path: dir, isDirectory: true } } };
      return { promise: Promise.resolve(result), cancel() {} };
    },
  });
  room.once("approval-request", ({ approvalId }) => room.resolveApproval(approvalId, "approve"));
  room.sendUserMessage("@codex 그 폴더에 써 줘");
  await settle(room);
  assert.equal(requests.length, 2);
  assert.ok(requests[0].cliSession, "첫 실행은 이어받기 계획이 있다");
  assert.deepEqual(requests[1].grantDirs, [dir]);
  assert.equal(requests[1].cliSession, undefined, "폴더를 연 재실행은 이어받지 않고 세션도 남기지 않는다");
  assert.equal(store.meta.cliSessions, undefined);
  // 그 재실행의 인자: 새 실행이라 --add-dir을 그대로 쓸 수 있다.
  const argv = codexArgv({ permissionMode: "workspace-write", workspace: "W", imagePaths: [], extraDirs: [dir] });
  assert.deepEqual(argv.slice(-2), ["--add-dir", dir]);
  assert.ok(argv.includes("--ephemeral"));
});
