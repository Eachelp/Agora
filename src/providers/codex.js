"use strict";

// Codex CLI(codex)에 관한 지식: 공급자 정의, CLI 후보 경로, 모델 목록 조회(app-server), 명령 인자, 출력(--json) 해석.
// 탐지 서비스(provider-capabilities.js), 명령 인자 조립(chat/chat-argv.js), 출력 해석기(chat/chat-events.js)가 가져다 쓴다.

const path = require("node:path");
const { spawn } = require("node:child_process");
const { parseJsonLine, truncateLabel, commandStarted, commandFinished, toolStarted } = require("./output-events");

// --- 공급자 정의 ---

// 모델/노력 옵션은 설치된 CLI --help에서 검증된 플래그에만 연결됩니다(codex 0.146: -m/--model, -c model_reasoning_effort=...).
const definition = Object.freeze({
  id: "codex",
  // 이름표는 도구가 아니라 대화 상대(모델 계열)로 적는다. 모델 드롭다운이 이미
  // "GPT-5.6-Sol"이라 "Codex"와 어긋났다. 설치·계정 문구는 실제 도구 이름인
  // Codex CLI를 그대로 쓴다 — 설치하는 것과 대화하는 것은 다르다.
  name: "GPT",
  color: "#10a37f",
  // 첫 별칭이 @ 자동완성 목록에 뜬다(chat.js의 mentionTargets). 새 이름을 앞에
  // 두되 옛 별칭을 남겨 @codex 습관과 저장된 대화 속 호출이 계속 동작하게 한다.
  aliases: Object.freeze(["gpt", "codex"]),
  command: "codex",
  installHint: "Codex CLI가 필요합니다. npm i -g @openai/codex 참고",
  installUrl: "https://developers.openai.com/codex/cli",
  authProbeArgs: Object.freeze(["login", "status"]),
  loginCommand: "codex login",
  // 모델 이름 목록은 CLI에서 열람할 수 없어 기본값 + 직접 입력만 제공합니다.
  models: Object.freeze(["default"]),
  // 모델별 노력은 app-server 탐색이 알려 주고(supportedReasoningEfforts), 이 목록은
  // 탐색이 실패했을 때 쓰는 대비책입니다. max·ultra는 최신 모델만 받는 단계라
  // 탐색이 되는 환경에서는 모델별 목록이 알아서 가립니다. 지원하지 않는 모델에
  // 넘어가도 Codex가 한 단계 낮춰 돌 뿐 실행이 실패하지는 않습니다.
  efforts: Object.freeze(["default", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]),
  allowCustomModel: false,
  modelCatalogProbe: "codex-app-server",
  supportsImages: "native",
  permissions: Object.freeze({
    chat: Object.freeze({ supported: true, enforcement: "sandbox" }),
    "workspace-read": Object.freeze({ supported: true, enforcement: "sandbox" }),
    "workspace-write": Object.freeze({ supported: true, enforcement: "sandbox" }),
  }),
});

// --- CLI 후보 경로 ---

