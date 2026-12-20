"use strict";

// 작업 단계 표시(4-D): 도구·명령 이벤트를 화면에 보낼 단계로 바꾼다. 비밀값은 가린 다음 자르고,
// id가 없는 Codex 명령도 시작·끝이 한 단계로 이어진다.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createStepTracker } = require("../src/chat/chat-run-steps");
const { createLineParser } = require("../src/chat/chat-events");
const { ChatRoom } = require("../src/chat/chat-room");
const { makeAgent } = require("./reply-now-helpers.cjs");
const { COMMAND_TAIL_CHARS } = require("../src/providers/output-events");

const WORKSPACE = path.resolve("work", "proj");
const stepOf = (event) => event && event.step;

test("Claude 도구: 시작은 running, 끝나면 같은 id가 done이고 작업 폴더 안 경로는 상대 경로로 보인다", () => {
  const observe = createStepTracker({ workspace: WORKSPACE });
  const started = stepOf(observe({ kind: "tool-started", tool: "Read", target: path.join(WORKSPACE, "src", "a.js"), toolUseId: "t1" }));
  assert.deepEqual(started, { id: "t1", type: "read", tool: "Read", target: "src/a.js", detail: null, status: "running" });
  const finished = stepOf(observe({ kind: "tool-finished", tool: "Read", toolUseId: "t1", executionStatus: "OBSERVED" }));
  assert.deepEqual(finished, { ...started, status: "done" });
});

test("실패한 도구는 failed이고 오류의 첫 줄이 detail에 간다", () => {
  const observe = createStepTracker();
  observe({ kind: "tool-started", tool: "Read", target: "x.md", toolUseId: "t1" });
  const failed = stepOf(observe({ kind: "tool-finished", tool: "Read", toolUseId: "t1", executionStatus: "FAILED", errorTail: "File does not exist\n자세한 내용" }));
  assert.equal(failed.status, "failed");
  assert.equal(failed.detail, "File does not exist");
  assert.equal(failed.target, "x.md", "시작 때의 대상은 그대로다");
});

test("명령: 종료 코드가 0이 아니면 failed, Claude처럼 종료 코드 없이 stderr만 오면 그 첫 줄이 detail이다", () => {
  const observe = createStepTracker();
  observe({ kind: "command-started", command: "npm test", toolUseId: "c1" });
  const byCode = stepOf(observe({ kind: "command-finished", command: "npm test", toolUseId: "c1", exitCode: 1, stderrTail: "" }));
  assert.deepEqual([byCode.status, byCode.detail], ["failed", "종료 코드 1"]);
  observe({ kind: "command-started", command: "cat a", toolUseId: "c2" });
  const byStderr = stepOf(observe({ kind: "command-finished", command: "cat a", toolUseId: "c2", exitCode: null, stderrTail: "Exit code 1\ncat: a: No such file" }));
  assert.deepEqual([byStderr.status, byStderr.detail], ["failed", "Exit code 1"]);
  observe({ kind: "command-started", command: "ls", toolUseId: "c3" });
  assert.equal(stepOf(observe({ kind: "command-finished", command: "ls", toolUseId: "c3", exitCode: null, stderrTail: "" })).status, "done");
});

test("id가 없는 Codex 명령도 시작과 끝이 한 단계로 이어진다. 같은 명령이 둘이면 먼저 시작한 것부터 끝난다", () => {
  const observe = createStepTracker();
  const a = stepOf(observe({ kind: "command-started", command: "git status" }));
  const b = stepOf(observe({ kind: "command-started", command: "npm test" }));
  const a2 = stepOf(observe({ kind: "command-started", command: "git status" }));
  assert.equal(new Set([a.id, b.id, a2.id]).size, 3, "id를 만들어 준다");
  const endB = stepOf(observe({ kind: "command-finished", command: "npm test", exitCode: 1 }));
  assert.deepEqual([endB.id, endB.status], [b.id, "failed"]);
  const endA = stepOf(observe({ kind: "command-finished", command: "git status", exitCode: 0 }));
  assert.deepEqual([endA.id, endA.status], [a.id, "done"]);
  const endA2 = stepOf(observe({ kind: "command-finished", command: "git status", exitCode: 0 }));
  assert.equal(endA2.id, a2.id);
});

test("시작을 못 본 끝(첫 이벤트를 놓친 경우)도 단계로 남는다", () => {
  const observe = createStepTracker();
  const step = stepOf(observe({ kind: "command-finished", command: "npm run build", exitCode: 0 }));
  assert.deepEqual([step.type, step.target, step.status], ["command", "npm run build", "done"]);
});

test("시작을 못 본 끝이 대상도 도구 이름도 없으면 보일 것이 없으니 단계로 만들지 않는다", () => {
  const observe = createStepTracker();
  assert.equal(observe({ kind: "tool-finished", toolUseId: "모르는 id", executionStatus: "OBSERVED" }), null);
});

