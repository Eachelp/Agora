"use strict";

// 같은 호출이 같은 오류로 3번 연속 실패하면 방에 한 줄로 알린다(실행은 계속된다).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRepeatFailureDetector, repeatFailureNotice } = require("../src/chat/chat-repeat-failure");
const { ChatRoom } = require("../src/chat/chat-room");
const { makeAgent } = require("./reply-now-helpers.cjs");

const failedCommand = (command = "npm test", stderrTail = "ENOENT: no such file", exitCode = 1) => (
  { kind: "command-finished", command, exitCode, stdoutTail: "", stderrTail }
);
const okCommand = (command = "npm test") => ({ kind: "command-finished", command, exitCode: 0, stdoutTail: "ok", stderrTail: "" });
const failedTool = (tool = "Read", target = "a.md", errorTail = "File does not exist") => (
  { kind: "tool-finished", tool, target, errorTail, executionStatus: "FAILED" }
);

function feed(events) {
  const observe = createRepeatFailureDetector();
  return events.map((event) => observe(event));
}

test("같은 명령이 같은 오류로 세 번째 연속 실패할 때 한 번 알린다", () => {
  const out = feed([failedCommand(), failedCommand(), failedCommand(), failedCommand(), failedCommand()]);
  assert.deepEqual(out, [null, null, { count: 3 }, null, null], "세 번째에 한 번만, 그 뒤에는 다시 알리지 않는다");
});

test("시각과 걸린 시간만 다른 같은 오류는 같은 오류로 센다", () => {
  const out = feed([
    failedCommand("npm test", "2026-12-20T10:00:01Z build failed after 120ms"),
    failedCommand("npm test", "2026-12-20 10:00:09 build failed after 3.5s"),
    failedCommand("npm test", "2026-12-20T10:01:00+09:00  build   failed after 1 s"),
  ]);
  assert.deepEqual(out, [null, null, { count: 3 }]);
});

test("사이에 성공하거나 다른 호출·다른 오류가 끼면 연속이 끊긴다", () => {
  assert.deepEqual(feed([failedCommand(), failedCommand(), okCommand(), failedCommand(), failedCommand()]), [null, null, null, null, null]);
  assert.deepEqual(feed([failedCommand(), failedCommand(), failedCommand("npm run lint"), failedCommand(), failedCommand()]), [null, null, null, null, null]);
  assert.deepEqual(feed([failedCommand(), failedCommand(), failedCommand("npm test", "다른 오류"), failedCommand(), failedCommand()]), [null, null, null, null, null]);
});

test("Claude처럼 종료 코드가 없고 stderr만 있는 명령 실패도 센다. stderr도 종료 코드도 없으면 성공이다", () => {
  const claudeFailure = failedCommand("cat missing.txt", "Exit code 1\ncat: missing.txt: No such file", null);
  assert.deepEqual(feed([claudeFailure, claudeFailure, claudeFailure]), [null, null, { count: 3 }]);
  const unknownEnd = { kind: "command-finished", command: "cat a", exitCode: null, stdoutTail: "내용", stderrTail: "" };
  assert.deepEqual(feed([unknownEnd, unknownEnd, unknownEnd]), [null, null, null]);
});

test("도구 호출은 도구·대상·오류가 모두 같을 때만 센다. 대상을 알 수 없으면 같은 호출로 보지 않는다", () => {
  assert.deepEqual(feed([failedTool(), failedTool(), failedTool()]), [null, null, { count: 3 }]);
  assert.deepEqual(feed([failedTool("Read", "a.md"), failedTool("Read", "b.md"), failedTool("Read", "a.md")]), [null, null, null]);
  assert.deepEqual(feed([failedTool("WebFetch", null), failedTool("WebFetch", null), failedTool("WebFetch", null)]), [null, null, null]);
  const okRead = { kind: "tool-finished", tool: "Read", target: "a.md", executionStatus: "OBSERVED" };
  assert.deepEqual(feed([failedTool(), failedTool(), okRead, failedTool()]), [null, null, null, null]);
});

test("시작 이벤트·상태 이벤트·알 수 없는 입력은 연속을 끊지도 세지도 않는다", () => {
  const out = feed([
    failedCommand(), { kind: "command-started", command: "npm test" }, null, { kind: "status", label: "생각 중" },
    failedCommand(), { kind: "delta", text: "..." }, failedCommand(),
  ]);
  assert.deepEqual(out, [null, null, null, null, null, null, { count: 3 }]);
});

