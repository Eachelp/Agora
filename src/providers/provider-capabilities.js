const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { selectCommandPath, commandNeedsShell, findWindowsPathMatches } = require("../command-resolution");
const { PROBE_TIMEOUT_MS, MODEL_PROBE_TIMEOUT_MS } = require("./probe-limits");
const { PROVIDERS, providerModule } = require("./registry");
const claude = require("./claude");
const codex = require("./codex");
const agy = require("./agy");
const { AGY_PAUSED_STATUS, AGY_PAUSED_REASON } = require("./agy-policy");
// API 모드 대체 레코드의 권한 표. def.permissions는 CLI 모드 표라 대화만을 막는다(agy.js).
const { PERMISSIONS: GEMINI_API_PERMISSIONS } = require("./gemini-api");
const { parseClaudeHelpModels, claudeCatalogModels } = claude;
const { probeClaudeModelCatalog } = require("./claude-model-catalog");
const { probeCodexModelCatalog } = codex;
const { parseModelListing, probeAgyModelCatalog } = agy;

// 채팅과 계정 전환이 함께 쓰는 단일 프로바이더 탐지 모듈입니다.
// - 후보 경로 → where/which 순서로 실행 파일을 찾고,
// - --version 프로브로 실제 실행 가능 여부를 확인하며,
// - renderer에는 경로/셸 정보가 없는 안전한 뷰만 내보냅니다.
// 공급자마다 다른 지식(정의, CLI 후보 경로, 모델 목록 조회와 표시명)은 같은 폴더의 claude·codex·agy.js에 있습니다.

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

// 공급자 파일의 탐지 설명(detection). 없는 손잡이는 쓰지 않는다.
function detectionOf(def) {
  return providerModule(def.id)?.detection || {};
}

// models의 항목은 id 문자열이거나, CLI가 표시명까지 알려 준 { id, label }입니다.
function modelOptionsFor(def, models) {
  // 노력 변형을 모델 한 줄로 접어 보여 주는 공급자(AGY)는 접기 함수를 준다.
  const collapse = detectionOf(def).collapseModelOptions || null;
  const mapped = (models || []).map((entry) => {
    const id = typeof entry === "string" ? entry : entry?.id;
    const reportedLabel = typeof entry === "string" ? "" : String(entry?.label || "").trim();
    // 앱이 아는 모델은 정해 둔 라벨(한글 표기)을 그대로 씁니다.
    const known = (def.modelOptions || []).find((option) => option.id === id);
    // CLI가 함께 알려 준 실제 모델(Claude 별칭)은 실어 둔다. 표시명은 publicModelLabel이 이것으로 정한다.
    const resolved = entry?.resolvedModel ? { resolvedModel: entry.resolvedModel } : {};
    if (known) return { ...known, efforts: [...(known.efforts || [])], ...resolved };
    // 앱이 모르는 새 모델은 CLI가 알려 준 표시명을 라벨로 씁니다(없으면 id).
    // 접는 공급자는 `agy models`가 새 모델을 먼저 알려도 지원 여부를 추측해 잘못된 --effort를
    // 붙이지 않습니다. 노력 단계는 아래 접기가 보고된 변형 id에서만 읽습니다.
    return { id, label: reportedLabel || id, efforts: collapse ? [] : [...def.efforts] };
  });
  return collapse ? collapse(mapped) : mapped;
}

// 공급자 목록은 registry.js의 공급자 파일 순서를 따른다.
const PROVIDER_DEFS = Object.freeze(PROVIDERS.map((provider) => provider.definition));

// 공급자별 CLI 후보 경로는 각 공급자 파일이 안다. 모르는 공급자는 후보가 없다.
function cliCandidates(providerId, platform, env, home) {
  return providerModule(providerId)?.cliCandidates(platform, env, home) || [];
}