function cliCandidates(platform, env, home) {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32") return [];
  return [
    pathApi.join(home, ".local", "bin", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ];
}

// --- App Server 요청(모델 목록·사용량) ---

// `codex app-server --stdio`에 JSON-RPC 요청 하나를 보내고 결과를 받는다. 악수는 C3 App Server client와 같다:
// initialize 응답을 받은 뒤 initialized 알림을 먼저 보내고 요청(id 2)을 보낸다. 로그인은 CLI가 스스로 쓴다.
// 돌려주는 값: { ok: true, result } | { ok: false, reason }. 던지지 않는다.
function codexAppServerRequest(commandPath, needsShell, { method, params = {}, timeoutMs = 8000 } = {}, deps = {}) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let buffer = "";
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill(); } catch { /* 이미 끝난 프로세스면 끌 것이 없다. */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish({ ok: false, reason: "응답 시간 초과" }), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    const spawnFn = deps.spawnFn || spawn;
    try {
      child = spawnFn(needsShell ? `"${commandPath}"` : commandPath, ["app-server", "--stdio"], {
        env: deps.env,
        shell: Boolean(needsShell),
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      finish({ ok: false, reason: "Codex CLI를 실행하지 못했습니다" });
      return;
    }
    child.on("error", () => finish({ ok: false, reason: "Codex CLI를 실행하지 못했습니다" }));
    child.on("close", () => finish({ ok: false, reason: "Codex CLI가 응답 없이 끝났습니다" }));
    child.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1 && message.result) {
          child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
          child.stdin.write(`${JSON.stringify({ id: 2, method, params })}\n`);
        }
        if (message.id === 1 && message.error) finish({ ok: false, reason: "Codex CLI가 연결을 거절했습니다" });
        if (message.id === 2) {
          if (message.error) {
            const text = String(message.error.message || "").slice(0, 120);
            finish({ ok: false, reason: text ? `Codex CLI가 요청을 거절했습니다(${text})` : "Codex CLI가 요청을 거절했습니다" });
          } else {
            finish({ ok: true, result: message.result });
          }
        }
      }
    });
    child.stdin.on("error", () => finish({ ok: false, reason: "Codex CLI에 요청을 보내지 못했습니다" }));
    child.stdin.write(`${JSON.stringify({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "agora", version: "1.0.1" }, capabilities: { experimentalApi: true } },
    })}\n`);
  });
}

// 모델 목록(model/list). 실패하면 null(호출자가 이전 목록을 유지).
async function probeCodexModelCatalog(commandPath, needsShell, timeoutMs = 8000, deps = {}) {
  const reply = await codexAppServerRequest(commandPath, needsShell, {
    method: "model/list",
    params: { includeHidden: false, limit: 100 },
    timeoutMs,
  }, deps);
  if (!reply.ok || !Array.isArray(reply.result?.data)) return null;
  const modelOptions = reply.result.data
    .filter((item) => !item.hidden && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/.test(item.model))
    .map((item) => ({
      id: item.model,
      label: item.displayName || item.model,
      isDefault: Boolean(item.isDefault),
      efforts: (item.supportedReasoningEfforts || [])
        .map((entry) => entry.reasoningEffort)
        .filter((effort) => /^[A-Za-z0-9._-]+$/.test(effort)),
    }));
  return modelOptions.length > 0 ? modelOptions : null;
}

// 사용량(account/rateLimits/read). Codex CLI가 자기 로그인으로 읽는다. Agora는 토큰을 읽지 않는다.
function readCodexRateLimits(commandPath, needsShell, timeoutMs = 12000, deps = {}) {
  return codexAppServerRequest(commandPath, needsShell, { method: "account/rateLimits/read", params: {}, timeoutMs }, deps);
}

// 지금 계정(account/read). 이메일·요금제만 돌아오고 토큰은 오가지 않는다(refreshToken: false).
// 결과: { ok: true, result: { account: { type, email, planType } | null } } | { ok: false, reason }.
function readCodexAccount(commandPath, needsShell, timeoutMs = 12000, deps = {}) {
  return codexAppServerRequest(commandPath, needsShell, { method: "account/read", params: { refreshToken: false }, timeoutMs }, deps);
}

// --- 명령 인자 ---

