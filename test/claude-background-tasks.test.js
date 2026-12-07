// Claude가 서브에이전트(Agent 도구, run_in_background)에 일을 맡기고 턴을 마치는 실행(2026-11-20).
//
// -p는 stdin이 닫혀 있으면 마지막 턴 뒤 백그라운드 작업을 10분까지만 기다리고 멈췄다(CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS
// 기본 600000). Agora는 늘 stdin을 닫으므로, "끝나는 대로 보고하겠다"며 턴을 마친 실행은 10분 뒤 서브에이전트가 끊기고
// 그 말이 마지막 답으로 남았다. 상한을 풀면 CLI는 작업이 끝날 때까지 결과를 붙들고 기다렸다가 완료 알림마다 턴을 더 돌고,
// 턴마다 result를 하나씩 낸다. 아래의 줄 모양은 Claude Code 2.1.329를 haiku로 실제 돌린 출력(재현 e)에서 옮겼다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createLineParser } = require("../src/chat/chat-events");
const { runAgentProcess } = require("../src/chat/chat-agent-runner");
const { ChatRoom } = require("../src/chat/chat-room");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { ProcessHarnessAdapter } = require("../src/harness/process-harness-adapter");

const line = (event) => JSON.stringify(event);
const INIT = line({ type: "system", subtype: "init", model: "claude-haiku-4-5", session_id: "s1" });
const stream = (event) => line({ type: "stream_event", event });
const text = (value) => stream({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: value } });
const stop = (reason) => stream({ type: "message_delta", delta: { stop_reason: reason } });
const tasks = (...list) => line({ type: "system", subtype: "background_tasks_changed", tasks: list });
const agentTask = (description) => ({ task_id: `a-${description}`, task_type: "local_agent", subagent_type: "general-purpose", description });
const shellTask = (description) => ({ task_id: `b-${description}`, task_type: "local_bash", description });
const result = (value, index, extra = {}) => line({
  type: "result", subtype: "success", is_error: false, result: value, result_index: index, uuid: `u-${index}`, ...extra,
});
const subagent = (event) => line({ ...event, parent_tool_use_id: "toolu_agent", session_id: "s1" });