// GUI 설치 흔적(지금은 AGY만 안다). "설치됨" 안내에만 쓰고, 절대 CLI처럼 실행하지 않습니다.
function guiEvidencePaths(providerId, platform, env) {
  return providerModule(providerId)?.guiEvidencePaths?.(platform, env) || [];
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
            // 실행하지 못했거나(code가 문자열) 시간이 다 돼 끊긴 것. CLI가 종료 코드로 답한 것과 구분한다.
            probeFailed: Boolean(error && (error.killed || error.signal || typeof error.code !== "number")),
            stdout: String(stdout || ""),
            stderr: String(stderr || ""),
          });
        }
      );
    } catch (error) {
      // Windows 보안 도구가 프로세스 생성을 동기적으로 거부하더라도
      // 한 프로바이더의 실패가 전체 doctor/설정 창을 깨뜨리지 않게 합니다.
      resolve({ ok: false, probeFailed: true, stdout: "", stderr: String(error?.message || error) });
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
  // 이용 정책 때문에 AGY를 부르지 않는가(agy-policy.js). 실제 앱(chat-ipc)만 켜서 넘긴다.
  const agyAccessPaused = options.agyAccessPaused === true;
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
  const claudeModelProbe = options.claudeModelProbe ||
    (options.runCommand ? null : probeClaudeModelCatalog);
  // cache: { get(): object|null, set(object): void } — 저장 위치는 호출자가 결정합니다.
  const cache = options.cache || { get: () => null, set: () => {} };
  const now = typeof options.now === "function" ? options.now : () => Date.now();
  // API 모드(gemini-api.js): { isEnabled(defId), record(def, { force }) }. 켜진 정의는 CLI 탐지(discoverOne)를 통째로 건너뛰고
  // 이 레코드를 그 자리에 둔다. 그래서 실행 파일을 찾거나 띄우지 않고, CLI 모델 목록 캐시도 읽거나 쓰지 않는다.
  const apiMode = options.apiMode && typeof options.apiMode.isEnabled === "function" && typeof options.apiMode.record === "function"
    ? options.apiMode
    : null;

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
    // 확인 명령을 실행하지 못한 것은 로그아웃의 증거가 아니다. 로그아웃으로 적으면 참가자에서 빠진다(chat-agents.js).
    if (result.probeFailed) {
      return { authStatus: "unknown", authReason: `${def.name} 로그인 상태를 확인하지 못했습니다.` };
    }
    if (!result.ok) {
      return {
        authStatus: "unauthenticated",
        authReason: `${def.name} 로그인이 필요합니다.`,
      };
    }
    // 출력에서 로그인 여부와 API 공급자를 더 읽는 공급자(Claude)는 그 결과를 따른다. 못 읽으면 종료 코드만 본다.
    const read = detectionOf(def).readAuthStatus?.(result.stdout) || null;
    if (read?.loggedIn === false) {
      return {
        authStatus: "unauthenticated",
        authReason: `${def.name} 로그인이 필요합니다.`,
      };
    }
    const authApiProvider = read?.apiProvider || null;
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

  function apiModeOn(def) {
    try {
      return Boolean(apiMode?.isEnabled(def.id));
    } catch {
      return false;
    }
  }

  // API 모드 레코드. 만드는 쪽이 던지면 키 없음과 같은 모양으로 둔다(CLI 탐지로 떨어지지 않는다).
  async function apiRecord(def, { force = false } = {}) {
    try {
      return await apiMode.record(def, { force });
    } catch (error) {
      const reason = `Gemini API 상태를 확인하지 못했습니다: ${String(error?.message || error).slice(0, 200)}`;
      return {
        id: def.id, name: def.name, color: def.color, aliases: [...def.aliases], status: "absent", reason,
        commandPath: null, needsShell: false, version: null, models: [], modelOptions: [], efforts: [],
        allowCustomModel: false, supportsImages: false, permissions: GEMINI_API_PERMISSIONS, guiInstalled: false,
        authStatus: "unauthenticated", authReason: reason, connection: "api-key", installUrl: null, loginCommand: null,
      };
    }
  }

  // 정의 하나를 지금 모드(API·CLI)에 맞게 탐지한다.
  function discoverDef(def, persistedCache, { force = false } = {}) {
    return apiModeOn(def) ? apiRecord(def, { force }) : discoverOne(def, persistedCache, { force });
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
      // 노력 변형을 접어 보여 주는 공급자(AGY)는 models 목록도 접힌 id와 맞춥니다.
      models: detectionOf(def).collapseModelOptions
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
    // 정책 스위치로 AGY를 멈춘 동안(agy-policy.js, main·chat-ipc가 넘긴다)은 로그인·모델 목록 조회(`agy models`는 서버에
    // 접속한다)를 하지 않고, 실행 경로 전체가 보는 status를 "cli"가 아닌 값으로 둬 채팅·지휘·토론에서 부를 수 없게 한다.
    if (def.id === "agy" && agyAccessPaused) {
      Object.assign(record, { status: AGY_PAUSED_STATUS, reason: AGY_PAUSED_REASON, authStatus: "unavailable", authReason: AGY_PAUSED_REASON });
      return record;
    }
    record.status = "cli";
    record.reason = "";
    Object.assign(record, await probeAuth(def, commandPath, record.needsShell));
    // 실행을 확인한 뒤 공급자가 기록에 더하는 칸(Claude: 별칭 표시명).
    const recordFields = detectionOf(def).recordFields;
    if (recordFields) Object.assign(record, recordFields({ version: record.version, apiProvider: record.authApiProvider, env }));

    const cachedCatalog = catalogFromCache(def, cached);
    if (!force && cachedCatalog && catalogIsFresh(cached, stat, version, def)) {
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
    // 목록 모양을 정하는 규칙에 버전이 있는 공급자(AGY의 노력 변형 접기)는 그 버전이 다르면 없는 것으로 본다.
    const catalogVersion = detectionOf(def).catalogVersion;
    if (catalogVersion !== undefined && cached.modelOptionsVersion !== catalogVersion) return null;
    const models = Array.isArray(cached.models) && cached.models.length > 0
      ? cached.models
      : cached.modelOptions.map((option) => option.id);
    return { models, modelOptions: cached.modelOptions };
  }

  // 같은 CLI(버전·실행 파일)에서 TTL 안에 조회한 카탈로그만 그대로 신뢰합니다. 로그인한 계정에 CLI가 알려 준 목록(signedInList)은
  // 공급자가 따로 정한 수명(Claude: 하루)을 받고, 나머지(로그아웃 중의 줄어든 목록, --help 폴백)는 기본 수명입니다.
  function catalogIsFresh(cached, stat, version, def) {
    if (!cached || !stat || cached.version !== version) return false;
    if (cached.mtimeMs !== stat.mtimeMs || cached.size !== stat.size) return false;
    if (!Number.isFinite(cached.probedAt)) return false;
    const ttlMs = (cached.signedInList && detectionOf(def).catalogTtlMs) || MODEL_CATALOG_TTL_MS;
    return Math.abs(now() - cached.probedAt) < ttlMs;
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
    // Claude는 CLI에 모델 목록을 먼저 묻고, 받지 못하면(옛 CLI·응답 없음) 도움말의 별칭 목록(probeModels)으로 돌아갑니다.
    const reported = def.modelsFromHelp && claudeModelProbe
      ? await claudeModelProbe(commandPath, needsShell, undefined, { env: probeEnv })
      : null;
    const probedModels = reported
      ? claudeCatalogModels(reported)
      : def.id === "agy" && agyModelProbe
        ? await agyModelProbe(commandPath, needsShell, undefined, { env: probeEnv })
        : await probeModels(def, commandPath, needsShell);
    if (!probedModels) return null;
    const modelOptions = modelOptionsFor(def, probedModels);
    return {
      fromCli: Boolean(reported),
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
      const catalogVersion = detectionOf(def).catalogVersion;
      record.cachePatch = {
        [cacheKey]: {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          version: record.version,
          models: probed.models,
          modelOptions: probed.modelOptions,
          probedAt: now(),
          // 로그아웃 중의 CLI 목록은 줄어들어 있으니(별칭뿐) 로그인한 계정에 받은 것만 오래 믿는다(catalogIsFresh).
          ...(probed.fromCli && record.authStatus === "authenticated" ? { signedInList: true } : {}),
          catalogSchemaVersion: CATALOG_SCHEMA_VERSION,
          ...(catalogVersion !== undefined ? { modelOptionsVersion: catalogVersion } : {}),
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
        results.push(await discoverDef(def, persistedCache, { force }));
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

  // 지금 탐지된 레코드 전부(정의 순서).
  function getRecords() {
    return [...(records || [])];
  }

  // 정의 하나만 다시 탐지해 목록의 그 자리를 바꾼다(API 모드 토글, 키 저장·지우기). 앞서 시작한 탐지·배경 갱신이 끝나기를
  // 기다린 뒤 지금 모드로 다시 만든다. 기다리지 않으면 먼저 시작한 탐지가 옛 모드의 레코드로 목록을 덮는다.
  async function refreshProvider(id, { force = false } = {}) {
    const def = PROVIDER_DEFS.find((entry) => entry.id === id);
    for (const pending of [discovering, refreshing]) {
      if (!pending) continue;
      try {
        await pending;
      } catch {
        // 앞선 탐지가 실패해도 이 정의는 따로 다시 만든다.
      }
    }
    if (!records) return discover();
    if (!def) return records;
    let persistedCache = null;
    try {
      persistedCache = cache.get() || null;
    } catch {
      // 캐시를 읽지 못하면 캐시 없이 탐지한다.
    }
    const next = await discoverDef(def, persistedCache, { force });
    persistPatches([next]);
    records = records.map((record) => (record.id === id ? next : record));
    return records;
  }

  // 지금 도는 탐지(재확인 포함)·배경 갱신이 끝나기를 기다린다. 사용량 조회처럼 CLI를 따로 띄우는 쪽이 탐지 프로브와
  // 겹치지 않게 쓴다(Windows 일부 환경에서 .cmd를 동시에 띄우면 EPERM).
  async function whenIdle() {
    for (const pending of [discovering, refreshing]) {
      if (!pending) continue;
      try {
        await pending;
      } catch {
        // 탐지 실패는 여기서 다루지 않는다.
      }
    }
  }

  return { discover, refreshStaleCatalogs, hasStaleCatalogs, getRecord, getRecords, refreshProvider, whenIdle, defs: PROVIDER_DEFS };
}

// 지금 이 참여자를 부를 수 있는가. CLI는 실행 파일이 확인된 상태(cli), API는 키와 모델이 확인된 상태(api)다.
function isAvailableStatus(status) {
  return status === "cli" || status === "api";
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
    available: isAvailableStatus(record.status),
    reason: record.reason || "",
    version: record.version,
    models: record.models,
    modelOptions: publicModelOptions(record, claudeObservations),
    efforts: record.efforts,
    allowCustomModel: record.allowCustomModel,
    supportsImages: record.supportsImages,
    permissions: record.permissions,
    guiInstalled: Boolean(record.guiInstalled),
    authStatus: record.authStatus || "unknown",
    authReason: record.authReason || "",
    installUrl: record.installUrl || null,
    loginCommand: record.loginCommand || null,
    connection: connectionOf(record),
  };
}

// 이 레코드를 무엇으로 부르는가. "api-key"(API 키로 HTTP 호출, gemini-api.js) 또는 "cli"(실행 파일).
// status만으로는 모자란다. 키가 없는 API 레코드도 status가 "absent"라 CLI 미설치와 구별되지 않는다.
function connectionOf(record) {
  return record?.connection === "api-key" ? "api-key" : "cli";
}

function toPublicProviders(records, options = {}) {
  return (records || []).map((record) => toPublicProvider(record, options));
}

// 화면에 보일 모델 목록. 표시명을 고치는 공급자(Claude: 별칭을 실제 모델 이름으로)는 고친 라벨을, 아니면 탐지한 목록 그대로.
function publicModelOptions(record, claudeObservations) {
  const relabel = providerModule(record.id)?.detection?.publicModelLabel;
  if (!relabel || !Array.isArray(record.modelOptions)) return record.modelOptions;
  return record.modelOptions.map((option) => {
    const label = relabel(record, option.id, claudeObservations);
    return label ? { ...option, label } : option;
  });
}

module.exports = {
  PROVIDER_DEFS,
  PROBE_TIMEOUT_MS,
  MODEL_PROBE_TIMEOUT_MS,
  MODEL_CATALOG_TTL_MS,
  resolveEffortVariant,
  isAvailableStatus,
  connectionOf,
  withCommonCliPaths,
  cliCandidates,
  guiEvidencePaths,
  createCapabilityService,
  defaultRunCommand,
  toPublicProvider,
  toPublicProviders,
};
