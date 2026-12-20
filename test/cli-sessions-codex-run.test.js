"use strict";

// CLI 세션 이어받기(4단계 G)의 Codex 실행: thread.started의 thread_id가 세션 id이고, 이어받기 실패는 전체 프롬프트로 다시 돈다. 인자·cwd는 진짜 조립 결과, 프로세스만 가짜다.
// 실제 codex는 부르지 않는다: 인자는 만들기만 하고, 출력은 가짜 프로세스(node -e)가 낸다.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { definition, extractCodexThreadId, parseCodexLine } = require("../src/providers/codex");
const { createLineParser } = require("../src/chat/chat-events");
const { runAgentProcess } = require("../src/chat/chat-agent-runner");
const { ChatStore } = require("../src/chat/chat-store");
const { createRunAgent } = require("../src/chat/ipc/run-agent");

const SESSION = "6b33e44c-41a4-4692-a633-2f52c6b99a41";
const NEW_SESSION = "11111111-2222-3333-4444-555555555555";

// ---- 출력: thread.started의 thread_id가 세션 id다 ----

const threadStarted = (id) => JSON.stringify({ type: "thread.started", thread_id: id });
const finalMessage = (text) => JSON.stringify({ type: "item.completed", item: { id: "item_0", type: "agent_message", text } });

test("thread.started에서 세션 id를 꺼내고, 다른 줄이나 UUID가 아닌 값은 id로 읽지 않는다", async () => {
  assert.equal(extractCodexThreadId(JSON.parse(threadStarted(SESSION))), SESSION);
  for (const raw of [{ type: "turn.started" }, { type: "thread.started" }, { type: "thread.started", thread_id: 7 }, { type: "item.completed", thread_id: SESSION }]) {
    assert.equal(extractCodexThreadId(raw), null, JSON.stringify(raw));
  }
  const seen = [];
  const parse = createLineParser("codex", { onSessionId: (id) => seen.push(id) });
  for (const line of ["", "not json", threadStarted(SESSION), finalMessage("답")]) parse(line);
  assert.deepEqual(seen, [SESSION]);
  assert.deepEqual(parse(finalMessage("답")), { kind: "final", text: "답" }, "출력 해석은 그대로다");
  const silent = createLineParser("codex");
  assert.doesNotThrow(() => silent(threadStarted(SESSION)), "콜백이 없으면 id를 읽지 않는다");
});

// ---- 실행기: 가짜 프로세스로 이어받기, 실패, 전체로 다시 ----

