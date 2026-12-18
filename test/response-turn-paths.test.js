"use strict";

// 응답 차례 하나를 실행하는 길(src/chat/room/response-turn.js)에서 다른 시험이 지키지 않는 동작을 고정한다.
// 진입점은 방(ChatRoom)의 respond/runResponseTurn/promptMessages이고, 가짜 러너가 받은 인자·방 이벤트·남은 말풍선·반환값으로만 확인한다.
// 러너는 시험이 약속을 풀 때까지 멈춰 있어서 시간에 기대지 않고 순서를 정한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { makeRoom, makeRunner, makeAgent, settle } = require("./reply-now-helpers.cjs");

// makeRunner 위에 emitEvent를 잡아 두고, 결과 객체를 통째로 넘기는 end(result)를 더한 방.
// finish/fail/cancel은 makeRunner 그대로 쓴다(둘 다 같은 약속으로 흘러든다).
function makeTurnRoom(options = {}) {
  const base = makeRunner();
  const runAgent = (args) => {
    const inner = base.runAgent(args);
    const call = base.calls.at(-1);
    call.emitEvent = args.emitEvent;
    call.request = args;
    const outcome = Promise.withResolvers();
    call.end = (result) => outcome.resolve(result);
    inner.promise.then(outcome.resolve);
    return { promise: outcome.promise, cancel: inner.cancel };
  };
  const made = makeRoom({ ...options, runAgent });
  const runEvents = [];
  const typing = [];
  made.room.on("run-event", (event) => runEvents.push(event));
  made.room.on("typing", (event) => typing.push(event));
  return { ...made, calls: base.calls, runEvents, typing };
}

const agentBubbles = (room) => room.messages.filter((message) => message.authorType === "agent");

// 차례를 하나 시작하고 러너가 불릴 때까지 흘려보낸 뒤 [약속, 러너 호출]을 돌려준다.
async function startTurn(room, calls, context = {}, method = "respond") {
  const outcome = room[method](room.findAgent("claude"), context);
  await settle();
  return [outcome, calls.at(-1)];
}

// 러너가 불리면 안 되는 호출. 혹시 러너가 불렸다면 멈춰 있는 러너를 풀어 줘서, 시험이 영영 기다리지 않고 아래 단언에서 실패하게 한다.
async function respondWithoutRunner(room, calls, agent = room.findAgent("claude")) {
  const outcome = room.respond(agent);
  await settle();
  for (const call of calls) call.finish("(불려서는 안 되는 러너의 답)");
  return outcome;
}

test("중지한 뒤 러너가 늦게 보낸 실행 이벤트는 방의 run-event로 나가지 않는다", async () => {
  const { room, calls, runEvents } = makeTurnRoom({ ids: ["claude"] });
  const [outcome, call] = await startTurn(room, calls);

  call.emitEvent({ kind: "delta", text: "중지 전 글" });
  assert.deepEqual(
    runEvents.filter((event) => event.kind === "delta").map((event) => event.text),
    ["중지 전 글"],
    "중지 전에는 이벤트가 그대로 나간다"
  );

  room.stopAll();
  await outcome;
  await settle();
  const before = runEvents.length;
  call.emitEvent({ kind: "delta", text: "중지 뒤 늦은 글" });
  call.emitEvent({ kind: "run-end", ok: true });

  assert.equal(runEvents.length, before, "중지 뒤에는 어떤 실행 이벤트도 나가지 않는다");
  assert.equal(runEvents.some((event) => event.text === "중지 뒤 늦은 글"), false);
});

test("실행이 시작되면 입력 중 표시를 켜고, 끝나면 같은 에이전트의 표시를 끈다", async () => {
  const { room, calls, typing } = makeTurnRoom({ ids: ["claude"] });
  const [outcome, call] = await startTurn(room, calls);

  assert.deepEqual(typing, [{ agentId: "claude", busy: true }], "러너가 도는 동안 입력 중이다");

  call.finish("끝났습니다");
  await outcome;

  assert.deepEqual(typing, [
    { agentId: "claude", busy: true },
    { agentId: "claude", busy: false },
  ]);
});