test("알림 문장에는 명령·오류 내용을 싣지 않는다", () => {
  const text = repeatFailureNotice("claude", 3);
  assert.equal(text, "@claude 실행에서 같은 호출이 같은 오류로 3번 연속 실패했습니다. 실행은 계속되고 있습니다.");
});

// 러너 대신 emitEvent를 붙잡아 이벤트를 직접 흘리는 방.
async function roomWithRun(meta = {}) {
  let emit = null;
  let finish = null;
  const room = new ChatRoom({
    agents: [makeAgent("claude")],
    meta: { permissionMode: "chat", ...meta },
    runAgent: ({ emitEvent }) => {
      emit = emitEvent;
      return { promise: new Promise((resolve) => { finish = resolve; }), cancel: () => {} };
    },
  });
  room.sendUserMessage("@claude 해줘");
  for (let i = 0; i < 50 && !emit; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.ok(emit, "러너가 시작됐다");
  const notes = () => room.messages.filter((message) => message.authorType === "system" && /연속 실패/.test(message.text || ""));
  return { room, emit, notes, finish: (text = "끝") => finish({ ok: true, text }) };
}

test("방: 같은 오류가 세 번 연속되면 시스템 메시지 한 줄만 남고 실행은 그대로 끝까지 간다", async () => {
  const { emit, notes, finish, room } = await roomWithRun();
  emit(failedCommand());
  emit(failedCommand());
  assert.equal(notes().length, 0, "두 번까지는 알리지 않는다");
  emit(failedCommand());
  assert.equal(notes().length, 1);
  assert.match(notes()[0].text, /^@claude 실행에서 같은 호출이 같은 오류로 3번 연속 실패했습니다\./);
  emit(failedCommand());
  emit(failedCommand());
  assert.equal(notes().length, 1, "한 실행에서 한 번만 알린다");
  finish("그래도 끝났습니다");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(room.messages.some((message) => message.authorType === "agent" && /그래도 끝났습니다/.test(message.text)), "실행은 멈추지 않았다");
});

test("방: 오류가 서로 다르면 알리지 않는다", async () => {
  const { emit, notes, finish } = await roomWithRun();
  emit(failedCommand("npm test", "오류 하나"));
  emit(failedCommand("npm test", "오류 둘"));
  emit(failedCommand("npm test", "오류 셋"));
  assert.equal(notes().length, 0);
  finish();
});

test("실제 러너와 Claude 해석기: 8KB를 넘는 긴 실패 출력도 호출마다 한 번씩만 와서 세 번째에 알린다", async () => {
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const { runAgentProcess } = require("../src/chat/chat-agent-runner");
  const { createLineParser } = require("../src/chat/chat-events");
  const lines = [];
  for (let i = 0; i < 3; i += 1) {
    lines.push({ type: "assistant", message: { content: [{ type: "tool_use", id: `b${i}`, name: "Bash", input: { command: "npm test" } }] } });
    // 중괄호가 섞인 긴 출력: 러너가 8192자를 넘는 줄을 한 번 더 읽는 복구 경로를 지난다.
    lines.push({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: `b${i}`, is_error: true, content: `Exit code 1\n${"fail {x} ".repeat(1500)}` }] } });
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-repeat-failure-"));
  const script = path.join(dir, "emit.js");
  fs.writeFileSync(script, lines.map((line) => `console.log(${JSON.stringify(JSON.stringify(line))});`).join("\n"));
  const observe = createRepeatFailureDetector();
  const finished = [];
  let reported = null;
  try {
    await runAgentProcess({
      commandPath: process.execPath,
      argv: [script],
      prompt: "x",
      cwd: dir,
      timeoutMs: 10000,
      parseLine: createLineParser("claude"),
      onEvent: (event) => {
        if (event.kind === "command-finished") finished.push(event);
        reported = observe(event) || reported;
      },
    }).promise;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(finished.length, 3, "복구 경로가 같은 결과를 두 번 내지 않는다");
  assert.ok(finished[0].stderrTail.length > 1000);
  assert.deepEqual(reported, { count: 3 });
});
