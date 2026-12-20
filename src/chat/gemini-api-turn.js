"use strict";
// Gemini(@agy)의 API 모드 대화 한 차례(providers/gemini-api.js). 프로세스 대신 HTTP 호출이다.
//
// 대화 기록은 방이 만든 프롬프트(chat-prompt.js)에 이미 들어 있어 따로 싣지 않는다. CLI 참여자도
// 매 차례 새 프로세스에 같은 프롬프트를 받는다. 도구는 워크스페이스 읽기 셋뿐이고 쓰기 방에서도 같다 —
// 파일 수정은 Claude·Codex가 맡는다(사용자 결정, 2026-11-30). 아틀리에 gemini-chat-agent.js에서 옮겼다.
const fs = require("node:fs");
const { ENDPOINT, NO_KEY_REASON } = require("../providers/gemini-api");
const { toolStarted, toolFinished } = require("../providers/output-events");
const { ToolError, createWorkspaceFileTools } = require("./gemini-file-tools");

// 한 차례에 도구를 무한히 부르지 않게 막는다. 여기 걸리면 지금까지 읽은 것으로 답하게 한다.
const MAX_TOOL_CALLS = 20;
// 요청 하나의 상한. 사고 단계가 높으면 몇 분 걸린다.
const REQUEST_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_ATTACHMENT_CHARS = 60000;
const MAX_INLINE_IMAGE_BYTES = 15 * 1024 * 1024;

const TOOL_DECLARATIONS = Object.freeze([
  {
    name: "list_files",
    description: "워크스페이스의 파일 목록을 본다. directory를 주면 그 하위만 본다. .git·node_modules 같은 폴더는 건너뛴다.",
    parameters: {
      type: "object",
      properties: { directory: { type: "string", description: "워크스페이스 기준 상대 폴더. 생략하면 전체." } },
    },
  },
  {
    name: "read_file",
    description: "워크스페이스 파일의 본문을 읽는다. 길면 offset으로 이어 읽는다.",
    parameters: {
      type: "object",
      properties: {
        file: { type: "string", description: "워크스페이스 기준 상대 경로." },
        offset: { type: "integer", description: "이어 읽을 글자 위치. 생략하면 처음부터." },
      },
      required: ["file"],
    },
  },
  {
    name: "search_files",
    description: "워크스페이스의 글자 파일에서 문자열을 찾는다(대소문자 구분, 정규식 아님).",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "찾을 문자열." },
        directory: { type: "string", description: "찾을 범위를 좁힐 상대 폴더." },
      },
      required: ["query"],
    },
  },
]);

function systemInstruction(permissionMode) {
  const lines = [
    "당신은 Agora 대화방의 참여자 'Gemini'(@agy)입니다. Gemini API로 연결되어 있습니다. 다른 참여자(Claude·Codex 등)와 사용자가 함께 있습니다.",
  ];
  if (permissionMode === "chat") {
    lines.push("이 대화에서는 워크스페이스를 읽을 수 없습니다. 파일 내용이 필요하면 사용자에게 권한을 올려 달라고 요청하세요.");
  } else {
    lines.push("워크스페이스를 읽는 도구(list_files·read_file·search_files)가 있습니다. 추측하지 말고 도구로 확인한 내용을 근거로 답하세요.");
    lines.push("자료를 찾을 때는 먼저 목록이나 검색으로 좁히고, 필요한 파일만 읽으세요.");
  }
  // 방 권한이 쓰기여도 프롬프트의 '수정할 수 있습니다' 안내는 이 참여자에게 해당하지 않는다.
  lines.push("당신은 파일을 수정하거나 명령을 실행할 수 없습니다. 프롬프트에 수정 권한이 있다고 적혀 있어도 마찬가지입니다. "
    + "수정이 필요하면 바꿀 파일·위치·내용을 답변에 적어 Claude나 Codex에게 넘기세요.");
  return lines.join("\n");
}