test("프롬프트를 만들다 오류가 나면 러너를 부르지 않고 오류 코드가 있으면 그 코드를 중지 사유로 돌려준다", async () => {
  const { room, calls, systems, typing } = makeTurnRoom({ ids: ["claude"] });
  room.enabledAgents = () => {
    throw Object.assign(new Error("참가자 목록을 읽지 못했습니다"), { code: "PROMPT_INPUT_BROKEN" });
  };

  const result = await respondWithoutRunner(room, calls);

  assert.deepEqual(result, { ok: false, stopReason: "PROMPT_INPUT_BROKEN", error: "참가자 목록을 읽지 못했습니다" });
  assert.equal(calls.length, 0, "러너를 부르지 않는다");
  assert.deepEqual(systems, ["프롬프트를 만들지 못해 응답을 시작하지 않았습니다. (참가자 목록을 읽지 못했습니다)"]);
  assert.equal(agentBubbles(room).length, 0);
  assert.deepEqual(typing, [], "실행을 시작하지 않았으므로 입력 중 표시도 켜지 않는다");
});

test("프롬프트를 만들다 코드 없는 오류가 나면 중지 사유는 PROMPT_BUILD_FAILED이다", async () => {
  const { room, calls, systems } = makeTurnRoom({ ids: ["claude"] });
  room.enabledAgents = () => {
    throw new Error("조립 중 알 수 없는 문제");
  };

  const result = await respondWithoutRunner(room, calls);

  assert.deepEqual(result, { ok: false, stopReason: "PROMPT_BUILD_FAILED", error: "조립 중 알 수 없는 문제" });
  assert.equal(calls.length, 0);
  assert.deepEqual(systems, ["프롬프트를 만들지 못해 응답을 시작하지 않았습니다. (조립 중 알 수 없는 문제)"]);
  assert.equal(agentBubbles(room).length, 0);
});

test("성공한 차례가 돌려주는 messageId는 대화에 남은 에이전트 말풍선의 id와 같다", async () => {
  for (const method of ["respond", "runResponseTurn"]) {
    const { room, calls } = makeTurnRoom({
      ids: ["claude"],
      initialMessages: [{ id: "u0", authorType: "user", author: "user", text: "질문", turnRootId: "u0" }],
    });
    const [outcome, call] = await startTurn(room, calls, { turnRootId: "u0" }, method);
    call.finish("답변입니다");
    const result = await outcome;

    const bubbles = agentBubbles(room);
    assert.equal(result.ok, true, method);
    assert.equal(bubbles.length, 1, method);
    assert.equal(typeof result.messageId, "string", method);
    assert.equal(result.messageId, bubbles[0].id, `${method}: 반환한 id가 실제 말풍선을 가리킨다`);
    assert.notEqual(result.messageId, "u0", method);
  }
});

test("러너 결과에 deliveries가 있으면 성공 말풍선에 그대로 싣고, 없으면 칸을 만들지 않는다", async () => {
  const deliveries = [
    { method: "path", name: "보고서.pdf" },
    { method: "unsupported", name: "영상.mov" },
  ];
  const withDeliveries = makeTurnRoom({ ids: ["claude"] });
  const [first, firstCall] = await startTurn(withDeliveries.room, withDeliveries.calls);
  firstCall.end({ ok: true, text: "첨부를 받았습니다", deliveries });
  await first;

  const [bubble] = agentBubbles(withDeliveries.room);
  assert.deepEqual(bubble.deliveries, deliveries);

  const without = makeTurnRoom({ ids: ["claude"] });
  const [second, secondCall] = await startTurn(without.room, without.calls);
  secondCall.end({ ok: true, text: "첨부 없이 답합니다" });
  await second;

  const [plain] = agentBubbles(without.room);
  assert.equal(plain.text, "첨부 없이 답합니다");
  assert.equal("deliveries" in plain, false, "deliveries 칸 자체가 없다");
});

