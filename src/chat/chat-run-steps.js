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

// 실행 하나마다 하나를 만든다. 이벤트를 넘기면 단계 이벤트({ kind: "step", step })를, 단계와 무관한 이벤트면 null을 돌려준다.
function createStepTracker({ workspace = null } = {}) {
  const open = new Map(); // id → 끝나지 않은 단계
  const idless = []; // id 없이 시작한 명령(Codex)의 id, 먼저 시작한 순서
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

  // 같은 id의 끝: 시작 때의 대상은 그대로 두고 상태와 까닭만 바꾼다. id가 없으면 같은 명령의 먼저 시작한 단계에 붙인다.
  const idOfStarted = (event) => {
    if (event.toolUseId) return open.has(event.toolUseId) ? event.toolUseId : null;
    const at = idless.findIndex((id) => !event.command || open.get(id).target === clean(event.command, MAX_TARGET));
    return at < 0 ? null : idless.splice(at, 1)[0];
  };

  return function observe(event) {
    if (!event || typeof event !== "object") return null;
    if (event.kind === "tool-started" || event.kind === "command-started") {
      const id = event.toolUseId ? clean(event.toolUseId, 120) : `s${++seq}`;
      if (!id) return null;
      const step = make(event, id, "running");
      open.set(id, step);
      if (!event.toolUseId) idless.push(id);
      return { kind: "step", step };
    }
    if (event.kind !== "tool-finished" && event.kind !== "command-finished") return null;
    const failed = finishFailed(event);
    const reason = failed
      ? (Number.isInteger(event.exitCode) && event.exitCode !== 0 ? `종료 코드 ${event.exitCode}` : "") || clean(firstLine(event.stderrTail || event.errorTail), MAX_DETAIL) || "실패"
      : null;
    const id = idOfStarted(event);
    const started = id === null ? null : open.get(id);
    open.delete(id);
    // 시작을 못 본 끝(첫 이벤트를 놓친 경우)도 보일 것이 있으면 단계로 남긴다. 보일 것이 없는 끝(Claude의 짝 없는 결과)은 버린다.
    if (!started && !(event.command || event.target || event.tool)) return null;
    const step = started
      ? { ...started, status: failed ? "failed" : "done", detail: reason }
      : make(event, event.toolUseId ? clean(event.toolUseId, 120) : `s${++seq}`, failed ? "failed" : "done", reason);
    return { kind: "step", step };
  };
}

module.exports = { createStepTracker };
