"use strict";
// Gemini(@agy)의 API 모드를 실제 탐지 서비스에 통과시킨다. 켜져 있는 동안 agy 실행 파일을 한 번도 띄우지 않는지,
// CLI 모델 목록 캐시를 읽거나 쓰지 않는지, 토글이 앞서 시작한 탐지에 덮이지 않는지, 다른 모드에서 고른 모델이
// 실행 직전에 지금 모드의 값으로 풀리는지를 본다. 레코드는 손으로 만들지 않고 gemini-api.js와 탐지 서비스가 만든 것을 쓴다.
const test = require("node:test");
const assert = require("node:assert/strict");

const { createGeminiApiProvider, ATELIER_CREDENTIAL_TARGET, PERMISSIONS } = require("../src/providers/gemini-api");
const { createCapabilityService, resolveEffortVariant } = require("../src/providers/provider-capabilities");
const { migrateEffortVariant, resolvedEffort, roomAgentFromCapability } = require("../src/chat/chat-agents");
const { isFixedAgyModel } = require("../src/providers/agy");
const { createRunAgent } = require("../src/chat/ipc/run-agent");
const { rendererDeclarations } = require("./source-helpers.cjs");
const vm = require("node:vm");

const MODEL_LIST = {
  models: ["gemini-3.8-flash", "gemini-4-argon", "gemini-2.5-pro"].map((id) => ({
    name: `models/${id}`, displayName: id, supportedGenerationMethods: ["generateContent"], thinking: !id.startsWith("gemini-2"),
  })),
};

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

function credentialsWith(key) {
  return {
    read: async (target) => {
      if (target === ATELIER_CREDENTIAL_TARGET && key) return JSON.stringify(key);
      throw new Error("없음");
    },
    write: async () => assert.fail("탐지는 키를 쓰지 않는다"),
    delete: async () => assert.fail("탐지는 키를 지우지 않는다"),
  };
}

function apiProvider({ mode, key = "AIzaTest" }) {
  return createGeminiApiProvider({
    credentials: credentialsWith(key),
    fetch: async () => jsonResponse(MODEL_LIST),
    getMode: () => mode.on,
    setMode: (value) => { mode.on = value; },
  });
}

const mentionsAgy = (file, args) => /agy|antigravity/i.test([file, ...(args || [])].join(" "));

// agy와 관련된 명령이 하나라도 불리면 실패하는 실행기. 다른 CLI는 없는 것으로 답한다.
function strictRunner() {
  const calls = [];
  return {
    calls,
    run: async (file, args) => {
      calls.push([file, ...args].join(" "));
      if (mentionsAgy(file, args)) assert.fail(`API 모드에서 agy 명령을 불렀다: ${file} ${args.join(" ")}`);
      return { ok: false, stdout: "", stderr: "" };
    },
  };
}

// agy CLI가 설치돼 있는 것처럼 답하는 실행기(CLI 모드 시험용). delayAgyMs만큼 agy 응답을 늦출 수 있다.
function agyCliRunner({ delayAgyMs = 0 } = {}) {
  const calls = [];
  return {
    calls,
    run: async (file, args) => {
      calls.push([file, ...args].join(" "));
      if (file === "which") return args[0] === "agy" ? { ok: true, stdout: "/fake/bin/agy\n", stderr: "" } : { ok: false, stdout: "", stderr: "" };
      if (file === "/fake/bin/agy") {
        if (delayAgyMs) await new Promise((resolve) => setTimeout(resolve, delayAgyMs));
        return { ok: true, stdout: args[0] === "--version" ? "agy 1.4.0\n" : "", stderr: "" };
      }
      return { ok: false, stdout: "", stderr: "" };
    },
  };
}

const AGY_CLI_MODELS = ["default", "gemini-3.8-flash-low", "gemini-3.8-flash-high", "gpt-oss-120b-medium"];

function service({ mode, runner, paused = true, cache, agyModelProbe, provider }) {
  return createCapabilityService({
    platform: "linux",
    env: { PATH: "" },
    home: "/home/none",
    fs: { existsSync: () => false, statSync: () => { throw new Error("없음"); } },
    runCommand: runner.run,
    agyModelProbe: agyModelProbe || (async () => assert.fail("API 모드에서 agy models를 불렀다")),
    agyAccessPaused: paused,
    cache: cache || { get: () => null, set() {} },
    apiMode: provider || apiProvider({ mode }),
  });
}