test("실패한 차례의 stopReason은 러너가 준 값을 쓰고, 없으면 출력 상한·시간 초과·그 밖 순으로 기본값을 정한다", async () => {
  const cases = [
    ["출력 상한", { outputLimited: true }, "OUTPUT_LIMITED"],
    ["시간 초과", { timedOut: true }, "TIMED_OUT"],
    ["출력 상한과 시간 초과가 함께", { outputLimited: true, timedOut: true }, "OUTPUT_LIMITED"],
    ["그 밖의 실패", {}, "TRANSPORT_FAILED"],
    ["러너가 준 사유(출력 상한 표시가 있어도)", { stopReason: "PROVIDER_REJECTED", outputLimited: true }, "PROVIDER_REJECTED"],
    ["러너가 준 사유(시간 초과 표시가 있어도)", { stopReason: "USER_ABORT", timedOut: true }, "USER_ABORT"],
  ];
  for (const [label, extra, expected] of cases) {
    const { room, calls } = makeTurnRoom({ ids: ["claude"] });
    const [outcome, call] = await startTurn(room, calls);
    call.fail("러너가 알린 실패", extra);
    const result = await outcome;

    assert.equal(result.ok, false, label);
    assert.equal(result.stopReason, expected, label);
    assert.equal(result.error, "러너가 알린 실패", label);
  }
});

test("실패 말풍선의 runId는 그 실행에서 러너가 받은 runId와 같다", async () => {
  const { room, calls } = makeTurnRoom({ ids: ["claude"] });
  const [outcome, call] = await startTurn(room, calls);
  call.fail("실행에 실패했습니다");
  await outcome;

  const [bubble] = agentBubbles(room);
  assert.equal(bubble.error, true);
  assert.ok(call.runId, "러너가 runId를 받았다");
  assert.equal(bubble.runId, call.runId);
});

// 실제 토큰 모양은 저장소 비밀 검사에 걸리므로 실행 때 조립한다.
const SECRET = "sk-ant-" + "x1".repeat(12);

test("실패 말풍선과 돌려주는 오류에서 러너가 옮긴 비밀값을 가리고, 실패 전까지 받은 답 본문은 그대로 둔다", async () => {
  const { room, calls } = makeTurnRoom({ ids: ["claude"] });
  const [outcome, call] = await startTurn(room, calls);
  call.fail(`요청 실패: Authorization: Bearer ${SECRET}`, { partialText: `답 본문 ${SECRET}` });
  const result = await outcome;

  const [bubble] = agentBubbles(room);
  assert.equal(bubble.text, "요청 실패: Authorization: [REDACTED]");
  assert.equal(result.error, bubble.text, "지휘 AI에게 넘기는 오류도 가린 글이다");
  assert.equal(bubble.partialText, `답 본문 ${SECRET}`, "정상 답변 본문은 가리지 않는다");
});

test("승인 카드의 설명과 자동 승인 방의 실패 말풍선에 붙는 승인 원문에서 비밀값을 가린다", async () => {
  const approval = { summary: "도구 권한: run_command", detail: `curl -H "Authorization: Bearer ${SECRET}" https://example.com` };
  const card = makeTurnRoom({ ids: ["claude"], meta: { permissionMode: "workspace-write" } });
  const [cardOutcome, cardCall] = await startTurn(card.room, card.calls);
  cardCall.fail("도구 실행 권한이 필요합니다.", { approvalRequired: true, approval });
  await settle();
  const [request] = card.room.pendingApprovalList();
  assert.equal(request.detail, 'curl -H "Authorization: [REDACTED]');
  card.room.resolveApproval(request.approvalId, "reject");
  await cardOutcome;

  // 자동 승인 방은 승인 원문의 끝 1000자를 실패 말풍선에 붙인다. 자른 뒤에 가리면 머리(Authorization)가 잘린 토큰 조각이 남는다.
  const auto = makeTurnRoom({
    agents: [makeAgent("claude", { autoApprove: true })],
    meta: { permissionMode: "workspace-write" },
  });
  const [autoOutcome, autoCall] = await startTurn(auto.room, auto.calls);
  autoCall.fail("도구 실행 권한이 필요합니다.", {
    approvalRequired: true,
    approval: { ...approval, detail: `Authorization: Bearer ${SECRET}\n${"뒤".repeat(989)}` },
  });
  await autoOutcome;
  const [bubble] = agentBubbles(auto.room);
  assert.ok(bubble.text.startsWith("도구 실행 권한이 필요합니다.\n\n"));
  assert.equal(bubble.text.includes("x1x1"), false, bubble.text.slice(0, 80));
});

