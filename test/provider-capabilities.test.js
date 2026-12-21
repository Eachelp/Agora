const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const winPath = path.win32;

const {
  MODEL_CATALOG_TTL_MS,
  cliCandidates,
  guiEvidencePaths,
  createCapabilityService,
  defaultRunCommand,
  resolveEffortVariant,
  toPublicProviders,
} = require("../src/providers/provider-capabilities");
const {
  parseClaudeHelpModels,
  claudeResolvedModelLabel,
  claudeAliasFallbackLabel,
  claudeObservationContext,
  detection: claudeDetection,
} = require("../src/providers/claude");
const { roomAgentFromCapability } = require("../src/chat/chat-agents");
const { AGY_MODEL_OPTIONS_VERSION, collapseEffortVariants, probeAgyModelCatalog } = require("../src/providers/agy");

const WIN_ENV = {
  LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local",
  ProgramFiles: "C:\\Program Files",
};

// 실제 claude 2.1.x `--help`의 --model 항목. 별칭 목록과 전체 이름 예시 하나를 함께 적는다.
const CLAUDE_HELP = [
  "Options:",
  "  --model <model>                       Model for the current session. Provide",
  "                                        an alias for the latest model (e.g.",
  "                                        'fable', 'opus', or 'sonnet') or a",
  "                                        model's full name (e.g.",
  "                                        'claude-fable-5').",
  "  --effort <effort>                     Reasoning effort",
  "",
].join("\n");

function makeService({
  files = new Set(),
  whereResults = {},
  probes = {},
  helpText = {},
  cacheStore = {},
  codexModelProbe = null,
  claudeModelProbe = null,
  now = null,
} = {}) {
  const calls = { runs: [] };
  const service = createCapabilityService({
    platform: "win32",
    env: WIN_ENV,
    home: "C:\\Users\\u",
    fs: {
      existsSync: (file) => files.has(file),
      statSync: (file) => {
        if (!files.has(file)) throw new Error("ENOENT");
        return { mtimeMs: 111, size: 222 };
      },
    },
    runCommand: async (file, args) => {
      calls.runs.push({ file, args });
      if (file === "where.exe") {
        const out = whereResults[args[0]];
        return out ? { ok: true, stdout: out, stderr: "" } : { ok: false, stdout: "", stderr: "" };
      }
      if (args[0] === "--help") {
        const help = typeof helpText === "function" ? helpText(file) : helpText[file];
        return help ? { ok: true, stdout: help, stderr: "" } : { ok: false, stdout: "", stderr: "" };
      }
      const probe = typeof probes === "function" ? probes(file, args) : probes[file];
      if (probe) return { ok: true, stdout: probe, stderr: "" };
      return { ok: false, stdout: "", stderr: "" };
    },
    cache: {
      get: () => cacheStore.value || null,
      set: (value) => {
        cacheStore.value = value;
      },
    },
    ...(codexModelProbe ? { codexModelProbe } : {}),
    ...(claudeModelProbe ? { claudeModelProbe } : {}),
    ...(now ? { now } : {}),
  });
  return { service, calls };
}

function countRuns(calls, file, arg) {
  return calls.runs.filter((run) => run.file === file && run.args[0] === arg).length;
}

test("agy 후보에 공식 Windows 설치 경로가 포함된다", () => {
  const candidates = cliCandidates("agy", "win32", WIN_ENV, "C:\\Users\\u");
  assert.ok(candidates.includes(winPath.join(WIN_ENV.LOCALAPPDATA, "agy", "bin", "agy.exe")));
});

test("GUI 흔적 경로는 Antigravity.exe를 가리키지만 실행 후보에는 없다", () => {
  const gui = guiEvidencePaths("agy", "win32", WIN_ENV);
  assert.ok(gui.some((entry) => entry.endsWith("Antigravity.exe")));
  const candidates = cliCandidates("agy", "win32", WIN_ENV, "C:\\Users\\u");
  assert.ok(!candidates.some((entry) => entry.endsWith("Antigravity.exe")));
});

test("CLI 없음 + GUI 설치 → gui-only 상태와 설치 안내", async () => {
  const files = new Set([
    winPath.join(WIN_ENV.LOCALAPPDATA, "Programs", "antigravity", "Antigravity.exe"),
  ]);
  const { service } = makeService({ files });
  const records = await service.discover();
  const agy = records.find((record) => record.id === "agy");
  assert.equal(agy.status, "gui-only");
  assert.equal(agy.guiInstalled, true);
  assert.ok(agy.reason.includes("IDE는 설치되어 있지만"));
});

test("CLI가 어디에도 없으면 absent + 설치 힌트", async () => {
  const { service } = makeService({});
  const records = await service.discover();
  for (const record of records) {
    assert.equal(record.status, "absent");
    assert.ok(record.reason.length > 0);
  }
});

test("where 결과에서 .exe를 고르고 --version 프로브로 cli 상태가 된다", async () => {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const files = new Set([claudePath]);
  const { service } = makeService({
    files,
    probes: { [claudePath]: "2.1.198 (Claude Code)\n" },
  });
  const records = await service.discover();
  const claude = records.find((record) => record.id === "claude");
  assert.equal(claude.status, "cli");
  assert.equal(claude.version, "2.1.198 (Claude Code)");
  assert.equal(claude.reason, "");
});

test("프로브 실패 시 error 상태와 이유를 보고한다", async () => {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const files = new Set([claudePath]);
  const { service } = makeService({ files, probes: {} });
  const records = await service.discover();
  const claude = records.find((record) => record.id === "claude");
  assert.equal(claude.status, "error");
  assert.ok(claude.reason.includes("--version"));
});

test("모델 카탈로그는 같은 CLI 버전이면 캐시를 쓰고, 버전은 시작마다 다시 확인한다", async () => {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const files = new Set([claudePath]);
  const cacheStore = {};
  let clock = 1_000_000;
  const now = () => clock;
  const helpText = { [claudePath]: CLAUDE_HELP };
  const first = makeService({ files, probes: { [claudePath]: "2.1.198\n" }, helpText, cacheStore, now });
  const firstRecords = await first.service.discover();
  assert.equal(countRuns(first.calls, claudePath, "--version"), 1);
  assert.equal(countRuns(first.calls, claudePath, "--help"), 1);
  const cached = cacheStore.value[`claude:${claudePath}`];
  assert.equal(cached.version, "2.1.198");
  assert.equal(cached.probedAt, clock);
  assert.deepEqual(
    firstRecords.find((record) => record.id === "claude").models,
    ["default", "fable", "opus", "sonnet", "haiku"]
  );

  // 앱 재시작: 버전은 다시 확인하지만(--version 1회) 카탈로그(--help)는 캐시를 쓴다.
  clock += 60 * 1000;
  const second = makeService({ files, probes: { [claudePath]: "2.1.198\n" }, helpText, cacheStore, now });
  const records = await second.service.discover();
  const claude = records.find((record) => record.id === "claude");
  assert.equal(claude.status, "cli");
  assert.equal(claude.version, "2.1.198");
  assert.equal(countRuns(second.calls, claudePath, "--version"), 1);
  assert.equal(countRuns(second.calls, claudePath, "--help"), 0);
  assert.equal(countRuns(second.calls, claudePath, "auth"), 1);
  assert.equal(second.service.hasStaleCatalogs(), false);
  assert.equal(claude.modelCatalogStale, undefined);
});

test("실행 파일 크기·수정시각이 같아도 CLI 버전이 바뀌면 모델 목록을 뒤에서 다시 조회한다", async () => {
  // Windows의 npm .cmd 셸이나 런처는 CLI가 업데이트돼도 파일이 그대로다. 버전으로
  // 판단하지 않으면 새 모델(예: gpt-6)이 영영 목록에 오르지 않는다.
  const codexPath = "C:\\tools\\codex.cmd";
  const cacheStore = {};
  let clock = 5_000_000;
  const now = () => clock;
  const oldCatalog = [{ id: "gpt-5.6-sol", label: "GPT-5.6-Sol", isDefault: true, efforts: ["low", "high"] }];
  const newCatalog = [
    { id: "gpt-6", label: "GPT-6", isDefault: true, efforts: ["low", "high", "xhigh"] },
    { id: "gpt-5.6-sol", label: "GPT-5.6-Sol", isDefault: false, efforts: ["low", "high"] },
  ];
  const files = new Set([codexPath]);
  const first = makeService({
    files,
    whereResults: { codex: `${codexPath}\r\n` },
    probes: { [codexPath]: "codex-cli 0.146.0\n" },
    codexModelProbe: async () => oldCatalog,
    cacheStore,
    now,
  });
  await first.service.discover();
  assert.deepEqual(
    (await first.service.discover()).find((record) => record.id === "codex").models,
    ["default", "gpt-5.6-sol"]
  );
  assert.equal(cacheStore.value[`codex:${codexPath}`].version, "codex-cli 0.146.0");

  // CLI 업데이트: where 결과·stat(.cmd 셸은 그대로)은 같고 --version만 바뀐다.
  let catalogProbes = 0;
  const second = makeService({
    files,
    whereResults: { codex: `${codexPath}\r\n` },
    probes: { [codexPath]: "codex-cli 0.150.0\n" },
    codexModelProbe: async () => {
      catalogProbes += 1;
      return newCatalog;
    },
    cacheStore,
    now,
  });
  const records = await second.service.discover();
  const codex = records.find((record) => record.id === "codex");
  // 시작은 막지 않는다: 마지막 목록으로 먼저 응답하고 stale로 표시한다.
  assert.equal(codex.version, "codex-cli 0.150.0");
  assert.deepEqual(codex.models, ["default", "gpt-5.6-sol"]);
  assert.equal(codex.modelCatalogStale, true);
  assert.equal(second.service.hasStaleCatalogs(), true);
  assert.equal(catalogProbes, 0);

  const result = await second.service.refreshStaleCatalogs();
  assert.equal(catalogProbes, 1);
  assert.equal(result.changed, true);
  assert.deepEqual(second.service.getRecord("codex").models, ["default", "gpt-6", "gpt-5.6-sol"]);
  assert.equal(second.service.getRecord("codex").modelCatalogStale, undefined);
  assert.equal(second.service.hasStaleCatalogs(), false);
  // 캐시도 새 버전·새 목록으로 바뀐다.
  const cached = cacheStore.value[`codex:${codexPath}`];
  assert.equal(cached.version, "codex-cli 0.150.0");
  assert.deepEqual(cached.models, ["default", "gpt-6", "gpt-5.6-sol"]);
  assert.equal(cached.probedAt, clock);

  // 목록이 그대로면 구독자에게 알리지 않는다.
  const again = await second.service.refreshStaleCatalogs();
  assert.equal(again.changed, false);
  assert.equal(catalogProbes, 1);
});

