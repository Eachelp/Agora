"use strict";

// 프로바이더 CLI의 구조화 출력(JSONL)을 공통 이벤트로 정규화합니다.
//   { kind: "delta", text }   — 실시간 본문 조각 (claude stream-json)
//   { kind: "status", label } — 사고 등 상태 표시
//   { kind: "final", text }   — 신뢰 가능한 최종 답변
//   { kind: "error", message }
//   { kind: "command-started|command-finished", ... } — shell/command 실행
//   { kind: "tool-started|tool-finished", ... }       — Read/Grep/Glob 등 비-command 도구
// 알 수 없는 줄은 null(무시)로 처리해, CLI 버전이 바뀌어도 조용히 동작합니다.
// 이 파일은 공통 이벤트의 모양과 그것을 만드는 도우미를 둔다. 공급자별 해석은 같은 폴더의 claude·codex·agy.js가,
// 해석기 조립(사용량·텔레메트리·세션 id 알림 붙이기)은 chat/chat-events.js가 맡는다.

function parseJsonLine(line) {
  const trimmed = String(line || "").trim();
  if (!trimmed || trimmed[0] !== "{") return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function truncateLabel(text, limit = 80) {
  const compact = String(text || "").replace(/\s+/g, " ").trim();
  return compact.length > limit ? `${compact.slice(0, limit)}…` : compact;
}

const COMMAND_TAIL_CHARS = 2 * 1024;
const TOOL_TARGET_CHARS = 512;

function tailOutput(value, limit = COMMAND_TAIL_CHARS) {
  if (value == null) return { text: "", truncated: false };
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(-limit), truncated: true };
}

function commandValue(value) {
  if (Array.isArray(value)) return value.map((part) => String(part)).join(" ");
  if (typeof value === "string" && value.trim()) return value.trim();
  return null;
}

function commandStarted(command, toolUseId = null) {
  const value = commandValue(command);
  return {
    kind: "command-started",
    command: value,
    toolUseId: toolUseId || null,
    startedAt: Date.now(),
  };
}

function commandFinished({ command = null, exitCode = null, stdout = null, stderr = null, startedAt = null, toolUseId = null } = {}) {
  const out = tailOutput(stdout);
  const err = tailOutput(stderr);
  return {
    kind: "command-finished",
    command: commandValue(command),
    toolUseId: toolUseId || null,
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    stdoutTail: out.text,
    stderrTail: err.text,
    startedAt: Number.isFinite(startedAt) ? startedAt : null,
    finishedAt: Date.now(),
    truncated: Boolean(out.truncated || err.truncated),
    executionStatus: Number.isInteger(exitCode) ? "OBSERVED" : "PARTIAL",
  };
}

function compactToolTarget(value) {
  if (value == null) return null;
  const text = typeof value === "string" ? value : JSON.stringify(value);
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return null;
  return compact.length > TOOL_TARGET_CHARS
    ? `${compact.slice(0, TOOL_TARGET_CHARS)}…`
    : compact;
}

function toolTarget(input) {
  if (!input || typeof input !== "object") return compactToolTarget(input);
  for (const key of ["file_path", "path", "pattern", "query", "glob", "command"]) {
    if (input[key] != null) return compactToolTarget(input[key]);
  }
  return null;
}

function toolStarted({ tool, input = null, toolUseId = null } = {}) {
  return {
    kind: "tool-started",
    tool: truncateLabel(tool || "tool", 80),
    target: toolTarget(input),
    toolUseId: toolUseId || null,
    startedAt: Date.now(),
  };
}

function toolFinished({ tool = null, output = null, error = null, toolUseId = null, startedAt = null, exitCode = null } = {}) {
  const out = tailOutput(output);
  const err = tailOutput(error);
  return {
    kind: "tool-finished",
    tool: tool ? truncateLabel(tool, 80) : null,
    toolUseId: toolUseId || null,
    exitCode: Number.isInteger(exitCode) ? exitCode : null,
    outputBytes: typeof output === "string" ? Buffer.byteLength(output, "utf8") : out.text.length,
    outputTail: out.text,
    errorTail: err.text,
    startedAt: Number.isFinite(startedAt) ? startedAt : null,
    finishedAt: Date.now(),
    truncated: Boolean(out.truncated || err.truncated),
    executionStatus: error ? "FAILED" : Number.isInteger(exitCode) ? "OBSERVED" : "PARTIAL",
  };
}

function isCommandTool(name) {
  return /^(bash|shell|run_command|run-command|command|exec)$/i.test(String(name || ""));
}

module.exports = {
  parseJsonLine,
  truncateLabel,
  commandStarted,
  commandFinished,
  toolStarted,
  toolFinished,
  isCommandTool,
  COMMAND_TAIL_CHARS,
};