test("차례가 시작할 때 참가자가 방에 없거나 쓸 수 없거나 꺼져 있으면 러너를 부르지 않고 말풍선도 남기지 않는다", async () => {
  const { room, calls } = makeTurnRoom({ ids: ["claude", "codex"] });
  // 큐에서 기다리던 차례가 쥐고 있던 참가자. 기다리는 사이 방의 참가자 목록이 바뀐다.
  const queued = room.findAgent("claude");
  const codex = room.findAgent("codex");
  const changes = [
    ["참가자가 방에서 빠졌다", [codex]],
    ["CLI를 쓸 수 없게 됐다", [{ ...queued, available: false }, codex]],
    ["세션에서 비활성화했다", [{ ...queued, enabled: false }, codex]],
  ];
  for (const [label, agents] of changes) {
    room.setAgents(agents);
    const result = await respondWithoutRunner(room, calls, queued);

    assert.equal(result, undefined, label);
    assert.equal(calls.length, 0, `${label}: 러너를 부르지 않는다`);
    assert.deepEqual(room.messages, [], `${label}: 아무 말풍선도 남기지 않는다`);
  }

  // 대조: 참가자가 정상으로 돌아오면 같은 호출이 러너까지 간다.
  room.setAgents([queued, codex]);
  const [outcome, call] = await startTurn(room, calls);
  call.finish("정상 응답");
  assert.equal((await outcome).ok, true);
  assert.equal(calls.length, 1);
});

test("승인을 기다리는 동안 중지돼 세대가 바뀌면 승인이 풀려도 다시 실행하지 않고 말풍선도 남기지 않는다", async () => {
  const { room, calls } = makeTurnRoom({ ids: ["claude"], meta: { permissionMode: "workspace-write" } });
  const [outcome, call] = await startTurn(room, calls);
  call.fail("도구 실행 권한이 필요합니다", {
    approvalRequired: true,
    approval: { summary: "파일 쓰기 권한", detail: "report.md를 만든다" },
  });
  await settle();

  const [request] = room.pendingApprovalList();
  assert.ok(request, "차례가 승인 카드를 기다리고 있다");
  assert.equal(calls.length, 1);

  // 사용자가 승인을 누른 직후, 같은 순간에 중지가 들어온다(승인은 true로 풀리고 세대는 이미 바뀌어 있다).
  assert.equal(room.resolveApproval(request.approvalId, "approve"), true);
  room.stopAll();
  await settle();
  // 승인 뒤 러너가 또 불렸다면 풀어 줘서, 시험이 영영 기다리지 않고 아래 단언에서 실패하게 한다.
  for (const started of calls) started.finish("(다시 실행된 러너의 답)");
  const result = await outcome;

  assert.equal(result, undefined);
  assert.equal(calls.length, 1, "승인 뒤 러너를 다시 부르지 않는다");
  assert.equal(agentBubbles(room).length, 0, "성공이든 실패든 말풍선을 남기지 않는다");
  assert.deepEqual(room.pendingApprovalList(), []);
});

test("승인 뒤 다시 실행한 요청은 승인을 요청한 앞 실행의 runId를 싣고, 보통 실행 요청에는 그 칸이 없다", async () => {
  const { room, calls } = makeTurnRoom({ ids: ["claude"], meta: { permissionMode: "workspace-write" } });
  const [outcome, first] = await startTurn(room, calls);
  assert.equal("retryOf" in first.request, false, "처음 실행은 보통 요청 모양 그대로다");
  first.fail("도구 실행 권한이 필요합니다", {
    approvalRequired: true,
    approval: { summary: "파일 쓰기 권한", detail: "report.md를 만든다" },
  });
  await settle();
  const [request] = room.pendingApprovalList();
  assert.equal(room.resolveApproval(request.approvalId, "approve"), true);
  await settle();

  assert.equal(calls.length, 2, "승인 뒤 한 번 더 실행한다");
  const retry = calls[1];
  assert.notEqual(retry.runId, first.runId, "다시 실행은 새 실행 번호를 받는다");
  assert.equal(retry.request.retryOf, first.runId, "실행 요약이 두 줄을 이을 수 있게 앞 실행을 가리킨다");
  retry.finish("승인 뒤 끝냈습니다");
  assert.equal((await outcome).ok, true);
});