// cliSession(chat/cli-sessions.js)은 이어받기 대상인 일반 대화 차례만 싣는다. 없으면 기록을 남기지 않는 새 실행(--ephemeral, 지금과 같다),
// { resumeId: null }이면 기록을 남기는 새 실행(--ephemeral만 뺀다), { resumeId }면 그 스레드를 이어받는다.
// codex exec resume에는 --sandbox·--cd·--add-dir·--color가 없다. 권한은 -c sandbox_mode로 매 차례 다시 걸고(codex-cli 0.177.3 Windows에서 이어받을 때 저장된 정책을 양쪽으로 덮는 것을 확인했다),
// 작업 폴더는 프로세스 cwd가 정한다(buildAgentInvocation이 새 실행과 같은 cwd를 준다). 승인한 폴더(extraDirs)는 이어받기로 열 수 없는데,
// 그런 차례는 승인 뒤 재실행뿐이고 그것은 늘 새 실행이라 여기까지 오지 않는다(response-turn.js).
function codexArgv({ permissionMode, workspace, model, effort, outputFile, imagePaths, autoApprove, extraDirs = [], cliSession = null }) {
  const resumeId = cliSession?.resumeId;
  const argv = resumeId
    ? ["exec", "resume", "--skip-git-repo-check", "--json"]
    : ["exec", "-", "--skip-git-repo-check", ...(cliSession ? [] : ["--ephemeral"]), "--color", "never", "--json"];
  if (outputFile) argv.push("-o", outputFile);
  if (model) argv.push("--model", model);
  if (effort) argv.push("-c", `model_reasoning_effort=${effort}`);
  for (const imagePath of imagePaths) argv.push("--image", imagePath);

  // 이어받기는 --sandbox·--cd가 없다: 권한은 -c sandbox_mode로, 작업 폴더는 프로세스 cwd로 준다.
  const sandbox = (mode) => (resumeId ? ["-c", `sandbox_mode="${mode}"`] : ["--sandbox", mode]);
  const cd = resumeId ? [] : ["--cd", workspace];
  if (permissionMode === "chat") argv.push(...sandbox("read-only"));
  else if (permissionMode === "workspace-read") argv.push(...sandbox("read-only"), ...cd);
  else {
    if (autoApprove) argv.push("--dangerously-bypass-approvals-and-sandbox", ...cd);
    else argv.push(...sandbox("workspace-write"), ...cd);
    // 승인한 폴더는 샌드박스 안에서 쓰기를 더 연다(codex exec --add-dir). 이어받기는 열 수 없어 싣지 않는다.
    if (!resumeId) for (const dir of extraDirs) argv.push("--add-dir", dir);
  }
  // 위치 인자는 --image(값을 여럿 받는다)와 떨어지도록 권한 인자 뒤에 둔다. 프롬프트 `-`는 표준 입력에서 읽는다.
  if (resumeId) argv.push(resumeId, "-");
  return argv;
}

// 첨부 하나를 어떻게 넘길지. 이미지는 --image로, 작은 텍스트는 프롬프트에 인라인한다.
// codex 샌드박스는 읽기 전용이라 그 밖의 파일은 어떤 모드에서든 첨부 사본 경로로 읽을 수 있다.
function codexAttachmentMethod({ kind, inline }) {
  if (kind === "image") return "native-image";
  if (inline) return "inline";
  return "path";
}

// JSON 기본 문자열 이스케이프는 TOML 기본 문자열의 부분집합이다. TOML이 날것으로 받지 않는 DEL만 더 막는다.
function tomlString(value) {
  return JSON.stringify(String(value)).replace(/\x7f/g, "\\u007F");
}

// 실행 중 질문 도구(MCP)를 이 실행에만 붙이는 인자(-c 설정 덮어쓰기). 사용자의 CLI 설정 파일은 건드리지 않는다.
// 기본 도구 시간 제한(60초)이면 사용자가 1분만 고민해도 질문이 취소되므로 toolTimeoutSec(chat-argv.js의 QUESTION_TOOL_TIMEOUT_SEC)로 늘린다.
function codexQuestionToolArgs({ server, serverKey }, toolTimeoutSec) {
  const env = server.env || {};
  const prefix = `mcp_servers.${serverKey}`;
  const envEntries = Object.entries(env).map(([key, value]) => `${tomlString(key)} = ${tomlString(value)}`);
  return [
    "-c", `${prefix}.command=${tomlString(server.command)}`,
    "-c", `${prefix}.args=[${server.args.map(tomlString).join(", ")}]`,
    ...(envEntries.length > 0 ? ["-c", `${prefix}.env={ ${envEntries.join(", ")} }`] : []),
    "-c", `${prefix}.enabled=true`,
    "-c", `${prefix}.startup_timeout_sec=30`,
    "-c", `${prefix}.tool_timeout_sec=${toolTimeoutSec}`,
  ];
}

