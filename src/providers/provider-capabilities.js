const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile, spawn } = require("node:child_process");
const { selectCommandPath, commandNeedsShell, findWindowsPathMatches } = require("../command-resolution");
const effortRules = require("../shared/effort-rules");

// 채팅과 계정 전환이 함께 쓰는 단일 프로바이더 탐지 모듈입니다.
// - 후보 경로 → where/which 순서로 실행 파일을 찾고,
// - --version 프로브로 실제 실행 가능 여부를 확인하며,
// - renderer에는 경로/셸 정보가 없는 안전한 뷰만 내보냅니다.

const PROBE_TIMEOUT_MS = 5000;
const MODEL_PROBE_TIMEOUT_MS = 15000;
// 모델 카탈로그는 CLI 버전이 같아도 서버 쪽에서 바뀔 수 있습니다(Codex model/list는
// 계정에 열린 모델을 보고합니다). 이 시간이 지나면 캐시로 먼저 응답하고 뒤에서 다시
// 조회해 갱신합니다.
const MODEL_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
// 조회에 실패한 카탈로그를 매 화면 갱신마다 다시 프로브하지 않도록 두는 최소 간격.
// 실패는 대개 CLI가 응답하지 않는 상황이라, 실패 직후 연달아 재시도해 봐야
// 같은 시간만 더 기다리게 된다.
const CATALOG_RETRY_BACKOFF_MS = 5 * 60 * 1000;
// 저장된 카탈로그의 형식 버전. 파서가 바뀌면(예: `claude --help`의 전체 이름 예시를
// 더 이상 모델로 읽지 않게 된 변경) 예전 형식으로 저장된 목록은 그대로 쓰면 안 된다.
// 버전이 다르면 캐시가 없는 것으로 보고 지금 다시 조회한다.
const CATALOG_SCHEMA_VERSION = 3;

// Finder·Dock으로 띄운 macOS 앱의 PATH는 /usr/bin:/bin:/usr/sbin:/sbin뿐이라, npm 전역 설치물의
// `#!/usr/bin/env node`가 node를 찾지 못한다. CLI를 실행해 보는 자식 프로세스에는 흔한 설치 위치를 덧붙여 준다.
function withCommonCliPaths(env, { platform = process.platform, home = os.homedir() } = {}) {
  if (platform !== "darwin" && platform !== "linux") return env;
  const extra = [
    path.posix.join(home, ".local", "bin"),
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
  ];
  const have = String(env?.PATH || "").split(":").filter(Boolean);
  return { ...env, PATH: [...have, ...extra.filter((entry) => !have.includes(entry))].join(":") };
}

function probeCodexModelCatalog(commandPath, needsShell, timeoutMs = 8000, deps = {}) {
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
    const timer = setTimeout(() => finish(null), timeoutMs);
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
      finish(null);
      return;
    }
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1 && message.result) {
          // C3 App Server client와 동일한 handshake: initialize 응답 후 initialized
          // notification을 먼저 보낸 뒤 model/list를 요청한다(BLOCKER 3).
          child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
          child.stdin.write(`${JSON.stringify({ id: 2, method: "model/list", params: { includeHidden: false, limit: 100 } })}\n`);
        }
        if (message.id === 2 && Array.isArray(message.result?.data)) {
          const modelOptions = message.result.data
            .filter((item) => !item.hidden && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/.test(item.model))
            .map((item) => ({
              id: item.model,
              label: item.displayName || item.model,
              isDefault: Boolean(item.isDefault),
              efforts: (item.supportedReasoningEfforts || [])
                .map((entry) => entry.reasoningEffort)
                .filter((effort) => /^[A-Za-z0-9._-]+$/.test(effort)),
            }));
          finish(modelOptions.length > 0 ? modelOptions : null);
        }
      }
    });
    child.stdin.on("error", () => finish(null));
    child.stdin.write(`${JSON.stringify({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "agora", version: "1.0.1" }, capabilities: { experimentalApi: true } },
    })}\n`);
  });
}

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

// 예전 세션이 저장해 둔 변형 id(gemini-3.7-flash-high)를 지금 목록의
// (모델, 노력) 쌍으로 옮깁니다. 이미 목록에 있는 id면 옮길 것이 없어 null입니다.
function resolveEffortVariant(modelOptions, model) {
  if (!model) return null;
  const options = modelOptions || [];
  if (options.some((option) => option.id === model)) return null;
  for (const option of options) {
    const found = Object.entries(option.effortModels || {})
      .find(([, variantId]) => variantId === model);
    if (found) return { model: option.id, effort: found[0] };
  }
  return null;
}