test("카탈로그 캐시는 TTL이 지나면 오래된 것으로 보고 뒤에서 다시 조회한다", async () => {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const files = new Set([claudePath]);
  const cacheStore = {};
  let clock = 10_000_000;
  const now = () => clock;
  const helpText = { [claudePath]: CLAUDE_HELP };
  const first = makeService({ files, probes: { [claudePath]: "2.1.198\n" }, helpText, cacheStore, now });
  await first.service.discover();

  clock += MODEL_CATALOG_TTL_MS + 1;
  const second = makeService({ files, probes: { [claudePath]: "2.1.198\n" }, helpText, cacheStore, now });
  const claude = (await second.service.discover()).find((record) => record.id === "claude");
  assert.equal(claude.modelCatalogStale, true);
  assert.equal(countRuns(second.calls, claudePath, "--help"), 0);
  await second.service.refreshStaleCatalogs();
  assert.equal(countRuns(second.calls, claudePath, "--help"), 1);
  assert.equal(cacheStore.value[`claude:${claudePath}`].probedAt, clock);
});

test("카탈로그 재조회에 실패하면 이전 목록을 유지하고 캐시를 덮어쓰지 않는다", async () => {
  const codexPath = "C:\\tools\\codex.cmd";
  const files = new Set([codexPath]);
  const cacheStore = {};
  let clock = 20_000_000;
  const now = () => clock;
  const first = makeService({
    files,
    whereResults: { codex: `${codexPath}\r\n` },
    probes: { [codexPath]: "codex-cli 0.146.0\n" },
    codexModelProbe: async () => [{ id: "gpt-5.6-sol", label: "GPT-5.6-Sol", isDefault: true, efforts: ["low"] }],
    cacheStore,
    now,
  });
  await first.service.discover();
  const cachedBefore = JSON.stringify(cacheStore.value[`codex:${codexPath}`]);

  clock += MODEL_CATALOG_TTL_MS + 1;
  const second = makeService({
    files,
    whereResults: { codex: `${codexPath}\r\n` },
    probes: { [codexPath]: "codex-cli 0.146.0\n" },
    codexModelProbe: async () => null,
    cacheStore,
    now,
  });
  await second.service.discover();
  const result = await second.service.refreshStaleCatalogs();
  assert.equal(result.changed, false);
  const codex = second.service.getRecord("codex");
  assert.deepEqual(codex.models, ["default", "gpt-5.6-sol"]);
  // 다음 기회에 다시 시도할 수 있게 stale 표시와 캐시는 그대로 둔다.
  assert.equal(codex.modelCatalogStale, true);
  assert.equal(JSON.stringify(cacheStore.value[`codex:${codexPath}`]), cachedBefore);

  // 강제 새로고침(CLI 다시 탐지)도 실패한 조회로 목록을 "기본값만"으로 깎지 않는다.
  const forced = (await second.service.discover({ force: true })).find((record) => record.id === "codex");
  assert.deepEqual(forced.models, ["default", "gpt-5.6-sol"]);
});

test("recheck는 이미 탐지한 뒤에도 버전·로그인을 다시 확인하고 캐시는 존중한다", async () => {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const files = new Set([claudePath]);
  const cacheStore = {};
  let clock = 30_000_000;
  const now = () => clock;
  let version = "2.1.198\n";
  const { service, calls } = makeService({
    files,
    probes: (file) => (file === claudePath ? version : null),
    helpText: { [claudePath]: CLAUDE_HELP },
    cacheStore,
    now,
  });
  await service.discover();
  assert.equal(countRuns(calls, claudePath, "--version"), 1);
  // 같은 버전: 재확인은 --version만 더 돌고 카탈로그는 그대로다.
  await service.discover({ recheck: true });
  assert.equal(countRuns(calls, claudePath, "--version"), 2);
  assert.equal(countRuns(calls, claudePath, "--help"), 1);
  assert.equal(service.hasStaleCatalogs(), false);
  // 앱을 켜 둔 채 CLI가 업데이트됨: 재확인이 새 버전을 잡고 카탈로그를 stale로 만든다.
  version = "2.2.0\n";
  const records = await service.discover({ recheck: true });
  assert.equal(records.find((record) => record.id === "claude").version, "2.2.0");
  assert.equal(service.hasStaleCatalogs(), true);
  await service.refreshStaleCatalogs();
  assert.equal(countRuns(calls, claudePath, "--help"), 2);
  assert.equal(cacheStore.value[`claude:${claudePath}`].version, "2.2.0");
});

test("수동 재탐지는 진행 중인 탐지 뒤에 실행되어 이전 목록에 덮이지 않는다", async () => {
  const codexPath = "C:\\tools\\codex.cmd";
  const cacheStore = {};
  let releaseFirst;
  let firstEntered;
  let probes = 0;
  const slowCatalog = new Promise((resolve) => { releaseFirst = resolve; });
  const entered = new Promise((resolve) => { firstEntered = resolve; });
  const { service } = makeService({
    files: new Set([codexPath]),
    whereResults: { codex: `${codexPath}\r\n` },
    probes: { [codexPath]: "codex-cli 0.150.0\n" },
    cacheStore,
    codexModelProbe: async () => {
      probes += 1;
      if (probes === 1) {
        firstEntered();
        return slowCatalog;
      }
      return [{ id: "new-model", efforts: ["high"] }];
    },
  });
  const initial = service.discover();
  await entered;
  const forced = service.discover({ force: true });
  await new Promise((resolve) => setImmediate(resolve));
  const probesBeforeRelease = probes;
  releaseFirst([{ id: "old-model", efforts: ["low"] }]);
  await Promise.all([initial, forced]);
  assert.equal(probesBeforeRelease, 1, "수동 조회와 이전 조회를 동시에 실행하지 않는다");
  assert.equal(probes, 2);
  assert.deepEqual(service.getRecord("codex").models, ["default", "new-model"]);
  assert.deepEqual(cacheStore.value[`codex:${codexPath}`].models, ["default", "new-model"]);
});

for (const discoveryOptions of [{ force: true }, { recheck: true }]) {
  test(`${discoveryOptions.force ? "실패한 수동 재탐지는" : "자동 재확인은"} 배경 갱신의 최신 목록을 유지한다`, async () => {
    const codexPath = "C:\\tools\\codex.cmd";
    const cacheStore = {};
    let clock = 40_000_000;
    let releaseRefresh;
    let refreshEntered;
    let catalogProbes = 0;
    const slowRefresh = new Promise((resolve) => { releaseRefresh = resolve; });
    const entered = new Promise((resolve) => { refreshEntered = resolve; });
    const { service, calls } = makeService({
      files: new Set([codexPath]),
      whereResults: { codex: `${codexPath}\r\n` },
      probes: { [codexPath]: "codex-cli 0.150.0\n" },
      cacheStore,
      now: () => clock,
      codexModelProbe: async () => {
        catalogProbes += 1;
        if (catalogProbes === 1) return [{ id: "old-model", efforts: ["low"] }];
        if (catalogProbes === 2) {
          refreshEntered();
          return slowRefresh;
        }
        return null; // 수동 재탐지 실패 시에도 직전 배경 갱신 목록을 폴백으로 써야 한다.
      },
    });
    await service.discover();
    clock += MODEL_CATALOG_TTL_MS + 1;
    await service.discover({ recheck: true });
    const refresh = service.refreshStaleCatalogs();
    await entered;
    const rediscovery = service.discover(discoveryOptions);
    await new Promise((resolve) => setImmediate(resolve));
    const versionsBeforeRelease = countRuns(calls, codexPath, "--version");
    releaseRefresh([{ id: "new-model", efforts: ["high"] }]);
    const [refreshed] = await Promise.all([refresh, rediscovery]);

    assert.equal(versionsBeforeRelease, 2, "배경 갱신이 끝나기 전에 재탐지를 시작하지 않는다");
    assert.equal(refreshed.changed, true);
    assert.equal(catalogProbes, discoveryOptions.force ? 3 : 2);
    assert.deepEqual(service.getRecord("codex").models, ["default", "new-model"]);
    assert.deepEqual(cacheStore.value[`codex:${codexPath}`].models, ["default", "new-model"]);
    // 실패한 수동 조회는 '아직 못 받은 목록'으로 남겨 backoff 뒤 다시 조회한다
    // (refreshCatalog). 목록 자체는 방금 갱신된 것을 유지한다 — 위 단언이 그것이다.
    assert.equal(service.hasStaleCatalogs(), Boolean(discoveryOptions.force));
    if (discoveryOptions.force) assert.ok(service.getRecord("codex").catalogRetryAt > clock);
  });
}

test("claude --help의 별칭만 모델 목록에 올리고 전체 이름 예시는 제외한다", () => {
  // 도움말이 예시로 든 별칭 밖의 알려진 별칭(haiku)도 목록에 남는다 — 빠지면
  // haiku를 골라 둔 사용자가 조용히 fable로 옮겨 간다.
  assert.deepEqual(
    parseClaudeHelpModels(CLAUDE_HELP),
    ["default", "fable", "opus", "sonnet", "haiku"]
  );
  // 도움말 문구가 바뀌어 "full name" 구절이 없어도 claude- 전체 이름은 예시로 본다.
  assert.deepEqual(
    parseClaudeHelpModels("  --model <model>  Provide 'opus' or 'sonnet' (e.g. 'claude-opus-4-1').\n  --effort <e>  x"),
    ["default", "fable", "opus", "sonnet", "haiku"]
  );
  // 도움말이 알려 준 새 별칭은 알려진 별칭 뒤에 더한다.
  assert.deepEqual(
    parseClaudeHelpModels("  --model <model>  Provide 'opus' or 'cosmo'.\n  --effort <e>  x"),
    ["default", "fable", "opus", "sonnet", "haiku", "cosmo"]
  );
  assert.equal(parseClaudeHelpModels("  --model <model>  Model.\n  --effort <e>  x"), null);
  assert.equal(parseClaudeHelpModels(""), null);
});

// H3: CLI가 알려 주는 모델 목록. 아래 시험은 실제 claude를 부르지 않고 조회 함수를 바꿔 끼운다.
const CLAUDE_PATH = "C:\\Users\\u\\.local\\bin\\claude.exe";
const CLI_CATALOG = [
  { id: "opus", label: "Opus 5" },
  { id: "claude-opus-5-1", label: "Opus 5.1" },
  { id: "sonnet", label: "Sonnet 5" },
];

function makeClaudeService(options = {}) {
  return makeService({
    files: new Set([CLAUDE_PATH]),
    probes: { [CLAUDE_PATH]: "2.1.198\n" },
    helpText: { [CLAUDE_PATH]: CLAUDE_HELP },
    ...options,
  });
}

const claudeRecord = (records) => records.find((record) => record.id === "claude");