test("지휘 차례는 방의 지휘 모델이 있으면 참가자의 옛 resolvedModel을 비우고 지휘 모델로 기록하며, 작업자 차례는 참가자 설정 그대로이다", async () => {
  const participant = () => makeAgent("claude", { model: "base-model", resolvedModel: "old-resolved", effort: "high" });
  // 차례 하나를 끝까지 돌리고 [남은 말풍선의 agentMeta, 러너가 받은 참가자]를 돌려준다.
  async function runTurn(orchestrator, role) {
    const { room, calls } = makeTurnRoom({
      agents: [participant()],
      meta: { orchestrator: { enabled: true, leadId: "claude", ...orchestrator } },
    });
    const context = { orchestration: { id: "o-1", role, round: 1 } };
    const [outcome, call] = await startTurn(room, calls, context);
    call.finish("계획을 말합니다");
    await outcome;
    const [bubble] = agentBubbles(room);
    return [bubble.agentMeta, call.agent];
  }

  const [leadMeta, leadAgent] = await runTurn({ leadModel: "lead-model" }, "lead");
  assert.equal(leadMeta.resolvedModel, "lead-model", "옛 resolvedModel이 아니라 지휘 모델이다");
  assert.equal(leadMeta.model, "lead-model");
  assert.equal(leadAgent.model, "lead-model", "러너도 지휘 모델로 실행한다");

  const [workerMeta, workerAgent] = await runTurn({ leadModel: "lead-model" }, "worker");
  assert.equal(workerMeta.resolvedModel, "old-resolved", "작업자는 참가자 설정 그대로");
  assert.equal(workerMeta.model, "base-model");
  assert.equal(workerAgent.model, "base-model");

  const [plainLeadMeta] = await runTurn({}, "lead");
  assert.equal(plainLeadMeta.resolvedModel, "old-resolved", "지휘 모델을 정하지 않았으면 지휘 차례도 참가자 설정 그대로");
  assert.equal(plainLeadMeta.model, "base-model");
});

test("독립 발언은 같은 뿌리의 에이전트 답만 빼고 범위 밖 메시지는 넣지 않으며, 이어 발언은 같은 뿌리의 뒤 메시지를 더한다", () => {
  const message = (id, authorType, turnRootId, extra = {}) => ({
    id,
    authorType,
    author: authorType === "agent" ? "claude" : authorType,
    text: id,
    ...(turnRootId ? { turnRootId } : {}),
    ...extra,
  });
  const { room } = makeRoom({
    ids: ["claude"],
    initialMessages: [
      message("u1", "user", "root-1"),
      message("a1", "agent", "root-1"),
      message("sys", "system"),
      message("u2", "user", "root-2"),
      message("a2", "agent", "root-2"),
      message("err", "agent", "root-2", { error: true }),
      message("free", "agent"),
      // 아래 둘은 promptLimit(7) 밖이다.
      message("a3", "agent", "root-1"),
      message("a4", "agent", "root-3"),
    ],
  });
  const ids = (list) => list.map((entry) => entry.id);

  assert.deepEqual(
    ids(room.promptMessages(7, true, "root-1")),
    ["u1", "u2", "a2", "free"],
    "독립: 같은 뿌리(root-1)의 에이전트 답 a1만 빠지고, 사용자 메시지·다른 뿌리의 답은 남는다. 시스템·오류·범위 밖은 없다"
  );
  assert.deepEqual(
    ids(room.promptMessages(7, true, null)),
    ["u1", "a1", "u2", "a2", "free"],
    "독립이라도 뿌리가 없으면 빠지는 답이 없다"
  );
  assert.deepEqual(
    ids(room.promptMessages(7, false, "root-1")),
    ["u1", "a1", "u2", "a2", "free", "a3"],
    "이어 발언: 범위 안 뿌리(root-1)의 뒤 메시지 a3가 더해지고, 범위 안에 없는 뿌리의 a4는 더해지지 않는다"
  );
});