// models의 항목은 id 문자열이거나, CLI가 표시명까지 알려 준 { id, label }입니다.
function modelOptionsFor(def, models) {
  const mapped = (models || []).map((entry) => {
    const id = typeof entry === "string" ? entry : entry?.id;
    const reportedLabel = typeof entry === "string" ? "" : String(entry?.label || "").trim();
    // 앱이 아는 모델은 정해 둔 라벨(한글 표기)을 그대로 씁니다.
    const known = (def.modelOptions || []).find((option) => option.id === id);
    if (known) return { ...known, efforts: [...(known.efforts || [])] };
    // 앱이 모르는 새 모델은 CLI가 알려 준 표시명을 라벨로 씁니다(없으면 id).
    // `agy models`가 새 모델을 먼저 알려도 지원 여부를 추측해 잘못된 --effort를
    // 붙이지 않습니다. 노력 단계는 아래 접기가 보고된 변형 id에서만 읽습니다.
    return { id, label: reportedLabel || id, efforts: def.id === "agy" ? [] : [...def.efforts] };
  });
  return def.id === "agy" ? collapseEffortVariants(mapped) : mapped;
}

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

// 모델/노력 옵션은 설치된 CLI --help에서 검증된 플래그에만 연결됩니다.
// (claude 2.1.x: --model fable|opus|sonnet, --effort low..max /
//  codex 0.146: -m/--model, -c model_reasoning_effort=...)
const PROVIDER_DEFS = Object.freeze([
  Object.freeze({
    id: "claude",
    name: "Claude",
    color: "#d97757",
    aliases: Object.freeze(["claude"]),
    command: "claude",
    installHint: "Claude Code CLI가 필요합니다. https://claude.com/claude-code 참고",
    installUrl: "https://claude.com/claude-code",
    authProbeArgs: Object.freeze(["auth", "status"]),
    loginCommand: "claude auth login",
    // 별칭 목록은 발견 시 `claude --help`로 갱신되며, 아래는 그 폴백입니다.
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
  }),
  Object.freeze({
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
  }),
  Object.freeze({
    id: "agy",
    name: "Gemini",
    color: "#4285f4",
    aliases: Object.freeze(["gemini", "agy", "antigravity"]),
    command: "agy",
    installHint: "agy CLI가 설치되어 있지 않습니다. https://antigravity.google/docs/cli/install 참고",
    installUrl: "https://antigravity.google/docs/cli/install",
    guiOnlyHint:
      "Antigravity IDE는 설치되어 있지만 agy CLI가 없습니다. https://antigravity.google/docs/cli/install 참고",
    // agy 1.2.16 --help에서 검증된 플래그: -p/--print, --model, --effort
    // low·medium·high·xhigh·max(모델마다 지원 단계가 달라 아래 modelOptions가 고른다),
    // --mode accept-edits|plan, --sandbox, --disable-slash-commands, --add-dir.
    // 모델 목록은 발견 시 `agy models`로 갱신되며, 아래는 그 폴백입니다.
    models: Object.freeze(AGY_MODEL_OPTIONS.map((option) => option.id)),
    modelOptions: AGY_MODEL_OPTIONS,
    efforts: Object.freeze(["default", "low", "medium", "high"]),
    allowCustomModel: false,
    modelsProbeArgs: Object.freeze(["models"]),
    supportsImages: "unsupported",
    permissions: Object.freeze({
      chat: Object.freeze({ supported: true, enforcement: "sandbox" }),
      "workspace-read": Object.freeze({ supported: true, enforcement: "sandbox" }),
      "workspace-write": Object.freeze({ supported: true, enforcement: "sandbox" }),
    }),
  }),
]);

