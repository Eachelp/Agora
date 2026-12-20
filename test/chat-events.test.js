const test = require("node:test");
const assert = require("node:assert/strict");

const { createLineParser } = require("../src/chat/chat-events");
const { parseClaudeLine } = require("../src/providers/claude");
const { parseCodexLine } = require("../src/providers/codex");
const { parseAgyLine } = require("../src/providers/agy");

test("claude: 텍스트 델타 스트림 이벤트", () => {
  const line = JSON.stringify({
    type: "stream_event",
    event: { type: "content_block_delta", delta: { type: "text_delta", text: "안녕" } },
  });
  assert.deepEqual(parseClaudeLine(line), { kind: "delta", text: "안녕" });
});

test("claude: Read 도구는 탐색 이벤트로 정규화", () => {
  const line = JSON.stringify({
    type: "assistant",
    message: {
      content: [{
        type: "tool_use",
        id: "tool-1",
        name: "Read",
        input: { file_path: "src/chat/chat-room.js" },
      }],
    },
  });
  const parsed = parseClaudeLine(line);
  assert.equal(parsed.kind, "tool-started");
  assert.equal(parsed.tool, "Read");
  assert.equal(parsed.target, "src/chat/chat-room.js");
  assert.equal(parsed.toolUseId, "tool-1");
  assert.ok(Number.isFinite(parsed.startedAt));
});

test("claude: Bash는 기존 command-started 계약을 유지", () => {
  const line = JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "bash-1", name: "Bash", input: { command: "npm test" } }] },
  });
  const parsed = parseClaudeLine(line);
  assert.equal(parsed.kind, "command-started");
  assert.equal(parsed.command, "npm test");
  assert.equal(parsed.toolUseId, "bash-1");
});

test("claude: tool_result는 tool-finished와 output bytes를 남긴다", () => {
  const line = JSON.stringify({
    type: "user",
    message: {
      content: [{
        type: "tool_result",
        tool_use_id: "tool-1",
        content: "파일 내용",
      }],
    },
  });
  const parsed = parseClaudeLine(line);
  assert.equal(parsed.kind, "tool-finished");
  assert.equal(parsed.toolUseId, "tool-1");
  assert.equal(parsed.outputBytes, Buffer.byteLength("파일 내용", "utf8"));
});

test("claude: 실제 line parser는 Bash 결과를 command-finished로 복원한다", () => {
  const parser = createLineParser("claude");
  const started = parser(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "bash-1", name: "Bash", input: { command: "npm test" } }] },
  }));
  assert.equal(started.kind, "command-started");

  const finished = parser(JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "bash-1", content: "525 passed", exit_code: 0 }] },
  }));
  assert.equal(finished.kind, "command-finished");
  assert.equal(finished.command, "npm test");
  assert.equal(finished.exitCode, 0);
  assert.equal(finished.stdoutTail, "525 passed");
  assert.equal(finished.toolUseId, "bash-1");
});

test("claude: 실제 line parser는 Read 결과에 도구와 target을 복원한다", () => {
  const parser = createLineParser("claude");
  parser(JSON.stringify({
    type: "assistant",
    message: { content: [{ type: "tool_use", id: "read-1", name: "Read", input: { file_path: "src/main.js" } }] },
  }));
  const finished = parser(JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: "read-1", content: "abc" }] },
  }));
  assert.equal(finished.kind, "tool-finished");
  assert.equal(finished.tool, "Read");
  assert.equal(finished.target, "src/main.js");
  assert.equal(finished.outputBytes, 3);
});

test("line parser는 실행 단위 telemetry snapshot을 노출한다", () => {
  const parser = createLineParser("claude");
  assert.equal(typeof parser.getTelemetry, "function");
  for (let i = 0; i < 4; i += 1) {
    const id = `read-${i}`;
    parser(JSON.stringify({
      type: "assistant",
      message: { content: [{ type: "tool_use", id, name: "Read", input: { file_path: "src/large.js" } }] },
    }));
    parser(JSON.stringify({
      type: "user",
      message: { content: [{ type: "tool_result", tool_use_id: id, content: "x".repeat(100) }] },
    }));
  }
  const telemetry = parser.getTelemetry();
  assert.equal(telemetry.toolSummary.started, 4);
  assert.equal(telemetry.toolSummary.finished, 4);
  assert.equal(telemetry.toolSummary.maxRepeatCount, 4);
  assert.equal(telemetry.exploration.status, "WARNING");
});

