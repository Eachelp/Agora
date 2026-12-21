"use strict";

// Claude Code CLI가 알려 주는 모델 목록. `claude -p --input-format stream-json`에 initialize 제어 요청을 보내 받는다.
// 모델을 부르지 않는 로컬 호출이고 세션도 남기지 않는다.
// 출처: CodePet src/providers/provider-model-catalog.js (0954842), MIT. Claude 조회만 가져왔다.
// 목록을 못 받으면 실행을 막는 CodePet의 규칙은 가져오지 않았다(못 받으면 호출한 쪽이 지금 목록을 쓴다).

const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const { MODEL_PROBE_TIMEOUT_MS } = require("./probe-limits");

// CLI가 준 id는 `--model` 인자로 그대로 가므로(.cmd는 셸 명령줄) 안전한 글자만 받는다. `sonnet[1m]` 같은 id는 여기서 걸러진다.
const MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const REQUEST_ID = "agora-catalog";
const MAX_OUTPUT_BYTES = 1024 * 1024;

// 응답의 models에서 { id, label, resolvedModel? }만 남긴다. 계정 정보 같은 다른 칸은 버리고, "default"는 Agora의 항목을 쓰므로 뺀다.
// resolvedModel은 별칭(opus)이 지금 가리키는 실제 모델 id다. 고정 버전처럼 id와 같으면 싣지 않는다. 끝의 컨텍스트 표시([1m])는 뗀다.
function parseClaudeModels(rows) {
  if (!Array.isArray(rows)) return [];
  const seen = new Set();
  const models = [];
  for (const row of rows) {
    const id = row?.value;
    if (typeof id !== "string" || id === "default" || !MODEL_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    const label = typeof row.displayName === "string" ? row.displayName.trim().slice(0, 80) : "";
    const resolvedModel = typeof row.resolvedModel === "string" ? row.resolvedModel.trim().replace(/\[[^\]]+\]$/, "") : "";
    models.push({
      id,
      label: label || id,
      ...(resolvedModel !== id && MODEL_ID.test(resolvedModel) ? { resolvedModel } : {}),
    });
  }
  return models;
}

// 돌려주는 값: [{ id, label, resolvedModel? }] | null(실패·빈 목록). 던지지 않는다.
function probeClaudeModelCatalog(commandPath, needsShell, timeoutMs = MODEL_PROBE_TIMEOUT_MS, deps = {}) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let buffer = "";
    let bytes = 0;
    const decoder = new StringDecoder("utf8");
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // stdin을 닫으면 -p 모드의 claude는 스스로 끝난다. .cmd 셸을 죽여도 남는 손자 프로세스까지 이것으로 정리된다.
      try { child?.stdin.end(); } catch { /* 이미 닫힌 파이프면 닫을 것이 없다. */ }
      try { child?.kill(); } catch { /* 이미 끝난 프로세스면 끌 것이 없다. */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    const argv = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose",
      "--no-session-persistence", "--tools", "", "--strict-mcp-config", "--disable-slash-commands"];
    try {
      child = (deps.spawnFn || spawn)(
        needsShell ? `"${commandPath}"` : commandPath,
        needsShell ? argv.map((arg) => (arg === "" ? '""' : arg)) : argv,
        { env: deps.env, shell: Boolean(needsShell), windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
      );
    } catch {
      finish(null);
      return;
    }
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdin.on("error", () => finish(null));
    child.stdout.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > MAX_OUTPUT_BYTES) {
        finish(null);
        return;
      }
      buffer += decoder.write(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message?.type !== "control_response" || message.response?.request_id !== REQUEST_ID) continue;
        const models = message.response.subtype === "success" ? parseClaudeModels(message.response.response?.models) : [];
        finish(models.length > 0 ? models : null);
        return;
      }
    });
    child.stdin.write(`${JSON.stringify({ type: "control_request", request_id: REQUEST_ID, request: { subtype: "initialize" } })}\n`);
  });
}

module.exports = { probeClaudeModelCatalog };