function cliCandidates(providerId, platform, env, home) {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (providerId === "claude") {
    if (platform === "win32") return [pathApi.join(home, ".local", "bin", "claude.exe")];
    return [
      pathApi.join(home, ".local", "bin", "claude"),
      "/opt/homebrew/bin/claude",
      "/usr/local/bin/claude",
    ];
  }
  if (providerId === "codex") {
    if (platform === "win32") return [];
    return [
      pathApi.join(home, ".local", "bin", "codex"),
      "/opt/homebrew/bin/codex",
      "/usr/local/bin/codex",
    ];
  }
  if (providerId === "agy") {
    if (platform === "win32") {
      return [
        pathApi.join(env.LOCALAPPDATA || "", "agy", "bin", "agy.exe"),
        pathApi.join(env.LOCALAPPDATA || "", "Antigravity", "agy.exe"),
      ].filter((candidate) => candidate && !candidate.startsWith(path.sep));
    }
    return [
      pathApi.join(home, ".local", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
    ];
  }
  return [];
}

// GUI 설치 흔적은 "설치됨" 안내에만 쓰고, 절대 CLI처럼 실행하지 않습니다.
function guiEvidencePaths(providerId, platform, env) {
  if (providerId !== "agy") return [];
  if (platform === "darwin") return ["/Applications/Antigravity.app"];
  if (platform === "linux") return ["/opt/Antigravity/antigravity", "/usr/share/antigravity"];
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  return [
    pathApi.join(env.LOCALAPPDATA || "", "Programs", "antigravity", "Antigravity.exe"),
    pathApi.join(env.ProgramFiles || "", "Antigravity", "Antigravity.exe"),
  ].filter((candidate) => candidate && !candidate.startsWith(path.sep));
}

function defaultRunCommand(file, args, { timeoutMs = PROBE_TIMEOUT_MS, shell = false, env } = {}) {
  return new Promise((resolve) => {
    try {
      execFile(
        // 셸(cmd.exe)로 실행하는 .cmd 경로에 공백이 있으면 첫 공백에서 잘리므로 따옴표로 감쌉니다.
        shell ? `"${file}"` : file,
        args,
        { timeout: timeoutMs, windowsHide: true, shell, encoding: "utf8", env },
        (error, stdout, stderr) => {
          resolve({
            ok: !error,
            stdout: String(stdout || ""),
            stderr: String(stderr || ""),
          });
        }
      );
    } catch (error) {
      // Windows 보안 도구가 프로세스 생성을 동기적으로 거부하더라도
      // 한 프로바이더의 실패가 전체 doctor/설정 창을 깨뜨리지 않게 합니다.
      resolve({ ok: false, stdout: "", stderr: String(error?.message || error) });
    }
  });
}

async function whichCommand(command, { platform, runCommand, env = process.env, existsSync }) {
  if (platform === "win32") {
    // where.exe는 OEM 코드페이지로 출력해 한글 경로가 깨지므로 PATH를 직접 훑는 쪽을 먼저 씁니다.
    const found = selectCommandPath(findWindowsPathMatches(command, env, existsSync).join("\n"), platform);
    if (found) return found;
  }
  const finder = platform === "win32" ? "where.exe" : "which";
  const result = await runCommand(finder, [command], { timeoutMs: PROBE_TIMEOUT_MS });
  if (!result.ok) return null;
  return selectCommandPath(result.stdout, platform) || null;
}

function createCapabilityService(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const home = options.home || os.homedir();
  const fsApi = options.fs || fs;
  // 탐지용 자식 프로세스(--version·모델 조회)가 받는 환경. 호출자가 runCommand를 주입해도 같은 env를 받는다.
  const probeEnv = withCommonCliPaths(env, { platform, home });
  const baseRunCommand = options.runCommand || defaultRunCommand;
  const runCommand = (file, args, runOptions = {}) => baseRunCommand(file, args, { ...runOptions, env: probeEnv });
  const codexModelProbe = options.codexModelProbe ||
    (options.runCommand ? null : probeCodexModelCatalog);
  const agyModelProbe = options.agyModelProbe ||
    (options.runCommand ? null : probeAgyModelCatalog);
  // cache: { get(): object|null, set(object): void } — 저장 위치는 호출자가 결정합니다.
  const cache = options.cache || { get: () => null, set: () => {} };
  const now = typeof options.now === "function" ? options.now : () => Date.now();

  let records = null;
  let discovering = null;
  let refreshing = null;

  function statSafe(file) {
    try {
      const stat = fsApi.statSync(file);
      return { mtimeMs: stat.mtimeMs, size: stat.size };
    } catch {
      return null;
    }
  }

  function existsSafe(file) {
    try {
      return fsApi.existsSync(file);
    } catch {
      return false;
    }
  }

  async function resolveCommandPath(def) {
    for (const candidate of cliCandidates(def.id, platform, env, home)) {
      if (candidate && existsSafe(candidate)) return candidate;
    }
    return whichCommand(def.command, { platform, runCommand, env, existsSync: existsSafe });
  }

  async function probeVersion(commandPath, needsShell) {
    const result = await runCommand(commandPath, ["--version"], {
      timeoutMs: PROBE_TIMEOUT_MS,
      shell: needsShell,
    });
    if (!result.ok) return null;
    const line = String(result.stdout || "").split(/\r?\n/).find((entry) => entry.trim());
    return line ? line.trim().slice(0, 120) : "unknown";
  }

  async function probeAuth(def, commandPath, needsShell) {
    if (!def.authProbeArgs) {
      return {
        authStatus: "unknown",
        authReason: "이 CLI는 비대화형 로그인 상태 확인을 지원하지 않습니다.",
      };
    }
    const result = await runCommand(commandPath, [...def.authProbeArgs], {
      timeoutMs: PROBE_TIMEOUT_MS,
      shell: needsShell,
    });
    if (!result.ok) {
      return {
        authStatus: "unauthenticated",
        authReason: `${def.name} 로그인이 필요합니다.`,
      };
    }
    let authApiProvider = null;
    if (def.id === "claude") {
      try {
        const parsed = JSON.parse(String(result.stdout || ""));
        if (parsed.loggedIn === false) {
          return {
            authStatus: "unauthenticated",
            authReason: `${def.name} 로그인이 필요합니다.`,
          };
        }
        const provider = typeof parsed.apiProvider === "string" ? parsed.apiProvider.trim() : "";
        if (/^[A-Za-z0-9._-]{1,40}$/.test(provider)) authApiProvider = provider;
      } catch {
        // JSON이 아니면(예전 CLI) 로그인 여부는 종료 코드로만 보고 API 공급자는 비운다.
      }
    }
    return {
      authStatus: "authenticated",
      authReason: "",
      ...(authApiProvider ? { authApiProvider } : {}),
    };
  }

  // 모델 목록을 CLI 스스로 보고할 수 있는 경우(`agy models`) 프로브로 갱신합니다.
  async function probeModels(def, commandPath, needsShell) {
    if (def.modelsFromHelp) {
      const result = await runCommand(commandPath, ["--help"], {
        timeoutMs: MODEL_PROBE_TIMEOUT_MS,
        shell: needsShell,
      });
      if (!result.ok) return null;
      return parseClaudeHelpModels(result.stdout);
    }
    if (!def.modelsProbeArgs) return null;
    const result = await runCommand(commandPath, [...def.modelsProbeArgs], {
      timeoutMs: MODEL_PROBE_TIMEOUT_MS,
      shell: needsShell,
    });
    if (!result.ok) return null;
    const models = parseModelListing(result.stdout);
    return models.length > 0 ? ["default", ...models] : null;
  }

  async function discoverOne(def, persistedCache, { force = false } = {}) {
    const record = {
      id: def.id,
      name: def.name,
      color: def.color,
      aliases: [...def.aliases],
      status: "absent",
      reason: def.installHint,
      commandPath: null,
      needsShell: false,
      version: null,
      // AGY는 노력 변형을 접어 보여주므로 models 목록도 접힌 id와 맞춥니다.
      models: def.id === "agy"
        ? modelOptionsFor(def, def.models).map((option) => option.id)
        : [...def.models],
      modelOptions: modelOptionsFor(def, def.models),
      efforts: [...def.efforts],
      allowCustomModel: def.allowCustomModel,
      supportsImages: def.supportsImages,
      permissions: def.permissions,
      guiInstalled: false,
      authStatus: "unavailable",
      authReason: "CLI를 먼저 설치해야 합니다.",
      installUrl: def.installUrl,
      loginCommand: def.loginCommand || null,
    };

    record.guiInstalled = guiEvidencePaths(def.id, platform, env).some((entry) => existsSafe(entry));

    const commandPath = await resolveCommandPath(def);
    if (!commandPath) {
      if (record.guiInstalled && def.guiOnlyHint) {
        record.status = "gui-only";
        record.reason = def.guiOnlyHint;
      }
      return record;
    }

    record.commandPath = commandPath;
    record.needsShell = commandNeedsShell(commandPath, platform);

    const stat = statSafe(commandPath);
    const cacheKey = `${def.id}:${commandPath}`;
    const cached = persistedCache?.[cacheKey];

    // 버전은 캐시하지 않고 매번 확인합니다. 예전에는 실행 파일의 크기·수정시각이
    // 같으면 버전 확인까지 건너뛰었는데, Windows의 npm .cmd 셸(codex.cmd)이나
    // 런처 실행 파일은 CLI가 업데이트돼도 그대로라 새 버전을 영영 알아채지
    // 못했고, 그 결과 모델 목록도 갱신되지 않았습니다. --version 한 번은 로그인
    // 확인과 비슷한 비용이라 시작마다 감당할 만합니다.
    const version = await probeVersion(commandPath, record.needsShell);
    if (!version) {
      record.status = "error";
      record.reason = `${def.name} CLI를 찾았지만 실행 확인(--version)에 실패했습니다.`;
      return record;
    }
    record.version = version;
    record.status = "cli";
    record.reason = "";
    Object.assign(record, await probeAuth(def, commandPath, record.needsShell));
    if (def.id === "claude") {
      const labelsFrom = (labelFor) => Object.fromEntries(
        Object.keys(CLAUDE_ALIAS_LABELS)
          .map((alias) => [alias, labelFor(alias)])
          .filter(([, label]) => Boolean(label))
      );
      record.claudeAliasLabels = labelsFrom((alias) => claudeAliasFallbackLabel(alias, {
        version: record.version,
        apiProvider: record.authApiProvider,
        env,
      }));
      // 환경변수로 고정한 별칭만 따로 남긴다. 표시명을 정할 때 이 값은 실행에서 확인한
      // 값보다 앞서야 하는데, claudeAliasLabels만으로는 추측값과 구분할 수 없다.
      record.claudeAliasOverrideLabels = labelsFrom((alias) => claudeAliasOverrideLabel(alias, env));
    }

    const cachedCatalog = catalogFromCache(def, cached);
    if (!force && cachedCatalog && catalogIsFresh(cached, stat, version)) {
      applyCatalog(record, cachedCatalog);
      return record;
    }
    if (!force && cachedCatalog) {
      // CLI 버전이 바뀌었거나 카탈로그가 오래됐습니다. 시작을 막지 않도록 지금은
      // 마지막 목록으로 응답하고, refreshStaleCatalogs()가 뒤에서 다시 조회해
      // 갱신합니다(호출자는 그 반환값을 보고 화면을 새로 그립니다).
      applyCatalog(record, cachedCatalog);
      record.modelCatalogStale = true;
      return record;
    }
    // 캐시가 없는 첫 실행이거나 강제 새로고침이면 지금 조회합니다. 강제 새로고침이
    // 실패해도 마지막 목록이 있으면 그것을 유지합니다.
    await refreshCatalog(def, record, { stat, cacheKey, fallbackCatalog: cachedCatalog });
    return record;
  }

  // 저장된 카탈로그가 쓸 만한 모양이면 돌려줍니다(모델 옵션이 비어 있으면 없는 것).
  function catalogFromCache(def, cached) {
    if (!cached || !Array.isArray(cached.modelOptions) || cached.modelOptions.length === 0) return null;
    // 형식이 다른(= 예전 파서가 쓴) 목록은 없는 것으로 본다. 예전 claude 파서는
    // 도움말의 전체 이름 예시(claude-fable-5)까지 모델로 담았는데, 그런 항목이
    // 남아 있으면 새 파서를 넣어도 사용자는 계속 옛 고정 버전을 고르게 된다.
    if (cached.catalogSchemaVersion !== CATALOG_SCHEMA_VERSION) return null;
    if (def.id === "agy" && cached.modelOptionsVersion !== AGY_MODEL_OPTIONS_VERSION) return null;
    const models = Array.isArray(cached.models) && cached.models.length > 0
      ? cached.models
      : cached.modelOptions.map((option) => option.id);
    return { models, modelOptions: cached.modelOptions };
  }

  // 같은 CLI(버전·실행 파일)에서 TTL 안에 조회한 카탈로그만 그대로 신뢰합니다.
  function catalogIsFresh(cached, stat, version) {
    if (!cached || !stat || cached.version !== version) return false;
    if (cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) return false;
    if (!Number.isFinite(cached.probedAt)) return false;
    return Math.abs(now() - cached.probedAt) < MODEL_CATALOG_TTL_MS;
  }

  function applyCatalog(record, catalog) {
    record.models = [...catalog.models];
    record.modelOptions = catalog.modelOptions.map((option) => ({ ...option }));
  }

  // CLI에 실제 모델 목록을 물어봅니다. 실패하면 null(호출자가 이전 목록을 유지).
  async function probeCatalog(def, commandPath, needsShell) {
    if (def.modelCatalogProbe === "codex-app-server") {
      if (!codexModelProbe) return null;
      const catalog = await codexModelProbe(commandPath, needsShell, undefined, { env: probeEnv });
      if (!catalog?.length) return null;
      const defaultCatalogModel = catalog.find((option) => option.isDefault);
      const modelOptions = [
        {
          id: "default",
          label: "기본값 (Codex 설정 따름)",
          efforts: defaultCatalogModel?.efforts?.length
            ? [...defaultCatalogModel.efforts]
            : [...def.efforts],
        },
        ...catalog,
      ];
      return { models: modelOptions.map((option) => option.id), modelOptions };
    }
    const probedModels = def.id === "agy" && agyModelProbe
      ? await agyModelProbe(commandPath, needsShell, undefined, { env: probeEnv })
      : await probeModels(def, commandPath, needsShell);
    if (!probedModels) return null;
    const modelOptions = modelOptionsFor(def, probedModels);
    return {
      // models에는 id만 둡니다. AGY는 노력 변형을 접어 보여주므로 접힌 id와 맞추고,
      // 프로브가 표시명을 함께 돌려준 항목({ id, label })도 여기서 id로 줄어듭니다.
      models: modelOptions.map((option) => option.id),
      modelOptions,
    };
  }

  // 카탈로그를 다시 조회해 record와 캐시 patch에 반영합니다. 조회에 실패하면
  // 이전 목록(fallbackCatalog)을 유지하고 캐시도 건드리지 않아, 일시적 실패가
  // "기본값만 있는 목록"으로 굳어 다음 시작 때까지 남는 일이 없게 합니다.
  async function refreshCatalog(def, record, { stat, cacheKey, fallbackCatalog }) {
    const probed = await probeCatalog(def, record.commandPath, record.needsShell);
    if (!probed) {
      if (fallbackCatalog) applyCatalog(record, fallbackCatalog);
      // 실패한 것도 "아직 못 받은 목록"이다. 표시해 두지 않으면 캐시가 없는
      // 첫 실행에서 조회가 한 번 실패했을 때 기본값만 있는 목록이 다음 정기
      // 재확인(1시간)까지 그대로 굳는다. 다만 곧바로 다시 찌르지는 않는다.
      record.modelCatalogStale = true;
      record.catalogRetryAt = now() + CATALOG_RETRY_BACKOFF_MS;
      return false;
    }
    applyCatalog(record, probed);
    delete record.modelCatalogStale;
    delete record.catalogRetryAt;
    if (stat) {
      record.cachePatch = {
        [cacheKey]: {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          version: record.version,
          models: probed.models,
          modelOptions: probed.modelOptions,
          probedAt: now(),
          catalogSchemaVersion: CATALOG_SCHEMA_VERSION,
          ...(def.id === "agy" ? { modelOptionsVersion: AGY_MODEL_OPTIONS_VERSION } : {}),
        },
      };
    }
    return true;
  }

  // 프로바이더 하나가 캐시에 남길 수 있는 실행 경로 수. 버전 관리자(asdf/volta 등)를
  // 쓰면 Node를 올릴 때마다 경로가 바뀌어 항목이 계속 쌓이는데, 그 전부가 설정 파일에
  // 들어 있어 관계없는 설정 변경마다 통째로 다시 쓰인다. 최근 것 몇 개면 충분하다.
  const MAX_CACHE_ENTRIES_PER_PROVIDER = 3;

  // provider별로 최근 조회한 것만 남긴다(캐시 키는 `${id}:${실행경로}`).
  function pruneCache(cached) {
    const byProvider = new Map();
    for (const [key, value] of Object.entries(cached)) {
      const id = key.split(":")[0];
      if (!byProvider.has(id)) byProvider.set(id, []);
      byProvider.get(id).push([key, value]);
    }
    const kept = {};
    for (const entries of byProvider.values()) {
      entries
        .sort((a, b) => (b[1]?.probedAt || 0) - (a[1]?.probedAt || 0))
        .slice(0, MAX_CACHE_ENTRIES_PER_PROVIDER)
        .forEach(([key, value]) => { kept[key] = value; });
    }
    return kept;
  }

  function persistPatches(results) {
    const patches = {};
    for (const record of results) {
      if (record.cachePatch) {
        Object.assign(patches, record.cachePatch);
        delete record.cachePatch;
      }
    }
    if (Object.keys(patches).length > 0) {
      try {
        cache.set(pruneCache({ ...(cache.get() || {}), ...patches }));
      } catch {
        // 캐시를 저장하지 못해도 이번 결과는 그대로 쓰고 다음 탐지 때 다시 저장한다.
      }
    }
  }

  // force: 캐시의 유효성을 무시하고 전부 지금 조회(사용자의 "CLI 다시 탐지"). 조회에
  //        실패한 항목은 캐시된 마지막 목록으로 돌아갑니다.
  // recheck: 이미 탐지한 뒤라도 버전·로그인을 다시 확인(주기적 재확인). 캐시는 그대로
  //          존중하므로 바뀐 것이 없으면 카탈로그 조회는 생기지 않습니다.
  async function discover({ force = false, recheck = false } = {}) {
    if (records && !force && !recheck) return records;
    if (discovering && !force) return discovering;
    if (refreshing) {
      // 배경 갱신(오래된 카탈로그 재조회)이 도는 중이면 그것이 저장한 최신 목록을
      // 읽은 뒤 탐지한다. 이전 캐시를 먼저 읽으면 재탐지 실패 시 방금 갱신된
      // 목록을 오래된 폴백으로 되돌릴 수 있다. runStaleRefresh는 자기 시작 시점의
      // 탐지만 기다리므로 여기서 기다려도 서로 맞물리지 않는다.
      try {
        await refreshing;
      } catch {
        // 배경 갱신이 실패해도 바로 아래에서 새로 탐지한다.
      }
      return discover({ force, recheck });
    }
    // 강제 새로고침이라도 이미 도는 탐지와 겹치게 두지 않는다. 겹치면 두 탐지가
    // 같은 CLI를 동시에 프로브하고(순차 탐지로 피하려던 상황이다) records는
    // 늦게 끝난 쪽이 이겨, 화면에 돌려준 목록과 실제로 실행에 쓰는 목록이
    // 달라진다. 앞선 탐지가 끝나기를 기다렸다가 이어서 돈다.
    const previous = discovering;
    const run = (async () => {
      if (previous) {
        try {
          await previous;
        } catch {
          // 앞선 탐지가 실패해도 이번 탐지는 따로 돈다.
        }
      }
      let persistedCache = null;
      try {
        persistedCache = cache.get() || null;
      } catch {
        // 캐시를 읽지 못하면 캐시 없이 탐지한다.
      }
      // Windows에서는 여러 CLI를 동시에 프로브하면 .cmd 실행이 간헐적으로
      // EPERM을 내는 환경이 있어 순차 탐지합니다. 시작 시 한 번뿐이라 체감
      // 지연보다 안정성이 중요합니다.
      const results = [];
      for (const def of PROVIDER_DEFS) {
        results.push(await discoverOne(def, persistedCache, { force }));
      }
      persistPatches(results);
      records = results;
      return records;
    })();
    discovering = run;
    try {
      return await run;
    } finally {
      // 내가 마지막 주자일 때만 비운다. 뒤이어 대기 중인 탐지가 있으면 그쪽이
      // discovering을 들고 있으므로 건드리지 않는다.
      if (discovering === run) discovering = null;
    }
  }

  function hasStaleCatalogs() {
    return (records || []).some((record) => record.modelCatalogStale);
  }

  // discover()가 캐시로 응답해 둔 오래된 카탈로그를 뒤에서 다시 조회합니다.
  // 목록이 실제로 바뀌었는지는 반환값(changed)으로 알립니다 — 호출자가 그때만
  // 화면을 새로 그립니다. 동시에 여러 번 불려도 조회는 한 번만 돕니다.
  async function refreshStaleCatalogs() {
    if (refreshing) return refreshing;
    refreshing = runStaleRefresh(true);
    try {
      return await refreshing;
    } finally {
      refreshing = null;
    }
  }

  // retryOnce: records가 도중에 교체돼 결과가 버려졌을 때 한 번 더 돌 것인가.
  async function runStaleRefresh(retryOnce) {
    if (discovering) await discovering;
    const current = records || [];
    const stale = current.filter((record) => (
      record.modelCatalogStale
      && record.commandPath
      && !(Number.isFinite(record.catalogRetryAt) && now() < record.catalogRetryAt)
    ));
    let changed = false;
    for (const record of stale) {
      const def = PROVIDER_DEFS.find((entry) => entry.id === record.id);
      if (!def) continue;
      const before = catalogSignature(record);
      const refreshed = await refreshCatalog(def, record, {
        stat: statSafe(record.commandPath),
        cacheKey: `${def.id}:${record.commandPath}`,
        fallbackCatalog: { models: record.models, modelOptions: record.modelOptions },
      });
      // 조회 중에 다시 탐지돼 record가 교체됐으면 이 결과는 버립니다.
      if (records !== current) {
        delete record.cachePatch;
        continue;
      }
      if (refreshed && catalogSignature(record) !== before) changed = true;
    }
    if (records !== current) {
      // 조회 도중 재탐지가 records를 통째로 갈아 끼웠다. 방금 받은 목록은
      // 버려진 상태이므로, 그대로 changed:false를 돌려주면 호출자는 갱신이
      // 없었다고 읽고 화면은 오래된 목록으로 남는다. 새 records 기준으로
      // 한 번 더 돈다(한 번만 — 무한 재시도로 번지지 않게).
      if (!retryOnce) return { changed, records };
      return await runStaleRefresh(false);
    }
    persistPatches(stale);
    return { changed, records };
  }

  function catalogSignature(record) {
    return JSON.stringify((record.modelOptions || []).map((option) => [
      option.id,
      option.label || "",
      option.isDefault ? 1 : 0,
      option.efforts || [],
      option.effortModels || null,
    ]));
  }

  function getRecord(id) {
    return (records || []).find((record) => record.id === id) || null;
  }

  return { discover, refreshStaleCatalogs, hasStaleCatalogs, getRecord, defs: PROVIDER_DEFS };
}

// Claude 별칭(fable/opus/sonnet/haiku)의 표시명은 여기 한 곳에서만 정합니다. 앞선 것이
// 이깁니다.
//   1) 환경변수로 덮어쓴 값: 대개 지금 실행하면 CLI가 쓰는 모델.
//   2) 실행에서 마지막으로 확인한 모델: 계정·게이트웨이 사정까지 반영된 실제 값. 단,
//      확인한 뒤로 별칭이 옮겨 갔을 수 있으면 건너뜁니다(claudeObservationHolds).
//   3) CLI 버전으로 추측한 값: 아직 돌려 보지 않은 별칭의 힌트.
//   4) 계열명(option.label).
// 예전에는 1·3만 여기서 정하고 2는 chat-ipc가 나중에 덧씌웠습니다. 그래서 덧씌우는
// 단계를 빠뜨린 경로(앱을 켠 첫 화면)는 확인한 값을 잃었고, 덧씌운 경로는 환경변수로
// 고정한 값까지 예전 확인값으로 가렸습니다.
function claudeAliasDisplayLabel(record, alias, observations) {
  if (!Object.hasOwn(CLAUDE_ALIAS_LABELS, alias)) return null;
  const observation = observations?.[alias];
  const observedLabel = observation && claudeObservationHolds(record, alias, observation)
    ? claudeResolvedModelLabel(alias, observation.model)
    : null;
  return record.claudeAliasOverrideLabels?.[alias]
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

// renderer로 보내는 안전한 뷰: 실행 경로/셸/환경 정보는 제외합니다.
// claudeObservations는 실행에서 확인해 저장해 둔 { 별칭: { model, cliVersion?, apiProvider? } }
// 입니다(저장 위치는 호출자가 정함).
function toPublicProvider(record, { claudeObservations } = {}) {
  return {
    id: record.id,
    name: record.name,
    color: record.color,
    aliases: record.aliases,
    status: record.status,
    available: record.status === "cli",
    reason: record.reason || "",
    version: record.version,
    models: record.models,
    modelOptions: record.id === "claude" && Array.isArray(record.modelOptions)
      ? record.modelOptions.map((option) => {
          const label = claudeAliasDisplayLabel(record, option.id, claudeObservations);
          return label ? { ...option, label } : option;
        })
      : record.modelOptions,
    efforts: record.efforts,
    allowCustomModel: record.allowCustomModel,
    supportsImages: record.supportsImages,
    permissions: record.permissions,
    guiInstalled: Boolean(record.guiInstalled),
    authStatus: record.authStatus || "unknown",
    authReason: record.authReason || "",
    installUrl: record.installUrl || null,
    loginCommand: record.loginCommand || null,
  };
}

function toPublicProviders(records, options = {}) {
  return (records || []).map((record) => toPublicProvider(record, options));
}

module.exports = {
  PROVIDER_DEFS,
  PROBE_TIMEOUT_MS,
  MODEL_PROBE_TIMEOUT_MS,
  MODEL_CATALOG_TTL_MS,
  collapseEffortVariants,
  resolveEffortVariant,
  parseClaudeHelpModels,
  claudeResolvedModelLabel,
  claudeAliasOverrideLabel,
  claudeAliasFallbackLabel,
  claudeObservationContext,
  probeCodexModelCatalog,
  probeAgyModelCatalog,
  AGY_MODEL_OPTIONS_VERSION,
  withCommonCliPaths,
  cliCandidates,
  guiEvidencePaths,
  createCapabilityService,
  toPublicProvider,
  toPublicProviders,
};