const lines = (...entries) => `for (const line of ${JSON.stringify(entries)}) console.log(line);`;
const ok = (id, text = "done") => lines(threadStarted(id), JSON.stringify({ type: "turn.started" }), finalMessage(text), JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
// 세션이 없어 곧바로 죽는 두 모양: 표준 오류에 글만 남기고 끝나기, JSON 오류 이벤트를 내고 끝나기.
const missingStderr = "process.stderr.write('Error: thread/resume: no rollout found for thread id 6b33e44c\\n'); process.exit(1);";
const missingJson = `${lines(JSON.stringify({ type: "error", message: "no rollout found for thread id 6b33e44c" }), JSON.stringify({ type: "turn.failed", error: { message: "no rollout found for thread id 6b33e44c" } }))} process.exit(1);`;

function codexFlow(t, scripts, { permissionMode = "chat" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-codex-sessions-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = new ChatStore({ root }).init();
  const session = store.createSession({ title: "이어받기", permissionMode });
  const workspace = path.join(root, "work");
  fs.mkdirSync(workspace);
  const record = { id: "codex", name: "Codex", status: "cli", commandPath: "codex", needsShell: false, modelOptions: [], permissions: definition.permissions };
  const seen = [];
  const ctx = {
    store,
    ensureCapabilityService: () => ({ getRecord: () => record }),
    canonicalWorkspaceForMeta: () => workspace,
    resolveHardOutputLimit: () => null,
    options: {},
    harnessAdapter: {
      // 인자·cwd·프롬프트는 진짜 조립 결과를 기록하고, 프로세스만 가짜(node -e)로 바꾼다.
      runTurn: ({ invocation }) => {
        seen.push({ argv: invocation.argv, cwd: invocation.cwd, prompt: invocation.prompt });
        return runAgentProcess({ ...invocation, commandPath: process.execPath, needsShell: false, argv: ["-e", scripts.shift()], cwd: os.tmpdir(), outputFile: null, timeoutMs: 20000 });
      },
    },
  };
  const runAgent = createRunAgent(ctx).makeRunAgent(session.id);
  const request = (cliSession) => runAgent({
    agent: { id: "codex", model: "gpt-6-luna", effort: "high" },
    prompt: "전체",
    runId: "r-1",
    attachments: [],
    emitEvent() {},
    permissionMode,
    cliSession,
  });
  return { seen, request, workspace, chatDir: store.runtimeChatDir() };
}

const plan = (resume) => ({ prompt: "전체", resume, lastMessageId: "m3", fingerprint: "fp" });

test("실행기: 이어받기는 resume 인자에 차이 프롬프트를 싣고, 출력의 thread_id를 방이 저장할 세션 id로 돌려준다", async (t) => {
  const { seen, request } = codexFlow(t, [ok(SESSION, "이어 답")]);
  const result = await request(plan({ sessionId: SESSION, prompt: "차이" })).promise;
  assert.deepEqual(seen[0].argv.slice(0, 4), ["exec", "resume", "--skip-git-repo-check", "--json"]);
  assert.deepEqual(seen[0].argv.slice(-3), ['sandbox_mode="read-only"', SESSION, "-"]);
  assert.ok(seen[0].prompt.startsWith("차이"));
  assert.equal(result.ok, true);
  assert.equal(result.text, "이어 답");
  assert.deepEqual(result.cliSession, { sessionId: SESSION, lastMessageId: "m3", fingerprint: "fp" });
});

test("실행기: 첫 차례(이어받을 세션 없음)는 --ephemeral 없는 새 실행이고 새 thread_id를 돌려준다", async (t) => {
  const { seen, request } = codexFlow(t, [ok(NEW_SESSION)]);
  const result = await request(plan(null)).promise;
  assert.deepEqual(seen[0].argv.slice(0, 3), ["exec", "-", "--skip-git-repo-check"]);
  assert.ok(!seen[0].argv.includes("--ephemeral"));
  assert.equal(result.cliSession.sessionId, NEW_SESSION);
});

test("실행기: 계획이 없는 차례는 지금과 같은 --ephemeral 새 실행이고 세션 id를 싣지 않는다", async (t) => {
  const { seen, request } = codexFlow(t, [ok(NEW_SESSION)]);
  const result = await request(undefined).promise;
  assert.ok(seen[0].argv.includes("--ephemeral"));
  assert.equal(result.cliSessionId, undefined);
  assert.equal(result.cliSession, undefined);
});

test("실행기: UUID 모양이 아닌 thread_id는 세션 id로 싣지 않는다", async (t) => {
  const { request } = codexFlow(t, [ok("abc; calc")]);
  const result = await request(plan(null)).promise;
  assert.equal(result.ok, true);
  assert.equal(result.cliSessionId, undefined);
  assert.equal(result.cliSession, undefined);
});

// 없는 스레드를 이어받으라 해도 codex exec resume이 오류 없이 새 스레드를 열 수 있다(그러면 thread.started가 다른 id를 낸다).
// 그 스레드는 차이 프롬프트만 받아 참가자·규칙·프로젝트 맥락이 없으므로 그 답을 쓰지 않고 이어받기 실패로 본다.
test("실행기: 이어받은 실행이 다른 thread_id를 내면(새 스레드가 열렸다) 이어받기 실패로 보고 전체 프롬프트로 새 세션을 한 번 더 만든다", async (t) => {
  const OTHER_SESSION = "22222222-3333-4444-5555-666666666666";
  const { seen, request } = codexFlow(t, [ok(NEW_SESSION, "차이만 본 답"), ok(OTHER_SESSION, "전체로 다시 한 답")]);
  const result = await request(plan({ sessionId: SESSION, prompt: "차이" })).promise;
  assert.equal(seen.length, 2);
  assert.ok(seen[0].argv.includes("resume"));
  assert.ok(!seen[1].argv.includes("resume") && seen[1].prompt.startsWith("전체"));
  assert.equal(result.ok, true);
  assert.equal(result.text, "전체로 다시 한 답");
  assert.deepEqual(result.cliSession, { sessionId: OTHER_SESSION, lastMessageId: "m3", fingerprint: "fp" });
});

test("실행기: 다른 thread_id로 새 스레드가 열린 실행이 이미 일을 했으면 다시 돌리지 않고 실패로 돌려준다(그 답도 저장하지 않는다)", async (t) => {
  const command = JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "ls", exit_code: 0, aggregated_output: "" } });
  const { seen, request } = codexFlow(t, [`${lines(threadStarted(NEW_SESSION), command, finalMessage("답"))}`]);
  const result = await request(plan({ sessionId: SESSION, prompt: "차이" })).promise;
  assert.equal(seen.length, 1);
  assert.equal(result.ok, false);
  assert.equal(result.cliSession, undefined);
});

test("실행기: 같은 thread_id를 낸 이어받기는 그대로 성공이다(다른 id만 실패로 본다)", async (t) => {
  const { seen, request } = codexFlow(t, [ok(SESSION)]);
  const result = await request(plan({ sessionId: SESSION, prompt: "차이" })).promise;
  assert.equal(seen.length, 1);
  assert.equal(result.ok, true);
  assert.equal(result.cliSession.sessionId, SESSION);
});

