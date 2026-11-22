// 실행 인자를 만드는 순수 모듈입니다. 공급자별 인자(claudeArgv·codexArgv·agyArgv)는 src/providers/의 공급자 파일이 만듭니다.
// - 사용자 프롬프트는 절대 argv에 싣지 않습니다(항상 stdin).
// - 위험 플래그는 사용자가 에이전트별 자동 승인을 명시한 workspace-write에서만 허용합니다.
// - 모델/노력 문자열은 허용 문자만 통과시켜 .cmd 셸 경유 시 주입을 차단합니다.

const path = require("node:path");
const { processProviderPolicy } = require("./chat-provider-policy");
const { claudeArgv } = require("../providers/claude");
const { codexArgv } = require("../providers/codex");
const { agyArgv, agyModelForEffort, agyEffortForModel } = require("../providers/agy");

const PERMISSION_MODES = Object.freeze(["chat", "workspace-read", "workspace-write"]);
const PERMISSION_RANK = Object.freeze({
  chat: 0,
  "workspace-read": 1,
  "workspace-write": 2,
});
const INLINE_TEXT_LIMIT = 16 * 1024;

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

// 실행 중 질문 도구(MCP)를 이 실행에만 붙이는 인자. 사용자의 CLI 설정 파일은 건드리지 않는다.
// - Claude: --allowedTools가 없으면 -p에서 도구가 거부되어 모델이 권한만 요청한다.
//   (--strict-mcp-config는 권한 모드별 argv에 이미 들어 있다.)
// - Codex: 기본 도구 시간 제한(60초)이면 사용자가 1분만 고민해도 질문이 취소되므로 35분으로 늘린다.
//   질문 중계소는 30분을 기다린 뒤 "시간 초과, 더 묻지 마세요" 결과를 직접 돌려준다. CLI 쪽 제한이 같거나 짧으면
//   CLI가 먼저 포기해 그 결과가 모델에 닿지 않고 같은 질문이 되풀이될 수 있으므로, 중계소보다 늘 5분 길게 둔다.
const QUESTION_KEY_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const QUESTION_TOOL_PATTERN = /^mcp__[A-Za-z0-9_-]{1,64}__[A-Za-z0-9_-]{1,64}$/;
const QUESTION_TOOL_TIMEOUT_SEC = 35 * 60;