// 메인이 서브에이전트를 띄우고 턴을 마친 뒤, 서브에이전트가 끝나 완료 알림 턴이 돌고, 마지막에 붙들려 있던 result가 나온다.
const BACKGROUND_RUN = [
  INIT,
  stream({ type: "message_start" }),
  line({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_agent", name: "Agent", input: { run_in_background: true } }] } }),
  tasks(agentTask("sleeper")),
  line({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_agent", content: "Async agent launched successfully." }] } }),
  stop("tool_use"),
  stream({ type: "message_start" }),
  text("MAIN LAUNCHED"),
  stop("end_turn"),
  subagent({ type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_sub_read", name: "Read", input: { file_path: "a.txt" } }] } }),
  subagent({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_sub_read", content: "..." }] } }),
  tasks(),
  INIT,
  stream({ type: "message_start" }),
  text("MAIN FINAL SUB DONE"),
  stop("end_turn"),
  result("MAIN LAUNCHED", 0),
  result("MAIN FINAL SUB DONE", 1),
];

test("파서: 메인 턴이 끝났는데 백그라운드 작업이 남으면 대기 상태를 내고, 작업이 끝나면 거둔다", () => {
  const parse = createLineParser("claude");
  const events = BACKGROUND_RUN.map(parse).filter(Boolean);
  const statuses = events.filter((event) => event.kind === "status" && event.backgroundWait);
  assert.deepEqual(statuses.map((event) => [event.label, event.backgroundWait]), [
    ["서브에이전트 1개가 끝나기를 기다리는 중", { agents: 1, commands: 0 }],
    ["", { agents: 0, commands: 0 }],
  ]);
  // 띄울 때(메인 턴이 아직 도는 중)는 기다리는 것이 아니다.
  const firstWait = events.findIndex((event) => event.backgroundWait);
  assert.ok(events.slice(0, firstWait).some((event) => event.kind === "delta" && event.text === "MAIN LAUNCHED"));
});

test("파서: 서브에이전트의 도구 사용은 메인 에이전트의 도구로 세지 않고 진행 표시로만 낸다", () => {
  const parse = createLineParser("claude");
  const events = BACKGROUND_RUN.map(parse).filter(Boolean);
  assert.equal(events.filter((event) => event.kind === "subagent-activity").length, 2);
  // 메인의 Agent 호출 하나만 도구로 센다.
  assert.deepEqual(events.filter((event) => event.kind === "tool-started").map((event) => event.tool), ["Agent"]);
  assert.equal(parse.getTelemetry().toolSummary.started, 1);
});

test("파서: result가 여러 개면 마지막 답만 final.text로 싣고 앞의 답은 previousTexts로 싣는다", () => {
  const parse = createLineParser("claude");
  const finals = BACKGROUND_RUN.map(parse).filter((event) => event?.kind === "final");
  assert.deepEqual(finals.map((event) => [event.text, event.previousTexts || null]), [
    ["MAIN LAUNCHED", null],
    ["MAIN FINAL SUB DONE", ["MAIN LAUNCHED"]],
  ]);
});

test("파서: 같은 result를 두 번 읽거나 빈 result가 와도 앞의 답을 잃지 않는다", () => {
  const parse = createLineParser("claude");
  assert.equal(parse(result("첫 답", 0)).text, "첫 답");
  // 러너는 긴 줄을 복구 경로로 한 번 더 읽는다.
  assert.equal(parse(result("첫 답", 0)), null);
  // 빈 답은 final이 아니다(앞의 답을 지우지 않는다).
  assert.equal(parse(result("", 1)), null);
  const last = parse(result("둘째 답", 2));
  assert.deepEqual([last.text, last.previousTexts], ["둘째 답", ["첫 답"]]);
  // uuid·result_index가 없는 예전 CLI도 같은 줄이면 한 번만 센다.
  const legacy = createLineParser("claude");
  const plain = line({ type: "result", subtype: "success", result: "하나뿐" });
  assert.equal(legacy(plain).text, "하나뿐");
  assert.equal(legacy(plain), null);
});

test("파서: 대기 문구는 서브에이전트와 백그라운드 명령(Monitor 포함)을 나눠 센다", () => {
  const parse = createLineParser("claude");
  parse(stream({ type: "message_start" }));
  parse(tasks(agentTask("a"), agentTask("b"), shellTask("monitor")));
  assert.equal(parse(stop("end_turn")).label, "서브에이전트 2개와 백그라운드 명령 1개가 끝나기를 기다리는 중");
  // 기다리는 동안 하나가 끝나면 문구를 고친다.
  assert.equal(parse(tasks(agentTask("a"), shellTask("monitor"))).label, "서브에이전트 1개와 백그라운드 명령 1개가 끝나기를 기다리는 중");
  assert.equal(parse(tasks(shellTask("monitor"))).label, "백그라운드 명령 1개가 끝나기를 기다리는 중");
  // 백그라운드 작업 없이 턴이 끝나면 아무것도 내지 않는다.
  const plain = createLineParser("claude");
  plain(stream({ type: "message_start" }));
  assert.equal(plain(stop("end_turn")), null);
});

function fakeClaudeScript(lines, { pauseAfter = -1, pauseMs = 0 } = {}) {
  const head = lines.slice(0, pauseAfter + 1);
  const tail = lines.slice(pauseAfter + 1);
  return [
    `process.stdin.resume();process.stdin.on("data",()=>{});`,
    `process.stdout.write(${JSON.stringify(head.join("\n") + "\n")});`,
    `setTimeout(()=>{process.stdout.write(${JSON.stringify(tail.join("\n") + "\n")});setTimeout(()=>process.exit(0),30);},${pauseMs});`,
  ].join("\n");
}

test("러너: 백그라운드 작업을 기다리는 동안의 무음 알림은 '응답 없음'이 아니라 대기 문구다", async () => {
  const events = [];
  // 메인 턴이 끝난 뒤(9번째 줄까지) 출력 없이 기다린다. 출력 없는 백그라운드 명령을 기다리는 모양이다.
  const run = runAgentProcess({
    commandPath: process.execPath,
    argv: ["-e", fakeClaudeScript(BACKGROUND_RUN, { pauseAfter: 8, pauseMs: 400 })],
    prompt: "",
    cwd: os.tmpdir(),
    parseLine: createLineParser("claude"),
    silenceWarningMs: 100,
    onEvent: (event) => events.push(event),
  });
  const outcome = await run.promise;
  assert.equal(outcome.ok, true);
  assertQuietWait(events, "서브에이전트 1개가 끝나기를 기다리는 중 (1분째)");
  assert.equal(outcome.text, "MAIN FINAL SUB DONE");
  assert.deepEqual(outcome.previousTexts, ["MAIN LAUNCHED"]);
});

// 대기가 시작돼 거둬지기까지의 상태만 본다. 그 밖(가짜 CLI가 첫 줄을 내기 전, 마지막 답 뒤 종료까지)은 부하가 크면
// 100ms 무음 알림이 정상적으로 뜰 수 있다.
function assertQuietWait(events, expectedLabel) {
  const statuses = events.filter((event) => event.kind === "status");
  const waitStart = statuses.findIndex((event) => event.backgroundWait && event.label);
  const waitEnd = statuses.findIndex((event, index) => index > waitStart && event.backgroundWait && !event.label);
  assert.ok(waitStart >= 0 && waitEnd > waitStart, "대기 상태가 나오고 거둬진다");
  const labels = statuses.slice(waitStart, waitEnd).map((event) => event.label);
  assert.ok(labels.includes(expectedLabel), labels.join(" / "));
  assert.equal(labels.some((label) => /분째 응답 없음/.test(label)), false, "방이 '한도로 멈췄을 수 있다'고 안내하지 않는다");
}

// 백그라운드 명령(Bash·Monitor)만 남으면 CLI는 첫 result를 붙들지 않고 기다리는 도중에 낸다(2.1.329 실측 c-shell).
// 그 result가 대기 문구를 지우면 조용한 명령을 기다리는 동안 다시 '응답 없음'이 뜨고 방이 중지를 권했다.
test("러너: 백그라운드 명령을 기다리는 도중 result가 먼저 와도 대기 문구를 유지한다", async () => {
  const events = [];
  const lines = [
    INIT,
    stream({ type: "message_start" }),
    tasks(shellTask("sleep")),
    stop("tool_use"),
    stream({ type: "message_start" }),
    text("MAIN LAUNCHED"),
    stop("end_turn"),
    result("MAIN LAUNCHED", 0),
    tasks(),
    INIT,
    stream({ type: "message_start" }),
    text("MAIN SHELL DONE"),
    stop("end_turn"),
    result("MAIN SHELL DONE", 1),
  ];
  const run = runAgentProcess({
    commandPath: process.execPath,
    argv: ["-e", fakeClaudeScript(lines, { pauseAfter: 7, pauseMs: 400 })],
    prompt: "",
    cwd: os.tmpdir(),
    parseLine: createLineParser("claude"),
    silenceWarningMs: 100,
    onEvent: (event) => events.push(event),
  });
  const outcome = await run.promise;
  assert.equal(outcome.ok, true);
  assertQuietWait(events, "백그라운드 명령 1개가 끝나기를 기다리는 중 (1분째)");
  assert.equal(outcome.text, "MAIN SHELL DONE");
  assert.deepEqual(outcome.previousTexts, ["MAIN LAUNCHED"]);
});

// 서브에이전트 여러 개(실제로 문제가 난 실행은 4~7개). 하나가 끝나 완료 알림 턴이 시작되면 다른 작업이 남아 있어도
// 대기 문구를 거둔다. 남겨 두면 그 턴이 멈췄을 때 무음 알림이 "기다리는 중"으로 나와 진짜 정체를 가린다.
test("러너: 서브에이전트 하나가 끝나 알림 턴이 돌면 대기 문구를 거두고, 그 턴이 끝나면 남은 수로 다시 낸다", async () => {
  const events = [];
  const lines = [
    INIT,
    stream({ type: "message_start" }),
    tasks(agentTask("A"), agentTask("B")),
    stop("tool_use"),
    stream({ type: "message_start" }),
    text("둘에게 맡겼습니다"),
    stop("end_turn"),
    tasks(agentTask("B")),
    INIT,
    stream({ type: "message_start" }),
    // ← 여기서 멈춘다(알림 턴이 첫 글을 내기 전에 멈춘 모양).
    text("A가 끝났습니다"),
    stop("end_turn"),
    tasks(),
    INIT,
    stream({ type: "message_start" }),
    text("B도 끝났습니다"),
    stop("end_turn"),
    result("둘에게 맡겼습니다", 0),
    result("A가 끝났습니다", 1),
    result("B도 끝났습니다", 2),
  ];
  const run = runAgentProcess({
    commandPath: process.execPath,
    argv: ["-e", fakeClaudeScript(lines, { pauseAfter: 9, pauseMs: 400 })],
    prompt: "",
    cwd: os.tmpdir(),
    parseLine: createLineParser("claude"),
    silenceWarningMs: 100,
    onEvent: (event) => events.push(event),
  });
  const outcome = await run.promise;
  assert.equal(outcome.ok, true);
  const statuses = events.filter((event) => event.kind === "status").map((event) => event.label);
  const waits = events.filter((event) => event.kind === "status" && event.backgroundWait).map((event) => event.label);
  assert.deepEqual(waits, [
    "서브에이전트 2개가 끝나기를 기다리는 중",
    "서브에이전트 1개가 끝나기를 기다리는 중",
    "",
    "서브에이전트 1개가 끝나기를 기다리는 중",
    "",
  ]);
  // 대기 문구를 거둔 뒤(알림 턴 시작) 멈춘 동안은 보통의 무음 알림이 나온다.
  const resumed = statuses.indexOf("", statuses.indexOf("서브에이전트 1개가 끝나기를 기다리는 중"));
  const nextWait = statuses.indexOf("서브에이전트 1개가 끝나기를 기다리는 중", resumed);
  const stalled = statuses.slice(resumed + 1, nextWait);
  assert.ok(stalled.some((label) => /^\d+분째 응답 없음$/.test(label)), stalled.join(" / "));
  assert.equal(stalled.some((label) => /기다리는 중/.test(label)), false);
  assert.equal(outcome.text, "B도 끝났습니다");
  assert.deepEqual(outcome.previousTexts, ["둘에게 맡겼습니다", "A가 끝났습니다"]);
});

// 앞 턴은 답했는데 완료 알림 턴이 API 오류로 끝나면, 예전에는 "끝나는 대로 보고하겠다"가 정상 답으로 남고 오류는 묻혔다.
test("러너: 앞 턴이 답한 뒤 다음 턴의 result가 오류면 실패로 끝나고 흐른 글은 부분 출력으로 남는다", async () => {
  const lines = [
    INIT,
    stream({ type: "message_start" }),
    text("서브에이전트에 맡겼습니다"),
    stop("end_turn"),
    result("서브에이전트에 맡겼습니다", 0),
    INIT,
    stream({ type: "message_start" }),
    line({ type: "result", subtype: "success", is_error: true, result: "API Error: 500 Internal server error", result_index: 1, uuid: "u-1" }),
  ];
  const run = runAgentProcess({
    commandPath: process.execPath,
    argv: ["-e", fakeClaudeScript(lines)],
    prompt: "",
    cwd: os.tmpdir(),
    parseLine: createLineParser("claude"),
    silenceWarningMs: 0,
  });
  const outcome = await run.promise;
  assert.equal(outcome.ok, false);
  assert.match(outcome.error, /API Error: 500/);
  assert.match(outcome.partialText, /서브에이전트에 맡겼습니다/);
  assert.equal(outcome.previousTexts, undefined);
});

test("파서: 첫 result가 오류면 그대로 오류이고, 답이 있은 뒤의 오류만 앞 답을 대신한다고 표시한다", () => {
  const parse = createLineParser("claude");
  const error = (index) => line({ type: "result", subtype: "success", is_error: true, result: "API Error: 500", result_index: index, uuid: `e-${index}` });
  assert.equal(parse(error(0)).supersedesFinal, undefined);
  parse(result("답", 1));
  assert.equal(parse(error(2)).supersedesFinal, true);
});

test("러너: 대기가 끝나 메인 턴이 다시 움직인 뒤의 무음은 다시 '응답 없음'으로 알린다", async () => {
  const events = [];
  const lines = [INIT, stream({ type: "message_start" }), tasks(agentTask("x")), stop("end_turn"), tasks(), INIT, stream({ type: "message_start" }), text("이어서 확인합니다"), result("끝", 0)];
  const run = runAgentProcess({
    commandPath: process.execPath,
    argv: ["-e", fakeClaudeScript(lines, { pauseAfter: 7, pauseMs: 400 })],
    prompt: "",
    cwd: os.tmpdir(),
    parseLine: createLineParser("claude"),
    silenceWarningMs: 100,
    onEvent: (event) => events.push(event),
  });
  const outcome = await run.promise;
  assert.equal(outcome.ok, true);
  const labels = events.filter((event) => event.kind === "status").map((event) => event.label);
  assert.ok(labels.some((label) => /^\d+분째 응답 없음$/.test(label)), labels.join(" / "));
  assert.equal(labels.some((label) => /기다리는 중 \(/.test(label)), false);
  assert.equal(outcome.previousTexts, undefined, "답이 하나면 앞 답이 없다");
});

function makeAgents() {
  return [
    { id: "claude", name: "Claude", aliases: ["claude"], available: true, enabled: true },
    { id: "codex", name: "Codex", aliases: ["codex"], available: true, enabled: true },
  ];
}

test("방: 앞 턴 답은 저장·표시할 글에만 붙고, 멘션 호출은 마지막 답만 읽는다", async () => {
  const calls = [];
  const room = new ChatRoom({
    agents: makeAgents(),
    runAgent: ({ agent }) => {
      calls.push(agent.id);
      const reply = agent.id === "claude"
        ? { ok: true, text: "BFI 보고서를 마쳤습니다.", previousTexts: ["서브에이전트 4개에 나눠 맡겼습니다. @codex 확인 부탁"] }
        : { ok: true, text: "…" };
      return { promise: Promise.resolve(reply), cancel: () => {} };
    },
  });
  room.sendUserMessage("@claude 보고서 만들어 줘");
  await room.waitForIdle();
  await new Promise((resolve) => setImmediate(resolve));
  const saved = room.messages.filter((message) => message.authorType === "agent" && message.author === "claude");
  assert.equal(saved.length, 1);
  assert.equal(saved[0].text, "서브에이전트 4개에 나눠 맡겼습니다. @codex 확인 부탁\n\nBFI 보고서를 마쳤습니다.");
  // 앞 답의 @codex는 뒤늦게 호출을 만들지 않는다(예전에도 앞 답은 버려져 호출이 없었다).
  assert.deepEqual(calls, ["claude"]);
});

// 진짜 chat-ipc·하네스·러너·파서를 거치고 Claude CLI 자리에만 node 스크립트를 둔다.
async function runThroughApp(t, script) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-claude-bg-")));
  t.after(() => fs.promises.rm(root, { recursive: true, force: true, maxRetries: 30, retryDelay: 200 }));
  const scriptPath = path.join(root, "fake-claude.js");
  fs.writeFileSync(scriptPath, script);
  const saved = process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS;
  delete process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS;
  t.after(() => {
    if (saved === undefined) delete process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS;
    else process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS = saved;
  });
  const record = {
    id: "claude", name: "Claude", color: "#333333", aliases: ["claude"], status: "cli", reason: "",
    commandPath: process.execPath, needsShell: false, version: "2.1.329",
    models: ["default"], modelOptions: [{ id: "default", label: "default", efforts: ["medium"] }],
    efforts: ["medium"], allowCustomModel: false, supportsImages: false,
    permissions: {
      chat: { supported: true, enforcement: "tool-policy" },
      "workspace-read": { supported: true, enforcement: "tool-policy" },
      "workspace-write": { supported: true, enforcement: "sandbox" },
    },
    guiInstalled: false, authStatus: "authenticated", authReason: "", installUrl: null, loginCommand: null,
  };
  const handlers = new Map();
  const feature = createChatFeature({
    electron: {
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} },
      dialog: { async showOpenDialog() { return { canceled: true, filePaths: [] }; } },
      BrowserWindow: class BrowserWindow {},
      shell: {},
    },
    storeRoot: root,
    capabilities: { defs: [{ id: "claude" }], getRecord: () => record, discover: async () => [record] },
    harnessAdapter: new ProcessHarnessAdapter({
      runProcess: (invocation) => runAgentProcess({ ...invocation, argv: [scriptPath], needsShell: false, promptTransport: "stdin" }),
    }),
  });
  t.after(() => feature.shutdown());
  feature.registerIpcHandlers();
  const invoke = (channel, input = {}) => handlers.get(channel)({}, input);
  const sessionId = (await invoke("chat:state")).activeSessionId;
  assert.equal((await invoke("chat:send", { sessionId, text: "@claude 서브에이전트로 나눠 해 줘" })).ok, true);
  const start = Date.now();
  for (;;) {
    const messages = ((await invoke("chat:state")).session?.messages || []).filter((m) => m.authorType === "agent");
    if (messages.length > 0) return messages;
    if (Date.now() - start > 8000) throw new Error("Claude 응답 대기 시간 초과");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("앱 전체: Claude CLI는 백그라운드 작업 대기 상한이 풀린 환경으로 뜨고, 여러 턴의 답이 한 말풍선에 남는다", async (t) => {
  // 가짜 CLI는 받은 환경 변수 값을 첫 답에 적는다.
  const script = [
    `process.stdin.resume();process.stdin.on("data",()=>{});process.stdin.on("end",()=>{`,
    `  const ceiling = process.env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS;`,
    `  const out = ${JSON.stringify(BACKGROUND_RUN.slice(0, -2))};`,
    `  out.push(JSON.stringify({type:"result",subtype:"success",is_error:false,result:"맡겼습니다 (상한="+ceiling+")",result_index:0,uuid:"u0"}));`,
    `  out.push(${JSON.stringify(result("모두 끝났습니다", 1))});`,
    `  process.stdout.write(out.join("\\n")+"\\n");`,
    `  setTimeout(()=>process.exit(0),30);`,
    `});`,
  ].join("\n");
  const messages = await runThroughApp(t, script);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].error, undefined);
  assert.equal(messages[0].text, "맡겼습니다 (상한=0)\n\n모두 끝났습니다");
});

test("앱 전체: 완료 알림 턴이 오류로 끝나면 오류 말풍선이 되고 앞 턴 답은 '중단 전까지 받은 출력'에 온전히 남는다", async (t) => {
  const answer = "서브에이전트 4개에 나눠 맡겼습니다. 결과 폴더는 단체보고서 폴더입니다.";
  const lines = [
    INIT,
    stream({ type: "message_start" }),
    text(answer),
    stop("end_turn"),
    INIT,
    result(answer, 0),
    line({ type: "result", subtype: "success", is_error: true, result: "API Error: 500 Internal server error", result_index: 1, uuid: "u-1" }),
  ];
  const script = `process.stdin.resume();process.stdin.on("data",()=>{});process.stdin.on("end",()=>{process.stdout.write(${JSON.stringify(lines.join("\n") + "\n")});setTimeout(()=>process.exit(0),30);});`;
  const messages = await runThroughApp(t, script);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].error, true);
  assert.match(messages[0].text, /API Error: 500/);
  assert.equal(messages[0].partialText, answer);
});