test("API 모드에서는 탐지·강제 탐지·재확인·배경 갱신·한 정의 갱신 어디서도 agy를 띄우지 않는다(일시 중지 여부와 상관없이)", async () => {
  for (const paused of [true, false]) {
    const mode = { on: true };
    const runner = strictRunner();
    const svc = service({ mode, runner, paused });
    for (const step of [
      () => svc.discover(),
      () => svc.discover({ force: true }),
      () => svc.discover({ recheck: true }),
      () => svc.refreshStaleCatalogs(),
      () => svc.refreshProvider("agy", { force: true }),
      () => svc.refreshProvider("agy"),
    ]) await step();
    const record = svc.getRecord("agy");
    assert.equal(record.connection, "api-key", `paused=${paused}`);
    assert.equal(record.status, "api");
    assert.equal(record.name, "Gemini");
    assert.equal(record.commandPath, null);
    assert.deepEqual(svc.getRecords().map((entry) => entry.id), ["claude", "codex", "agy"], "참여자는 셋이다");
    assert.ok(runner.calls.length > 0, "다른 CLI 탐지는 그대로 돈다");
    assert.ok(!runner.calls.some((call) => /agy/.test(call)));
  }
});

test("API 레코드는 CLI 모델 목록 캐시(agy:경로)를 읽지도 쓰지도 않는다", async () => {
  const seeded = {
    "agy:/fake/bin/agy": {
      mtimeMs: 1, size: 1, version: "agy 1.4.0", models: ["cached-cli-model"], modelOptions: [{ id: "cached-cli-model", label: "x", efforts: [] }],
      probedAt: Date.now(), catalogSchemaVersion: 3,
    },
  };
  const sets = [];
  const cache = { get: () => seeded, set: (value) => sets.push(value) };
  const svc = service({ mode: { on: true }, runner: strictRunner(), cache });
  await svc.discover({ force: true });
  await svc.refreshProvider("agy", { force: true });
  assert.ok(!svc.getRecord("agy").models.includes("cached-cli-model"));
  assert.deepEqual(sets, [], "캐시에 아무것도 쓰지 않는다");
  assert.deepEqual(Object.keys(seeded), ["agy:/fake/bin/agy"]);
  assert.deepEqual(seeded["agy:/fake/bin/agy"].models, ["cached-cli-model"]);
});

test("토글은 앞서 시작한 탐지가 끝나길 기다린 뒤 지금 모드로 다시 만들어, 옛 모드 레코드에 덮이지 않는다", async () => {
  const mode = { on: false };
  const runner = agyCliRunner({ delayAgyMs: 40 });
  const svc = service({ mode, runner, paused: true });
  const first = svc.discover();
  // agy CLI 확인(--version)이 도는 사이에 API 모드로 바꾼다.
  await new Promise((resolve) => setTimeout(resolve, 15));
  mode.on = true;
  const refreshed = svc.refreshProvider("agy", { force: true });
  await first;
  await refreshed;
  assert.equal(svc.getRecord("agy").connection, "api-key");
  assert.equal(svc.getRecord("agy").status, "api");
  // 끄면 다시 CLI 탐지(지금은 일시 중지)로 돌아간다.
  mode.on = false;
  await svc.refreshProvider("agy", { force: true });
  assert.equal(svc.getRecord("agy").status, "paused");
  assert.equal(svc.getRecord("agy").connection, undefined);
});

// P 검수 지적 4: 대체 레코드가 agy 정의의 권한 표(CLI 모드, 대화만 미지원)를 실으면 API 모드인데도 대화만 방에서
// "API 모드에서만"이라고 말하게 된다.
test("API 레코드를 만들다 던져도 대체 레코드는 API 모드 권한 표를 싣는다", async () => {
  const provider = { isEnabled: () => true, record: async () => { throw new Error("깨짐"); } };
  const svc = service({ mode: { on: true }, runner: strictRunner(), provider });
  await svc.discover();
  const record = svc.getRecord("agy");
  assert.equal(record.connection, "api-key");
  assert.match(record.reason, /Gemini API 상태를 확인하지 못했습니다: 깨짐/);
  assert.equal(record.permissions, PERMISSIONS);
});

test("노력 접기 함수는 API 모델 id를 건드리지 않는다", async () => {
  const svc = service({ mode: { on: true }, runner: strictRunner() });
  await svc.discover();
  const record = svc.getRecord("agy");
  const options = record.modelOptions;
  for (const id of ["gemini-3.8-flash", "gemini-4-argon", "gemini-2.5-pro"]) {
    assert.equal(resolveEffortVariant(options, id), null);
    assert.deepEqual(migrateEffortVariant(record, { model: id, effort: "high" }), { model: id, effort: "high" });
    assert.equal(isFixedAgyModel(id, options.find((option) => option.id === id)), false);
  }
  assert.equal(resolvedEffort(record, "gemini-4-argon", "high"), "high");
  assert.equal(resolvedEffort(record, "gemini-2.5-pro", "high"), "default", "2.x는 사고 단계가 없다");
  // 화면의 접기(foldSavedModel)도 API 목록에서는 저장값을 그대로 둔다.
  const context = {};
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("foldSavedModel"), context);
  assert.deepEqual({ ...context.foldSavedModel(options, "gemini-4-argon", "low") }, { model: "gemini-4-argon", effort: "low" });
});

