// 실행 인자를 만드는 순수 모듈입니다. 공급자마다 다른 것(명령 인자, 첨부 전달 방식, 질문 도구 인자, 프롬프트 전달 방식,
// AGY의 모델·노력 변환)은 src/providers/의 공급자 파일이 invocation 설명으로 내놓고, 여기서는 공통 검사와 조립만 합니다.
// - 사용자 프롬프트는 여기서 만드는 argv에 싣지 않습니다(stdin으로 넘기거나, AGY는 runner가 모든 옵션 뒤에 붙입니다).
// - 위험 플래그는 사용자가 에이전트별 자동 승인을 명시한 workspace-write에서만 허용합니다.
// - 모델/노력 문자열은 허용 문자만 통과시켜 .cmd 셸 경유 시 주입을 차단합니다.

const path = require("node:path");
const { processProviderPolicy } = require("./chat-provider-policy");
const { providerModule } = require("../providers/registry");

const PERMISSION_MODES = Object.freeze(["chat", "workspace-read", "workspace-write"]);
const PERMISSION_RANK = Object.freeze({
  chat: 0,
  "workspace-read": 1,
  "workspace-write": 2,
});
const INLINE_TEXT_LIMIT = 16 * 1024;
// 이어받을 CLI 세션 id. CLI 출력과 방 메타(사용자가 고칠 수 있는 파일)에서 온 값이라 UUID 모양만 인자로 보낸다(셸 래퍼 .cmd 경유 주입 차단).
const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SAFE_OPTION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;
const AUTO_APPROVE_FLAGS = new Set([
  "--dangerously-skip-permissions",
  "--dangerously-bypass-approvals-and-sandbox",
]);

function minPermissionMode(...modes) {
  const values = modes.map((mode) => String(mode || "")).filter((mode) => PERMISSION_MODES.includes(mode));
  if (values.length !== modes.length || values.length === 0) return null;
  return values.reduce((lowest, mode) => (
    PERMISSION_RANK[mode] < PERMISSION_RANK[lowest] ? mode : lowest
  ), values[0]);
}

function normalizeChoice(value) {
  const text = String(value || "").trim();
  if (!text || text === "default") return null;
  if (!SAFE_OPTION_PATTERN.test(text)) return undefined; // 검증 실패
  return text;
}

// 검사 대상은 플래그 이름과, 값 자리에 놓인 '권한 우회' 값(--permission-mode bypassPermissions,
// --permission-mode=bypassPermissions)뿐이다. 값 인자(작업 폴더·출력 파일·이미지 경로)에는 'bypass' 같은
// 낱말이 얼마든지 들어 있을 수 있으므로(D:\work\cors-bypass) 글자 내용으로는 거르지 않고,
// 값 전체가 bypassPermissions이거나 dangerously로 시작할 때만 막는다.
const FLAG_NAME_PATTERN = /^--?[A-Za-z][\w-]*/;
const BYPASS_VALUE_PATTERN = /^(?:bypassPermissions$|dangerously)/i;

function assertSafeArgv(argv, { autoApprove = false } = {}) {
  for (const arg of argv) {
    const text = String(arg);
    const flag = text.match(FLAG_NAME_PATTERN)?.[0] || "";
    // --플래그=값이면 값 부분, 플래그가 아니면 인자 전체가 값이다.
    const value = flag && text[flag.length] === "=" ? text.slice(flag.length + 1) : text;
    const forbiddenFlag = /dangerously|bypass/i.test(flag) && !(autoApprove && AUTO_APPROVE_FLAGS.has(text));
    if (forbiddenFlag || BYPASS_VALUE_PATTERN.test(value)) {
      throw new Error(`금지된 실행 플래그가 생성되었습니다: ${arg}`);
    }
  }
  return argv;
}

function attachmentKind(attachment) {
  if (attachment.kind) return attachment.kind;
  const mime = String(attachment.mime || "");
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("text/") || mime === "application/json") return "text";
  return "binary";
}

function canInline(attachment) {
  return attachmentKind(attachment) === "text" && Number(attachment.size) <= INLINE_TEXT_LIMIT;
}