test("Claude 모델 목록은 CLI가 알려 준 것을 쓰고, 알려진 별칭 중 빠진 것은 뒤에 남긴다", async () => {
  const cacheStore = {};
  const seen = [];
  const { service, calls } = makeClaudeService({
    cacheStore,
    claudeModelProbe: async (...args) => { seen.push(args); return CLI_CATALOG; },
  });
  const claude = claudeRecord(await service.discover());
  assert.deepEqual(claude.models, ["default", "opus", "claude-opus-5-1", "sonnet", "fable", "haiku"]);
  assert.deepEqual(claude.modelOptions.map((option) => option.id), claude.models);
  const byId = Object.fromEntries(claude.modelOptions.map((option) => [option.id, option]));
  // 앱이 모르는 모델은 CLI가 알려 준 표시명과 지금의 노력 단계를 쓴다. 아는 별칭은 정해 둔 라벨 그대로다.
  assert.equal(byId["claude-opus-5-1"].label, "Opus 5.1");
  assert.deepEqual(byId["claude-opus-5-1"].efforts, claude.efforts);
  assert.equal(byId.opus.label, "Opus");
  assert.equal(seen.length, 1);
  assert.equal(seen[0][0], CLAUDE_PATH);
  assert.equal(countRuns(calls, CLAUDE_PATH, "--help"), 0);
  assert.equal(cacheStore.value[`claude:${CLAUDE_PATH}`].modelOptionsVersion, claudeDetection.catalogVersion);

  // CLI 목록이 빠뜨린 별칭(haiku)을 골라 둔 방도 조용히 다른 모델로 옮겨 가지 않는다.
  assert.equal(roomAgentFromCapability(claude, { model: "haiku" }, "chat").model, "haiku");
});

// 2026-12-22: opus가 5.6으로 옮겨 갔는데 예전 실행 기록(5.5)이 이름표를 정해, 고정 버전 5.5와 같은 이름이 두 줄 보였다.
test("Claude 별칭 이름표는 CLI가 알려 준 실제 모델을 예전 실행 기록보다 먼저 쓰고, 캐시에서 다시 읽어도 같다", async () => {
  const cacheStore = {};
  let probes = 0;
  const start = () => makeClaudeService({
    cacheStore,
    probes: { [CLAUDE_PATH]: "2.1.354\n" },
    claudeModelProbe: async () => {
      probes += 1;
      return [
        { id: "opus", label: "Opus 5.6", resolvedModel: "claude-opus-5-6" },
        { id: "claude-opus-5-5", label: "Opus 5.5" },
        { id: "sonnet", label: "Sonnet" },
      ];
    },
  }).service;
  const claudeObservations = {
    opus: { model: "claude-opus-5-5", cliVersion: "2.1.352" },
    sonnet: { model: "claude-sonnet-5-5", cliVersion: "2.1.352" },
  };
  const labels = (records) => Object.fromEntries(toPublicProviders(records, { claudeObservations })
    .find((record) => record.id === "claude").modelOptions.map((option) => [option.id, option.label]));
  for (const records of [await start().discover(), await start().discover()]) {
    const shown = labels(records);
    assert.equal(shown.opus, "Opus 5.6");
    assert.equal(shown["claude-opus-5-5"], "Opus 5.5");
    assert.equal(shown.sonnet, "Sonnet 5.5", "CLI가 실제 모델을 말하지 않은 별칭은 실행 기록을 쓴다");
  }
  assert.equal(probes, 1, "두 번째는 캐시에서 읽는다");

  // 실제 모델이 빠진 예전 저장분(cli-list-1)은 하루를 기다리지 않고 다시 받는다.
  cacheStore.value[`claude:${CLAUDE_PATH}`].modelOptionsVersion = "cli-list-1";
  assert.equal(labels(await start().discover()).opus, "Opus 5.6");
  assert.equal(probes, 2);
});

test("모델 목록 조회가 실패하면 지금처럼 claude --help 목록으로, 그것도 안 되면 고정 목록으로 돌아간다", async () => {
  const viaHelp = makeClaudeService({ claudeModelProbe: async () => null });
  const helped = claudeRecord(await viaHelp.service.discover());
  assert.deepEqual(helped.models, ["default", "fable", "opus", "sonnet", "haiku"]);
  assert.equal(countRuns(viaHelp.calls, CLAUDE_PATH, "--help"), 1);
  assert.equal(helped.modelCatalogStale, undefined);

  const bare = makeClaudeService({ helpText: {}, claudeModelProbe: async () => null });
  const fixed = claudeRecord(await bare.service.discover());
  assert.deepEqual(fixed.models, ["default", "fable", "opus", "sonnet", "haiku"]);
  assert.equal(fixed.modelCatalogStale, true);
});

test("Claude 모델 목록은 하루 동안 캐시를 쓰고, 하루가 지나면 뒤에서 다시 조회한다", async () => {
  const cacheStore = {};
  let clock = 9_000_000;
  const now = () => clock;
  let probes = 0;
  let catalog = CLI_CATALOG;
  const claudeModelProbe = async () => { probes += 1; return catalog; };
  const start = () => makeClaudeService({ cacheStore, now, claudeModelProbe }).service;

  await start().discover();
  assert.equal(probes, 1);

  // 6시간(다른 공급자의 목록 수명)이 넘어도 하루 안이면 다시 조회하지 않는다.
  clock += MODEL_CATALOG_TTL_MS + 60 * 60 * 1000;
  const within = start();
  assert.equal(claudeRecord(await within.discover()).modelCatalogStale, undefined);
  assert.equal(within.hasStaleCatalogs(), false);
  assert.equal(probes, 1);

  // 하루가 지나면 시작은 막지 않고 마지막 목록으로 응답한 뒤 뒤에서 다시 조회한다.
  clock += 24 * 60 * 60 * 1000;
  catalog = [...CLI_CATALOG, { id: "claude-opus-5-2", label: "Opus 5.2" }];
  const after = start();
  const stale = claudeRecord(await after.discover());
  assert.equal(stale.modelCatalogStale, true);
  assert.equal(probes, 1);
  assert.equal((await after.refreshStaleCatalogs()).changed, true);
  assert.equal(probes, 2);
  assert.ok(after.getRecord("claude").models.includes("claude-opus-5-2"));
});

// 로그아웃한 claude는 별칭 네 개만, 로그인하면 고정 id까지 알려 준다. 도움말 폴백도 별칭뿐이다. 이런 목록을 하루 믿으면
// 고정 id를 골라 둔 방이 resolvedModel에서 조용히 별칭(다른 모델)으로 옮겨 간다.
test("로그아웃 중에 받았거나 --help로 받은 Claude 목록은 하루가 아니라 6시간만 믿고, 로그인하면 고정 id가 돌아온다", async () => {
  const PINNED = "claude-opus-4-8";
  const full = [...CLI_CATALOG, { id: PINNED, label: "Opus 4.8" }];
  const aliasesOnly = CLI_CATALOG.filter((model) => !model.id.startsWith("claude-"));
  const cacheStore = {};
  let clock = 9_000_000;
  const now = () => clock;
  let signedIn = false;
  const probes = (file, args) => (args[0] === "auth" && !signedIn ? null : "2.1.198\n");
  const start = (claudeModelProbe, store = cacheStore) => makeClaudeService({ cacheStore: store, now, probes, claudeModelProbe }).service;
  const claudeProbe = async () => (signedIn ? full : aliasesOnly);
  const sixHoursPlus = MODEL_CATALOG_TTL_MS + 60 * 60 * 1000;

  const loggedOut = start(claudeProbe);
  assert.equal(claudeRecord(await loggedOut.discover()).authStatus, "unauthenticated");
  assert.ok(!loggedOut.getRecord("claude").models.includes(PINNED));

  // 6시간이 지나면 이 목록은 오래된 것이다(하루가 아니다).
  clock += sixHoursPlus;
  const later = start(claudeProbe);
  assert.equal(claudeRecord(await later.discover()).modelCatalogStale, true);

  // 로그인한 뒤 다시 조회하면 고정 id가 목록에 돌아오고, 그 목록은 하루 동안 믿는다.
  signedIn = true;
  await later.refreshProvider("claude", { force: true });
  const record = later.getRecord("claude");
  assert.ok(record.models.includes(PINNED));
  assert.equal(roomAgentFromCapability(record, { model: PINNED }, "chat").model, PINNED);
  clock += sixHoursPlus;
  assert.equal(claudeRecord(await start(claudeProbe).discover()).modelCatalogStale, undefined);

  // 로그인했어도 조회가 한 번 실패해 --help의 별칭 목록을 받았다면 그것도 6시간만 믿는다.
  const helpStore = {};
  await start(async () => null, helpStore).discover();
  clock += sixHoursPlus;
  assert.equal(claudeRecord(await start(async () => null, helpStore).discover()).modelCatalogStale, true);
});

test("H3 이전에 --help로 저장해 둔 Claude 목록은 쓰지 않고 지금 CLI에 묻는다", async () => {
  const cacheStore = {};
  await makeClaudeService({ cacheStore }).service.discover();
  const key = `claude:${CLAUDE_PATH}`;
  assert.deepEqual(cacheStore.value[key].models, ["default", "fable", "opus", "sonnet", "haiku"]);
  // H3 이전 항목에는 목록 규칙의 버전이 없다.
  delete cacheStore.value[key].modelOptionsVersion;

  let probes = 0;
  const { service } = makeClaudeService({
    cacheStore,
    claudeModelProbe: async () => { probes += 1; return CLI_CATALOG; },
  });
  const claude = claudeRecord(await service.discover());
  assert.equal(probes, 1);
  assert.ok(claude.models.includes("claude-opus-5-1"));
});

test("Claude 별칭은 최신 괄호 없이 계열명만 기본 표시한다", async () => {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const files = new Set([claudePath]);
  const { service } = makeService({
    files,
    probes: { [claudePath]: "2.1.198\n" },
    helpText: { [claudePath]: CLAUDE_HELP },
  });
  const claude = (await service.discover()).find((record) => record.id === "claude");
  // 도움말이 예시로 들지 않은 haiku도 알려진 별칭이라 목록에 남는다.
  assert.deepEqual(claude.models, ["default", "fable", "opus", "sonnet", "haiku"]);
  assert.deepEqual(
    claude.modelOptions.map((option) => [option.id, option.label]),
    [
      ["default", "Claude 기본값 (CLI 설정 따름)"],
      ["fable", "Fable"],
      ["opus", "Opus"],
      ["sonnet", "Sonnet"],
      ["haiku", "Haiku"],
    ]
  );
  assert.ok(claude.modelOptions.every((option) => option.efforts.includes("max")));
  // 전체 이름 예시는 별칭과 같은 계열이 두 줄로 보이지 않도록 목록에 없다.
  assert.equal(claude.modelOptions.some((option) => /^claude-/.test(option.id)), false);
});