test("도구 이름은 단계 종류로 바뀌고, 모르는 도구와 mcp 도구는 tool이다", () => {
  const observe = createStepTracker();
  const typeOf = (tool, i) => stepOf(observe({ kind: "tool-started", tool, target: "x", toolUseId: `k${i}` })).type;
  assert.deepEqual(
    ["Read", "Edit", "MultiEdit", "Write", "Grep", "Glob", "WebFetch", "TodoWrite", "Task", "PowerShell", "read_file", "list_files", "search_files", "mcp__x__y", "Whatever"].map(typeOf),
    ["read", "edit", "edit", "write", "search", "search", "web", "plan", "agent", "command", "read", "read", "search", "tool", "tool"],
  );
});

test("비밀값은 화면에 보낼 글에서 가려진다", () => {
  const observe = createStepTracker();
  const step = stepOf(observe({ kind: "command-started", command: "API_TOKEN=abcdef1234567890 npm run deploy", toolUseId: "c1" }));
  assert.ok(!step.target.includes("abcdef1234567890"), step.target);
  assert.match(step.target, /npm run deploy/);
  const failed = stepOf(observe({ kind: "command-finished", command: "x", toolUseId: "c1", exitCode: null, stderrTail: "denied API_TOKEN=abcdef1234567890" }));
  assert.ok(!failed.detail.includes("abcdef1234567890"), failed.detail);
});

test("가린 다음에 자른다: 자르는 자리에 걸친 JWT가 앞부분만 남지 않는다", () => {
  const observe = createStepTracker();
  const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0." + "s".repeat(80);
  const step = stepOf(observe({ kind: "command-started", command: `${"a".repeat(130)} ${jwt}`, toolUseId: "c1" }));
  assert.ok(!step.target.includes("eyJzdWIi"), step.target);
  assert.ok(step.target.length <= 160);
});

test("아주 긴 명령도 한 줄로 줄어 160자를 넘지 않는다", () => {
  const observe = createStepTracker();
  const step = stepOf(observe({ kind: "command-started", command: `echo ${"가나다 ".repeat(5000)}\n두 번째 줄`, toolUseId: "c1" }));
  assert.ok(step.target.length <= 160);
  assert.ok(!/\n/.test(step.target));
});

test("단계가 아닌 이벤트와 알 수 없는 입력은 null이다", () => {
  const observe = createStepTracker();
  for (const event of [null, undefined, "x", { kind: "delta", text: "a" }, { kind: "status", label: "생각 중" }]) {
    assert.equal(observe(event), null);
  }
});

// 실제 해석기(chat-events)가 만드는 이벤트로: 테스트용으로 손으로 만든 이벤트가 놓친 짝짓기를 본다.
function stepsFrom(provider, lines) {
  const parse = createLineParser(provider);
  const observe = createStepTracker({ workspace: WORKSPACE });
  return lines.map((line) => stepOf(observe(parse(JSON.stringify(line))))).filter(Boolean);
}

test("실제 Claude 해석기: Read와 Bash가 toolu_ id로 시작에서 끝으로 이어지고, 실패한 명령은 failed다", () => {
  const file = path.join(WORKSPACE, "a.md");
  const steps = stepsFrom("claude", [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_01A2b3C4d5E6f7G8h9J0kLmN", name: "Read", input: { file_path: file } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_01A2b3C4d5E6f7G8h9J0kLmN", content: "본문" }] } },
    { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_02", name: "Bash", input: { command: "npm test" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_02", is_error: true, content: "Exit code 1\nboom" }] } },
  ]);
  assert.deepEqual(steps.map((step) => [step.id, step.type, step.target, step.status, step.detail]), [
    ["toolu_01A2b3C4d5E6f7G8h9J0kLmN", "read", "a.md", "running", null],
    ["toolu_01A2b3C4d5E6f7G8h9J0kLmN", "read", "a.md", "done", null],
    ["toolu_02", "command", "npm test", "running", null],
    ["toolu_02", "command", "npm test", "failed", "Exit code 1"],
  ]);
});

test("실제 Codex 해석기: id 없는 명령의 시작과 끝이 한 단계로 이어진다", () => {
  const steps = stepsFrom("codex", [
    { type: "item.started", item: { type: "command_execution", command: "npm test" } },
    { type: "item.completed", item: { type: "command_execution", command: "npm test", exit_code: 1, aggregated_output: "x" } },
  ]);
  assert.deepEqual(steps.map((step) => [step.target, step.status, step.detail]), [["npm test", "running", null], ["npm test", "failed", "종료 코드 1"]]);
  assert.equal(steps[0].id, steps[1].id);
});

