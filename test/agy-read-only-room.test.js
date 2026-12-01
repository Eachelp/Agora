"use strict";

// agy 읽기 방(workspace-read)의 막기와 그 뒤 화면. 2026-12-02 agy 1.5.21에서 실제로 받은 줄(경로만 바꿨다)을 그대로 쓴다.
// - 설정의 거부 규칙(deny write_file(*))에 걸린 쓰기·고치기는 승인으로 풀리지 않는다 → 승인 요청이 아니라 보통의 도구 실패다.
// - 명령도 거부 규칙(deny command(*))으로 막는다. 묻기 규칙으로 두었을 때는 헤드리스가 물을 수 없어 거절된 뒤 턴이 답 없이
//   끝났다. 그때 받은 줄은 지금도 승인 요청으로 읽는다(쓰기 방의 명령이 같은 문구로 거절된다. 읽기 방에서는 카드 없이
//   "방 권한을 올리라"는 사유로 끝난다, room/response-turn.js의 unapprovableResult).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { parseAgyLine, isAgyDenyRuleError, AGY_READ_ONLY_SETTINGS, AGY_CHAT_SETTINGS } = require("../src/providers/agy");
const { runAgentProcess } = require("../src/chat/chat-agent-runner");

const WS = "C:\\Users\\u\\proj";
const denyMessage = (file) =>
  `permission check failed for write_file "C:/Users/u/proj/${file}": Permission denied for write_file(C:/Users/u/proj/${file}). Matches user-configured deny rule.`;
const step = (fields) => JSON.stringify({ event: "step_update", step_update: fields });
const WRITE_ACTIVE = step({ step_type: "tool", state: "ACTIVE", step_index: 2, tool_info: { name: "write_file", parameters: { Path: `${WS}\\probe.txt` } } });
const WRITE_DENIED = step({
  step_type: "tool", state: "ERROR", step_index: 2,
  tool_info: { name: "write_file", parameters: { Path: `${WS}\\probe.txt` }, error: { message: denyMessage("probe.txt") } },
});
const EDIT_DENIED = step({
  step_type: "tool", state: "ERROR", step_index: 4,
  tool_info: { name: "edit_file", parameters: { Path: `${WS}\\a.txt` }, error: { message: denyMessage("a.txt") } },
});
const COMMAND_ERROR = "permission check failed for command \"Set-Content cmd.txt hello\": user denied permission to run command:\n"
  + "Set-Content cmd.txt hello\nDo not attempt to circumvent this denial by rephrasing the command, using alternative tools/scripts "
  + "(e.g. python, sh, curl), or accessing the same target resource. Proceed without performing this action.";
const COMMAND_DENIED = step({
  step_type: "tool", state: "ERROR", step_index: 2,
  tool_info: { name: "run_command", parameters: { CommandLine: "Set-Content cmd.txt hello" }, error: { message: COMMAND_ERROR } },
});
const COMMAND_STDERR = "jetski: no output produced — a tool required the \"command\" permission that headless mode cannot prompt for, "
  + "so it was auto-denied. Add an allow-rule under permissions.allow in settings.json (e.g. command(<target>)). "
  + "Alternatively, re-run with --dangerously-skip-permissions to auto-approve all tools.\n";
const FINAL = JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "거부 규칙에 막혀 probe.txt를 만들지 못했습니다.\n", num_turns: 1 } });
const EMPTY_RESULT = JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "", num_turns: 1 } });

test("읽기 방 설정은 확인한 값 그대로다(기본 모드 고정, 쓰기·명령 거부)", () => {
  assert.deepEqual(JSON.parse(AGY_READ_ONLY_SETTINGS), {
    agentMode: "", toolPermission: "request-review", allowNonWorkspaceAccess: false,
    permissions: { deny: ["write_file(*)", "command(*)"] },
  });
});

test("대화 방 설정은 읽기 방 설정에 read_file(*) 거부를 더한 것이다", () => {
  const chat = JSON.parse(AGY_CHAT_SETTINGS);
  assert.deepEqual(chat.permissions, { deny: ["read_file(*)", "write_file(*)", "command(*)"] });
  assert.deepEqual({ ...chat, permissions: undefined }, { ...JSON.parse(AGY_READ_ONLY_SETTINGS), permissions: undefined });
});

// 대화 방에서 cwd 밖 파일을 read_file로 읽으라고 했을 때 받은 줄(2026-12-02, agy 1.5.21, 경로만 바꿨다).
const READ_DENIED = step({
  step_type: "tool", state: "ERROR", step_index: 2,
  tool_info: {
    name: "read_file", parameters: { Path: "C:\\Users\\u\\outside\\marker.txt" },
    error: { message: "permission check failed for read_file \"C:/Users/u/outside/marker.txt\": Permission denied for read_file(C:/Users/u/outside/marker.txt). Matches user-configured deny rule." },
  },
});
const READ_FINAL = JSON.stringify({ event: "result", result: { status: "SUCCESS", response: "읽지 못함\n", num_turns: 1 } });