test("Claude 실제 모델 id를 GPT/Gemini식 버전 표시명으로 바꾼다", () => {
  assert.equal(claudeResolvedModelLabel("fable", "claude-fable-5-1"), "Fable 5.1");
  assert.equal(claudeResolvedModelLabel("opus", "claude-opus-5"), "Opus 5");
  assert.equal(claudeResolvedModelLabel("sonnet", "claude-sonnet-4-6"), "Sonnet 4.6");
  assert.equal(claudeResolvedModelLabel("haiku", "claude-haiku-4-5-20260901"), "Haiku 4.5");
  // 날짜만 붙는 id는 날짜를 minor 버전으로 오인하지 않는다.
  assert.equal(claudeResolvedModelLabel("opus", "claude-opus-5-20260901"), "Opus 5");
  // 다른 계열/별칭이 아닌 값은 표시명 근거로 쓰지 않는다.
  assert.equal(claudeResolvedModelLabel("fable", "claude-opus-5"), null);
  assert.equal(claudeResolvedModelLabel("unknown", "claude-unknown-1"), null);
});

test("Claude firstParty alias는 CLI 버전 기준으로 아직 안 쓴 모델도 버전을 표시한다", () => {
  const context = { version: "2.1.272 (Claude Code)", apiProvider: "firstParty", env: {} };
  assert.equal(claudeAliasFallbackLabel("fable", context), "Fable 5.1");
  assert.equal(claudeAliasFallbackLabel("opus", context), "Opus 5");
  assert.equal(claudeAliasFallbackLabel("sonnet", context), "Sonnet 5");
  assert.equal(claudeAliasFallbackLabel("haiku", context), null);
});

// 추측 표는 Claude Code 변경 기록의 "now the default … model" 항목을 따른다. 2.1.280에서
// Opus 5.5가, 2.1.284에서 Sonnet 5.5가 기본이 됐는데 표가 그 전 값에 멈춰 있어서, 아직
// 돌려 보지 않은 별칭이 실제보다 낮은 "Opus 5"·"Sonnet 5"로 보였다.
test("Claude alias 추측 표시는 CLI 버전이 올라가면 새 기본 모델을 따른다", () => {
  const label = (alias, version) =>
    claudeAliasFallbackLabel(alias, { version: `${version} (Claude Code)`, apiProvider: "firstParty", env: {} });
  assert.equal(label("opus", "2.1.279"), "Opus 5");
  assert.equal(label("opus", "2.1.280"), "Opus 5.5");
  assert.equal(label("sonnet", "2.1.283"), "Sonnet 5");
  assert.equal(label("sonnet", "2.1.284"), "Sonnet 5.5");
  assert.equal(label("opus", "2.1.285"), "Opus 5.5");
  assert.equal(label("sonnet", "2.1.285"), "Sonnet 5.5");
  assert.equal(label("fable", "2.1.285"), "Fable 5.1");
  // 표에 없는 옛 버전과 계열은 추측하지 않는다.
  assert.equal(label("opus", "2.1.218"), null);
  assert.equal(label("haiku", "2.1.285"), null);
});