test("claude: result 성공은 final, 실패는 error", () => {
  const success = JSON.stringify({ type: "result", subtype: "success", result: "최종 답변" });
  assert.deepEqual(parseClaudeLine(success), { kind: "final", text: "최종 답변" });

  const failure = JSON.stringify({ type: "result", subtype: "error_max_turns", is_error: true, result: "한도" });
  assert.equal(parseClaudeLine(failure).kind, "error");
});

test("claude: 알 수 없는 이벤트/비JSON은 무시", () => {
  assert.equal(parseClaudeLine(JSON.stringify({ type: "system", subtype: "init" })), null);
  assert.equal(parseClaudeLine("plain text line"), null);
  assert.equal(parseClaudeLine('{"broken json'), null);
});

test("claude: system/init의 model은 별칭이 실제로 풀린 모델로 보고된다", () => {
  const init = JSON.stringify({
    type: "system",
    subtype: "init",
    session_id: "sess-1",
    model: "claude-fable-5-1",
    tools: ["Read"],
  });
  assert.deepEqual(parseClaudeLine(init), { kind: "session-info", model: "claude-fable-5-1" });
  // argv 안전 문자 밖의 값이나 빈 값은 무시한다.
  assert.equal(parseClaudeLine(JSON.stringify({ type: "system", subtype: "init", model: "bad model;rm" })), null);
  assert.equal(parseClaudeLine(JSON.stringify({ type: "system", subtype: "init", model: "" })), null);
  assert.equal(parseClaudeLine(JSON.stringify({ type: "system", subtype: "compact_boundary", model: "x" })), null);
  // 세션 id 추출 파서를 거쳐도 그대로 전달된다.
  const parser = createLineParser("claude", { onSessionId: () => {} });
  assert.deepEqual(parser(init), { kind: "session-info", model: "claude-fable-5-1" });
});

test("codex: 신형 item.completed agent_message는 final", () => {
  const line = JSON.stringify({
    type: "item.completed",
    item: { type: "agent_message", text: "코덱스 답변" },
  });
  assert.deepEqual(parseCodexLine(line), { kind: "final", text: "코덱스 답변" });
});

test("codex: 명령 실행 시작은 공통 command-started 이벤트", () => {
  const line = JSON.stringify({
    type: "item.started",
    item: { type: "command_execution", command: "ls -al" },
  });
  const parsed = parseCodexLine(line);
  assert.equal(parsed.kind, "command-started");
  assert.equal(parsed.command, "ls -al");
  assert.ok(Number.isFinite(parsed.startedAt));
});

test("codex: turn.failed의 중첩 오류 원인을 표시한다", () => {
  const line = JSON.stringify({
    type: "turn.failed",
    error: { message: "127.0.0.1 프록시 연결 거부" },
  });
  assert.deepEqual(parseCodexLine(line), {
    kind: "error",
    message: "127.0.0.1 프록시 연결 거부",
  });
});

test("codex: 구형 msg 스키마도 처리한다", () => {
  const finalLine = JSON.stringify({ id: "1", msg: { type: "agent_message", message: "구형 답변" } });
  assert.deepEqual(parseCodexLine(finalLine), { kind: "final", text: "구형 답변" });

  const execLine = JSON.stringify({ id: "2", msg: { type: "exec_command_begin", command: ["git", "status"] } });
  const started = parseCodexLine(execLine);
  assert.equal(started.kind, "command-started");
  assert.equal(started.command, "git status");

  const errorLine = JSON.stringify({ id: "3", msg: { type: "error", message: "문제 발생" } });
  assert.equal(parseCodexLine(errorLine).kind, "error");
});