test("실행기: 세션이 없어 이어받기가 실패하면(표준 오류 글, JSON 오류 이벤트 두 모양) 전체 프롬프트로 새 세션을 한 번 더 만든다", async (t) => {
  for (const [label, missing] of [["표준 오류", missingStderr], ["JSON 오류", missingJson]]) {
    const { seen, request } = codexFlow(t, [missing, ok(NEW_SESSION, "다시 답")]);
    const result = await request(plan({ sessionId: SESSION, prompt: "차이" })).promise;
    assert.equal(seen.length, 2, label);
    assert.ok(seen[0].argv.includes("resume"), `${label}: 첫 시도는 이어받기`);
    assert.ok(seen[0].prompt.startsWith("차이"));
    assert.ok(!seen[1].argv.includes("resume") && !seen[1].argv.includes("--ephemeral"), `${label}: 두 번째는 기록을 남기는 새 실행`);
    assert.ok(seen[1].prompt.startsWith("전체"), `${label}: 전체 프롬프트`);
    assert.equal(result.ok, true, label);
    assert.equal(result.text, "다시 답");
    assert.deepEqual(result.cliSession, { sessionId: NEW_SESSION, lastMessageId: "m3", fingerprint: "fp" });
  }
});

test("실행기: 이어받기 실패가 두 번 겹치면 더 하지 않고, 일을 이미 한 실패는 다시 돌리지 않는다", async (t) => {
  const twice = codexFlow(t, [missingStderr, missingStderr]);
  const result = await twice.request(plan({ sessionId: SESSION, prompt: "차이" })).promise;
  assert.equal(twice.seen.length, 2);
  assert.equal(result.ok, false);
  assert.equal(result.cliSession, undefined);

  const command = JSON.stringify({ type: "item.completed", item: { type: "command_execution", command: "ls", exit_code: 0, aggregated_output: "" } });
  const worked = codexFlow(t, [`${lines(threadStarted(SESSION), command)} process.exit(1);`]);
  const failed = await worked.request(plan({ sessionId: SESSION, prompt: "차이" })).promise;
  assert.equal(worked.seen.length, 1, "명령을 돌린 뒤 실패했으면 같은 일을 되풀이하지 않는다");
  assert.equal(failed.ok, false);
});

// Codex는 파일 고치기(file_change, 끝났을 때 한 번)와 MCP 도구(mcp_tool_call, 질문 도구 포함, 시작할 때)도 명령처럼 일을 한 것으로 세야 한다.
test("실행기: 파일을 고친 뒤나 MCP 도구를 돌린 뒤 실패해도 이어받기를 전체 프롬프트로 되풀이하지 않는다", async (t) => {
  const fileChange = JSON.stringify({ type: "item.completed", item: { id: "item_1", type: "file_change", changes: [{ path: "a.txt", kind: "update" }], status: "completed" } });
  const mcpStarted = JSON.stringify({ type: "item.started", item: { id: "item_2", type: "mcp_tool_call", server: "agora_ask", tool: "ask_user", status: "in_progress" } });
  const failed = JSON.stringify({ type: "turn.failed", error: { message: "stream disconnected before completion" } });
  for (const [label, work] of [["file_change", fileChange], ["mcp_tool_call", mcpStarted]]) {
    const flow = codexFlow(t, [`${lines(threadStarted(SESSION), work, failed)} process.exit(1);`, ok(NEW_SESSION)], { permissionMode: "workspace-write" });
    const result = await flow.request(plan({ sessionId: SESSION, prompt: "차이" })).promise;
    assert.equal(flow.seen.length, 1, `${label}: 일을 한 뒤 실패했으면 같은 일을 되풀이하지 않는다`);
    assert.equal(result.ok, false, label);
  }
});

test("Codex 출력: file_change는 끝났을 때, mcp_tool_call은 시작할 때 한 번씩만 도구 시작으로 읽고, 그 밖의 항목은 지금처럼 무시한다", () => {
  const item = (type, extra) => JSON.stringify({ type: extra, item: { id: "item_1", type } });
  const kinds = (...rows) => rows.map((line) => parseCodexLine(line)?.kind ?? null);
  assert.deepEqual(kinds(item("file_change", "item.started"), item("file_change", "item.completed")), [null, "tool-started"]);
  assert.deepEqual(kinds(item("mcp_tool_call", "item.started"), item("mcp_tool_call", "item.completed")), ["tool-started", null]);
  assert.equal(parseCodexLine(item("file_change", "item.completed")).tool, "file_change");
  assert.deepEqual(kinds(item("todo_list", "item.completed"), item("web_search", "item.completed")), [null, null]);
});

test("실행기: 처음 실행과 이어받는 실행은 같은 프로세스 cwd를 쓴다(chat은 채팅 폴더, 쓰기는 프로젝트 작업 폴더)", async (t) => {
  for (const [permissionMode, expectedOf] of [["chat", (flow) => flow.chatDir], ["workspace-write", (flow) => flow.workspace]]) {
    const flow = codexFlow(t, [ok(SESSION), ok(SESSION)], { permissionMode });
    await flow.request(plan(null)).promise;
    await flow.request(plan({ sessionId: SESSION, prompt: "차이" })).promise;
    assert.equal(flow.seen[0].cwd, expectedOf(flow), permissionMode);
    assert.equal(flow.seen[1].cwd, flow.seen[0].cwd, `${permissionMode}: 이어받기`);
    assert.ok(flow.seen[1].argv.includes("resume"));
  }
});