// 실행 중 질문 도구(MCP). 공급자별 인자는 공급자 파일의 questionToolArgs가 만든다.
// 도구 호출 시간 제한(QUESTION_TOOL_TIMEOUT_SEC): 질문 중계소는 30분을 기다린 뒤 "시간 초과, 더 묻지 마세요" 결과를 직접 돌려준다.
// CLI 쪽 제한이 같거나 짧으면 CLI가 먼저 포기해 그 결과가 모델에 닿지 않고 같은 질문이 되풀이될 수 있으므로, 중계소보다 늘 5분 길게
// 둔다. Codex는 질문 도구 인자로, Claude는 실행기(ipc/run-agent.js)가 더하는 환경 변수로 이 값을 받는다.
const QUESTION_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const QUESTION_TOOL_PATTERN = /^mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z0-9_-]{1,64}$/;
const QUESTION_TOOL_TIMEOUT_SEC = 35 * 60;

// Claude -p는 stdin이 닫혀 있으면 마지막 턴이 끝난 뒤 이 시간(기본 10분)이 지나도록 남은 백그라운드 작업
// (run_in_background로 띄운 서브에이전트·셸·Monitor)을 멈추고 끝난다. stderr에 "Background tasks still running
// … after the last turn (…); stopping them"을 남긴다(Claude Code 2.1.329에서 확인). Agora는 프롬프트를 쓰자마자
// stdin을 닫으므로, 서브에이전트에 일을 맡기고 "끝나는 대로 보고하겠다"며 턴을 마친 실행은 10분 뒤 서브에이전트가
// 일을 마치기 전에 끊기고 그 말이 마지막 답으로 남았다. 0은 작업이 끝날 때까지 기다린다는 뜻이다. Agora는 원래 실행
// 시간에 제한을 두지 않고([중지]로 멈춘다), 기다리는 동안은 러너가 대기 중임을 화면에 알린다.
const CLAUDE_BACKGROUND_WAIT_ENV = "CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS";

// 이름은 대소문자를 가리지 않고 찾는다(Windows의 환경 변수 이름은 대소문자를 가리지 않는다). 빈 값은 CLI가
// 설정하지 않은 것으로 읽으므로 없는 것으로 본다.
function envValue(env, key) {
  const wanted = key.toUpperCase();
  const name = Object.keys(env || {}).find((entry) => entry.toUpperCase() === wanted);
  const value = name === undefined ? "" : String(env[name] ?? "").trim();
  return value || null;
}

// 이 실행에만 더할 환경 변수. 없으면 null(상위 환경 그대로).
function agentRunEnv({ providerId, questionToolAttached = false, env = process.env, platform = process.platform } = {}) {
  // Windows의 agy는 자동 업데이트 확인이 숨겨 띄운 실행에서도 자기 콘솔 창을 연다(CodePet 4d63ced). Agora가 띄우는
  // 실행에서는 늘 원하지 않으므로 사용자가 켜 둔 값도 덮는다.
  if (providerId === "agy") return platform === "win32" ? { AGY_CLI_DISABLE_AUTO_UPDATE: "true" } : null;
  if (providerId !== "claude") return null;
  const extra = {};
  // Claude CLI는 MCP 도구 호출마다 시간 제한을 둔다. 사용자가 답을 고민하는 동안 도구 호출이 끊기지 않게
  // 질문 중계소의 대기 상한(30분)보다 5분 길게 둔다. 질문 도구를 붙이지 않은 실행에는 더하지 않는다.
  if (questionToolAttached) extra.MCP_TOOL_TIMEOUT = String(QUESTION_TOOL_TIMEOUT_SEC * 1000);
  // 대기 상한은 사용자가 이미 정한 값을 덮지 않는다.
  if (envValue(env, CLAUDE_BACKGROUND_WAIT_ENV) === null) extra[CLAUDE_BACKGROUND_WAIT_ENV] = "0";
  return Object.keys(extra).length > 0 ? extra : null;
}