test("agy stream-json의 최종 응답과 권한 거부를 정규화한다", () => {
  assert.equal(typeof createLineParser("claude"), "function");
  assert.equal(typeof createLineParser("codex"), "function");
  assert.equal(typeof createLineParser("agy"), "function");
  assert.deepEqual(parseAgyLine(JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "안녕" } })), { kind: "final", text: "안녕", terminal: true });
  const denied = parseAgyLine(JSON.stringify({ event: "step_update", step_update: { state: "ERROR", tool_name: "run_command", tool_info: { error: { message: "permission denied" } } } }));
  assert.equal(denied.kind, "approval-required");
});

test("agy의 비-command 도구는 tool-started/tool-finished로 정규화", () => {
  const started = parseAgyLine(JSON.stringify({
    event: "step_update",
    step_update: {
      id: "s-1",
      state: "STARTED",
      tool_name: "read_file",
      input: { path: "src/main.js" },
    },
  }));
  assert.equal(started.kind, "tool-started");
  assert.equal(started.tool, "read_file");
  assert.equal(started.target, "src/main.js");

  const finished = parseAgyLine(JSON.stringify({
    event: "step_update",
    step_update: {
      id: "s-1",
      state: "SUCCESS",
      tool_name: "read_file",
      output: "abc",
    },
  }));
  assert.equal(finished.kind, "tool-finished");
  assert.equal(finished.tool, "read_file");
  assert.equal(finished.outputBytes, 3);
});

// AGY는 내부 오류 문구에도 permission을 쓴다. 그걸 승인 요청으로 읽으면 그 턴이
// 승인 대기로 끊기고, 뒤이어 도착한 정상 응답까지 버려진다(실제로 관측된 사고).
test("agy: 도구 호출 자체가 잘못된 내부 오류는 승인 요청이 아니다", () => {
  const step = (message) => JSON.stringify({
    event: "step_update",
    step_update: {
      step_index: 56,
      state: "ERROR",
      step_type: "tool",
      tool_name: "write_to_file",
      tool_info: { name: "write_to_file", error: { type: "TOOL_ERROR", message } },
    },
  });

  // 실제 로그에서 관측된 두 문구.
  const internal = "declaring permissions: cortex tool write_to_file: convert tool call for permissions: "
    + "model output error: invalid tool call error (invalid_args) G:\\x is not a valid artifact path";
  assert.equal(parseAgyLine(step(internal)).kind, "tool-finished");
  assert.equal(parseAgyLine(step("granting access to G:\\x: The parameter is incorrect.")).kind, "tool-finished");

  // 진짜 승인 요청은 그대로 승인으로 읽는다.
  const approval = parseAgyLine(step("permission denied: user approval required to run this command"));
  assert.equal(approval.kind, "approval-required");
  assert.match(approval.summary, /write_to_file/);
});

// AGY의 진짜 거부 문구는 사용자의 명령을 그대로 되풀이한다:
//   "User denied permission to run command:\n<명령어>"
// 내부 오류 표식을 메시지 전체에 대고 검사하면, 명령어 안에 우연히 그 표식이
// 들어 있을 때 **진짜 권한 거부가 삼켜져** 승인 카드가 뜨지 않는다.
test("agy: 거부 메시지에 되풀이된 명령어 때문에 승인 판정이 뒤집히지 않는다", () => {
  const denial = (commandLine) => JSON.stringify({
    event: "step_update",
    step_update: {
      state: "ERROR",
      step_type: "tool",
      tool_name: "run_command",
      tool_info: {
        name: "run_command",
        parameters: { CommandLine: commandLine },
        error: { type: "TOOL_ERROR", message: "User denied permission to run command:\n" + commandLine },
      },
    },
  });

  for (const command of [
    "ls -al",
    'echo "not a valid path"',
    'python -c "raise ValueError(invalid_args)"',
    "check --parameter is incorrect",
  ]) {
    assert.equal(
      parseAgyLine(denial(command)).kind,
      "approval-required",
      `명령어 내용이 승인 판정을 바꾸면 안 됩니다: ${command}`
    );
  }

  // 진짜 내부 오류는 여전히 승인이 아니다.
  const internal = JSON.stringify({
    event: "step_update",
    step_update: {
      state: "ERROR",
      step_type: "tool",
      tool_name: "write_to_file",
      tool_info: {
        name: "write_to_file",
        error: { message: "declaring permissions: cortex tool write_to_file: model output error: invalid tool call error (invalid_args) x is not a valid artifact path" },
      },
    },
  });
  assert.equal(parseAgyLine(internal).kind, "tool-finished");
});