// JSON 기본 문자열 이스케이프는 TOML 기본 문자열의 부분집합이다. TOML이 날것으로 받지 않는 DEL만 더 막는다.
function tomlString(value) {
  return JSON.stringify(String(value)).replace(/\x7f/g, "\\u007F");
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

function questionToolArgs(providerId, { server, serverKey, toolName }) {
  const env = server.env || {};
  if (providerId === "claude") {
    return [
      "--mcp-config",
      JSON.stringify({ mcpServers: { [serverKey]: { command: server.command, args: server.args, env, alwaysLoad: true } } }),
      "--allowedTools",
      toolName,
    ];
  }
  const prefix = `mcp_servers.${serverKey}`;
  const envEntries = Object.entries(env).map(([key, value]) => `${tomlString(key)} = ${tomlString(value)}`);
  return [
    "-c", `${prefix}.command=${tomlString(server.command)}`,
    "-c", `${prefix}.args=[${server.args.map(tomlString).join(", ")}]`,
    ...(envEntries.length > 0 ? ["-c", `${prefix}.env={ ${envEntries.join(", ")} }`] : []),
    "-c", `${prefix}.enabled=true`,
    "-c", `${prefix}.startup_timeout_sec=30`,
    "-c", `${prefix}.tool_timeout_sec=${QUESTION_TOOL_TIMEOUT_SEC}`,
  ];
}

function buildDeliveries({ providerId, permissionMode, attachments }) {
  return attachments.map((attachment) => {
    const kind = attachmentKind(attachment);
    if (providerId === "codex") {
      if (kind === "image") return { id: attachment.id, method: "native-image" };
      if (canInline(attachment)) return { id: attachment.id, method: "inline" };
      // codex 샌드박스는 읽기 전용이라 어떤 모드든 첨부 사본 경로를 읽을 수 있습니다.
      return { id: attachment.id, method: "path" };
    }
    if (providerId === "claude") {
      if (permissionMode === "chat") {
        // 도구가 없어 파일을 열 수 없습니다. 작은 텍스트만 프롬프트에 인라인합니다.
        if (canInline(attachment)) return { id: attachment.id, method: "inline" };
        return { id: attachment.id, method: "unsupported" };
      }
      return { id: attachment.id, method: "path" };
    }
    if (providerId === "agy") {
      // 이미지 전달 플래그가 없어 이미지는 전달 불가. 파일은 add-dir가 있는
      // workspace 모드에서만 경로로 전달할 수 있습니다.
      if (kind === "image") return { id: attachment.id, method: "unsupported" };
      if (permissionMode === "chat") {
        if (canInline(attachment)) return { id: attachment.id, method: "inline" };
        return { id: attachment.id, method: "unsupported" };
      }
      return { id: attachment.id, method: "path" };
    }
    return { id: attachment.id, method: "unsupported" };
  });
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
    outputFile = null,
    autoApprove = false,
    extraDirs = [],
    userQuestion = null, // { server: {command,args,env}, serverKey, toolName } — user-question-run.js가 만든다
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

  const permissionInfo = provider.permissions?.[permissionMode];
  if (!permissionInfo || !permissionInfo.supported) {
    return {
      ok: false,
      error: `${provider.name}는 "${permissionMode}" 권한 모드를 지원하지 않습니다.`,
    };
  }

  const normalizedModel = normalizeChoice(model);
  if (normalizedModel === undefined) return { ok: false, error: "모델 이름 형식이 올바르지 않습니다." };
  const normalizedEffort = normalizeChoice(effort);
  if (normalizedEffort === undefined) return { ok: false, error: "속도/노력 값 형식이 올바르지 않습니다." };
  const invocationEffort = provider.id === "agy"
    ? agyEffortForModel(provider, normalizedModel, normalizedEffort)
    : normalizedEffort;
  const invocationModel = provider.id === "agy"
    ? agyModelForEffort(provider, normalizedModel, normalizedEffort)
    : normalizedModel;

  const deliveries = buildDeliveries({
    providerId: provider.id,
    permissionMode,
    attachments,
  });
  const imagePaths = attachments
    .filter((attachment, index) => deliveries[index].method === "native-image")
    .map((attachment) => attachment.path);
  const hasPathDeliveries = deliveries.some((delivery) => delivery.method === "path");

  let argv;
  const cwd = permissionMode === "chat" ? chatCwd : workspace;
  if (provider.id === "claude") {
    argv = claudeArgv({
      permissionMode,
      workspace,
      model: normalizedModel,
      effort: invocationEffort,
      attachmentsDir,
      hasPathDeliveries,
      autoApprove,
      extraDirs: grantedDirs,
    });
  } else if (provider.id === "codex") {
    argv = codexArgv({
      permissionMode,
      workspace,
      model: normalizedModel,
      effort: invocationEffort,
      outputFile,
      imagePaths,
      autoApprove,
      extraDirs: grantedDirs,
    });
  } else if (provider.id === "agy") {
    argv = agyArgv({
      permissionMode,
      workspace,
      model: invocationModel,
      effort: invocationEffort,
      attachmentsDir,
      hasPathDeliveries,
      autoApprove,
      extraDirs: grantedDirs,
    });
  } else {
    // processProviderPolicy()가 위에서 차단하므로 도달할 수 없습니다.
    return { ok: false, error: "지원되지 않는 Agent Harness입니다.", stopReason: "UNSUPPORTED_PROCESS_PROVIDER" };
  }

  // 질문 도구는 Claude·Codex를 직접 실행할 때만 붙인다. 셸 래퍼(.cmd)로는 JSON·TOML 인자를 안전하게
  // 넘길 수 없고 AGY에는 실행 단위 MCP 설정 수단이 없다. 이 조건에 안 맞으면 조용히 붙이지 않고,
  // 호출자는 결과의 questionToolAttached로 알아 끝에서 던지는 질문(ASK_USER)으로 대신한다.
  // 안전 검사는 질문 인자(경로 등)에 오탐하지 않도록 붙이기 전의 argv에만 건다.
  const safeArgv = assertSafeArgv(argv, { autoApprove });
  const attachQuestion = Boolean(userQuestion)
    && (provider.id === "claude" || provider.id === "codex")
    && !provider.needsShell
    && validQuestionTool(userQuestion);
  if (attachQuestion) safeArgv.push(...questionToolArgs(provider.id, userQuestion));

  return {
    ok: true,
    argv: safeArgv,
    questionToolAttached: attachQuestion,
    cwd,
    stdinPrompt: provider.id !== "agy",
    promptTransport: provider.id === "agy" ? "argv" : "stdin",
    deliveries,
    enforcement: permissionInfo.enforcement,
  };
}

module.exports = {
  PERMISSION_MODES,
  PERMISSION_RANK,
  QUESTION_TOOL_TIMEOUT_SEC,
  INLINE_TEXT_LIMIT,
  buildAgentInvocation,
  assertSafeArgv,
  normalizeChoice,
  minPermissionMode,
  attachmentKind,
};
