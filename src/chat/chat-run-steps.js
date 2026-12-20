"use strict";

// 실행 중 도구·명령 이벤트(tool-*·command-*)를 화면에 보낼 "작업 단계"로 바꾼다.
// 출처: CodePet src/chat/chat-run-steps.js (0954842), MIT — 단계 형식과 도구 이름 표를 가져왔고, Agora의 이벤트에서 단계를 만드는 부분은 다시 썼다.
//
// 실행 이벤트: { kind: "step", step }
// step = { id, type, tool, target, detail, status: "running" | "done" | "failed" }
//   target: 파일은 작업 폴더 기준 상대 경로, 명령은 명령 한 줄, 검색은 검색어. detail: 실패한 단계의 한 줄 까닭.
// 모든 글은 비밀값을 가린 다음 한 줄로 줄여 자른다. 원문은 작업 기록에만 남는다.

const path = require("node:path");
const { redactSensitiveText } = require("./redact");
const { finishFailed } = require("./chat-repeat-failure");
const { COMMAND_TAIL_CHARS } = require("../providers/output-events");

const MAX_TARGET = 160;
const MAX_DETAIL = 80;
// 가리기 전에 잘라 내는 상한. 화면에는 앞 160자만 가므로 이보다 뒤는 볼 일이 없고, 명령 하나가 수 MB여도 가리는 비용이 묶인다.
const MAX_RAW = 4096;

// 도구 이름(소문자) → 단계 종류. Claude 도구와 Gemini API 도구(list_files·read_file·search_files)를 다룬다.
// 모르는 도구와 mcp 도구는 "tool"이다.
const TOOL_TYPES = new Map([
  ["read", "read"], ["notebookread", "read"], ["ls", "read"], ["list_files", "read"], ["read_file", "read"],
  ["edit", "edit"], ["multiedit", "edit"], ["notebookedit", "edit"],
  ["write", "write"],
  ["bash", "command"], ["powershell", "command"],
  ["grep", "search"], ["glob", "search"], ["toolsearch", "search"], ["search_files", "search"],
  ["webfetch", "web"], ["websearch", "web"],
  ["todowrite", "plan"], ["exitplanmode", "plan"],
  ["task", "agent"], ["agent", "agent"],
]);
const PATH_TYPES = new Set(["read", "edit", "write"]);

// 파일을 쓰는 도구인가: 단계 표시가 수정·쓰기로 세는 도구다. 지휘 보고의 "관찰된 변경 파일"(chat-run-telemetry)이 같은 기준을 쓴다.
const isFileWriteTool = (tool) => ["edit", "write"].includes(TOOL_TYPES.get(String(tool || "").trim().toLowerCase()));

// 가린 다음에 한 줄로 줄이고 자른다(자르고 가리면 잘린 토큰이 가림 패턴에 걸리지 않는다).
function clean(value, limit) {
  const text = redactSensitiveText(String(value ?? "").slice(0, MAX_RAW)).replace(/\s+/gu, " ").trim();
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

// 작업 폴더 안의 절대 경로는 상대 경로로 바꿔 화면이 짧아지고 사용자 폴더 이름이 덜 드러나게 한다.
function displayPath(value, workspace) {
  const text = String(value || "");
  if (!workspace || !path.isAbsolute(text)) return text;
  const relative = path.relative(workspace, text);
  return relative && !relative.startsWith("..") && !path.isAbsolute(relative) ? relative.split(path.sep).join("/") : text;
}

function firstLine(value) {
  return String(value || "").split(/\r?\n/).find((line) => line.trim()) || "";
}

// 실패 꼬리의 까닭 한 줄. 꼬리가 상한 길이면 앞이 잘렸을 수 있다: 첫 줄은 앞머리(Authorization:·Set-Cookie:)를 잃어 비밀값을 못 가리니 버리고 다음 온전한 줄을 쓴다.
function failureLine(tail) {
  const text = String(tail || "");
  if (text.length < COMMAND_TAIL_CHARS) return firstLine(text);
  const cut = text.indexOf("\n");
  return cut < 0 ? "" : firstLine(text.slice(cut + 1));
}

// 실행 하나마다 하나를 만든다. 이벤트를 넘기면 단계 이벤트({ kind: "step", step })를, 단계와 무관한 이벤트면 null을 돌려준다.
function createStepTracker({ workspace = null } = {}) {
  const open = new Map(); // id → 끝나지 않은 단계
  const idless = []; // id 없이 시작한 단계(Codex 명령, AGY 도구)의 { id, command }, 먼저 시작한 순서
  const closed = new Set(); // 끝난 단계의 id: 같은 id의 두 번째 끝이 화면의 줄을 덮어쓰지 않게 한다
  let seq = 0;

  const make = (event, id, status, detail = null) => {
    const command = event.kind.startsWith("command");
    const type = command ? "command" : TOOL_TYPES.get(String(event.tool || "").trim().toLowerCase()) || "tool";
    const raw = command ? event.command : event.target;
    return {
      id,
      type,
      tool: event.tool ? clean(event.tool, 60) : null,
      target: clean(PATH_TYPES.has(type) ? displayPath(raw, workspace) : raw, MAX_TARGET),
      detail,
      status,
    };
  };

  // 같은 id의 끝: 시작 때의 대상은 그대로 두고 상태와 까닭만 바꾼다. id가 없으면 같은 종류(명령·도구)에서 같은 명령의 먼저 시작한 단계에 붙인다.
  const idOfStarted = (event) => {
    if (event.toolUseId) return open.has(String(event.toolUseId)) ? String(event.toolUseId) : null;
    const command = event.kind.startsWith("command");
    const at = idless.findIndex((entry) => entry.command === command && (!event.command || open.get(entry.id).target === clean(event.command, MAX_TARGET)));
    return at < 0 ? null : idless.splice(at, 1)[0].id;
  };

  return function observe(event) {
    if (!event || typeof event !== "object") return null;
    if (event.kind === "tool-started" || event.kind === "command-started") {
      const id = event.toolUseId ? String(event.toolUseId) : `s${++seq}`;
      const step = make(event, id, "running");
      open.set(id, step);
      if (!event.toolUseId) idless.push({ id, command: event.kind.startsWith("command") });
      return { kind: "step", step };
    }
    if (event.kind !== "tool-finished" && event.kind !== "command-finished") return null;
    const failed = finishFailed(event);
    const reason = failed
      ? (Number.isInteger(event.exitCode) && event.exitCode !== 0 ? `종료 코드 ${event.exitCode}` : "") || clean(failureLine(event.stderrTail || event.errorTail), MAX_DETAIL) || "실패"
      : null;
    const id = idOfStarted(event);
    const started = id === null ? null : open.get(id);
    open.delete(id);
    if (started) closed.add(id);
    else if (event.toolUseId && closed.has(String(event.toolUseId))) return null;
    // 시작을 못 본 끝(첫 이벤트를 놓친 경우)도 보일 것이 있으면 단계로 남긴다. 보일 것이 없는 끝(Claude의 짝 없는 결과)은 버린다.
    if (!started && !(event.command || event.target || event.tool)) return null;
    const step = started
      ? { ...started, status: failed ? "failed" : "done", detail: reason }
      : make(event, event.toolUseId ? String(event.toolUseId) : `s${++seq}`, failed ? "failed" : "done", reason);
    return { kind: "step", step };
  };
}

module.exports = { createStepTracker, isFileWriteTool };
