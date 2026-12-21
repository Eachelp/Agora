"use strict";

// Claude Code CLI(claude)에 관한 지식: 모델 별칭과 표시명, 모델 목록 만들기, 공급자 정의, CLI 후보 경로, 명령 인자, 출력(stream-json) 해석.
// 탐지 서비스(provider-capabilities.js), 명령 인자 조립(chat/chat-argv.js), 출력 해석기(chat/chat-events.js)가 가져다 쓴다.

const path = require("node:path");
const {
  parseJsonLine,
  truncateLabel,
  commandStarted,
  commandFinished,
  toolStarted,
  toolFinished,
  isCommandTool,
} = require("./output-events");

// --- 모델 별칭과 표시명 ---

const CLAUDE_EFFORTS = Object.freeze(["default", "low", "medium", "high", "xhigh", "max"]);
const CLAUDE_ALIAS_LABELS = Object.freeze({
  fable: "Fable",
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
});
// Claude는 모델을 별칭(fable/opus/sonnet)으로 고릅니다. 별칭은 설치된 CLI가 아는
// 그 계열의 최신 모델을 가리키므로 실행 id는 그대로 유지합니다. UI는 GPT/Gemini와
// 맞춰 계열명만 기본 표시하고, 실제 실행에서 확인한 resolved model이 있으면
// Fable 5.1 / Opus 5 / Sonnet 4.6처럼 버전을 덧붙입니다.
const CLAUDE_MODEL_OPTIONS = Object.freeze([
  Object.freeze({ id: "default", label: "Claude 기본값 (CLI 설정 따름)", efforts: CLAUDE_EFFORTS }),
  Object.freeze({ id: "fable", label: "Fable", efforts: CLAUDE_EFFORTS }),
  Object.freeze({ id: "opus", label: "Opus", efforts: CLAUDE_EFFORTS }),
  Object.freeze({ id: "sonnet", label: "Sonnet", efforts: CLAUDE_EFFORTS }),
  Object.freeze({ id: "haiku", label: "Haiku", efforts: CLAUDE_EFFORTS }),
]);

// Claude의 최신 별칭은 고정 버전으로 바꾸지 않습니다. 대신 stream-json init에서
// 실제로 보고된 모델 id를 사람이 읽는 표시명으로만 바꿉니다.
// 날짜 suffix(예: claude-opus-5-20260901)는 버전으로 오인하지 않도록 minor는
// 1~2자리 숫자일 때만 붙입니다.
function claudeResolvedModelLabel(alias, resolvedModel) {
  const family = String(alias || "").trim().toLowerCase();
  const familyLabel = CLAUDE_ALIAS_LABELS[family];
  if (!familyLabel) return null;
  const match = String(resolvedModel || "").trim().match(
    new RegExp(`^claude-${family}-(\\d+)(?:-(\\d{1,2}))?(?:-|$)`, "i")
  );
  if (!match) return null;
  return `${familyLabel} ${match[1]}${match[2] ? `.${match[2]}` : ""}`;
}

const CLAUDE_DEFAULT_MODEL_ENV = Object.freeze({
  fable: "ANTHROPIC_DEFAULT_FABLE_MODEL",
  opus: "ANTHROPIC_DEFAULT_OPUS_MODEL",
  sonnet: "ANTHROPIC_DEFAULT_SONNET_MODEL",
  haiku: "ANTHROPIC_DEFAULT_HAIKU_MODEL",
});

function parseClaudeCliVersion(version) {
  const match = String(version || "").match(/\b(\d+)\.(\d+)\.(\d+)\b/);
  return match ? match.slice(1, 4).map(Number) : null;
}

function claudeCliAtLeast(version, minimum) {
  const actual = parseClaudeCliVersion(version);
  if (!actual) return false;
  for (let i = 0; i < 3; i += 1) {
    if (actual[i] > minimum[i]) return true;
    if (actual[i] < minimum[i]) return false;
  }
  return true;
}

// ANTHROPIC_DEFAULT_*_MODEL 값 끝의 컨텍스트 표시(예: [1m])는 모델 id가 아니다.
function stripClaudeContextSuffix(model) {
  return String(model || "").trim().replace(/\[[^\]]+\]$/, "");
}

