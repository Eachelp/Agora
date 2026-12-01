"use strict";

// Antigravity CLI(agy)에 관한 지식: 모델 목록과 노력 변형 접기, 공급자 정의, CLI 후보 경로와 GUI 설치 흔적,
// 명령 인자, 출력(stream-json) 해석과 승인 요청 판별. 탐지 서비스(provider-capabilities.js), 명령 인자 조립
// (chat/chat-argv.js), 출력 해석기(chat/chat-events.js), 실행기(chat/chat-agent-runner.js)가 가져다 쓴다.

const crypto = require("node:crypto");
const path = require("node:path");
const { spawn } = require("node:child_process");
const effortRules = require("../shared/effort-rules");
const { MODEL_PROBE_TIMEOUT_MS } = require("./probe-limits");
const {
  parseJsonLine,
  truncateLabel,
  commandStarted,
  commandFinished,
  toolStarted,
  toolFinished,
  isCommandTool,
} = require("./output-events");

// --- 모델 목록과 노력 변형 ---

// `agy models` 출력을 [{ id, label }]로 읽습니다. 한 줄은 "모델이름<탭>표시명"이고
// (agy 1.1.x는 탭 대신 공백 여러 칸), 표시명은 "Gemini 4 Neon (High)" 같은 사람이 읽는 이름입니다.
// - 줄 전체가 아니라 앞쪽 첫 토큰만 모델 이름으로 검증해야, 뒤에 붙는 표시명 때문에 정상 모델
//   줄이 통째로 걸러지지 않습니다.
// - 표시명은 드롭다운 라벨로 씁니다. 예전에는 버리고 id를 라벨로 써서, 앱이 아직 모르는
//   새 모델은 "gemini-4-neon"처럼 원시 id로 보였습니다. 표시명이 없는 줄은 label을 두지 않습니다.
function parseModelListing(output) {
  const entries = [];
  for (const rawLine of String(output || "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const id = line.split(/\s+/)[0];
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$/.test(id)) continue;
    // 탭으로 나뉜 출력이면 둘째 칸만 이름입니다(뒤에 칸이 더 붙어도 섞이지 않게).
    const rest = line.includes("\t") ? line.split("\t")[1] : line.slice(id.length);
    const label = String(rest || "")
      .replace(/[\u0000-\u001f\u007f]/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
    entries.push(label ? { id, label } : { id });
  }
  return entries;
}

function probeAgyModelCatalog(commandPath, needsShell, timeoutMs = MODEL_PROBE_TIMEOUT_MS, deps = {}) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let output = "";
    let quietTimer = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(hardTimer);
      if (quietTimer) clearTimeout(quietTimer);
      try { child?.kill(); } catch { /* 이미 끝난 프로세스면 끌 것이 없다. */ }
      const models = parseModelListing(output);
      resolve(models.length > 0 ? ["default", ...models] : null);
    };
    const hardTimer = setTimeout(finish, timeoutMs);
    if (typeof hardTimer.unref === "function") hardTimer.unref();
    try {
      child = (deps.spawnFn || spawn)(needsShell ? `"${commandPath}"` : commandPath, ["models"], {
        env: deps.env,
        shell: Boolean(needsShell),
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      finish();
      return;
    }
    child.on("error", finish);
    child.on("close", finish);
    child.stdout.on("data", (chunk) => {
      output += String(chunk);
      if (quietTimer) clearTimeout(quietTimer);
      // agy 1.1.10은 목록을 모두 출력한 뒤에도 파이프를 오래 열어두는
      // 경우가 있어, 마지막 출력 후 짧은 정적 구간을 완료로 봅니다.
      quietTimer = setTimeout(finish, 350);
    });
  });
}