// 명령 조립(chat/chat-argv.js)이 쓰는 설명: 명령 인자, 첨부 전달 방식, 질문 도구 인자, 프롬프트 전달 방식(stdin).
const invocation = Object.freeze({
  argv: codexArgv,
  attachmentMethod: codexAttachmentMethod,
  questionToolArgs: codexQuestionToolArgs,
  promptTransport: "stdin",
});

// --- 출력 해석 ---

// 명령 말고 일을 한 것으로 세는 항목과 그것을 알리는 이벤트: 파일 고치기(file_change)는 끝났을 때 한 번, MCP 도구(mcp_tool_call, 질문 도구 포함)는 시작할 때 나온다.
// 이어받기가 실패해도 이미 일을 했으면 같은 일을 소리 없이 되풀이하지 않는다(chat/cli-sessions.js didWork).
const WORK_ITEM_EVENT = { file_change: "item.completed", mcp_tool_call: "item.started" };

function parseCodexLine(line) {
  const event = parseJsonLine(line);
  if (!event || typeof event !== "object") return null;
  const item = event.item;
  if (typeof event.type === "string" && item && typeof item === "object") {
    if (event.type.startsWith("item.") && item.type === "agent_message" && item.text) {
      return event.type === "item.completed" ? { kind: "final", text: String(item.text) } : null;
    }
    if (item.type === "command_execution") {
      if (event.type === "item.started") return commandStarted(item.command);
      if (event.type === "item.completed") {
        return commandFinished({
          command: item.command,
          exitCode: item.exit_code ?? item.exitCode,
          stdout: item.aggregated_output ?? item.output ?? item.stdout,
          stderr: item.stderr,
        });
      }
      return null;
    }
    if (item.type === "reasoning") {
      return event.type === "item.started" ? { kind: "status", label: "생각 중" } : null;
    }
    if (item.type === "error") {
      return { kind: "error", message: truncateLabel(item.message || "실행 오류", 200) };
    }
    if (WORK_ITEM_EVENT[item.type] === event.type) return toolStarted({ tool: item.type });
    return null;
  }
  if (event.type === "error" && event.message) {
    return { kind: "error", message: truncateLabel(event.message, 200) };
  }
  if (event.type === "turn.failed" && event.error?.message) {
    return { kind: "error", message: truncateLabel(event.error.message, 200) };
  }
  const msg = event.msg;
  if (msg && typeof msg === "object") {
    if (msg.type === "agent_message" && msg.message) {
      return { kind: "final", text: String(msg.message) };
    }
    if (msg.type === "agent_reasoning") return { kind: "status", label: "생각 중" };
    if (msg.type === "exec_command_begin" && Array.isArray(msg.command)) {
      return commandStarted(msg.command);
    }
    if (msg.type === "exec_command_end" || msg.type === "exec_command_complete") {
      return commandFinished({
        command: msg.command,
        exitCode: msg.exit_code ?? msg.exitCode,
        stdout: msg.stdout ?? msg.output,
        stderr: msg.stderr,
      });
    }
    if (msg.type === "error" && msg.message) {
      return { kind: "error", message: truncateLabel(msg.message, 200) };
    }
    return null;
  }
  return null;
}

// 새 실행과 이어받은 실행이 모두 첫 줄에 {"type":"thread.started","thread_id":"<UUID>"}를 낸다. 이어받기 세션 id(chat/cli-sessions.js)로 읽는다.
function extractCodexThreadId(raw) {
  return raw.type === "thread.started" && typeof raw.thread_id === "string" ? raw.thread_id : null;
}

// 출력 해석기 조립(chat/chat-events.js)이 쓰는 설명. Codex 해석은 줄마다 독립이라 같은 함수를 쓴다.
// native id 추출기와 그 id를 알릴 콜백의 선택 이름: 스레드 id를 이어받기 세션 id로 쓴다.
const outputParser = Object.freeze({
  create: () => parseCodexLine,
  extractNativeId: extractCodexThreadId,
  nativeIdOption: "onSessionId",
});

module.exports = {
  definition,
  cliCandidates,
  probeCodexModelCatalog,
  readCodexRateLimits,
  readCodexAccount,
  codexArgv,
  invocation,
  parseCodexLine,
  extractCodexThreadId,
  outputParser,
};