// firstParty(Anthropic API)에서 별칭이 가리키는 모델이 바뀐 CLI 버전. Claude Code
// 변경 기록의 "now the default <계열> model" 항목을 그대로 옮긴 것이고, 계열마다 새
// 버전이 앞에 옵니다. 새 모델이 기본이 되면 이 표에 한 줄을 더합니다. 표가 뒤처져도
// 그 별칭을 한 번 실행하면 실제로 확인한 값이 이 추측을 덮습니다.
//   https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md
const CLAUDE_ALIAS_DEFAULTS = Object.freeze({
  fable: Object.freeze([
    Object.freeze({ since: [2, 1, 257], model: "claude-fable-5-1" }),
  ]),
  opus: Object.freeze([
    Object.freeze({ since: [2, 1, 280], model: "claude-opus-5-5" }),
    Object.freeze({ since: [2, 1, 219], model: "claude-opus-5" }),
  ]),
  sonnet: Object.freeze([
    Object.freeze({ since: [2, 1, 284], model: "claude-sonnet-5-5" }),
    Object.freeze({ since: [2, 1, 197], model: "claude-sonnet-5" }),
  ]),
});

// 지금 CLI에서 별칭이 가리킨다고 변경 기록이 말하는 표의 행({ since, model }).
// provider별 alias 매핑이 다르므로 firstParty 외에는 추측하지 않습니다.
function claudeAliasGuess(alias, { version, apiProvider } = {}) {
  if (String(apiProvider || "").toLowerCase() !== "firstparty") return null;
  const family = String(alias || "").trim().toLowerCase();
  const rows = Object.hasOwn(CLAUDE_ALIAS_DEFAULTS, family) ? CLAUDE_ALIAS_DEFAULTS[family] : [];
  return rows.find((entry) => claudeCliAtLeast(version, entry.since)) || null;
}

// 사용자/조직이 ANTHROPIC_DEFAULT_*_MODEL로 별칭을 덮어쓴 경우의 표시명. 대개 지금 그
// 별칭을 실행하면 CLI가 쓰는 모델이므로, 예전 실행에서 확인한 값보다 앞섭니다. (관리
// 정책 availableModels가 그 모델을 막으면 CLI는 따르지 않는데, 앱은 그 정책을 읽지 않습니다.)
function claudeAliasOverrideLabel(alias, env = {}) {
  const family = String(alias || "").trim().toLowerCase();
  const envKey = CLAUDE_DEFAULT_MODEL_ENV[family];
  if (!envKey) return null;
  return claudeResolvedModelLabel(family, stripClaudeContextSuffix(env?.[envKey]));
}

// Claude Code는 alias가 가리키는 버전을 provider와 CLI 버전에 따라 바꿉니다.
// 실제 실행에서 system/init이 보고한 resolved model이 가장 정확하므로 이 값은
// "아직 그 alias를 실행하지 않은 경우"의 표시용 힌트로만 씁니다.
// 사용자/조직이 ANTHROPIC_DEFAULT_*_MODEL로 별칭을 덮어썼다면 그 값을 최우선합니다.
function claudeAliasFallbackLabel(alias, { version, apiProvider, env = {} } = {}) {
  const family = String(alias || "").trim().toLowerCase();
  if (!CLAUDE_DEFAULT_MODEL_ENV[family]) return null;

  const overriddenLabel = claudeAliasOverrideLabel(family, env);
  if (overriddenLabel) return overriddenLabel;

  return claudeResolvedModelLabel(family, claudeAliasGuess(family, { version, apiProvider })?.model);
}

// 실행에서 확인한 모델과 함께 저장하는 맥락. 별칭이 가리키는 모델은 CLI 버전과 API
// 공급자에 따라 바뀌므로, 나중에 그 확인값을 아직 믿어도 되는지 이것으로 따집니다.
// 탐지 기록(version·authApiProvider)에서 만들 때도, 저장해 둔 값을 다시 읽을 때도
// 이 함수를 거쳐 알아볼 수 없는 값은 버립니다.
function claudeObservationContext({ cliVersion, apiProvider } = {}) {
  const version = parseClaudeCliVersion(cliVersion);
  const provider = typeof apiProvider === "string" ? apiProvider.trim() : "";
  return {
    ...(version ? { cliVersion: version.join(".") } : {}),
    ...(/^[A-Za-z0-9._-]{1,40}$/.test(provider) ? { apiProvider: provider } : {}),
  };
}