// Claude에는 종료 코드가 없고 오류 꼬리가 2KB로 두 번 잘려 온다: 잘린 줄의 앞머리(Authorization:·Set-Cookie:)가 없으면 비밀값을 못 가린다.
function claudeFailDetail(output) {
  const steps = stepsFrom("claude", [
    { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_big", name: "Bash", input: { command: "curl x" } }] } },
    { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_big", is_error: true, content: output }] } },
  ]);
  return steps[1].detail;
}

test("Claude 실패 꼬리가 2KB로 잘려 한 줄의 앞머리를 잃어도 그 조각은 까닭으로 쓰지 않는다", () => {
  const cap = COMMAND_TAIL_CHARS;
  const basic = "dXNlcjpwYXNzd29yZHNlY3JldHZhbHVlMDEyMzQ1Njc4OQ";
  const cookie = "abcdefSECRETCOOKIEVALUE1234567890abcdefghij";
  // 자르는 자리가 비밀값 한가운데에 놓이게 맞춘다: 비밀값 뒤 줄바꿈 하나와 y만 남기면 꼬리가 정확히 상한 길이다.
  const cutInside = (head, secret) => `Exit code 22\n${"x".repeat(300)}\n${head}${secret}\n${"y".repeat(cap - 1 - 30)}`;
  for (const [head, secret] of [["Authorization: Basic ", basic], ["Set-Cookie: session=", cookie]]) {
    const detail = claudeFailDetail(cutInside(head, secret));
    assert.ok(!detail.includes(secret.slice(-30)), `잘린 비밀값이 보인다: ${detail}`);
    assert.match(detail, /^y+…?$/u, "잘린 줄을 건너뛰고 다음 온전한 줄을 쓴다");
  }
  assert.equal(claudeFailDetail("z".repeat(cap + 500)), "실패", "줄바꿈이 없으면 쓸 온전한 줄이 없다");
  assert.equal(claudeFailDetail("Exit code 1\nboom"), "Exit code 1", "꼬리가 잘리지 않았으면 첫 줄이 까닭이다");
});

test("id 없는 끝은 같은 종류(명령·도구)의 열린 단계에만 붙는다", () => {
  const observe = createStepTracker();
  const ls = stepOf(observe({ kind: "command-started", command: "ls -la" }));
  const read = stepOf(observe({ kind: "tool-started", tool: "read_file", target: "a.md" }));
  const readEnd = stepOf(observe({ kind: "tool-finished", tool: "read_file", executionStatus: "OBSERVED" }));
  assert.deepEqual([readEnd.id, readEnd.status, readEnd.target], [read.id, "done", "a.md"]);
  const lsEnd = stepOf(observe({ kind: "command-finished", command: "ls -la", exitCode: 0 }));
  assert.deepEqual([lsEnd.id, lsEnd.status], [ls.id, "done"]);
});

test("숫자 id도 시작과 끝이 이어지고, 이미 닫힌 id의 두 번째 끝은 단계를 다시 만들지 않는다", () => {
  const observe = createStepTracker();
  observe({ kind: "tool-started", tool: "Read", target: "a.md", toolUseId: 7 });
  const end = stepOf(observe({ kind: "tool-finished", tool: "Read", toolUseId: 7, executionStatus: "OBSERVED" }));
  assert.deepEqual([end.id, end.target, end.status], ["7", "a.md", "done"]);
  assert.equal(observe({ kind: "tool-finished", tool: "Read", toolUseId: 7, executionStatus: "OBSERVED" }), null, "대상이 비어 화면의 줄을 덮어쓰지 않게 버린다");
});

// 러너 대신 emitEvent를 붙잡아 이벤트를 직접 흘리는 방(chat-repeat-failure.test.js와 같은 방식).
test("방: 도구 이벤트가 step run-event로 나가고 비밀값은 가려진다", async () => {
  let emit = null;
  const room = new ChatRoom({
    agents: [makeAgent("claude")],
    meta: { permissionMode: "chat", workspace: WORKSPACE },
    runAgent: ({ emitEvent }) => {
      emit = emitEvent;
      return { promise: new Promise(() => {}), cancel: () => {} };
    },
  });
  const steps = [];
  room.on("run-event", (payload) => { if (payload.kind === "step") steps.push(payload); });
  room.sendUserMessage("@claude 해줘");
  for (let i = 0; i < 50 && !emit; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(emit, "러너가 시작됐다");
  emit({ kind: "tool-started", tool: "Read", target: path.join(WORKSPACE, "a.md"), toolUseId: "t1" });
  emit({ kind: "command-started", command: "API_TOKEN=abcdef1234567890 npm test", toolUseId: "c1" });
  emit({ kind: "tool-finished", tool: "Read", toolUseId: "t1", executionStatus: "OBSERVED" });
  assert.deepEqual(steps.map((payload) => [payload.agentId, payload.step.id, payload.step.status]), [["claude", "t1", "running"], ["claude", "c1", "running"], ["claude", "t1", "done"]]);
  assert.equal(steps[0].step.target, "a.md");
  assert.ok(!JSON.stringify(steps).includes("abcdef1234567890"));
});