// 아래는 AIG 아틀리에 21ab9e68에서 옮긴 시험이다(handoff 2026-10-15 A1).
// 승인 범위 A안: 무엇을 청했는지 읽어야 그것만 허락할 수 있다. 문구는 2026-10-15 agy 1.3.4 실측.
test("agy: 승인 요청이 청한 경로·명령을 함께 읽는다", () => {
  const denied = (tool, parameters, message) => parseAgyLine(JSON.stringify({
    event: "step_update",
    step_update: { state: "ERROR", tool_name: tool, tool_info: { name: tool, parameters, error: { type: "TOOL_ERROR", message } } },
  }));
  const write = denied("write_to_file", { TargetFile: "D:/agy-probe-tmp/note.txt" },
    'permission check failed for write_file "D:\\\\agy-probe-tmp\\\\note.txt": user denied permission for write_file(D:\\agy-probe-tmp\\note.txt)');
  assert.equal(write.kind, "approval-required");
  assert.deepEqual(write.target, { type: "path", path: "D:/agy-probe-tmp/note.txt", isDirectory: false });

  const list = denied("list_dir", { DirectoryPath: "/home/user/data" }, "user denied permission for list_dir(/home/user/data)");
  assert.deepEqual(list.target, { type: "path", path: "/home/user/data", isDirectory: true });

  const command = denied("run_command", { CommandLine: "npm test" }, "User denied permission to run command:\nnpm test");
  assert.deepEqual(command.target, { type: "command", command: "npm test" });

  // 상대 경로나 알 수 없는 인자는 좁힐 근거가 없다. 대상 없이 승인 요청만 남긴다.
  const unknown = denied("write_to_file", { TargetFile: "notes/new.md" }, "user denied permission for write_file(notes/new.md)");
  assert.equal(unknown.kind, "approval-required");
  assert.equal(unknown.target, undefined);
});

test("agy가 실패 상태로 끝나도 result.response 본문을 error 이벤트의 partialText로 싣는다", () => {
  const failed = parseAgyLine(JSON.stringify({
    event: "result",
    result: { status: "ERROR", error: "API error (attempt 1): INTERNAL (code 500)", response: "문서 8건을 현행화했습니다.\n@codex 재검수 부탁드립니다.\n" },
  }));
  assert.equal(failed.kind, "error");
  assert.match(failed.message, /INTERNAL \(code 500\)/);
  assert.equal(failed.partialText, "문서 8건을 현행화했습니다.\n@codex 재검수 부탁드립니다.");
  const noBody = parseAgyLine(JSON.stringify({ event: "result", result: { status: "ERROR", error: "boom" } }));
  assert.equal(noBody.kind, "error");
  assert.equal("partialText" in noBody, false, "본문이 없으면 필드를 만들지 않는다");
});


test("claude 해석기: Write·Edit 결과의 파일이 실행 단위 telemetry의 changedFiles에 남는다", () => {
  const parser = createLineParser("claude");
  const run = (id, name, input, extra = {}) => {
    parser(JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id, name, input }] } }));
    parser(JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "ok", ...extra }] } }));
  };
  run("w1", "Write", { file_path: "D:/work/보고서.md", content: "..." });
  run("e1", "Edit", { file_path: "D:/work/표.csv", old_string: "a", new_string: "b" }, { is_error: true, content: "String not found" });
  run("r1", "Read", { file_path: "D:/work/읽기만.md" });
  assert.deepEqual(parser.getTelemetry().toolSummary.changedFiles, ["D:/work/보고서.md"]);
});