// `claude --help`의 --model 설명에서 모델 별칭을 뽑습니다. 도움말은
//   "alias for the latest model (e.g. 'fable', 'opus', or 'sonnet') or a model's
//    full name (e.g. 'claude-fable-5')"
// 처럼 별칭 목록과 전체 이름 **예시 하나**를 함께 적습니다. 별칭은 열거된 목록이라
// 그대로 쓰고, 전체 이름은 예시일 뿐 목록이 아니며(도움말이 갱신되지 않아 옛 버전을
// 가리키기도 합니다) 별칭과 같은 계열이 두 줄로 보여 헷갈리므로 올리지 않습니다.
function parseClaudeHelpModels(helpText) {
  const modelSection = String(helpText || "")
    .match(/--model[\s\S]{0,500}?(?=\n\s{2}--|\n\s{2}-[a-z])/i)?.[0] || "";
  const aliasSection = modelSection.split(/full\s+name/i)[0];
  const aliases = [...aliasSection.matchAll(/'([A-Za-z0-9][A-Za-z0-9._:/-]{1,63})'/g)]
    .map((match) => match[1])
    .filter((id) => !/^claude-/i.test(id));
  if (aliases.length === 0) return null;
  // 도움말은 별칭을 **예시로** 들 뿐 전체 목록을 약속하지 않습니다. claude 2.1.x
  // 도움말은 fable/opus/sonnet 셋만 적어 haiku가 빠지는데, 파싱 결과를 그대로
  // 목록으로 쓰면 haiku를 골라 둔 사용자가 resolvedModel의 계열 폴백에 걸려
  // 아무 안내 없이 fable로 옮겨 갑니다 — 아래 폴백 목록 주석이 경고하는 바로 그
  // 상황이 조회 실패가 아니라 조회 성공 경로에서 벌어집니다. 그래서 우리가 아는
  // 별칭은 순서까지 그대로 두고, 도움말이 새로 알려 준 별칭만 뒤에 더합니다.
  const known = CLAUDE_MODEL_OPTIONS
    .map((option) => option.id)
    .filter((id) => id !== "default");
  const discovered = aliases.filter((alias) => !known.includes(alias));
  return ["default", ...known, ...discovered];
}

// CLI가 알려 준 모델 목록(claude-model-catalog.js의 { id, label, resolvedModel? })으로 탐지 목록(models)을 만듭니다.
// CLI가 말하지 않은 알려진 별칭은 지우지 않고 뒤에 남깁니다. 위 도움말 파싱과 같은 이유입니다: 목록이 그 계정에서
// 고를 수 있는 것의 전부라는 보장이 없고, 빠뜨린 별칭을 골라 둔 방이 목록에서 사라지면 resolvedModel이
// 아무 안내 없이 다른 모델로 옮겨 놓습니다. CLI 목록을 앞에 두므로 CLI가 권하는 순서가 먼저 보입니다.
function claudeCatalogModels(reported) {
  const reportedIds = new Set(reported.map((model) => model.id));
  const leftover = CLAUDE_MODEL_OPTIONS
    .map((option) => option.id)
    .filter((id) => id !== "default" && !reportedIds.has(id));
  return ["default", ...reported, ...leftover];
}

// Claude 별칭(fable/opus/sonnet/haiku)의 표시명은 여기 한 곳에서만 정합니다. 앞선 것이
// 이깁니다.
//   1) 환경변수로 덮어쓴 값: 대개 지금 실행하면 CLI가 쓰는 모델.
//   2) CLI가 모델 목록에서 알려 준 실제 모델(option.resolvedModel). 새 모델이 나와도 아래
//      추측표를 고치지 않고 따라갑니다. 목록을 못 받은 옛 CLI에는 없습니다.
//   3) 실행에서 마지막으로 확인한 모델: 계정·게이트웨이 사정까지 반영된 실제 값. 단,
//      확인한 뒤로 별칭이 옮겨 갔을 수 있으면 건너뜁니다(claudeObservationHolds).
//   4) CLI 버전으로 추측한 값: 아직 돌려 보지 않은 별칭의 힌트.
//   5) 계열명(option.label).
// 예전에는 1·4만 여기서 정하고 3은 chat-ipc가 나중에 덧씌웠습니다. 그래서 덧씌우는
// 단계를 빠뜨린 경로(앱을 켠 첫 화면)는 확인한 값을 잃었고, 덧씌운 경로는 환경변수로
// 고정한 값까지 예전 확인값으로 가렸습니다.
function claudeAliasDisplayLabel(record, alias, observations) {
  if (!Object.hasOwn(CLAUDE_ALIAS_LABELS, alias)) return null;
  const reported = record.modelOptions?.find((option) => option.id === alias)?.resolvedModel;
  const observation = observations?.[alias];
  const observedLabel = observation && claudeObservationHolds(record, alias, observation)
    ? claudeResolvedModelLabel(alias, observation.model)
    : null;
  return record.claudeAliasOverrideLabels?.[alias]
    || claudeResolvedModelLabel(alias, reported)
    || observedLabel
    || record.claudeAliasLabels?.[alias]
    || null;
}