function validQuestionTool(userQuestion) {
  const server = userQuestion?.server;
  return Boolean(
    server && typeof server.command === "string" && server.command
      && Array.isArray(server.args) && server.args.every((arg) => typeof arg === "string")
      && (server.env === undefined || (server.env && typeof server.env === "object" && !Array.isArray(server.env)))
      && QUESTION_KEY_PATTERN.test(String(userQuestion.serverKey))
      && QUESTION_TOOL_PATTERN.test(String(userQuestion.toolName))
  );
}

// 첨부마다 전달 방식(inline·path·native-image·unsupported)을 정한다. 규칙은 공급자 파일의 attachmentMethod에 있고,
// 모르는 공급자는 모두 unsupported다.
function buildDeliveries({ attachmentMethod, permissionMode, attachments }) {
  return attachments.map((attachment) => ({
    id: attachment.id,
    method: attachmentMethod
      ? attachmentMethod({ kind: attachmentKind(attachment), inline: canInline(attachment), permissionMode })
      : "unsupported",
  }));
}

function buildAgentInvocation(input = {}) {
  const {
    provider, // capability record: {id, status, ...}
    permissionMode = "chat",
    workspace = null,
    model,
    effort,
    attachments = [],
    chatCwd,
    attachmentsDir = null,
    earlierAttachments = false, // 앞선 메시지의 첨부 경로도 프롬프트에 적는가. 그러면 이번 첨부가 없어도 사본 폴더를 연다
    outputFile = null,
    autoApprove = false,
    extraDirs = [],
    userQuestion = null, // { server: {command,args,env}, serverKey, toolName } — user-question-run.js가 만든다
    cliSession = null, // { resumeId } — 이어받기 대상 차례만(chat/cli-sessions.js). 공급자 파일의 argv가 읽는다
  } = input;

  if (!provider || provider.status !== "cli") {
    return { ok: false, error: provider?.reason || "CLI를 사용할 수 없습니다." };
  }
  const providerPolicy = processProviderPolicy(provider);
  if (!providerPolicy.ok) {
    return { ok: false, error: providerPolicy.error, stopReason: providerPolicy.reason };
  }
  if (!PERMISSION_MODES.includes(permissionMode)) {
    return { ok: false, error: `알 수 없는 권한 모드: ${permissionMode}` };
  }
  if (permissionMode !== "chat" && !workspace) {
    return { ok: false, error: "워크스페이스가 선택되지 않았습니다." };
  }
  if (autoApprove && permissionMode !== "workspace-write") {
    return { ok: false, error: "자동 승인은 workspace-write 모드에서만 사용할 수 있습니다." };
  }
  // 승인 카드에서 허락한 폴더. 쓰기 권한에서만, 절대 경로만 받는다.
  const grantedDirs = Array.isArray(extraDirs) ? extraDirs.filter((dir) => typeof dir === "string" && dir.trim()) : [];
  if (grantedDirs.length && permissionMode !== "workspace-write") {
    return { ok: false, error: "승인한 폴더는 workspace-write 모드에서만 열 수 있습니다." };
  }
  if (grantedDirs.some((dir) => !path.isAbsolute(dir))) {
    return { ok: false, error: "승인한 폴더는 절대 경로여야 합니다." };
  }
  if (!chatCwd) {
    return { ok: false, error: "채팅 전용 작업 디렉터리가 없습니다." };
  }
  if (cliSession?.resumeId != null && !SESSION_ID_PATTERN.test(String(cliSession.resumeId))) {
    return { ok: false, error: "이어받을 세션 id 형식이 올바르지 않습니다." };
  }

  // 모든 CLI 실행이 지나는 권한 관문. 지원하지 않는 권한(CLI 모드 Gemini의 대화만, providers/agy.js)은 인자를 만들기 전에 거절한다.
  const permissionInfo = provider.permissions?.[permissionMode];
  if (!permissionInfo || !permissionInfo.supported) {
    return {
      ok: false,
      error: permissionInfo?.reason || `${provider.name}는 "${permissionMode}" 권한 모드를 지원하지 않습니다.`,
    };
  }

  const normalizedModel = normalizeChoice(model);
  if (normalizedModel === undefined) return { ok: false, error: "모델 이름 형식이 올바르지 않습니다." };
  const normalizedEffort = normalizeChoice(effort);
  if (normalizedEffort === undefined) return { ok: false, error: "속도/노력 값 형식이 올바르지 않습니다." };
  // 공급자 파일의 명령 조립 설명. processProviderPolicy()는 id 앞뒤 공백을 지우고 보므로, 정책을 지났어도
  // 공백이 낀 id는 설명을 찾지 못한다(실제 id는 공급자 정의에서 와서 그런 일은 없다).
  const invocation = providerModule(provider.id)?.invocation || null;
  // 화면의 (모델, 노력)을 CLI에 넘길 값으로 바꾼다(지금은 AGY만 변형 id로 바꾼다).
  const choice = invocation?.modelAndEffort
    ? invocation.modelAndEffort(provider, normalizedModel, normalizedEffort)
    : { model: normalizedModel, effort: normalizedEffort };

  const deliveries = buildDeliveries({
    attachmentMethod: invocation?.attachmentMethod || null,
    permissionMode,
    attachments,
  });
  const imagePaths = attachments
    .filter((attachment, index) => deliveries[index].method === "native-image")
    .map((attachment) => attachment.path);
  const hasPathDeliveries = earlierAttachments || deliveries.some((delivery) => delivery.method === "path");

  const cwd = permissionMode === "chat" ? chatCwd : workspace;
  if (!invocation) {
    // 정책을 지났지만 공급자 파일의 설명이 없는 경우(공백이 낀 id). 바꾸기 전에도 같은 오류였다.
    return { ok: false, error: "지원되지 않는 Agent Harness입니다.", stopReason: "UNSUPPORTED_PROCESS_PROVIDER" };
  }
  // 공급자마다 쓰는 값만 읽는다(Codex는 출력 파일과 이미지, Claude·AGY는 첨부 사본 폴더).
  const argv = invocation.argv({
    permissionMode,
    workspace,
    model: choice.model,
    effort: choice.effort,
    attachmentsDir,
    hasPathDeliveries,
    outputFile,
    imagePaths,
    autoApprove,
    extraDirs: grantedDirs,
    cliSession,
  });

  // 질문 도구는 공급자 파일에 질문 도구 인자가 있고(Claude·Codex. AGY에는 실행 단위 MCP 설정 수단이 없다) CLI를 직접
  // 실행할 때만 붙인다. 셸 래퍼(.cmd)로는 JSON·TOML 인자를 안전하게 넘길 수 없다. 이 조건에 안 맞으면 조용히 붙이지 않고,
  // 호출자는 결과의 questionToolAttached로 알아 끝에서 던지는 질문(ASK_USER)으로 대신한다.
  // 안전 검사는 질문 인자(경로 등)에 오탐하지 않도록 붙이기 전의 argv에만 건다.
  const safeArgv = assertSafeArgv(argv, { autoApprove });
  const attachQuestion = Boolean(userQuestion)
    && typeof invocation.questionToolArgs === "function"
    && !provider.needsShell
    && validQuestionTool(userQuestion);
  if (attachQuestion) safeArgv.push(...invocation.questionToolArgs(userQuestion, QUESTION_TOOL_TIMEOUT_SEC));

  return {
    ok: true,
    argv: safeArgv,
    questionToolAttached: attachQuestion,
    cwd,
    stdinPrompt: invocation.promptTransport === "stdin",
    promptTransport: invocation.promptTransport,
    deliveries,
    enforcement: permissionInfo.enforcement,
  };
}

module.exports = {
  PERMISSION_MODES,
  PERMISSION_RANK,
  SESSION_ID_PATTERN,
  QUESTION_TOOL_TIMEOUT_SEC,
  CLAUDE_BACKGROUND_WAIT_ENV,
  agentRunEnv,
  INLINE_TEXT_LIMIT,
  buildAgentInvocation,
  assertSafeArgv,
  normalizeChoice,
  minPermissionMode,
  attachmentKind,
};