// 첨부는 형식마다 다르게 보낸다. 이미지는 그대로, 글자 파일은 본문으로. 못 보내는 것은 못 보냈다고 알린다.
function attachmentParts(attachments = []) {
  const parts = [];
  const skipped = [];
  for (const attachment of attachments) {
    const name = attachment?.name || attachment?.fileName || "파일";
    const mime = String(attachment?.mime || attachment?.mimeType || "");
    try {
      if (mime.startsWith("image/") && attachment.path) {
        const data = fs.readFileSync(attachment.path);
        if (data.length <= MAX_INLINE_IMAGE_BYTES) {
          parts.push({ inlineData: { mimeType: mime, data: data.toString("base64") } });
          continue;
        }
      } else if (attachment.path && (mime.startsWith("text/") || /\.(md|txt|csv|tsv|json|ya?ml|log)$/i.test(name))) {
        const text = fs.readFileSync(attachment.path, "utf8");
        const cut = text.length > MAX_ATTACHMENT_CHARS ? " (뒷부분 생략)" : "";
        parts.push({ text: `=== 첨부 파일: ${name}${cut} ===\n${text.slice(0, MAX_ATTACHMENT_CHARS)}\n=== 첨부 끝 ===` });
        continue;
      }
    } catch {
      // 읽지 못한 첨부는 전달되지 않았다고 알린다.
    }
    skipped.push(name);
  }
  if (skipped.length) parts.push({ text: `다음 첨부는 이 참여자에게 전달되지 않았습니다: ${skipped.join(", ")}` });
  return parts;
}

function runTool(tools, call) {
  const args = call.args || {};
  if (!tools) throw new ToolError("이 대화에서는 쓸 수 없는 도구입니다.");
  if (call.name === "list_files") return tools.listFiles(args);
  if (call.name === "read_file") return tools.readFile(args);
  if (call.name === "search_files") return tools.searchFiles(args);
  throw new ToolError(`없는 도구입니다: ${call.name}`);
}

function addUsage(total, meta) {
  if (!meta) return total;
  return {
    inputTokens: total.inputTokens + (meta.promptTokenCount || 0),
    outputTokens: total.outputTokens + (meta.candidatesTokenCount || 0),
    thinkingTokens: total.thinkingTokens + (meta.thoughtsTokenCount || 0),
  };
}