// 실행에서 확인한 값이 지금도 이 별칭의 모델을 말해 주는지.
//  - 확인할 때와 API 공급자가 다르면 별칭 매핑 자체가 다릅니다.
//  - 추측표에서 지금 CLI에 맞는 행이 확인한 CLI보다 새 버전부터라면, 확인한 뒤에 별칭이
//    새 모델로 옮겨 간 것이므로 추측이 더 새 정보입니다. CLI 버전 없이 남은 예전 기록도
//    언제 확인했는지 모르므로 추측이 있으면 추측을 따릅니다.
// 추측표보다 새 CLI에서 확인한 값(표가 아직 모르는 새 모델)과, 같은 CLI에서 계정·조직
// 사정으로 추측과 다르게 돈 값은 그대로 믿습니다.
function claudeObservationHolds(record, alias, observation) {
  const observedProvider = String(observation.apiProvider || "").toLowerCase();
  const currentProvider = String(record.authApiProvider || "").toLowerCase();
  if (observedProvider && currentProvider && observedProvider !== currentProvider) return false;
  const guess = claudeAliasGuess(alias, { version: record.version, apiProvider: record.authApiProvider });
  return !guess || claudeCliAtLeast(observation.cliVersion, guess.since);
}

// --- 공급자 정의 ---

// 모델/노력 옵션은 설치된 CLI --help에서 검증된 플래그에만 연결됩니다(claude 2.1.x: --model fable|opus|sonnet, --effort low..max).
const definition = Object.freeze({
  id: "claude",
  name: "Claude",
  color: "#d97757",
  aliases: Object.freeze(["claude"]),
  command: "claude",
  installHint: "Claude Code CLI가 필요합니다. https://claude.com/claude-code 참고",
  installUrl: "https://claude.com/claude-code",
  authProbeArgs: Object.freeze(["auth", "status"]),
  loginCommand: "claude auth login",
  // 모델 목록은 발견 시 CLI가 알려 주는 것(claude-model-catalog.js)으로, 못 받으면 `claude --help`로 갱신되며, 아래는 마지막 폴백입니다.
  // 조회에 실패했을 때 쓰는 기본 목록. CLAUDE_MODEL_OPTIONS와 같은 집합이어야
  // 한다 — 여기서 haiku가 빠져 있으면 haiku를 골라 둔 사용자가 조회 실패 한 번에
  // 조용히 다른 모델로 옮겨 간다.
  models: Object.freeze(["default", "fable", "opus", "sonnet", "haiku"]),
  modelOptions: CLAUDE_MODEL_OPTIONS,
  modelsFromHelp: true,
  efforts: CLAUDE_EFFORTS,
  allowCustomModel: false,
  supportsImages: "workspace-read-required",
  permissions: Object.freeze({
    chat: Object.freeze({ supported: true, enforcement: "tool-policy" }),
    "workspace-read": Object.freeze({ supported: true, enforcement: "tool-policy" }),
    "workspace-write": Object.freeze({ supported: true, enforcement: "tool-policy" }),
  }),
});

// --- CLI 후보 경로 ---

function cliCandidates(platform, env, home) {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32") return [pathApi.join(home, ".local", "bin", "claude.exe")];
  return [
    pathApi.join(home, ".local", "bin", "claude"),
    "/opt/homebrew/bin/claude",
    "/usr/local/bin/claude",
  ];
}

// --- 탐지 서비스(provider-capabilities.js)가 쓰는 것 ---

// 로그인 확인(claude auth status) 출력 읽기. 새 CLI는 JSON으로 로그인 여부와 API 공급자를 알려 준다.
// 로그아웃이면 { loggedIn: false }, 그 밖에는 { loggedIn: true, apiProvider }(안전한 이름이 아니면 null)이다.
// JSON이 아니면(예전 CLI) null이라, 로그인 여부는 종료 코드로만 보고 API 공급자는 비운다.
function readClaudeAuthStatus(stdout) {
  try {
    const parsed = JSON.parse(String(stdout || ""));
    if (parsed.loggedIn === false) return { loggedIn: false };
    const provider = typeof parsed.apiProvider === "string" ? parsed.apiProvider.trim() : "";
    return { loggedIn: true, apiProvider: /^[A-Za-z0-9._-]{1,40}$/.test(provider) ? provider : null };
  } catch {
    return null;
  }
}