test("세션에 저장된 다른 모드의 모델은 방 참가자에서 지금 모드의 값으로 풀리고 저장값은 그대로다", async () => {
  const mode = { on: true };
  const cliProbe = async () => AGY_CLI_MODELS;
  const svc = service({ mode, runner: agyCliRunner(), paused: false, agyModelProbe: cliProbe });
  await svc.discover();
  const apiRecord = svc.getRecord("agy");
  // AGY 변형 id가 저장된 세션 → API 모드: API 기본 모델로.
  const savedCli = Object.freeze({ model: "gemini-3.8-flash-high", effort: "high" });
  const inApi = roomAgentFromCapability(apiRecord, savedCli);
  assert.equal(inApi.model, "gemini-3.8-flash");
  assert.ok(["low", "medium", "high"].includes(inApi.effort));
  // API 모델 id가 저장된 세션 → CLI 모드: CLI 목록의 기본값으로.
  mode.on = false;
  await svc.refreshProvider("agy", { force: true });
  const cliRecord = svc.getRecord("agy");
  assert.equal(cliRecord.status, "cli");
  const savedApi = Object.freeze({ model: "gemini-4-argon", effort: "low" });
  const inCli = roomAgentFromCapability(cliRecord, savedApi);
  assert.ok(cliRecord.modelOptions.some((option) => option.id === inCli.model), `CLI 목록에 있는 모델이어야 한다: ${inCli.model}`);
  assert.notEqual(inCli.model, "gemini-4-argon");
  // 저장된 CLI 변형 id는 CLI 모드에서 원래대로 접힌다.
  assert.deepEqual([roomAgentFromCapability(cliRecord, savedCli).model, roomAgentFromCapability(cliRecord, savedCli).effort], ["gemini-3.8-flash", "high"]);
});

// 실행 직전(makeRunAgent)의 정리: 지휘 모델·기록 담당 설정처럼 방 참가자를 거치지 않고 덧씌우는 값도 지금 모드로 풀린다.
function runAgentFor(svc, { harness = [], fetchBodies = [], room = { permissionMode: "chat" } } = {}) {
  const ctx = {
    options: {},
    ensureCapabilityService: () => svc,
    store: { readMeta: () => ({ ...room, agents: {} }), attachmentsDir: () => "/none", runtimeChatDir: () => "/none" },
    canonicalWorkspaceForMeta: (meta) => meta.workspace || null,
    resolveHardOutputLimit: () => null,
    geminiApi: { readKey: async () => "AIzaTest" },
    harnessAdapter: {
      runTurn: ({ invocation }) => {
        harness.push(invocation.argv);
        return { promise: Promise.resolve({ ok: true, text: "네" }), cancel() {} };
      },
    },
  };
  return createRunAgent(ctx).makeRunAgent("s1");
}

test("실행 직전에 다른 모드의 모델 값을 지금 모드로 풀어, API 모드는 HTTP로만, CLI 모드는 CLI가 아는 모델로만 돈다", async (t) => {
  const mode = { on: true };
  const svc = service({ mode, runner: agyCliRunner(), paused: false, agyModelProbe: async () => AGY_CLI_MODELS });
  await svc.discover();
  const original = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return jsonResponse({ candidates: [{ content: { role: "model", parts: [{ text: "네" }] } }] });
  };
  t.after(() => { globalThis.fetch = original; });
  const harness = [];
  const room = { permissionMode: "chat" };
  const run = runAgentFor(svc, { harness, room });

  // API 모드 + CLI에서 고른 변형 id(지휘 모델로 저장된 값 등).
  const apiResult = await run({ agent: { id: "agy", model: "gpt-oss-120b-medium", effort: "high" }, prompt: "안녕", runId: 1, attachments: [] }).promise;
  assert.equal(apiResult.ok, true);
  assert.match(urls[0], /\/gemini-3\.8-flash:generateContent$/);
  assert.equal(harness.length, 0, "API 모드는 프로세스를 띄우지 않는다");

  // CLI 모드 + API에서 고른 모델 id. CLI 모드 agy는 대화만 방에서 부르지 않으므로 읽기 방에서 돌린다.
  Object.assign(room, { permissionMode: "workspace-read", workspace: "/ws" });
  mode.on = false;
  await svc.refreshProvider("agy", { force: true });
  await run({ agent: { id: "agy", model: "gemini-4-argon", effort: "low" }, prompt: "안녕", runId: 2, attachments: [] }).promise;
  const argv = harness.at(-1);
  const model = argv[argv.indexOf("--model") + 1];
  assert.ok(argv.includes("--model"));
  assert.notEqual(model, "gemini-4-argon");
  assert.ok(AGY_CLI_MODELS.includes(model), `CLI가 아는 모델이어야 한다: ${model}`);
  // CLI 변형 id는 그대로 CLI로 간다.
  await run({ agent: { id: "agy", model: "gemini-3.8-flash-high", effort: "default" }, prompt: "안녕", runId: 3, attachments: [] }).promise;
  assert.equal(harness.at(-1)[harness.at(-1).indexOf("--model") + 1], "gemini-3.8-flash-high");
  assert.equal(urls.length, 1, "CLI 모드는 HTTP를 부르지 않는다");
});
