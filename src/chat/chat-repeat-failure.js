"use strict";

// 같은 호출이 같은 오류로 연달아 실패하는지 본다.
// 출처: CodePet src/chat/chat-repeat-failure.js (0954842), MIT — Agora의 command-finished·tool-finished 이벤트에 맞춰 다시 썼다.

const THRESHOLD = 3;

// 같은 오류인데 시각과 걸린 시간만 달라서 다른 오류로 보이는 것을 막는다.
function normalizeError(text) {
  return String(text || "")
    .replace(/\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?/g, "<time>")
    .replace(/\b\d+(?:\.\d+)?\s?(?:ms|s)\b/g, "<duration>")
    .replace(/\s+/g, " ")
    .trim();
}

// 끝난 호출이 실패인지(작업 단계 표시도 같은 기준을 쓴다). Claude는 종료 코드 없이 오류 문구(stderr)만 주므로
// 명령은 종료 코드가 없으면 stderr가 있을 때만 실패로 본다. agy는 정상 종료에도 stderr를 채워 잘못 셀 수 있다(API 모드는 프로세스가 없어 해당하지 않는다).
function finishFailed(event) {
  if (event.kind === "command-finished") return Number.isInteger(event.exitCode) ? event.exitCode !== 0 : Boolean(event.stderrTail);
  return event.executionStatus === "FAILED" || (Number.isInteger(event.exitCode) && event.exitCode !== 0);
}

// 끝난 호출의 결과 하나를 "어떤 호출이 어떤 오류로 실패했나"를 가리키는 키로 바꾼다.
// 끝난 결과가 아니면 undefined(연속을 건드리지 않는다), 성공이거나 어떤 호출인지 알 수 없는 실패면 null(연속을 끊는다).
function failureKey(event) {
  if (event.kind === "command-finished") {
    if (!finishFailed(event) || !event.command) return null;
    return JSON.stringify(["command", event.command, event.exitCode, normalizeError(event.stderrTail || event.stdoutTail)]);
  }
  if (event.kind === "tool-finished") {
    // 대상이 없는 호출(웹 주소 등)은 서로 다른 호출을 같은 호출로 묶을 수 있어 세지 않는다.
    if (!finishFailed(event) || !event.tool || !event.target) return null;
    return JSON.stringify(["tool", event.tool, event.target, normalizeError(event.errorTail)]);
  }
  return undefined;
}

// 실행 하나마다 하나를 만든다. 이벤트를 넘기면 연속 실패가 THRESHOLD번째가 된 그 순간에만 { count }를 돌려주고,
// 그 뒤에는 한 실행에서 다시 알리지 않는다.
function createRepeatFailureDetector() {
  let lastKey = null;
  let streak = 0;
  let reported = false;
  return function observe(event) {
    if (reported || !event || typeof event !== "object") return null;
    const key = failureKey(event);
    if (key === undefined) return null;
    streak = key !== null && key === lastKey ? streak + 1 : key !== null ? 1 : 0;
    lastKey = key;
    if (streak < THRESHOLD) return null;
    reported = true;
    return { count: streak };
  };
}

// 명령과 오류 내용은 싣지 않는다(비밀값이 방 기록에 남지 않게).
function repeatFailureNotice(agentId, count) {
  return `@${agentId} 실행에서 같은 호출이 같은 오류로 ${count}번 연속 실패했습니다. 실행은 계속되고 있습니다.`;
}

module.exports = { createRepeatFailureDetector, finishFailed, repeatFailureNotice };