// 실행을 확인한 뒤 탐지 기록에 남기는 별칭 표시명. claudeAliasLabels는 CLI 버전·API 공급자·환경 변수로 정한 표시명이고,
// claudeAliasOverrideLabels는 환경 변수로 고정한 별칭만 따로 남긴 것이다. 표시명을 정할 때 이 값은 실행에서 확인한
// 값보다 앞서야 하는데, claudeAliasLabels만으로는 추측값과 구분할 수 없다.
function claudeRecordLabels({ version, apiProvider, env }) {
  const labelsFrom = (labelFor) => Object.fromEntries(
    Object.keys(CLAUDE_ALIAS_LABELS)
      .map((alias) => [alias, labelFor(alias)])
      .filter(([, label]) => Boolean(label))
  );
  return {
    claudeAliasLabels: labelsFrom((alias) => claudeAliasFallbackLabel(alias, { version, apiProvider, env })),
    claudeAliasOverrideLabels: labelsFrom((alias) => claudeAliasOverrideLabel(alias, env)),
  };
}

// 탐지 서비스가 쓰는 설명: 로그인 확인 출력 읽기(readAuthStatus), 실행 확인 뒤 기록에 더할 칸(recordFields),
// 화면에 보일 모델 표시명(publicModelLabel: 별칭을 실제 모델 이름으로), 로그인한 계정에 CLI가 알려 준 모델 목록을 하루 동안 믿는 시간(catalogTtlMs. 그 밖의 목록은 기본 수명),
// 저장해 둔 목록을 다시 쓸 수 있는 목록 규칙의 버전(catalogVersion: 도움말 별칭 목록이던 저장분과, 별칭의 실제 모델이 빠진 cli-list-1은 쓰지 않는다).
const detection = Object.freeze({
  readAuthStatus: readClaudeAuthStatus,
  recordFields: claudeRecordLabels,
  publicModelLabel: claudeAliasDisplayLabel,
  catalogTtlMs: 24 * 60 * 60 * 1000,
  catalogVersion: "cli-list-2",
});

// --- 명령 인자 ---

// cliSession(chat/cli-sessions.js)은 이어받기 대상인 일반 대화 차례만 싣는다. 없으면 기록을 남기지 않는 새 실행(지금과 같다),
// { resumeId: null }이면 기록을 남기는 새 실행, { resumeId }면 그 세션을 이어받는다. 권한·도구 인자는 이어받을 때도 매번 다시 건다.
function claudeArgv({ permissionMode, workspace, model, effort, attachmentsDir, hasPathDeliveries, autoApprove, extraDirs = [], cliSession = null }) {
  const argv = [
    "-p",
    ...(cliSession ? (cliSession.resumeId ? ["--resume", cliSession.resumeId] : []) : ["--no-session-persistence"]),
    "--output-format",
    "stream-json",
    "--include-partial-messages",
    "--verbose",
  ];
  if (model) argv.push("--model", model);
  if (effort) argv.push("--effort", effort);

  // Skill은 사용자 스킬(~/.claude/skills·플러그인)의 지시문을 불러오는 도구다.
  // 파일·셸에 닿지 않으므로 대화 모드에서도 허용한다 — grill-me처럼 대화만으로
  // 도는 스킬을 "X 스킬 써 줘"로 부를 수 있게. 스킬 안에서 Read·Bash 등을
  // 쓰려는 단계는 아래 도구 목록에 없으면 여전히 막힌다.
  if (permissionMode === "chat") {
    // 파일/셸 접근이 불가능한 순수 대화 모드.
    argv.push("--tools", "Skill", "--strict-mcp-config");
    return argv;
  }
  if (permissionMode === "workspace-read") {
    argv.push("--tools", "Read,Grep,Glob,Skill", "--strict-mcp-config");
    argv.push("--add-dir", workspace);
    if (hasPathDeliveries && attachmentsDir) argv.push("--add-dir", attachmentsDir);
    return argv;
  }
  // workspace-write: 편집 자동 승인까지만. Bash 등 파괴 가능 도구는 기본 정책에 맡기고
  // 위험 우회 플래그는 autoApprove를 명시한 경우에만 아래 allowlist로 제한합니다.
  argv.push("--permission-mode", "acceptEdits", "--strict-mcp-config");
  if (autoApprove) argv.push("--dangerously-skip-permissions");
  argv.push("--add-dir", workspace);
  if (hasPathDeliveries && attachmentsDir) argv.push("--add-dir", attachmentsDir);
  for (const dir of extraDirs) argv.push("--add-dir", dir);
  return argv;
}