test("Claude alias 표시 힌트는 환경변수 override를 최우선하고 타 provider는 추측하지 않는다", () => {
  assert.equal(
    claudeAliasFallbackLabel("sonnet", {
      version: "2.1.272",
      apiProvider: "firstParty",
      env: { ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-6[1m]" },
    }),
    "Sonnet 4.6"
  );
  assert.equal(
    claudeAliasFallbackLabel("sonnet", { version: "2.1.272", apiProvider: "bedrock", env: {} }),
    null
  );
});

// Claude CLI 하나만 설치된 Windows에서 탐지한 기록과, 그 기록에 실행 확인값을 넣어
// 만든 공개 목록의 별칭 표시명.
async function discoverClaude({ version = "2.1.285", apiProvider = "firstParty", env = {} } = {}) {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const service = createCapabilityService({
    platform: "win32",
    env: { ...WIN_ENV, ...env },
    home: "C:\\Users\\u",
    fs: {
      existsSync: (file) => file === claudePath,
      statSync: () => ({ mtimeMs: 1, size: 2 }),
    },
    runCommand: async (file, args) => {
      if (file === claudePath && args[0] === "--version") {
        return { ok: true, stdout: `${version} (Claude Code)\n`, stderr: "" };
      }
      if (file === claudePath && args[0] === "auth") {
        return { ok: true, stdout: JSON.stringify({ loggedIn: true, apiProvider }), stderr: "" };
      }
      if (file === claudePath && args[0] === "--help") {
        return { ok: true, stdout: CLAUDE_HELP, stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "" };
    },
    cache: { get: () => null, set: () => {} },
  });
  const records = await service.discover();
  const labels = (claudeObservations) => Object.fromEntries(
    toPublicProviders(records, { claudeObservations })
      .find((record) => record.id === "claude")
      .modelOptions.map((option) => [option.id, option.label])
  );
  return { records, labels };
}

test("AGY 모델 목록 조회가 실패해 기본 목록을 쓸 때도 models는 접힌 모델 id와 같다", async () => {
  const agyPath = winPath.join(WIN_ENV.LOCALAPPDATA, "agy", "bin", "agy.exe");
  const { service } = makeService({
    files: new Set([agyPath]),
    probes: (file, args) => (file === agyPath && args[0] === "--version" ? "1.2.16\n" : null),
  });
  const agy = (await service.discover()).find((record) => record.id === "agy");
  assert.equal(agy.status, "cli");
  assert.equal(agy.modelCatalogStale, true, "조회에 실패해 기본 목록을 쓰는 중이다");
  assert.ok(agy.modelOptions.some((option) => option.effortModels), "기본 목록도 노력 변형을 접은 모양이다");
  assert.deepEqual(agy.models, agy.modelOptions.map((option) => option.id));
});

test("Claude 로그인 확인 출력에서 로그아웃과 API 공급자를 읽고, JSON이 아닌 예전 출력은 종료 코드로만 본다", async () => {
  const claudePath = winPath.join("C:\\Users\\u", ".local", "bin", "claude.exe");
  const discoverWith = async (authStdout) => {
    const { service } = makeService({
      files: new Set([claudePath]),
      probes: (file, args) => {
        if (file !== claudePath) return null;
        if (args[0] === "--version") return "2.1.285 (Claude Code)\n";
        return args[0] === "auth" ? authStdout : null;
      },
      helpText: { [claudePath]: CLAUDE_HELP },
    });
    return (await service.discover()).find((record) => record.id === "claude");
  };
  // 종료 코드가 0이어도 JSON이 로그아웃을 알리면 로그인 필요다.
  const loggedOut = await discoverWith(JSON.stringify({ loggedIn: false, apiProvider: "firstParty" }));
  assert.equal(loggedOut.status, "cli");
  assert.equal(loggedOut.authStatus, "unauthenticated");
  assert.equal(loggedOut.authReason, "Claude 로그인이 필요합니다.");
  const bedrock = await discoverWith(JSON.stringify({ loggedIn: true, apiProvider: " bedrock " }));
  assert.equal(bedrock.authStatus, "authenticated");
  assert.equal(bedrock.authApiProvider, "bedrock");
  // loggedIn 칸이 없는 JSON은 로그아웃이 아니다(로그아웃은 loggedIn: false일 때만).
  const noLoginField = await discoverWith(JSON.stringify({ apiProvider: "vertex" }));
  assert.equal(noLoginField.authStatus, "authenticated");
  assert.equal(noLoginField.authApiProvider, "vertex");
  // 안전한 이름이 아닌 API 공급자와 JSON이 아닌 예전 출력은 공급자를 비운다.
  for (const stdout of [JSON.stringify({ loggedIn: true, apiProvider: "bad provider!" }), "{}", "Logged in as someone"]) {
    const record = await discoverWith(stdout);
    assert.equal(record.authStatus, "authenticated", stdout);
    assert.equal("authApiProvider" in record, false, stdout);
  }
});

// 표시명 우선순위는 toPublicProviders 한 곳에서 정한다. 예전에는 실행에서 확인한 값을
// chat-ipc가 나중에 덧씌워서, 환경변수로 고정한 별칭까지 예전 확인값으로 가려졌다.
test("Claude 별칭 표시명은 환경변수 > CLI가 알려 준 실제 모델 > 실행에서 확인한 값 > CLI 버전 추측 순으로 정한다", async () => {
  const { records, labels } = await discoverClaude({
    env: { ANTHROPIC_DEFAULT_SONNET_MODEL: "claude-sonnet-4-6[1m]" },
  });
  const seenNow = (model) => ({ model, cliVersion: "2.1.285", apiProvider: "firstParty" });

  // CLI가 별칭의 실제 모델을 알려 줬어도 환경변수로 고정한 별칭은 고정한 값이다.
  const reported = records.map((record) => (record.id !== "claude" ? record : {
    ...record,
    modelOptions: record.modelOptions.map((option) => ({ ...option, resolvedModel: `claude-${option.id}-5-6` })),
  }));
  const shown = toPublicProviders(reported, { claudeObservations: { opus: seenNow("claude-opus-5-5") } })
    .find((record) => record.id === "claude").modelOptions;
  assert.equal(shown.find((option) => option.id === "opus").label, "Opus 5.6");
  assert.equal(shown.find((option) => option.id === "sonnet").label, "Sonnet 4.6");

  // 확인한 값이 없으면 추측값이고, 환경변수로 고정한 sonnet은 그 값이다.
  assert.deepEqual(labels(undefined), {
    default: "Claude 기본값 (CLI 설정 따름)",
    fable: "Fable 5.1",
    opus: "Opus 5.5",
    sonnet: "Sonnet 4.6",
    haiku: "Haiku",
  });

  assert.deepEqual(
    labels({
      // 계정·조직 사정으로 추측(5.5)과 다른 모델이 실제로 돌았다면 확인한 값이 맞다.
      opus: seenNow("claude-opus-4-8"),
      // 환경변수로 고정한 뒤에는, 그 전에 확인한 값이 남아 있어도 고정한 값을 보인다.
      sonnet: seenNow("claude-sonnet-5-5"),
      // 추측 표에 없는 계열도 한 번 돌려 보면 버전이 붙는다.
      haiku: seenNow("claude-haiku-4-5-20251001"),
    }),
    {
      default: "Claude 기본값 (CLI 설정 따름)",
      fable: "Fable 5.1",
      opus: "Opus 4.8",
      sonnet: "Sonnet 4.6",
      haiku: "Haiku 4.5",
    }
  );

  // 다른 계열의 모델 id가 섞여 들어오면 근거로 쓰지 않고 추측값으로 돌아간다.
  assert.equal(labels({ opus: seenNow("claude-sonnet-5-5") }).opus, "Opus 5.5");
  // 환경변수 값은 공개 목록에 그대로 실리지 않는다(표시명으로만 쓴다).
  assert.ok(!JSON.stringify(toPublicProviders(records)).includes("[1m]"));
});

// 별칭이 가리키는 모델은 CLI 버전과 API 공급자에 따라 바뀐다. 확인한 값을 맥락 없이
// 믿으면, CLI가 저절로 올라가 opus가 Opus 5.5로 옮겨 간 뒤에도 그 전에 확인한
// "Opus 5"가 다시 돌려 볼 때까지 남는다.
test("실행에서 확인한 값은 그 뒤 CLI·API 공급자가 바뀌어 별칭이 옮겨 갔으면 추측에 자리를 내준다", async () => {
  const { labels } = await discoverClaude({ version: "2.1.285" });
  const opusSeen = (observation) => labels({ opus: observation }).opus;

  // 2.1.279에서 확인했는데 변경 기록상 opus는 2.1.280부터 Opus 5.5를 가리킨다.
  assert.equal(opusSeen({ model: "claude-opus-5", cliVersion: "2.1.279", apiProvider: "firstParty" }), "Opus 5.5");
  // 지금 CLI에서 확인했다면 추측과 달라도(계정·조직 사정) 확인한 값이 맞다.
  assert.equal(opusSeen({ model: "claude-opus-5", cliVersion: "2.1.285", apiProvider: "firstParty" }), "Opus 5");
  // CLI 버전 없이 남은 예전 기록은 언제 확인했는지 모르므로 추측을 따른다.
  assert.equal(opusSeen({ model: "claude-opus-5" }), "Opus 5.5");
  // 다른 API 공급자에서 확인한 값은 매핑이 다르므로 쓰지 않는다.
  assert.equal(opusSeen({ model: "claude-opus-4-8", cliVersion: "2.1.285", apiProvider: "bedrock" }), "Opus 5.5");
  // 추측이 없는 계열은 예전 기록이라도 확인한 값이 유일한 근거다.
  assert.equal(labels({ haiku: { model: "claude-haiku-4-5-20251001" } }).haiku, "Haiku 4.5");

  // Bedrock에서는 추측하지 않고, firstParty에서 확인한 값도 쓰지 않는다.
  const bedrock = await discoverClaude({ version: "2.1.285", apiProvider: "bedrock" });
  assert.equal(
    bedrock.labels({ opus: { model: "claude-opus-5-5", cliVersion: "2.1.285", apiProvider: "firstParty" } }).opus,
    "Opus"
  );

  // 저장할 맥락은 알아볼 수 있는 값만 남긴다.
  assert.deepEqual(
    claudeObservationContext({ cliVersion: "2.1.285 (Claude Code)", apiProvider: "firstParty" }),
    { cliVersion: "2.1.285", apiProvider: "firstParty" }
  );
  assert.deepEqual(claudeObservationContext({ cliVersion: "unknown", apiProvider: "first party" }), {});
  assert.deepEqual(claudeObservationContext(), {});
});

test("Claude firstParty auth 정보는 내부 표시 힌트에만 쓰고 public provider에는 노출하지 않는다", async () => {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const files = new Set([claudePath]);
  const service = createCapabilityService({
    platform: "win32",
    env: WIN_ENV,
    home: "C:\\Users\\u",
    fs: {
      existsSync: (file) => files.has(file),
      statSync: () => ({ mtimeMs: 1, size: 2 }),
    },
    runCommand: async (file, args) => {
      if (file === claudePath && args[0] === "--version") {
        return { ok: true, stdout: "2.1.272 (Claude Code)\\n", stderr: "" };
      }
      if (file === claudePath && args[0] === "auth") {
        return {
          ok: true,
          stdout: JSON.stringify({ loggedIn: true, apiProvider: "firstParty", email: "private@example.com" }),
          stderr: "",
        };
      }
      if (file === claudePath && args[0] === "--help") {
        return { ok: true, stdout: CLAUDE_HELP, stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "" };
    },
    cache: { get: () => null, set: () => {} },
  });
  const claude = toPublicProviders(await service.discover()).find((record) => record.id === "claude");
  assert.deepEqual(
    claude.modelOptions.map((option) => [option.id, option.label]),
    [
      ["default", "Claude 기본값 (CLI 설정 따름)"],
      ["fable", "Fable 5.1"],
      ["opus", "Opus 5"],
      ["sonnet", "Sonnet 5"],
      // haiku는 CLI 버전만으로 가리키는 버전을 단정하지 않아 계열명만 붙는다.
      ["haiku", "Haiku"],
    ]
  );
  assert.ok(!JSON.stringify(claude).includes("firstParty"));
  assert.ok(!JSON.stringify(claude).includes("private@example.com"));
});

test("Claude 로그인 상태는 공개 진단 값으로만 노출되고 계정 정보는 버린다", async () => {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const files = new Set([claudePath]);
  const service = createCapabilityService({
    platform: "win32",
    env: WIN_ENV,
    home: "C:\\Users\\u",
    fs: {
      existsSync: (file) => files.has(file),
      statSync: () => ({ mtimeMs: 1, size: 2 }),
    },
    runCommand: async (file, args) => {
      if (file === claudePath && args[0] === "--version") {
        return { ok: true, stdout: "2.1.198\n", stderr: "" };
      }
      if (file === claudePath && args[0] === "auth") {
        return {
          ok: true,
          stdout: JSON.stringify({ loggedIn: true, email: "private@example.com", token: "secret" }),
          stderr: "",
        };
      }
      return { ok: false, stdout: "", stderr: "" };
    },
    cache: { get: () => null, set: () => {} },
  });
  const publicClaude = toPublicProviders(await service.discover()).find(
    (record) => record.id === "claude"
  );
  assert.equal(publicClaude.authStatus, "authenticated");
  assert.ok(!JSON.stringify(publicClaude).includes("private@example.com"));
  assert.ok(!JSON.stringify(publicClaude).includes("secret"));
});

test("로그인 상태 명령 실패는 CLI 설치 오류와 구분한다", async () => {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const files = new Set([claudePath]);
  const authFailureService = createCapabilityService({
    platform: "win32",
    env: WIN_ENV,
    home: "C:\\Users\\u",
    fs: {
      existsSync: (file) => files.has(file),
      statSync: () => ({ mtimeMs: 1, size: 2 }),
    },
    runCommand: async (file, args) => ({
      ok: file === claudePath && args[0] === "--version",
      stdout: args[0] === "--version" ? "2.1.198\n" : "",
      stderr: "",
    }),
    cache: { get: () => null, set: () => {} },
  });
  const claude = (await authFailureService.discover()).find((record) => record.id === "claude");
  assert.equal(claude.status, "cli");
  assert.equal(claude.authStatus, "unauthenticated");
});

// 시간 초과·실행 실패까지 "로그인 필요"로 적으면, 잠깐 느린 CLI가 참가자에서 빠지고 틀린 안내가 나간다.
test("로그인 확인을 실행하지 못했으면(시간 초과·실행 실패) 로그아웃이 아니라 확인 불가로 둔다", async () => {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const service = createCapabilityService({
    platform: "win32",
    env: WIN_ENV,
    home: "C:\\Users\\u",
    fs: {
      existsSync: (file) => file === claudePath,
      statSync: () => ({ mtimeMs: 1, size: 2 }),
    },
    runCommand: async (file, args) => (file === claudePath && args[0] === "--version"
      ? { ok: true, stdout: "2.1.198\n", stderr: "" }
      : { ok: false, probeFailed: args[0] === "auth", stdout: "", stderr: "" }),
    cache: { get: () => null, set: () => {} },
  });
  const claude = (await service.discover()).find((record) => record.id === "claude");
  assert.equal(claude.status, "cli");
  assert.equal(claude.authStatus, "unknown");
  assert.doesNotMatch(claude.authReason, /로그인이 필요/);
});

test("기본 실행기는 시간 초과·실행 실패만 프로브 실패로 표시하고, 0이 아닌 종료 코드는 표시하지 않는다", async () => {
  const exited = await defaultRunCommand(process.execPath, ["-e", "process.exit(1)"]);
  assert.equal(exited.ok, false);
  assert.equal(Boolean(exited.probeFailed), false);
  const timedOut = await defaultRunCommand(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], { timeoutMs: 200 });
  assert.equal(timedOut.ok, false);
  assert.equal(timedOut.probeFailed, true);
  const missing = await defaultRunCommand(path.join(__dirname, "no-such-cli-for-probe-test"), ["--version"]);
  assert.equal(missing.ok, false);
  assert.equal(missing.probeFailed, true);
});

test("공개 뷰에는 commandPath/needsShell이 절대 포함되지 않는다", async () => {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const files = new Set([claudePath]);
  const { service } = makeService({ files, probes: { [claudePath]: "2.1.198\n" } });
  const records = await service.discover();
  const publicView = toPublicProviders(records);
  const json = JSON.stringify(publicView);
  assert.ok(!json.includes("commandPath"));
  assert.ok(!json.includes("needsShell"));
  assert.ok(!json.includes(claudePath.replace(/\\/g, "\\\\")));
  const claude = publicView.find((record) => record.id === "claude");
  assert.equal(claude.available, true);
  assert.ok(Array.isArray(claude.models));
  assert.ok(claude.permissions.chat.enforcement);
});

test("claude 검증된 모델/노력 옵션이 노출된다", async () => {
  const { service } = makeService({});
  const records = await service.discover();
  const claude = records.find((record) => record.id === "claude");
  // 조회 실패 시 쓰는 기본 목록은 노출 목록(CLAUDE_MODEL_OPTIONS)과 같은 집합이어야
  // 한다. 한쪽에서만 빠진 모델을 골라 둔 사용자는 조용히 다른 모델로 옮겨 간다.
  assert.deepEqual(claude.models, ["default", "fable", "opus", "sonnet", "haiku"]);
  assert.ok(claude.efforts.includes("max"));
  const codex = records.find((record) => record.id === "codex");
  assert.deepEqual(codex.models, ["default"]);
  assert.equal(codex.allowCustomModel, false);
  // 탐색 실패 시 쓰는 대비책 목록. 최신 모델의 상위 단계(max·ultra)까지 고를 수
  // 있어야 한다 — 탐색이 되는 환경에서는 모델별 목록이 알아서 가린다.
  assert.deepEqual(codex.efforts, ["default", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
  const agy = records.find((record) => record.id === "agy");
  assert.equal(agy.permissions["workspace-write"].supported, true);
  // 적용 방식은 agy 1.5.21에서 확인한 만큼만 적는다(providers/agy.js). 읽기 방은 --settings의 규칙이 막고,
  // 대화만 방은 CLI 모드에서 부르지 않는다(API 모드에서만).
  assert.deepEqual(
    Object.fromEntries(Object.entries(agy.permissions).map(([mode, info]) => [mode, info.enforcement])),
    { chat: "unavailable", "workspace-read": "tool-policy", "workspace-write": "sandbox" }
  );
  assert.equal(agy.permissions.chat.supported, false);
  assert.ok(agy.efforts.includes("high"));
  // 같은 모델의 노력 변형(high/medium/low)은 한 줄로 접히고 단계는 노력 선택이 맡습니다.
  const geminiFlash = agy.modelOptions.find((option) => option.id === "gemini-3.6-flash");
  assert.deepEqual(geminiFlash.efforts, ["low", "medium", "high"]);
  assert.equal(geminiFlash.label, "Gemini 3.6 Flash");
  assert.equal(geminiFlash.effortModels.high, "gemini-3.6-flash-high");
  assert.equal(agy.modelOptions.some((option) => option.id === "gemini-3.6-flash-high"), false);
  assert.deepEqual(
    agy.modelOptions.find((option) => option.id === "claude-sonnet-4-6").efforts,
    []
  );
});

test("agy models가 \"이름 + 설명\" 두 열로 출력되어도 모델 이름만 뽑아낸다", async () => {
  // 실제 agy CLI는 `gemini-3.7-flash-high     Gemini 3.7 Flash (High)`처럼
  // 이름 뒤에 공백으로 구분된 설명을 붙여 출력합니다. 줄 전체를 모델 이름으로
  // 취급하면 이런 줄이 통째로 걸러져 새 모델이 목록에서 빠지게 됩니다.
  const agyPath = winPath.join(WIN_ENV.LOCALAPPDATA, "agy", "bin", "agy.exe");
  const files = new Set([agyPath]);
  const cacheStore = {};
  const service = createCapabilityService({
    platform: "win32",
    env: WIN_ENV,
    home: "C:\\Users\\u",
    fs: {
      existsSync: (file) => files.has(file),
      statSync: () => ({ mtimeMs: 5, size: 6 }),
    },
    runCommand: async (file, args) => {
      if (file === agyPath && args[0] === "--version") {
        return { ok: true, stdout: "agy 1.1.10\n", stderr: "" };
      }
      if (file === agyPath && args[0] === "models") {
        return {
          ok: true,
          stdout: [
            "gemini-3.7-flash-high     Gemini 3.7 Flash (High)",
            "gemini-3.7-flash-medium   Gemini 3.7 Flash (Medium)",
            "claude-sonnet-4-6         Claude Sonnet 4.6 (Thinking)",
            "",
          ].join("\n"),
          stderr: "",
        };
      }
      return { ok: false, stdout: "", stderr: "" };
    },
    cache: {
      get: () => cacheStore.value || null,
      set: (value) => {
        cacheStore.value = value;
      },
    },
  });
  const records = await service.discover();
  const agy = records.find((record) => record.id === "agy");
  // 두 열 출력에서 모델 이름만 뽑은 뒤 노력 변형끼리 접힙니다.
  assert.deepEqual(agy.models, ["default", "gemini-3.7-flash", "claude-sonnet-4-6"]);
  assert.deepEqual(
    agy.modelOptions.find((option) => option.id === "gemini-3.7-flash").effortModels,
    { high: "gemini-3.7-flash-high", medium: "gemini-3.7-flash-medium" }
  );
});

test("Codex app-server 카탈로그를 공개 모델과 모델별 노력 목록으로 변환한다", async () => {
  const codexPath = "C:\\tools\\codex.cmd";
  const { service } = makeService({
    whereResults: { codex: `${codexPath}\r\n` },
    probes: { [codexPath]: "codex-cli 0.146.0\n" },
    codexModelProbe: async () => [
      { id: "gpt-5.6-sol", label: "GPT-5.6-Sol", isDefault: true, efforts: ["low", "max"] },
      { id: "gpt-5.6-terra", label: "GPT-5.6-Terra", isDefault: false, efforts: ["medium"] },
    ],
  });
  const codex = (await service.discover()).find((record) => record.id === "codex");
  assert.deepEqual(codex.models, ["default", "gpt-5.6-sol", "gpt-5.6-terra"]);
  assert.deepEqual(codex.modelOptions[0].efforts, ["low", "max"]);
  assert.equal(codex.modelOptions[1].label, "GPT-5.6-Sol");
});

test("agy CLI가 공식 후보 경로에 있으면 PATH 없이도 cli 상태가 된다", async () => {
  const agyPath = winPath.join(WIN_ENV.LOCALAPPDATA, "agy", "bin", "agy.exe");
  const files = new Set([agyPath]);
  const { service, calls } = makeService({
    files,
    probes: { [agyPath]: "agy 1.1.10\n" },
  });
  const records = await service.discover();
  const agy = records.find((record) => record.id === "agy");
  assert.equal(agy.status, "cli");
  assert.equal(agy.version, "agy 1.1.10");
  // where.exe 조회 없이 후보 경로만으로 해석되어야 한다.
  assert.ok(!calls.runs.some((run) => run.file === "where.exe" && run.args[0] === "agy"));
});

test("agy 모델 목록은 `agy models` 프로브로 갱신된다", async () => {
  const agyPath = winPath.join(WIN_ENV.LOCALAPPDATA, "agy", "bin", "agy.exe");
  const files = new Set([agyPath]);
  const cacheStore = {};
  const service = createCapabilityService({
    platform: "win32",
    env: WIN_ENV,
    home: "C:\\Users\\u",
    fs: {
      existsSync: (file) => files.has(file),
      statSync: () => ({ mtimeMs: 5, size: 6 }),
    },
    runCommand: async (file, args) => {
      if (file === agyPath && args[0] === "--version") {
        return { ok: true, stdout: "agy 1.1.10\n", stderr: "" };
      }
      if (file === agyPath && args[0] === "models") {
        return {
          ok: true,
          stdout: "gemini-3.6-flash-high\ngemini-3.1-pro-low\nclaude-sonnet-4-6\n",
          stderr: "",
        };
      }
      return { ok: false, stdout: "", stderr: "" };
    },
    cache: {
      get: () => cacheStore.value || null,
      set: (value) => {
        cacheStore.value = value;
      },
    },
  });
  const records = await service.discover();
  const agy = records.find((record) => record.id === "agy");
  // 목록에는 접힌 모델만 남습니다.
  assert.deepEqual(agy.models, [
    "default",
    "gemini-3.6-flash",
    "gemini-3.1-pro",
    "claude-sonnet-4-6",
  ]);
  // 캐시에도 모델 목록이 함께 저장된다.
  const cached = cacheStore.value[`agy:${agyPath}`];
  assert.ok(Array.isArray(cached.models));
  assert.equal(cached.modelOptionsVersion, AGY_MODEL_OPTIONS_VERSION);
  // 형식은 `규칙 번호:표 지문`이다. 숫자 하나로 되돌리면 표만 고친 캐시 무효화(F168)가 사라진다.
  assert.match(AGY_MODEL_OPTIONS_VERSION, /^\d+:[0-9a-f]{10}$/);
  // CLI에 넘길 변형 id는 effortModels에 보존됩니다.
  assert.deepEqual(
    agy.modelOptions.find((option) => option.id === "gemini-3.6-flash").effortModels,
    { high: "gemini-3.6-flash-high" }
  );
  assert.deepEqual(
    agy.modelOptions.find((option) => option.id === "claude-sonnet-4-6").efforts,
    []
  );
});

test("AGY 노력 변형은 한 줄로 접히고 고정 변형 모델은 그대로 남는다", () => {
  const collapsed = collapseEffortVariants([
    { id: "default", label: "AGY 기본값", efforts: [] },
    { id: "gemini-9-flash-high", label: "Gemini 9 Flash (높음)", efforts: ["high"] },
    { id: "gemini-9-flash-low", label: "Gemini 9 Flash (낮음)", efforts: ["low"] },
    { id: "gemini-9-flash-medium", label: "Gemini 9 Flash (중간)", efforts: ["medium"] },
    { id: "claude-opus-4-6-thinking", label: "Claude Opus 4.6 (Thinking)", efforts: [] },
    // 아직 규칙을 모르는 새 모델은 추측하지 않고 그대로 둡니다.
    { id: "gemini-99-pro-high", label: "gemini-99-pro-high", efforts: [] },
  ]);

  assert.deepEqual(collapsed.map((option) => option.id), [
    "default",
    "gemini-9-flash",
    "claude-opus-4-6-thinking",
    "gemini-99-pro-high",
  ]);
  const flash = collapsed[1];
  assert.equal(flash.label, "Gemini 9 Flash");
  // 노력은 낮음 → 중간 → 높음 순으로 정렬됩니다.
  assert.deepEqual(flash.efforts, ["low", "medium", "high"]);
  assert.deepEqual(flash.effortModels, {
    low: "gemini-9-flash-low",
    medium: "gemini-9-flash-medium",
    high: "gemini-9-flash-high",
  });
});

test("예전 세션이 저장한 변형 id는 모델과 노력 쌍으로 옮겨진다", () => {
  const modelOptions = collapseEffortVariants([
    { id: "gemini-9-flash-high", label: "Gemini 9 Flash (높음)", efforts: ["high"] },
    { id: "gemini-9-flash-low", label: "Gemini 9 Flash (낮음)", efforts: ["low"] },
    { id: "claude-opus-4-6-thinking", label: "Claude Opus 4.6 (Thinking)", efforts: [] },
  ]);

  assert.deepEqual(resolveEffortVariant(modelOptions, "gemini-9-flash-low"), {
    model: "gemini-9-flash",
    effort: "low",
  });
  // 이미 목록에 있는 id는 옮길 것이 없습니다.
  assert.equal(resolveEffortVariant(modelOptions, "gemini-9-flash"), null);
  assert.equal(resolveEffortVariant(modelOptions, "claude-opus-4-6-thinking"), null);
  assert.equal(resolveEffortVariant(modelOptions, ""), null);
});

// 예전 파서가 저장해 둔 목록에는 도움말의 전체 이름 예시(claude-fable-5)가 모델로
// 들어 있다. 형식 버전으로 걸러 내지 않으면 새 파서를 넣어도 사용자는 계속 그
// 옛 고정 버전을 고르게 된다 — 게다가 `claude --help`가 실패하는 환경에서는
// 다시 조회할 기회조차 없어 영영 남는다.
test("예전 형식으로 저장된 모델 목록은 신뢰하지 않는다", async () => {
  const claudePath = "C:\\Users\\u\\.local\\bin\\claude.exe";
  const files = new Set([claudePath]);
  const cacheStore = {
    value: {
      [`claude:${claudePath}`]: {
        mtimeMs: 111,
        size: 222,
        version: "2.1.198",
        probedAt: Date.now(),
        // catalogSchemaVersion 없음 = 예전 형식
        models: ["default", "fable", "claude-fable-5"],
        modelOptions: [
          { id: "default", efforts: ["default"] },
          { id: "fable", efforts: ["default"] },
          { id: "claude-fable-5", efforts: ["default"] },
        ],
      },
    },
  };
  // --help가 실패하는 환경: 캐시를 신뢰하면 되돌릴 방법이 없다.
  const { service } = makeService({ files, probes: { [claudePath]: "2.1.198\n" }, cacheStore });
  const claude = (await service.discover()).find((record) => record.id === "claude");
  assert.equal(
    claude.modelOptions.some((option) => option.id === "claude-fable-5"),
    false,
    "예전 형식 캐시의 고정 버전이 그대로 살아 있으면 안 됩니다"
  );
  assert.deepEqual(claude.models, ["default", "fable", "opus", "sonnet", "haiku"]);
});

// 캐시가 없는 첫 실행에서 조회가 실패하면 기본값만 남는다. 다시 조회할 대상으로
// 표시해 두지 않으면 그 목록이 다음 정기 재확인(1시간)까지 그대로 굳는다.
test("캐시 없이 카탈로그 조회에 실패하면 다시 조회할 대상으로 남는다", async () => {
  const codexPath = "C:\\Users\\u\\.local\\bin\\codex.exe";
  const files = new Set([codexPath]);
  let probeOk = false;
  let clock = 1000;
  const { service } = makeService({
    files,
    whereResults: { codex: `${codexPath}\r\n` },
    probes: { [codexPath]: "codex-cli 0.146.0\n" },
    codexModelProbe: async () => (probeOk
      ? [{ id: "gpt-6", label: "GPT-6", isDefault: true, efforts: ["medium"] }]
      : null),
    cacheStore: {},
    now: () => clock,
  });
  const codex = (await service.discover()).find((record) => record.id === "codex");
  assert.deepEqual(codex.models, ["default"], "조회 실패 시 기본값만 남습니다");
  assert.equal(codex.modelCatalogStale, true, "다시 조회할 대상이어야 합니다");
  assert.equal(service.hasStaleCatalogs(), true);

  // 실패 직후 연달아 찌르지는 않는다.
  probeOk = true;
  assert.equal((await service.refreshStaleCatalogs()).changed, false, "실패 직후에는 쉬어야 합니다");

  // 잠시 뒤에는 다시 시도한다.
  clock += 10 * 60 * 1000;
  const result = await service.refreshStaleCatalogs();
  assert.equal(result.changed, true);
  assert.deepEqual(service.getRecord("codex").models, ["default", "gpt-6"]);
  assert.equal(service.hasStaleCatalogs(), false);
});

// 강제 새로고침 버튼은 연타할 수 있다(화면에 두 개 있고 둘 다 스스로 잠기지 않는다).
// 두 탐지가 겹치면 records는 늦게 끝난 쪽이 이겨, 화면에 돌려준 목록과 실제 실행에
// 쓰는 목록이 달라진다.
test("강제 새로고침이 겹쳐도 탐지는 한 번에 하나씩 돈다", async () => {
  const codexPath = "C:\\Users\\u\\.local\\bin\\codex.exe";
  const files = new Set([codexPath]);
  let inFlight = 0;
  let maxInFlight = 0;
  let round = 0;
  const { service } = makeService({
    files,
    whereResults: { codex: `${codexPath}\r\n` },
    probes: { [codexPath]: "codex-cli 0.146.0\n" },
    codexModelProbe: async () => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
      round += 1;
      return [{ id: `gpt-${round}`, label: `GPT ${round}`, isDefault: true, efforts: ["medium"] }];
    },
  });
  const [a, b] = await Promise.all([
    service.discover({ force: true }),
    service.discover({ force: true }),
  ]);
  assert.equal(maxInFlight, 1, "동시에 두 탐지가 돌면 안 됩니다");
  // 각 호출은 자기 시점의 목록을 돌려주고, 나중에 끝난 쪽이 records를 갖는다.
  // 겹쳐 돌 때처럼 "화면에 준 목록"과 "실행이 쓰는 목록"이 엇갈리지 않는다.
  const live = service.getRecord("codex").models;
  assert.deepEqual(b.find((record) => record.id === "codex").models, live);
  assert.deepEqual(a.find((record) => record.id === "codex").models, ["default", "gpt-1"]);
  assert.deepEqual(live, ["default", "gpt-2"]);
});

test("collapseEffortVariants: 자동 발견한 노력 변형(efforts 표기 없음)도 접미사로 접는다", () => {
  // agy models가 아직 규칙에 없는 신모델을 노력마다 따로 보고하면(efforts 빈 채로
  // 들어와도) 같은 베이스의 변형이 2개 이상이면 한 모델로 접어야 한다. 예전에는
  // efforts가 비었다는 이유로 gemini-3.8-flash-high/-medium/-low가 별도 3줄로 떴다.
  const out = collapseEffortVariants([
    { id: "default", label: "AGY 기본값", efforts: [] },
    { id: "gemini-3.8-flash-high", label: "gemini-3.8-flash-high", efforts: [] },
    { id: "gemini-3.8-flash-medium", label: "gemini-3.8-flash-medium", efforts: [] },
    { id: "gemini-3.8-flash-low", label: "gemini-3.8-flash-low", efforts: [] },
    { id: "gpt-oss-99b-medium", label: "gpt-oss-99b-medium", efforts: [] },
  ]);
  const ids = out.map((o) => o.id);
  assert.ok(ids.includes("gemini-3.8-flash"), "베이스 한 줄로 접힌다");
  assert.equal(ids.includes("gemini-3.8-flash-high"), false, "원시 변형은 목록에서 사라진다");
  const folded = out.find((o) => o.id === "gemini-3.8-flash");
  assert.deepEqual(folded.efforts, ["low", "medium", "high"], "노력은 접미사에서 추론한다");
  assert.deepEqual(folded.effortModels, {
    high: "gemini-3.8-flash-high", medium: "gemini-3.8-flash-medium", low: "gemini-3.8-flash-low",
  });
  // 접미사가 하나뿐인 항목(고정 변형일 수 있음)은 접지 않고 그대로 둔다.
  assert.ok(ids.includes("gpt-oss-99b-medium"), "노력 변형이 하나뿐이면 접지 않는다");
});

test("collapseEffortVariants: 같은 계열이 이미 접혔으면 단일 변형(-high)도 접고 라벨은 베이스로 정리한다", () => {
  // 사용자가 gemini-3.8-flash-high 하나만 추가해도, 같은 gemini-#-flash 계열의
  // 다른 버전(3.7)이 노력으로 접혔으므로 그 계열은 노력을 쓴다는 근거가 된다.
  const out = collapseEffortVariants([
    { id: "gemini-3.7-flash-high", label: "Gemini 3.7 Flash (높음)", efforts: ["high"] },
    { id: "gemini-3.7-flash-low", label: "Gemini 3.7 Flash (낮음)", efforts: ["low"] },
    // 자동 발견/사용자 추가: 라벨이 id와 같고 형제도 없다.
    { id: "gemini-3.8-flash-high", label: "gemini-3.8-flash-high", efforts: [] },
    // 계열 근거가 없는 고정 변형은 그대로 raw로 남는다.
    { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (중간)", efforts: [] },
  ]);
  const ids = out.map((o) => o.id);
  assert.ok(ids.includes("gemini-3.8-flash"), "계열 근거가 있으면 단일 변형도 베이스로 접힌다");
  assert.equal(ids.includes("gemini-3.8-flash-high"), false, "원시 변형은 목록에서 사라진다");
  const folded = out.find((o) => o.id === "gemini-3.8-flash");
  assert.equal(folded.label, "gemini-3.8-flash", "라벨에 노력 접미사가 남지 않는다");
  assert.deepEqual(folded.efforts, ["high"]);
  assert.deepEqual(folded.effortModels, { high: "gemini-3.8-flash-high" });
  // curated 고정 변형(계열 근거 없음)은 접지 않는다.
  assert.ok(ids.includes("gpt-oss-120b-medium"), "계열 근거가 없는 고정 변형은 그대로 둔다");
});

test("자동 발견한 gemini-3.8-flash 노력 변형이 실제 probe 경로에서 한 모델로 접힌다", async () => {
  const agyPath = winPath.join(WIN_ENV.LOCALAPPDATA, "agy", "bin", "agy.exe");
  const files = new Set([agyPath]);
  const cacheStore = {};
  const service = createCapabilityService({
    platform: "win32",
    env: WIN_ENV,
    home: "C:\\Users\\u",
    fs: { existsSync: (file) => files.has(file), statSync: () => ({ mtimeMs: 7, size: 8 }) },
    runCommand: async (file, args) => {
      if (file === agyPath && args[0] === "--version") return { ok: true, stdout: "agy 1.2.0\n", stderr: "" };
      if (file === agyPath && args[0] === "models") {
        return { ok: true, stdout: [
          "gemini-3.8-flash-high     Gemini 3.8 Flash (High)",
          "gemini-3.8-flash-medium   Gemini 3.8 Flash (Medium)",
          "gemini-3.8-flash-low      Gemini 3.8 Flash (Low)",
          "",
        ].join("\n"), stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "" };
    },
    cache: { get: () => cacheStore.value || null, set: (value) => { cacheStore.value = value; } },
  });
  const records = await service.discover();
  const agy = records.find((record) => record.id === "agy");
  assert.deepEqual(agy.models, ["default", "gemini-3.8-flash"], "목록은 접힌 한 줄이다");
  const folded = agy.modelOptions.find((option) => option.id === "gemini-3.8-flash");
  assert.deepEqual(folded.efforts, ["low", "medium", "high"]);
  assert.equal(folded.effortModels.high, "gemini-3.8-flash-high");
  assert.equal(agy.modelOptions.some((option) => option.id === "gemini-3.8-flash-high"), false);
});

// agy 1.2.16이 실제로 내놓는 `agy models` 출력(탭으로 나뉜 두 열)이다. Claude 5.5는
// 노력마다 변형 id를 따로 보고하고, GPT-OSS는 -medium 하나뿐인 고정 변형이다.
const AGY_1_2_16_MODELS = [
  "gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
  "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)",
  "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)",
  "gemini-3.1-pro-high\tGemini 3.1 Pro (High)",
  "gemini-3.1-pro-low\tGemini 3.1 Pro (Low)",
  "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
  "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
  "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
  "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
  "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
  "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
  "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)",
  "",
].join("\n");

function agyServiceReporting(modelsStdout) {
  const agyPath = winPath.join(WIN_ENV.LOCALAPPDATA, "agy", "bin", "agy.exe");
  const files = new Set([agyPath]);
  const cacheStore = {};
  return createCapabilityService({
    platform: "win32",
    env: WIN_ENV,
    home: "C:\\Users\\u",
    fs: { existsSync: (file) => files.has(file), statSync: () => ({ mtimeMs: 9, size: 10 }) },
    runCommand: async (file, args) => {
      if (file === agyPath && args[0] === "--version") return { ok: true, stdout: "1.2.16\n", stderr: "" };
      if (file === agyPath && args[0] === "models") return { ok: true, stdout: modelsStdout, stderr: "" };
      return { ok: false, stdout: "", stderr: "" };
    },
    cache: { get: () => cacheStore.value || null, set: (value) => { cacheStore.value = value; } },
  });
}

test("agy Claude 5.5는 한 모델로 접혀 낮음·중간·높음을 고를 수 있고 GPT-OSS는 고정으로 남는다", async () => {
  const agy = (await agyServiceReporting(AGY_1_2_16_MODELS).discover()).find((record) => record.id === "agy");
  assert.deepEqual(agy.models, [
    "default",
    "gemini-3.8-flash",
    "gemini-3.1-pro",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "gpt-oss-120b-medium",
  ]);
  for (const [id, label] of [["claude-opus-5-5", "Claude Opus 5.5"], ["claude-sonnet-5-5", "Claude Sonnet 5.5"]]) {
    const option = agy.modelOptions.find((entry) => entry.id === id);
    assert.equal(option.label, label);
    assert.deepEqual(option.efforts, ["low", "medium", "high"]);
    assert.deepEqual(option.effortModels, {
      low: `${id}-low`,
      medium: `${id}-medium`,
      high: `${id}-high`,
    });
  }
  // 변형이 하나뿐인 고정 모델은 접히지 않고 노력을 고를 수 없다.
  assert.deepEqual(agy.modelOptions.find((entry) => entry.id === "gpt-oss-120b-medium").efforts, []);
});

// agy 1.5.11이 실제로 내놓는 `agy models` 출력이다. Gemini 4 Neon·Hydrogen은 -xhigh
// 변형까지 보고하고, Argon·Flash는 -high까지다.
const AGY_1_5_11_MODELS = [
  "gemini-4-neon-high\tGemini 4 Neon (High)",
  "gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)",
  "gemini-4-neon-medium\tGemini 4 Neon (Medium)",
  "gemini-4-neon-low\tGemini 4 Neon (Low)",
  "gemini-4-argon-medium\tGemini 4 Argon (Medium)",
  "gemini-4-argon-high\tGemini 4 Argon (High)",
  "gemini-4-argon-low\tGemini 4 Argon (Low)",
  "gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)",
  "gemini-4-hydrogen-xhigh\tGemini 4 Hydrogen (XHigh)",
  "gemini-4-hydrogen-medium\tGemini 4 Hydrogen (Medium)",
  "gemini-4-hydrogen-low\tGemini 4 Hydrogen (Low)",
  "gemini-pro-orchestrator-neon\tOrchestrator (Neon)",
  "gemini-pro-orchestrator-g1-pro\tOrchestrator (Argon)",
  "gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
  "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)",
  "gemini-3.8-flash-low\tGemini 3.8 Flash (Low)",
  "claude-opus-5-5-low\tClaude Opus 5.5 (Low)",
  "claude-opus-5-5-medium\tClaude Opus 5.5 (Medium)",
  "claude-opus-5-5-high\tClaude Opus 5.5 (High)",
  "claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)",
  "claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)",
  "claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)",
  "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)",
  "",
].join("\n");

test("agy의 -xhigh 변형은 별도 모델로 남지 않고 그 모델의 노력 단계로 접힌다", async () => {
  // 예전에는 접는 규칙이 -low/-medium/-high만 알아, gemini-4-neon-xhigh가 노력을 고를 수
  // 없는 별도 모델 한 줄로 떴고 Neon의 노력 선택에는 "매우 높음"이 없었다.
  const agy = (await agyServiceReporting(AGY_1_5_11_MODELS).discover()).find((record) => record.id === "agy");
  assert.deepEqual(agy.models, [
    "default",
    "gemini-4-neon",
    "gemini-4-argon",
    "gemini-4-hydrogen",
    "gemini-pro-orchestrator-neon",
    "gemini-pro-orchestrator-g1-pro",
    "gemini-3.8-flash",
    "claude-opus-5-5",
    "claude-sonnet-5-5",
    "gpt-oss-120b-medium",
  ]);
  for (const id of ["gemini-4-neon", "gemini-4-hydrogen"]) {
    const option = agy.modelOptions.find((entry) => entry.id === id);
    // CLI가 보고한 순서(high, xhigh, medium, low)와 상관없이 낮은 단계부터 놓인다.
    assert.deepEqual(option.efforts, ["low", "medium", "high", "xhigh"]);
    assert.deepEqual(option.effortModels, {
      low: `${id}-low`,
      medium: `${id}-medium`,
      high: `${id}-high`,
      xhigh: `${id}-xhigh`,
    });
  }
  // xhigh를 보고하지 않은 모델에는 그 단계가 생기지 않는다.
  for (const id of ["gemini-4-argon", "gemini-3.8-flash", "claude-opus-5-5"]) {
    assert.deepEqual(agy.modelOptions.find((entry) => entry.id === id).efforts, ["low", "medium", "high"]);
  }
  // 노력 변형이 아닌 모델은 그대로 남는다.
  assert.deepEqual(agy.modelOptions.find((entry) => entry.id === "gemini-pro-orchestrator-neon").efforts, []);
});

test("앱이 아직 모르는 agy 모델은 CLI가 알려 준 표시명을 라벨로 쓴다", async () => {
  // 예전에는 `agy models`의 둘째 칸(표시명)을 버려, 새 모델이 "gemini-4-neon" 같은 원시 id로 보였다.
  const agy = (await agyServiceReporting(AGY_1_5_11_MODELS).discover()).find((record) => record.id === "agy");
  const label = (id) => agy.modelOptions.find((entry) => entry.id === id).label;
  // 접힌 모델은 노력 표기((High)·(XHigh))를 뗀 이름이다.
  assert.equal(label("gemini-4-neon"), "Gemini 4 Neon");
  assert.equal(label("gemini-4-argon"), "Gemini 4 Argon");
  assert.equal(label("gemini-4-hydrogen"), "Gemini 4 Hydrogen");
  assert.equal(label("gemini-3.8-flash"), "Gemini 3.8 Flash");
  // 접히지 않는 모델은 표시명 그대로다. 괄호 안이 노력 단계가 아니면 떼지 않는다.
  assert.equal(label("gemini-pro-orchestrator-neon"), "Orchestrator (Neon)");
  assert.equal(label("gemini-pro-orchestrator-g1-pro"), "Orchestrator (Argon)");
  // 앱이 아는 모델은 정해 둔 한글 라벨을 그대로 쓴다.
  assert.equal(label("claude-opus-5-5"), "Claude Opus 5.5");
  assert.equal(label("gpt-oss-120b-medium"), "GPT-OSS 120B (중간)");
  // models 목록과 캐시에는 id만 남는다.
  assert.ok(agy.models.every((id) => typeof id === "string"));
});

test("agy models에 표시명 칸이 없는 줄은 id를 라벨로 쓴다", async () => {
  const agy = (await agyServiceReporting([
    "gemini-9-xenon-high",
    "gemini-9-xenon-low\t",
    "gemini-9-krypton",
    "gemini-9-radon   Gemini 9 Radon",
    "",
  ].join("\n")).discover()).find((record) => record.id === "agy");
  assert.deepEqual(agy.modelOptions.map((option) => [option.id, option.label]), [
    ["default", "AGY 기본값"],
    ["gemini-9-xenon", "gemini-9-xenon"],
    ["gemini-9-krypton", "gemini-9-krypton"],
    // 탭 없이 공백으로 나뉜 예전 출력 형식도 읽는다.
    ["gemini-9-radon", "Gemini 9 Radon"],
  ]);
});

// 실제 앱은 runCommand가 아니라 spawn으로 `agy models`를 읽는다(파이프가 오래 열려 있어도
// 끊으려고). 위 시험들은 runCommand 경로만 지나므로 spawn 경로를 따로 확인한다.
test("probeAgyModelCatalog(spawn 경로)도 표시명을 함께 읽는다", async () => {
  const { EventEmitter } = require("node:events");
  const spawned = [];
  const spawnFn = (file, args) => {
    spawned.push([file, args]);
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      // 출력은 줄 중간에서 끊겨 여러 조각으로 올 수 있다.
      child.stdout.emit("data", Buffer.from("gemini-4-neon-high\tGemini 4 Ne"));
      child.stdout.emit("data", Buffer.from("on (High)\r\ngemini-4-neon-xhigh\tGemini 4 Neon (XHigh)\r\n"));
      child.emit("close", 0);
    });
    return child;
  };
  const models = await probeAgyModelCatalog("C:\\agy\\agy.exe", false, 2000, { spawnFn });
  assert.deepEqual(spawned, [["C:\\agy\\agy.exe", ["models"]]]);
  assert.deepEqual(models, [
    "default",
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
  ]);
});

test("collapseEffortVariants: 표시명의 (XHigh)·(매우 높음)도 접힌 라벨에서 뗀다", () => {
  const out = collapseEffortVariants([
    { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)", efforts: ["xhigh"] },
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", efforts: ["high"] },
    { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (매우 높음)", efforts: ["xhigh"] },
    { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (낮음)", efforts: ["low"] },
  ]);
  assert.deepEqual(out.map((option) => [option.id, option.label, option.efforts]), [
    ["gemini-4-neon", "Gemini 4 Neon", ["high", "xhigh"]],
    ["gemini-4-hydrogen", "Gemini 4 Hydrogen", ["low", "xhigh"]],
  ]);
});

test("agy models 조회가 실패해도 기본 목록에서 Claude 5.5의 노력을 고를 수 있다", async () => {
  const agyPath = winPath.join(WIN_ENV.LOCALAPPDATA, "agy", "bin", "agy.exe");
  // --version만 응답하고 `agy models`는 실패하는 환경(로그인 전·오프라인).
  const { service } = makeService({
    files: new Set([agyPath]),
    probes: (file, args) => (file === agyPath && args[0] === "--version" ? "1.2.16\n" : ""),
  });
  const agy = (await service.discover()).find((record) => record.id === "agy");
  const opus = agy.modelOptions.find((entry) => entry.id === "claude-opus-5-5");
  assert.equal(opus.label, "Claude Opus 5.5");
  assert.deepEqual(opus.efforts, ["low", "medium", "high"]);
  assert.equal(opus.effortModels.high, "claude-opus-5-5-high");
  assert.equal(agy.modelOptions.some((entry) => entry.id === "claude-opus-5-5-high"), false);
});