// key: 정규화된 API 키. effort: 사고 단계(low·medium·high…) 또는 default.
function runGeminiTurn({
  key, model, effort, prompt, permissionMode = "chat", workspace = null, attachments = [],
  emitEvent, fetch: fetchImpl = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS,
}) {
  const controller = new AbortController();
  const emit = (event) => {
    try { emitEvent?.(event); } catch { /* 화면 콜백 오류가 실행을 멈추게 하지 않는다. */ }
  };
  let cancelled = false;

  async function request(body) {
    const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);
    try {
      const response = await fetchImpl(`${ENDPOINT}/${encodeURIComponent(model)}:generateContent`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": key },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        const error = new Error(`Gemini HTTP ${response.status}: ${text.slice(0, 300)}`);
        error.status = response.status;
        throw error;
      }
      return JSON.parse(text);
    } finally {
      clearTimeout(timer);
    }
  }

  const promise = (async () => {
    if (!key) return { ok: false, error: NO_KEY_REASON };
    if (!model) return { ok: false, error: "Gemini 모델이 정해지지 않았습니다." };
    const useTools = permissionMode !== "chat" && Boolean(workspace);
    const tools = useTools ? createWorkspaceFileTools({ root: workspace }) : null;
    const userParts = [{ text: String(prompt || "") }, ...attachmentParts(attachments)];
    const body = {
      contents: [{ role: "user", parts: userParts }],
      systemInstruction: { parts: [{ text: systemInstruction(permissionMode) }] },
      ...(useTools ? { tools: [{ functionDeclarations: TOOL_DECLARATIONS }] } : {}),
      ...(effort && effort !== "default" ? { generationConfig: { thinkingConfig: { thinkingLevel: effort } } } : {}),
    };

    let toolCalls = 0;
    let usage = { inputTokens: 0, outputTokens: 0, thinkingTokens: 0 };
    let resolvedModel = null;
    try {
      for (;;) {
        emit({ kind: "status", label: toolCalls ? "Gemini가 읽은 내용을 정리하는 중" : "Gemini 응답을 기다리는 중" });
        const answer = await request(body);
        usage = addUsage(usage, answer?.usageMetadata);
        resolvedModel = answer?.modelVersion || resolvedModel;
        const candidate = answer?.candidates?.[0];
        const parts = candidate?.content?.parts || [];
        const calls = parts.filter((part) => part?.functionCall).map((part) => part.functionCall);
        // 사고 요약(thought: true)은 본문이 아니다.
        const text = parts.filter((part) => !part?.thought).map((part) => part?.text || "").join("").trim();
        const output = { toolCalls, usage, ...(resolvedModel ? { resolvedModel } : {}) };
        if (!calls.length) {
          if (!text) {
            const reason = candidate?.finishReason || answer?.promptFeedback?.blockReason || "알 수 없음";
            return { ok: false, error: `Gemini가 본문 없는 응답을 돌려줬습니다(${reason}).`, output };
          }
          emit({ kind: "final", text });
          return { ok: true, text, output, ...(resolvedModel ? { resolvedModel } : {}) };
        }
        if (toolCalls + calls.length > MAX_TOOL_CALLS) {
          // 여기서 끊고, 지금까지 읽은 것으로 답하게 한다.
          body.contents.push({ role: "user", parts: [{
            text: `도구를 ${MAX_TOOL_CALLS}번까지만 부를 수 있습니다. 지금까지 확인한 내용으로 답해 주세요.`,
          }] });
          delete body.tools;
          continue;
        }
        // 모델 차례를 그대로 되돌려 보낸다. 함수 호출에 붙은 thoughtSignature가 있어야 이어 생각한다.
        body.contents.push(candidate.content);
        const responses = [];
        for (const call of calls) {
          toolCalls += 1;
          const toolUseId = `gemini-${toolCalls}`;
          const started = toolStarted({ tool: call.name, input: call.args || {}, toolUseId });
          emit(started);
          let result;
          let error = null;
          try {
            result = runTool(tools, call);
          } catch (caught) {
            error = caught?.message || String(caught);
            result = { error };
          }
          emit(toolFinished({
            tool: call.name, toolUseId, startedAt: started.startedAt,
            output: error ? null : JSON.stringify(result).slice(0, 2000), error,
          }));
          responses.push({ functionResponse: { name: call.name, response: result } });
        }
        body.contents.push({ role: "user", parts: responses });
      }
    } catch (error) {
      if (cancelled) return { ok: false, error: "중지됨", cancelled: true };
      if (controller.signal.aborted) return { ok: false, error: "Gemini 응답 시간 초과", output: { toolCalls, usage } };
      const message = error?.status === 429
        ? `Gemini API 한도에 걸렸습니다. 잠시 뒤 다시 시도하세요. ${error.message}`
        : error?.message || String(error);
      // 한도 넘기기 제안(room/limit-handoff.js)이 읽는 표시. CLI 쪽 한도 결과(chat-agent-runner.js)와 같은 이름이다.
      return { ok: false, error: message, output: { toolCalls, usage }, ...(error?.status === 429 ? { rateLimited: true } : {}) };
    }
  })();

  return {
    promise,
    cancel: () => {
      cancelled = true;
      controller.abort();
    },
  };
}

module.exports = { MAX_TOOL_CALLS, TOOL_DECLARATIONS, attachmentParts, runGeminiTurn, systemInstruction };