// 첨부 하나를 어떻게 넘길지. 읽기·쓰기 방은 첨부 사본 폴더를 --add-dir로 열어 경로로 넘긴다.
// 대화 전용은 도구가 없어 파일을 열 수 없으므로 작은 텍스트만 프롬프트에 인라인한다.
function claudeAttachmentMethod({ inline, permissionMode }) {
  if (permissionMode === "chat") return inline ? "inline" : "unsupported";
  return "path";
}

// 실행 중 질문 도구(MCP)를 이 실행에만 붙이는 인자. 사용자의 CLI 설정 파일은 건드리지 않는다.
// --allowedTools가 없으면 -p에서 도구가 거부되어 모델이 권한만 요청한다(--strict-mcp-config는 권한 모드별 argv에 이미 들어 있다).
// 도구 호출 시간 제한은 인자가 아니라 환경 변수(MCP_TOOL_TIMEOUT)로 정하므로 실행기(chat/ipc/run-agent.js)가 더한다.
function claudeQuestionToolArgs({ server, serverKey, toolName }) {
  const env = server.env || {};
  return [
    "--mcp-config",
    JSON.stringify({ mcpServers: { [serverKey]: { command: server.command, args: server.args, env, alwaysLoad: true } } }),
    "--allowedTools",
    toolName,
  ];
}

// 명령 조립(chat/chat-argv.js)이 쓰는 설명: 명령 인자, 첨부 전달 방식, 질문 도구 인자, 프롬프트 전달 방식(stdin).
const invocation = Object.freeze({
  argv: claudeArgv,
  attachmentMethod: claudeAttachmentMethod,
  questionToolArgs: claudeQuestionToolArgs,
  promptTransport: "stdin",
});

// --- 출력 해석 ---

// CLI가 보고한 모델 id만 통과시킵니다(argv 안전 문자와 같은 범위).
const SAFE_MODEL_ID = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;

function parseClaudeLine(line) {
  return parseClaudeEvent(parseJsonLine(line));
}

function parseClaudeEvent(event) {
  if (!event || typeof event !== "object") return null;

  // 서브에이전트(Agent 도구)의 줄은 parent_tool_use_id를 단다. 메인 에이전트의 도구 사용으로 세면 병렬 서브에이전트의
  // 읽기가 "반복 탐색"으로 잡히고 실행 계측이 부풀므로, 실행이 살아 있다는 표시로만 쓴다(무음 경고를 막는다).
  // 서브에이전트는 글 조각(stream_event)을 내지 않아 본문에는 섞이지 않는다.
  if (event.parent_tool_use_id && (event.type === "assistant" || event.type === "user")) {
    return { kind: "subagent-activity" };
  }

  if (event.type === "stream_event" && event.event) {
    const inner = event.event;
    if (inner.type === "content_block_delta" && inner.delta?.type === "text_delta") {
      return { kind: "delta", text: String(inner.delta.text || "") };
    }
    if (inner.type === "content_block_start" && inner.content_block?.type === "tool_use") {
      return { kind: "status", label: `도구: ${truncateLabel(inner.content_block.name)}` };
    }
    return null;
  }

  if (event.type === "assistant" && Array.isArray(event.message?.content)) {
    for (const block of event.message.content) {
      if (block?.type === "tool_use" && block.name) {
        if (isCommandTool(block.name) && block.input?.command) {
          return commandStarted(block.input.command, block.id || null);
        }
        return toolStarted({ tool: block.name, input: block.input, toolUseId: block.id });
      }
    }
    return null;
  }

  if (event.type === "result") {
    // API 오류(로그인 만료·429·한도)는 subtype이 "success"인 채 is_error:true로 온다.
    // 성공 검사를 먼저 하면 오류 문구가 정상 답변으로 저장되므로 오류를 먼저 본다.
    if (event.is_error || (event.subtype && event.subtype !== "success")) {
      // subtype이 "success"인 채 result가 비어 오면 "success"라는 단어가 오류 문구가 되므로 쓰지 않는다.
      const fallback = event.subtype && event.subtype !== "success" ? event.subtype : "Claude가 오류로 실행을 마쳤지만 내용을 알려 주지 않았습니다.";
      return { kind: "error", message: truncateLabel(event.result || fallback, 200) };
    }
    if (event.subtype === "success" && typeof event.result === "string") {
      return { kind: "final", text: event.result };
    }
    return null;
  }

  if (event.type === "user" && Array.isArray(event.message?.content)) {
    const result = event.message.content.find((block) => block?.type === "tool_result");
    if (result) {
      return toolFinished({
        toolUseId: result.tool_use_id,
        output: result.content,
        error: result.is_error ? result.content : null,
        exitCode: result.exit_code,
      });
    }
  }

  // stream-json의 첫 줄(system/init)은 --model 별칭(fable)이 실제로 어떤 모델로
  // 풀렸는지(model) 알려준다. 응답 헤더에 "fable · claude-fable-5-1"처럼 보여 주기
  // 위한 정보라 본문에는 영향이 없다.
  if (event.type === "system" && event.subtype === "init") {
    const model = typeof event.model === "string" ? event.model.trim() : "";
    return model && SAFE_MODEL_ID.test(model) ? { kind: "session-info", model } : null;
  }

  return null;
}