test("대화 방에서 거부 규칙에 걸린 read_file도 승인 요청이 아니라 도구 실패이고, 모델의 답으로 정상 끝난다", async (t) => {
  const event = parseAgyLine(READ_DENIED);
  assert.equal(event.kind, "tool-finished");
  assert.match(event.errorTail, /Permission denied for read_file/);
  const result = await fakeAgy(t, { lines: [READ_DENIED, READ_FINAL] });
  assert.equal(result.ok, true);
  assert.equal(result.text, "읽지 못함");
  assert.ok(!result.approvalRequired);
});

test("거부 규칙에 걸린 write_file·edit_file은 승인 요청이 아니라 오류가 붙은 도구 실패로 읽는다", () => {
  assert.equal(isAgyDenyRuleError(denyMessage("probe.txt")), true);
  assert.equal(isAgyDenyRuleError(COMMAND_ERROR), false);
  for (const line of [WRITE_DENIED, EDIT_DENIED]) {
    const event = parseAgyLine(line);
    assert.equal(event.kind, "tool-finished", line);
    assert.match(JSON.stringify(event), /deny rule/);
  }
  // 묻기 규칙에 걸려 거절된 명령은 지금처럼 승인 요청이다(무엇을 청했는지 명령을 함께 싣는다).
  const command = parseAgyLine(COMMAND_DENIED);
  assert.equal(command.kind, "approval-required");
  assert.deepEqual(command.target, { type: "command", command: "Set-Content cmd.txt hello" });
});

// 거부 규칙에 걸린 명령(읽기·대화 방의 deny command(*)). 2026-12-02 agy 1.5.21에서 읽기 방에 "폴더의 파일을 확인하고 a.txt를
// 요약"을 시켰을 때 run_command(Get-ChildItem -Force)가 이 규칙으로 막히고 모델이 이어서 답했다. 오류 줄 전체는 받아 두지
// 않았다. 끝 문구("Matches user-configured deny rule.")만 실제 그대로이고 앞부분은 write_file 줄의 꼴을 따랐다.
test("거부 규칙에 걸린 명령도 승인 요청이 아니라 끝난 명령으로 읽고, 모델의 답으로 정상 끝난다", async (t) => {
  const denied = step({
    step_type: "tool", state: "ERROR", step_index: 2,
    tool_info: {
      name: "run_command", parameters: { CommandLine: "Get-ChildItem -Force" },
      error: { message: "permission check failed for command \"Get-ChildItem -Force\": Permission denied for command(Get-ChildItem -Force). Matches user-configured deny rule." },
    },
  });
  assert.equal(parseAgyLine(denied).kind, "command-finished");
  const result = await fakeAgy(t, { lines: [denied, FINAL] });
  assert.equal(result.ok, true);
  assert.ok(!result.approvalRequired);
});

// 가짜 agy: 받은 줄을 stdout으로, stderr 문구를 stderr로 내고 끝난다.
function fakeAgy(t, { lines, stderr = "" }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-agy-readonly-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const script = path.join(dir, "fake-agy.js");
  fs.writeFileSync(script, `process.stdout.write(${JSON.stringify(lines.join("\n") + "\n")});\nprocess.stderr.write(${JSON.stringify(stderr)});\n`);
  return runAgentProcess({
    commandPath: process.execPath,
    argv: [script],
    prompt: "",
    cwd: dir,
    timeoutMs: 10000,
    parseLine: parseAgyLine,
  }).promise;
}

test("쓰기가 거부 규칙에 막혀도 모델이 까닭을 답하면 그 답으로 끝나고 승인 요청이 남지 않는다", async (t) => {
  const result = await fakeAgy(t, { lines: [WRITE_ACTIVE, WRITE_DENIED, FINAL] });
  assert.equal(result.ok, true);
  assert.match(result.text, /거부 규칙/);
  assert.ok(!result.approvalRequired);
});

test("거부 규칙에 막히고 답이 비어도 승인 요청(카드로 풀 수 없는)으로 바꾸지 않는다", async (t) => {
  const result = await fakeAgy(t, { lines: [WRITE_ACTIVE, WRITE_DENIED, EMPTY_RESULT], stderr: denyMessage("probe.txt") });
  assert.equal(result.ok, false);
  assert.ok(!result.approvalRequired);
});

test("묻기 규칙에 걸려 거절된 명령(답 없음)은 명령을 실은 승인 요청으로 끝난다", async (t) => {
  const result = await fakeAgy(t, { lines: [COMMAND_DENIED], stderr: COMMAND_STDERR });
  assert.equal(result.ok, false);
  assert.equal(result.approvalRequired, true);
  assert.deepEqual(result.approval.target, { type: "command", command: "Set-Content cmd.txt hello" });
});