// AGY는 모델마다 reasoning effort를 받는 방식이 다릅니다. Gemini와 Claude 5.5는
// -low/-medium/-high 변형을 따로 보고하며 단계를 고를 수 있습니다(agy 1.2.16의
// `-p "/effort"`가 Claude 5.5에 adjustable·available [low, medium, high]로 응답).
// agy 1.5.11부터 Gemini 4 Neon·Hydrogen은 -xhigh 변형도 보고합니다(같은 명령이
// [low, medium, high, xhigh]로 응답). Argon·Flash는 여전히 high까지입니다.
// Claude Thinking·GPT-OSS Medium은 모델 자체가 고정 변형이라 노력을 고를 수 없고
// --effort를 추가하면 CLI가 거부할 수 있습니다.
const AGY_MODEL_OPTIONS = Object.freeze([
  Object.freeze({ id: "default", label: "AGY 기본값", efforts: Object.freeze([]) }),
  Object.freeze({ id: "gemini-3.7-flash-high", label: "Gemini 3.7 Flash (높음)", efforts: Object.freeze(["high"]) }),
  Object.freeze({ id: "gemini-3.7-flash-medium", label: "Gemini 3.7 Flash (중간)", efforts: Object.freeze(["medium"]) }),
  Object.freeze({ id: "gemini-3.7-flash-low", label: "Gemini 3.7 Flash (낮음)", efforts: Object.freeze(["low"]) }),
  Object.freeze({ id: "gemini-3.6-flash-high", label: "Gemini 3.6 Flash (높음)", efforts: Object.freeze(["high"]) }),
  Object.freeze({ id: "gemini-3.6-flash-medium", label: "Gemini 3.6 Flash (중간)", efforts: Object.freeze(["medium"]) }),
  Object.freeze({ id: "gemini-3.6-flash-low", label: "Gemini 3.6 Flash (낮음)", efforts: Object.freeze(["low"]) }),
  Object.freeze({ id: "gemini-3.5-flash-high", label: "Gemini 3.5 Flash (높음)", efforts: Object.freeze(["high"]) }),
  Object.freeze({ id: "gemini-3.5-flash-medium", label: "Gemini 3.5 Flash (중간)", efforts: Object.freeze(["medium"]) }),
  Object.freeze({ id: "gemini-3.5-flash-low", label: "Gemini 3.5 Flash (낮음)", efforts: Object.freeze(["low"]) }),
  Object.freeze({ id: "gemini-3.1-pro-high", label: "Gemini 3.1 Pro (높음)", efforts: Object.freeze(["high"]) }),
  Object.freeze({ id: "gemini-3.1-pro-low", label: "Gemini 3.1 Pro (낮음)", efforts: Object.freeze(["low"]) }),
  Object.freeze({ id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (높음)", efforts: Object.freeze(["high"]) }),
  Object.freeze({ id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (중간)", efforts: Object.freeze(["medium"]) }),
  Object.freeze({ id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (낮음)", efforts: Object.freeze(["low"]) }),
  Object.freeze({ id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (높음)", efforts: Object.freeze(["high"]) }),
  Object.freeze({ id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (중간)", efforts: Object.freeze(["medium"]) }),
  Object.freeze({ id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (낮음)", efforts: Object.freeze(["low"]) }),
  Object.freeze({ id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6 (Thinking)", efforts: Object.freeze([]) }),
  Object.freeze({ id: "claude-opus-4-6-thinking", label: "Claude Opus 4.6 (Thinking)", efforts: Object.freeze([]) }),
  Object.freeze({ id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (중간)", efforts: Object.freeze([]) }),
]);
// 노력 변형을 접는 규칙(코드)이 바뀌면 이 번호를 올려서 저장된 capability 캐시를 무효화합니다.
// v5: 자동 발견한 노력 변형(efforts 표기 없음)도 접미사로 접는다.
// v7: -xhigh 변형도 접는다(예전 캐시는 gemini-4-neon-xhigh를 별도 모델로 담고 있다).
// v8: `agy models`의 표시명 칸을 라벨로 쓴다(예전 캐시는 id를 라벨로 담고 있다).
const AGY_COLLAPSE_RULES_VERSION = 8;
// 위 표(AGY_MODEL_OPTIONS)의 내용 지문도 버전에 넣는다. 표에 모델이나 표시명을 더하고
// 번호 올리는 것을 잊어도(예전에 Claude 5.5 표시명을 더하고 6에 그대로 둔 일) 옛 캐시가
// 자동으로 무효화된다. 노력 단계 목록(src/shared/effort-rules.js)도 함께 넣어, 단계를 더할 때 그 파일만
// 고쳐도 옛 캐시가 무효화된다.
const AGY_MODEL_OPTIONS_VERSION = `${AGY_COLLAPSE_RULES_VERSION}:${crypto
  .createHash("sha1")
  .update(JSON.stringify(AGY_MODEL_OPTIONS))
  .update(JSON.stringify(effortRules.VARIANT_EFFORTS))
  .digest("hex")
  .slice(0, 10)}`;

// agy가 모델 id 끝에 붙여 보고하는 노력 단계와 그 id 모양. 규칙은 src/shared/effort-rules.js 한 곳에 있다.
const EFFORT_VARIANT_ID = effortRules.VARIANT_ID;
const EFFORT_ORDER = effortRules.VARIANT_EFFORTS;

// 버전 숫자를 지운 계열 서명. gemini-3.8-flash → "gemini-#-flash".
// 같은 계열의 다른 버전이 이미 노력 접미사로 접혔다면, 새 버전이 변형 하나만
// 올라와도 그 계열은 노력을 쓴다는 근거가 되어 함께 접는다.
function modelFamilyKey(baseId) {
  return String(baseId || "").replace(/\d+(?:\.\d+)?/g, "#");
}

// "Gemini 3.7 Flash (높음)" → "Gemini 3.7 Flash".
function baseModelLabel(label, baseId) {
  const stripped = effortRules.stripLabelSuffix(label).trim();
  return stripped || baseId;
}

// `agy models`는 같은 모델을 gemini-3.7-flash-high / -medium / -low 처럼
// 노력 단계마다 따로 보고합니다. 목록에 세 줄씩 늘어놓으면 옆의 "노력" 선택이
// 늘 비활성이 되고 같은 선택을 두 곳에서 하게 됩니다. 모델 한 줄로 접고 단계는
// 노력 선택이 맡되, CLI에 넘길 실제 id는 effortModels에 남겨 둡니다.
function collapseEffortVariants(options) {
  // 같은 베이스를 공유하는 노력 접미사(-low/-medium/-high/-xhigh) 변형을 먼저 센다.
  // agy가 한 모델을 노력마다 따로 보고하는 건 이 모양뿐이라, 같은 베이스에
  // 서로 다른 노력 변형이 2개 이상이면 그 접미사 자체가 노력 지원의 증거다.
  // curated 목록(gemini-3.7-flash-*)도 이 규칙으로 함께 접히고, 자동 발견한
  // 신모델(gemini-3.8-flash-*)도 efforts 표기 없이 똑같이 접힌다 — 예전에는
  // efforts가 비었다는 이유로 접지 않아 별도 모델 3개로 늘어놨다.
  // 접미사가 하나뿐인 항목(gpt-oss-120b-medium처럼 고정 변형일 수 있음)은
  // 원칙적으로 접지 않는다. 다만 같은 계열(gemini-#-flash)의 다른 버전이 이미
  // 노력 접미사로 접혔다면, 새 버전이 -high 하나만 올라와도 그 계열은 노력을
  // 쓴다는 근거가 있으므로 함께 접는다(사용자가 gemini-3.8-flash-high만 추가한 경우).
  const effortsByBase = new Map();
  for (const option of options) {
    const match = EFFORT_VARIANT_ID.exec(option.id || "");
    if (!match) continue;
    const set = effortsByBase.get(match[1]) || new Set();
    set.add(match[2]);
    effortsByBase.set(match[1], set);
  }
  const foldBases = new Set(
    [...effortsByBase].filter(([, efforts]) => efforts.size >= 2).map(([baseId]) => baseId)
  );
  // 노력을 쓴다고 이미 밝혀진 계열: 같은 베이스에 변형이 2개 이상 있거나,
  // curated가 efforts를 명시한 항목의 계열 서명을 모은다.
  const effortFamilies = new Set();
  for (const option of options) {
    const match = EFFORT_VARIANT_ID.exec(option.id || "");
    if (!match) continue;
    if (foldBases.has(match[1]) || (option.efforts || []).length > 0) {
      effortFamilies.add(modelFamilyKey(match[1]));
    }
  }

  const collapsed = [];
  const byBase = new Map();

  for (const option of options) {
    const match = EFFORT_VARIANT_ID.exec(option.id || "");
    // 접는 조건: (a) 같은 베이스의 노력 변형이 2개 이상(자동 발견 포함)이거나,
    // (b) curated 목록이 노력을 아는 항목(efforts 있음)이거나, (c) 같은 계열의
    // 다른 버전이 이미 노력으로 접힌 근거가 있는 경우. curated 변형이 한 개만
    // 보고돼도 예전처럼 베이스로 접는다. 셋 다 아니면(계열 근거 없는 미지의
    // 고정 변형: gpt-oss-120b-medium 등) 그대로 둔다.
    const foldable =
      match &&
      (foldBases.has(match[1]) ||
        (option.efforts || []).length > 0 ||
        effortFamilies.has(modelFamilyKey(match[1])));
    if (!foldable) {
      collapsed.push(option);
      continue;
    }
    const [, baseId, effort] = match;
    let entry = byBase.get(baseId);
    if (!entry) {
      // 자동 발견 항목은 라벨이 id와 같다(gemini-3.8-flash-high). 그대로 두면
      // 접힌 베이스 라벨에 노력 접미사가 남으니, 이럴 땐 베이스 id를 라벨로 쓴다.
      const sourceLabel = option.label && option.label !== option.id ? option.label : baseId;
      entry = {
        ...option,
        id: baseId,
        label: baseModelLabel(sourceLabel, baseId),
        efforts: [],
        effortModels: {},
      };
      byBase.set(baseId, entry);
      collapsed.push(entry);
    }
    if (!entry.efforts.includes(effort)) entry.efforts.push(effort);
    entry.effortModels[effort] = option.id;
    if (option.isDefault) entry.isDefault = true;
  }

  for (const entry of byBase.values()) {
    entry.efforts.sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
  }
  return collapsed;
}

// 탐지 서비스(provider-capabilities.js)가 쓰는 설명: 노력 변형을 모델 한 줄로 접는 함수(collapseModelOptions)와,
// 저장된 모델 목록을 다시 쓸 수 있는지 가리는 접기 규칙의 버전(catalogVersion).
const detection = Object.freeze({
  collapseModelOptions: collapseEffortVariants,
  catalogVersion: AGY_MODEL_OPTIONS_VERSION,
});

// --- 공급자 정의 ---

const definition = Object.freeze({
  id: "agy",
  name: "Gemini",
  color: "#4285f4",
  // "제미나이"는 두 모드(AGY CLI·API 모드, gemini-api.js) 공통이다.
  aliases: Object.freeze(["gemini", "agy", "antigravity", "제미나이"]),
  command: "agy",
  installHint: "agy CLI가 설치되어 있지 않습니다. https://antigravity.google/docs/cli/install 참고",
  installUrl: "https://antigravity.google/docs/cli/install",
  guiOnlyHint:
    "Antigravity IDE는 설치되어 있지만 agy CLI가 없습니다. https://antigravity.google/docs/cli/install 참고",
  // agy 1.2.16 --help에서 검증된 플래그: -p/--print, --model, --effort
  // low·medium·high·xhigh·max(모델마다 지원 단계가 달라 아래 modelOptions가 고른다),
  // --mode accept-edits|plan, --sandbox, --disable-slash-commands, --add-dir. agy 1.5.21 --help: --settings(이번 실행에만 쓰는
  // settings.json 값, 저장하지 않음). 읽기·대화 방이 이것으로 쓰기·명령(대화 방은 읽기도)을 막는다(agyArgv).
  // 모델 목록은 발견 시 `agy models`로 갱신되며, 아래는 그 폴백입니다.
  models: Object.freeze(AGY_MODEL_OPTIONS.map((option) => option.id)),
  modelOptions: AGY_MODEL_OPTIONS,
  efforts: Object.freeze(["default", "low", "medium", "high"]),
  allowCustomModel: false,
  modelsProbeArgs: Object.freeze(["models"]),
  supportsImages: "unsupported",
  // 적용 방식은 agy 1.5.21에서 실제로 확인한 만큼만 적는다(아래 agyArgv의 기록).
  // - chat: --settings의 거부 규칙이 파일 읽기·쓰기와 명령을 막는다 → 도구 정책
  // - workspace-read: --settings의 거부 규칙이 쓰기와 명령을 막는다 → 도구 정책
  // - workspace-write: accept-edits, 명령은 --sandbox 안에서 돈다 → 샌드박스
  permissions: Object.freeze({
    chat: Object.freeze({ supported: true, enforcement: "tool-policy" }),
    "workspace-read": Object.freeze({ supported: true, enforcement: "tool-policy" }),
    "workspace-write": Object.freeze({ supported: true, enforcement: "sandbox" }),
  }),
});

// --- CLI 후보 경로 ---

// Windows 후보는 환경 변수(LOCALAPPDATA·ProgramFiles)에서 만든다. 변수가 비었거나 상대 경로면 결과도 상대 경로가 되어
// 앱의 작업 폴더를 기준으로 찾게 되므로, 절대 경로가 아닌 후보는 뺀다.
function cliCandidates(platform, env, home) {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32") {
    return [
      pathApi.join(env.LOCALAPPDATA || "", "agy", "bin", "agy.exe"),
      pathApi.join(env.LOCALAPPDATA || "", "Antigravity", "agy.exe"),
    ].filter((candidate) => pathApi.isAbsolute(candidate));
  }
  return [
    pathApi.join(home, ".local", "bin", "agy"),
    "/opt/homebrew/bin/agy",
    "/usr/local/bin/agy",
  ];
}

// GUI 설치 흔적은 "설치됨" 안내에만 쓰고, 절대 CLI처럼 실행하지 않습니다.
function guiEvidencePaths(platform, env) {
  if (platform === "darwin") return ["/Applications/Antigravity.app"];
  if (platform === "linux") return ["/opt/Antigravity/antigravity", "/usr/share/antigravity"];
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  return [
    pathApi.join(env.LOCALAPPDATA || "", "Programs", "antigravity", "Antigravity.exe"),
    pathApi.join(env.ProgramFiles || "", "Antigravity", "Antigravity.exe"),
  ].filter((candidate) => pathApi.isAbsolute(candidate));
}

// --- 명령 인자 ---

// AGY에서 노력(--effort)을 받지 않는 모델 계열. Claude·GPT-OSS는 노력 단계를 모델 id의 변형(-low/-high)으로만 나눈다.
const NO_EFFORT_FLAG_MODEL = /^(claude-|gpt-oss-)/i;

// 고정 변형 모델인가. AGY는 노력 단계를 모델 id의 변형(-low/-medium/-high/-xhigh)으로 나눠 보고한다. 변형이 접혀
// effortModels를 가진 모델(Gemini, Claude 5.5)은 노력을 고를 수 있고, 변형이 하나뿐인 Claude Thinking·GPT-OSS는
// 모델 자체가 고정 변형이라 노력을 받지 않는다. 이름이 claude-로 시작한다는 이유만으로 고정 취급하면 노력을 고를 수 있는
// Claude 5.5의 선택도 실행 전에 지워진다. 참가자 설정(chat/chat-agents.js)이 오래된 노력 값을 지울 때 쓴다.
function isFixedAgyModel(model, option) {
  if (option?.effortModels) return false;
  return NO_EFFORT_FLAG_MODEL.test(String(model || ""));
}

// 화면에서는 노력 단계를 접어 모델 한 줄로 보여 주므로, 실제 호출 때 CLI가 아는
// 변형 id로 되돌립니다. (gemini-3.7-flash + high → gemini-3.7-flash-high)
// 접히지 않은 모델은 그대로 통과합니다.
function agyModelForEffort(provider, model, effort) {
  if (!model) return model;
  const option = (provider?.modelOptions || []).find((entry) => entry?.id === model);
  const variants = option?.effortModels;
  if (!variants) return model;
  // 접힌 모델은 반드시 변형 id로 되돌려야 합니다. 접힌 id(gemini-3.1-pro)는 CLI가 모릅니다.
  // 요청한 단계가 그 모델에 없으면(3.1 Pro에는 medium이 없음) 실제 있는 단계로 떨어집니다.
  return variants[effort]
    || variants.medium
    || variants[(option.efforts || [])[0]]
    || Object.values(variants)[0]
    || model;
}

function agyEffortForModel(provider, model, effort) {
  if (!model || !effort) return effort;
  // Claude·GPT-OSS에는 --effort를 붙이지 않습니다. Claude Thinking·GPT-OSS는 고정
  // 변형이라 오래된 capability cache가 잘못된 effort 목록을 갖고 있어도 받지 않고,
  // Claude 5.5는 agyModelForEffort가 고른 변형 id(claude-opus-5-5-high)가 이미 단계를
  // 정합니다. 변형 id와 다른 --effort를 함께 넘기면 CLI가 오류로 끝납니다
  // (agy 1.2.16 확인: --model claude-opus-5-5-low --effort high).
  if (NO_EFFORT_FLAG_MODEL.test(model)) return null;
  const option = (provider?.modelOptions || []).find((entry) => entry?.id === model);
  if (option && Array.isArray(option.efforts)) {
    return option.efforts.includes(effort) ? effort : null;
  }
  return effort;
}

// 읽기 방(workspace-read)에서 이번 실행에만 쓰는 agy 설정(--settings, 저장하지 않음). 사용자의 ~/.gemini 설정이나
// 작업 폴더의 .agents는 건드리지 않는다.
// - agentMode "": 묻는 기본 모드로 고정한다. 정하지 않으면 1.5.7부터 agy -p는 auto 모드로 돈다(작업 폴더 쓰기 자동 승인,
//   명령 자동 실행). --mode에는 기본 모드 값이 없어 설정으로만 고정할 수 있다.
// - toolPermission·allowNonWorkspaceAccess: 사용자 설정에 더 느슨한 값이 있어도 이 실행에서는 기본값으로 둔다.
// - deny write_file(*): 파일 쓰기와 고치기(edit_file도 write_file 권한으로 검사된다)를 막는다. 거부 규칙은 모든 모드에 걸린다.
// - deny command(*): 명령도 거부 규칙으로 막는다. 묻기(ask)로 두면 헤드리스가 물을 수 없어 거절된 뒤 턴이 답 없이 끝났다.
//   거부 규칙에 걸리면 모델이 오류를 받고 이어서 답한다(아래 기록).
const AGY_READ_ONLY_SETTINGS = JSON.stringify({
  agentMode: "",
  toolPermission: "request-review",
  allowNonWorkspaceAccess: false,
  permissions: { deny: ["write_file(*)", "command(*)"] },
});

// 대화 전용 방(chat)의 설정: 읽기 방 설정에 read_file(*) 거부를 더한다. 대화 방은 작업 폴더를 주지 않고 작은 텍스트 첨부는
// 프롬프트에 넣으므로 파일 도구가 필요 없다. allowNonWorkspaceAccess false만으로는 cwd 밖 읽기가 막히지 않았다(아래 기록).
const AGY_CHAT_SETTINGS = JSON.stringify({
  agentMode: "",
  toolPermission: "request-review",
  allowNonWorkspaceAccess: false,
  permissions: { deny: ["read_file(*)", "write_file(*)", "command(*)"] },
});

// agy 인자 매핑. 위험 플래그(--dangerously-skip-permissions)는 autoApprove가 명시된 workspace-write에서만 허용합니다.
// - chat: 대화 전용 설정(--settings) + 샌드박스 + 슬래시 명령 차단
// - workspace-read: 읽기 전용 설정(--settings) + 샌드박스 + 슬래시 명령 차단 + add-dir
// - workspace-write: accept-edits 모드 + 샌드박스 + 슬래시 명령 차단 + add-dir
// 프롬프트는 실행기가 --print 뒤에 인자 배열로 붙이고 셸을 거치지 않는다(chat-agent-runner.js가 argv 전달 + 셸 래퍼를
// 거절한다). 그래서 설정 JSON도 인자 하나로 그대로 넘긴다.
//
// agy 1.5.21에서 실제로 돌려 본 결과(2026-12-02, 한 턴씩, 빈 임시 폴더):
// - 예전 인자(--disable-slash-commands + --mode plan)는 stderr에 "--mode plan has no effect while slash command expansion
//   is disabled."를 찍고, workspace-read에서 write_file이 승인 요청 없이 작업 폴더에 파일을 썼다. 슬래시 명령 차단을 빼고
//   plan 모드를 살려도 write_file은 승인 요청 없이 썼다. 문서도 --mode plan은 "/plan 지시문을 앞에 붙일" 뿐이고 "작업
//   폴더 안의 읽기·쓰기는 자동으로 허용된다"고 적는다.
// - 위 읽기 전용 설정으로는: write_file(새 파일)과 edit_file(a.txt 고치기)이 "Matches user-configured deny rule."로 막혔고
//   파일은 그대로였다. read_file은 됐다.
// - 명령을 묻기 규칙(ask command(*))으로 두었을 때: run_command("Set-Content cmd.txt hello")는 "user denied permission to run
//   command"로 막혔고 stderr에 "jetski: no output produced — a tool required the \"command\" permission that headless mode
//   cannot prompt for, so it was auto-denied. …"가 찍혔다. "폴더의 파일을 확인하고 a.txt를 요약하라"는 요청에서도 모델이
//   run_command(Get-ChildItem)를 먼저 골라 거절됐고, 이어서 read_file까지 했지만 최종 답 없이 끝났다. 읽기 방의 검수 요청이
//   답 없이 끝나므로 묻기 규칙은 쓰지 않는다.
// - 명령을 거부 규칙(deny command(*))으로 옮기니 같은 요청에서 명령만 "Matches user-configured deny rule."로 막히고, 모델이
//   a.txt를 읽어 최종 답을 냈다. 파일은 그대로였다. agy에는 폴더 목록 전용 도구가 없어(모델의 답) 읽기 방의 Gemini는 경로를
//   아는 파일만 읽는다. 대화 방의 명령 거부는 같은 규칙이라 따로 돌려 보지 않았다.
// - 읽기 방 설정을 chat(작업 폴더 없음, cwd는 Agora의 빈 폴더)에 주면 cwd 밖 절대 경로의 파일이 읽혔다(allowNonWorkspaceAccess
//   false로도 막히지 않았다). 쓰기는 거부 규칙으로 막혔다. 그래서 chat에는 read_file(*) 거부를 더했다. 그 설정으로 read_file은
//   "permission check failed for read_file … Matches user-configured deny rule."로 막혔고 모델은 정상 답(final)을 냈다.
//   폴더 목록을 보라는 요청에는 모델이 run_command(Get-ChildItem)를 골라 (그때의) 묻기 규칙으로 거절됐다. 목록·검색 전용
//   도구가 read_file 규칙에 걸리는지는 확인하지 못했다.
// - 읽기 방 설정으로도 작업 폴더 밖 절대 경로의 파일은 읽힌다(위 chat 시험과 같은 설정). 읽기 방은 쓰기와 명령만 막는다.
// - accept-edits(workspace-write)는 승인 요청 없이 작업 폴더에 썼다(이름 그대로의 동작).
// --settings를 모르는 예전 agy는 이 인자로 실행이 실패한다(실행기가 CLI의 오류 줄을 그대로 보인다). 확인하지 못했다.
function agyArgv({ permissionMode, workspace, model, effort, attachmentsDir, hasPathDeliveries, autoApprove, extraDirs = [] }) {
  // agy 1.1.10의 --print는 다음 argv를 필수 프롬프트로 소비합니다. 실제
  // 프롬프트는 runner가 모든 옵션 뒤에 붙입니다.
  const argv = ["--sandbox", "--disable-slash-commands", "--output-format", "stream-json", "--print-timeout", "10h"];
  if (model) argv.push("--model", model);
  if (effort) argv.push("--effort", effort);

  if (permissionMode === "chat") {
    argv.push("--settings", AGY_CHAT_SETTINGS);
    return argv;
  }
  if (permissionMode === "workspace-read") {
    argv.push("--add-dir", workspace);
    if (hasPathDeliveries && attachmentsDir) argv.push("--add-dir", attachmentsDir);
    argv.push("--settings", AGY_READ_ONLY_SETTINGS);
    return argv;
  }
  argv.push("--mode", "accept-edits", "--add-dir", workspace);
  if (autoApprove) argv.push("--dangerously-skip-permissions");
  if (hasPathDeliveries && attachmentsDir) argv.push("--add-dir", attachmentsDir);
  for (const dir of extraDirs) argv.push("--add-dir", dir);
  return argv;
}

// 첨부 하나를 어떻게 넘길지. 이미지 전달 플래그가 없어 이미지는 넘기지 못한다. 파일은 --add-dir가 있는
// 읽기·쓰기 방에서만 경로로 넘기고, 대화 전용은 작은 텍스트만 프롬프트에 인라인한다.
function agyAttachmentMethod({ kind, inline, permissionMode }) {
  if (kind === "image") return "unsupported";
  if (permissionMode === "chat") return inline ? "inline" : "unsupported";
  return "path";
}

// 화면의 (모델, 노력)을 CLI가 아는 변형 id와 --effort 값으로 바꾼다.
function agyModelAndEffort(provider, model, effort) {
  return {
    model: agyModelForEffort(provider, model, effort),
    effort: agyEffortForModel(provider, model, effort),
  };
}

// 명령 조립(chat/chat-argv.js)이 쓰는 설명. AGY에는 실행 단위 MCP 설정 수단이 없어 질문 도구 인자가 없고,
// --print가 프롬프트를 argv로 받는다(runner가 모든 옵션 뒤에 붙인다).
const invocation = Object.freeze({
  argv: agyArgv,
  attachmentMethod: agyAttachmentMethod,
  modelAndEffort: agyModelAndEffort,
  promptTransport: "argv",
});

// --- 출력 해석 ---

// AGY 도구 오류가 "사용자 승인이 필요하다"는 뜻인지 판별한다.
//
// 예전에는 문구에 permission/approval/권한/승인 중 하나만 있으면 승인 요청으로
// 봤다. 그런데 Antigravity는 내부 오류에도 그 단어를 쓴다 — 실제로 관측된 것:
//   "declaring permissions: cortex tool write_to_file: convert tool call for
//    permissions: model output error: invalid tool call error (invalid_args)
//    ... is not a valid artifact path"
// 이건 잘못된 인자로 도구 호출이 거절된 것이지 사용자에게 물어볼 일이 아니다.
// 그런 오류를 승인 요청으로 읽으면 그 턴은 승인 대기로 끊기고, 뒤이어 도착한
// 정상 응답까지 버려진다.
//
// 그래서 (권한 낱말) + (거부·요청 낱말)을 함께 요구하고, 도구 호출 자체가
// 잘못됐다는 내부 오류 표식이 있으면 승인으로 보지 않는다.
const AGY_INTERNAL_TOOL_ERROR = /invalid tool call|invalid_args|invalid artifact|not a valid|model output error|parameter is incorrect/i;

// AGY의 실제 거부 문구는 사용자의 명령을 그대로 되풀이한다:
//   "User denied permission to run command:\n<명령어>"
// 그래서 명령어 안에 우연히 내부 오류 표식(not a valid, invalid_args 등)이 들어
// 있으면 **진짜 권한 거부가 내부 오류로 오분류돼** 승인 카드가 뜨지 않는다.
// 판정 전에 되풀이된 명령을 지우고, 남은 설명 문구만 본다.
// CLI가 낸 오류 문구가 "도구를 잘못 호출했다"는 내부 오류인가.
// 승인 요청과 구분하기 위한 배제 조건이며, 러너의 stderr 휴리스틱
// (chat-agent-runner.js)도 같은 기준을 쓴다.
function isInternalToolError(text) {
  return AGY_INTERNAL_TOOL_ERROR.test(String(text || ""));
}

// 승인 요청이 무엇을 청하는지. 경로를 청하면 그 폴더만 열어 다시 시도할 수 있다(승인 범위 A안).
// 2026-10-15 agy 1.3.4 관측(AIG 아틀리에): 작업 폴더 밖 쓰기는 write_to_file이 parameters.TargetFile로,
// 명령 실행은 run_command가 parameters.CommandLine으로 승인을 청한다.
const APPROVAL_PATH_PARAMETERS = Object.freeze([
  ["TargetFile", false], ["AbsolutePath", false], ["DirectoryPath", true], ["SearchPath", true],
]);
function isAbsoluteAnyOs(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("/") || value.startsWith("\\\\");
}
function approvalTarget(parameters) {
  if (!parameters || typeof parameters !== "object") return null;
  if (typeof parameters.CommandLine === "string" && parameters.CommandLine.trim()) {
    return { type: "command", command: parameters.CommandLine };
  }
  for (const [key, isDirectory] of APPROVAL_PATH_PARAMETERS) {
    const value = parameters[key];
    if (typeof value === "string" && isAbsoluteAnyOs(value)) return { type: "path", path: value, isDirectory };
  }
  return null;
}

// 설정의 거부 규칙(읽기·대화 방의 deny write_file(*)·read_file(*))에 걸린 도구 오류. 승인해도 풀리지 않으므로 승인 요청이 아니라 보통의 도구 실패다.
// agy 1.5.21 문구: "permission check failed for write_file \"<경로>\": Permission denied for write_file(<경로>). Matches
// user-configured deny rule."
function isAgyDenyRuleError(text) {
  return /matches user-configured deny rule/i.test(String(text || ""));
}

function isAgyApprovalError(message, commandLine = "") {
  const raw = String(message || "");
  if (!raw) return false;
  const echoed = String(commandLine || "").trim();
  const text = echoed ? raw.split(echoed).join(" ") : raw;
  if (isInternalToolError(text)) return false;
  if (isAgyDenyRuleError(text)) return false;
  return /permission|approval|권한|승인/i.test(text)
    && /denied|denies|require|request|ask|prompt|not allowed|거부|필요|요청/i.test(text);
}

function parseAgyLine(line) {
  const event = parseJsonLine(line);
  if (!event || typeof event !== "object") return null;
  if (event.event === "step_update") {
    const step = event.step_update || {};
    const tool = step.tool_name || step.tool_info?.name;
    const error = step.tool_info?.error?.message || step.error?.message || "";
    // Observed in AGY 1.1.14 stream-json: agent_response streams text via
    // text_delta.
    // final is authoritative from result.response; delta is for live display.
    if (step.step_type === "agent_response" && typeof step.text_delta === "string" && step.text_delta) {
      return { kind: "delta", text: String(step.text_delta) };
    }
    // Observed in AGY 1.1.14 stream-json: tool start is ACTIVE and completion
    // is DONE. The real command lives in tool_info.parameters.CommandLine and
    // tool steps carry step_index instead of an id.
    const toolUseId = step.id || step.step_id || (step.step_index != null ? String(step.step_index) : null);
    const command = step.command || step.tool_info?.parameters?.CommandLine || tool;
    if (step.state === "ERROR" && isAgyApprovalError(error, step.tool_info?.parameters?.CommandLine)) {
      const target = approvalTarget(step.tool_info?.parameters);
      return {
        kind: "approval-required",
        summary: tool ? `도구 권한: ${tool}` : "도구 실행 권한",
        detail: String(error),
        ...(target ? { target } : {}),
      };
    }
    if (tool && /^(START|STARTED|RUNNING|PENDING|ACTIVE)$/i.test(String(step.state || ""))) {
      if (isCommandTool(tool)) return commandStarted(command, toolUseId);
      return toolStarted({
        tool,
        input: step.input ?? step.arguments ?? step.tool_info?.input ?? step.tool_info?.parameters ?? command,
        toolUseId,
      });
    }
    if (tool && /^(DONE|COMPLETED|SUCCESS|ERROR|FAILED)$/i.test(String(step.state || ""))) {
      if (isCommandTool(tool)) {
        // DONE/COMPLETED는 command-finished 발생 근거일 뿐 exit code 근거가
        // 아니다. 명시적 exit_code가 없으면 합성 0을 만들지 않고 null(PARTIAL)로
        // 둔다. 실행 Evidence는 관측값만 신뢰한다.
        return commandFinished({
          command,
          toolUseId,
          exitCode: step.exit_code ?? step.exitCode ?? null,
          stdout: step.stdout ?? step.output ?? step.tool_info?.output,
          stderr: step.stderr ?? error,
        });
      }
      return toolFinished({
        tool,
        toolUseId,
        output: step.stdout ?? step.output ?? step.tool_info?.output,
        error: step.stderr ?? error,
        exitCode: step.exit_code ?? step.exitCode,
      });
    }
    if (tool) return { kind: "status", label: `도구: ${truncateLabel(tool)}` };
  }
  if (event.event === "result") {
    const result = event.result || {};
    // status가 SUCCESS가 아니면 response가 있어도 final로 승격하지 않는다.
    // provider failure가 성공처럼 보이는 것을 막는다(fail-closed 방향).
    if (result.status && result.status !== "SUCCESS") {
      // 실패 상태로 끝나도 CLI가 이미 쓴 응답 본문(response)은 버리지 않고 싣는다 — 러너가 스트리밍된
      // 조각이 없을 때 partialText로 보존해 오케스트레이션의 결과 블록까지 전달한다.
      const response = typeof result.response === "string" ? result.response.trim() : "";
      return {
        kind: "error",
        message: truncateLabel(result.error || result.response || `AGY ${result.status}`, 200),
        ...(response ? { partialText: response } : {}),
      };
    }
    // result는 print 모드의 마지막 이벤트다. terminal 표시를 보고 러너가 CLI가 스스로 끝나지
    // 않을 때(종료 단계에서 멈춤) 받은 답으로 턴을 마친다.
    if (result.response) return { kind: "final", text: String(result.response), terminal: true };
  }
  return null;
}

// provider-native id 추출기(harness metadata 전용). 실환경에서 확인된 위치만 읽고,
// JSON 전체를 임의 recursive search하지 않는다.
function extractAgyConversationId(raw) {
  // 실환경 AGY 1.1.13 stream-json에서 conversation_id가 관찰된 세 위치만 읽는다.
  if (raw.event === "init") {
    return typeof raw.conversation_id === "string" ? raw.conversation_id : null;
  }
  if (raw.event === "step_update" && raw.step_update) {
    return typeof raw.step_update.conversation_id === "string" ? raw.step_update.conversation_id : null;
  }
  if (raw.event === "result" && raw.result) {
    return typeof raw.result.conversation_id === "string" ? raw.result.conversation_id : null;
  }
  return null;
}

// 출력 해석기 조립(chat/chat-events.js)이 쓰는 설명. AGY 해석은 줄마다 독립이라 같은 함수를 쓴다.
const outputParser = Object.freeze({
  create: () => parseAgyLine,
  extractNativeId: extractAgyConversationId,
  nativeIdOption: "onConversationId",
});

module.exports = {
  definition,
  cliCandidates,
  guiEvidencePaths,
  detection,
  parseModelListing,
  probeAgyModelCatalog,
  AGY_MODEL_OPTIONS_VERSION,
  collapseEffortVariants,
  isFixedAgyModel,
  agyModelForEffort,
  agyEffortForModel,
  agyArgv,
  invocation,
  isInternalToolError,
  isAgyDenyRuleError,
  AGY_READ_ONLY_SETTINGS,
  AGY_CHAT_SETTINGS,
  parseAgyLine,
  extractAgyConversationId,
  outputParser,
};