// 메인 턴이 끝났는데 백그라운드 작업이 남았을 때의 상태 문구. CLI는 이 작업들이 끝나야 다음 턴(완료 알림)을 돌거나 끝난다.
// Monitor는 local_bash로 보고되므로 명령으로 센다.
function backgroundWaitStatus(tasks) {
  const agents = tasks.filter((task) => task?.task_type === "local_agent").length;
  const commands = tasks.length - agents;
  const parts = [];
  if (agents > 0) parts.push(`서브에이전트 ${agents}개`);
  if (commands > 0) parts.push(`백그라운드 명령 ${commands}개`);
  return {
    kind: "status",
    label: `${parts.join("와 ")}가 끝나기를 기다리는 중`,
    backgroundWait: { agents, commands },
  };
}

// 메인 메시지가 이 이유로 멈추면 턴이 이어진다(도구 결과를 받고 다시 쓴다). 그 밖의 이유(end_turn 등)는 턴의 끝이다.
const CLAUDE_CONTINUING_STOP_REASONS = new Set(["tool_use", "pause_turn"]);

function createClaudeLineParser() {
  const pending = new Map();
  // 백그라운드 작업(서브에이전트·셸·Monitor)이 남은 채 메인 턴이 끝나면, -p는 그 작업들이 끝날 때까지 결과를 붙들고
  // 기다렸다가 완료 알림마다 턴을 더 돈다. 턴마다 result가 하나씩 나온다(result_index 0, 1, …).
  let backgroundTasks = [];
  let mainTurnEnded = false;
  // 대기 문구를 내보냈는가. 거둘 때 한 번만 빈 문구를 보낸다.
  let waitShown = false;
  const waitStatus = () => {
    waitShown = true;
    return backgroundWaitStatus(backgroundTasks);
  };
  const clearWait = () => {
    if (!waitShown) return null;
    waitShown = false;
    return { kind: "status", label: "", backgroundWait: { agents: 0, commands: 0 } };
  };
  // 앞 턴들의 답. 마지막 답만 final.text로 싣고(멘션·제어 줄은 이것만 읽는다) 앞의 답은 previousTexts로 따로 싣는다.
  // 예전에는 마지막 result가 앞의 것을 덮어, 서브에이전트를 기다린 실행의 첫 답(작업 안내)이 저장되지 않았다.
  const results = [];
  const seenResults = new Set();

  const handleSessionEvent = (event) => {
    if (event.type === "system" && event.subtype === "background_tasks_changed") {
      backgroundTasks = Array.isArray(event.tasks) ? event.tasks : [];
      if (!mainTurnEnded) return null;
      if (backgroundTasks.length > 0) return waitStatus();
      // 기다리던 작업이 다 끝났다. 대기 문구를 거둔다(곧 완료 알림 턴이 돌거나 실행이 끝난다).
      return clearWait();
    }
    // 완료 알림 턴의 시작. 다른 작업이 아직 남아 있어도 지금은 메인 에이전트가 움직이므로 대기 문구를 거둔다 — 남겨 두면
    // 이 턴이 멈췄을 때(한도 재시도 등) 무음 알림이 "기다리는 중"으로 나와 진짜 정체를 가린다. 2.1.329는 턴마다
    // system/init을 먼저 내고(가장 이른 신호) 이어서 message_start를 낸다. 첫 턴의 init은 모델 정보로 읽힌다(이 분기는 메인 턴이 끝난 뒤만 탄다).
    if (event.type === "system" && event.subtype === "init" && !event.parent_tool_use_id && mainTurnEnded) {
      mainTurnEnded = false;
      return clearWait();
    }
    if (event.type === "stream_event" && !event.parent_tool_use_id) {
      const inner = event.event || {};
      if (inner.type === "message_start" && mainTurnEnded) {
        mainTurnEnded = false;
        return clearWait();
      }
      const stopReason = inner.type === "message_delta" ? inner.delta?.stop_reason : null;
      if (stopReason && !CLAUDE_CONTINUING_STOP_REASONS.has(stopReason)) {
        mainTurnEnded = true;
        return backgroundTasks.length > 0 ? waitStatus() : null;
      }
    }
    return undefined;
  };

  const acceptFinal = (event, parsed) => {
    // 빈 답은 앞의 답을 지우지 않는다(지우면 러너가 화면 조각을 이어 붙인 글로 대신한다).
    if (!String(parsed.text || "").trim()) return null;
    // 긴 줄은 러너가 복구 경로로 한 번 더 읽을 수 있어 같은 result가 두 번 온다.
    const key = typeof event.uuid === "string" && event.uuid
      ? `uuid:${event.uuid}`
      : Number.isInteger(event.result_index) ? `index:${event.result_index}` : `text:${parsed.text}`;
    if (seenResults.has(key)) return null;
    seenResults.add(key);
    results.push(parsed.text);
    return results.length > 1 ? { ...parsed, previousTexts: results.slice(0, -1) } : parsed;
  };

  return (line) => {
    const event = parseJsonLine(line);
    if (!event || typeof event !== "object") return null;
    const sessionEvent = handleSessionEvent(event);
    if (sessionEvent !== undefined) return sessionEvent;

    const parsed = parseClaudeEvent(event);
    if (!parsed) return null;

    if (parsed.kind === "final") return acceptFinal(event, parsed);
    // 앞 턴이 답한 뒤의 result 오류(완료 알림 턴의 API 오류 등)는 앞 답을 정상 결과로 남기지 않게 표시한다.
    if (parsed.kind === "error" && event.type === "result" && results.length > 0) {
      return { ...parsed, supersedesFinal: true };
    }

    if ((parsed.kind === "command-started" || parsed.kind === "tool-started") && parsed.toolUseId) {
      pending.set(parsed.toolUseId, parsed);
      return parsed;
    }

    if (parsed.kind === "tool-finished" && parsed.toolUseId) {
      const started = pending.get(parsed.toolUseId) || null;
      pending.delete(parsed.toolUseId);
      if (started?.kind === "command-started") {
        return commandFinished({
          command: started.command,
          toolUseId: parsed.toolUseId,
          exitCode: parsed.exitCode,
          stdout: parsed.outputTail,
          stderr: parsed.errorTail,
          startedAt: started.startedAt,
        });
      }
      if (started?.kind === "tool-started") {
        return {
          ...parsed,
          tool: parsed.tool || started.tool,
          target: started.target || null,
          startedAt: parsed.startedAt ?? started.startedAt,
        };
      }
    }

    return parsed;
  };
}

// provider-native id 추출기(harness metadata 전용). 실환경에서 확인된 위치만 읽고,
// JSON 전체를 임의 recursive search하지 않는다.
function extractClaudeSessionId(raw) {
  return typeof raw.session_id === "string" ? raw.session_id : null;
}

// 출력 해석기 조립(chat/chat-events.js)이 쓰는 설명: 실행마다 새 해석기를 만드는 함수(Claude 해석기는 실행 안에서 상태를 가진다),
// native id 추출기, 그 id를 알릴 콜백의 선택 이름.
const outputParser = Object.freeze({
  create: createClaudeLineParser,
  extractNativeId: extractClaudeSessionId,
  nativeIdOption: "onSessionId",
});

module.exports = {
  definition,
  cliCandidates,
  detection,
  CLAUDE_ALIAS_LABELS,
  claudeResolvedModelLabel,
  claudeAliasOverrideLabel,
  claudeAliasFallbackLabel,
  claudeObservationContext,
  parseClaudeHelpModels,
  claudeCatalogModels,
  claudeAliasDisplayLabel,
  claudeArgv,
  invocation,
  parseClaudeLine,
  createClaudeLineParser,
  extractClaudeSessionId,
  outputParser,
};
