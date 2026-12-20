"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  AGORA_CREDENTIAL_TARGET, ATELIER_CREDENTIAL_TARGET, NO_KEY_REASON,
  createGeminiApiProvider, normalizeKey, pickDefaultModel, thinkingEffortsForModel,
} = require("../src/providers/gemini-api");
const { runGeminiTurn } = require("../src/chat/gemini-api-turn");
const { createWorkspaceFileTools } = require("../src/chat/gemini-file-tools");
const { toPublicProvider } = require("../src/providers/provider-capabilities");
const { roomAgentFromCapability } = require("../src/chat/chat-agents");
const agyDef = require("../src/providers/agy").definition;

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

const MODEL_LIST = {
  models: [
    { name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", supportedGenerationMethods: ["generateContent"], thinking: true },
    { name: "models/gemini-4-argon", displayName: "Gemini 4 Argon", supportedGenerationMethods: ["generateContent"], thinking: true },
    { name: "models/gemini-embedding-2", supportedGenerationMethods: ["embedContent"] },
    { name: "models/gemini-3.1-flash-image", supportedGenerationMethods: ["generateContent"] },
  ],
};

// 가짜 자격 증명 저장소. 실제 저장소처럼 값을 JSON으로 감싸 두고(windows-credential.js), 없는 항목은 거절한다.
function fakeCredentials(initial = {}) {
  const store = new Map(Object.entries(initial).map(([target, value]) => [target, JSON.stringify(value)]));
  const calls = [];
  return {
    calls,
    store,
    read: async (target) => {
      calls.push(["read", target]);
      if (!store.has(target)) throw new Error("자격 증명 작업에 실패했습니다.");
      return store.get(target);
    },
    write: async (target, value, username) => {
      calls.push(["write", target, username]);
      store.set(target, JSON.stringify(value));
    },
    delete: async (target) => {
      calls.push(["delete", target]);
      store.delete(target);
    },
  };
}

// 만든 임시 워크스페이스는 파일의 시험이 모두 끝나면 지운다.
const tempRoots = [];
test.after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

function tempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-gemini-"));
  tempRoots.push(root);
  fs.mkdirSync(path.join(root, "src"));
  fs.writeFileSync(path.join(root, "src", "app.js"), "const answer = 42;\nmodule.exports = answer;\n");
  fs.writeFileSync(path.join(root, ".env"), "SECRET=shh\n");
  fs.mkdirSync(path.join(root, "node_modules", "x"), { recursive: true });
  fs.writeFileSync(path.join(root, "node_modules", "x", "index.js"), "const answer = 0;\n");
  return root;
}

test("키 정규화·사고 단계·기본 모델", () => {
  assert.equal(normalizeKey('"AIzaTest"'), "AIzaTest");
  assert.equal(normalizeKey("  AIzaTest \n"), "AIzaTest");
  assert.deepEqual(thinkingEffortsForModel("gemini-4-argon"), ["low", "medium", "high"]);
  assert.deepEqual(thinkingEffortsForModel("gemini-3.5-flash"), ["minimal", "low", "medium", "high"]);
  assert.deepEqual(thinkingEffortsForModel("gemini-2.5-pro"), []);
  assert.equal(pickDefaultModel([{ id: "gemini-4-argon" }, { id: "gemini-3.7-flash" }, { id: "gemini-3.8-flash" }]), "gemini-3.8-flash");
  assert.equal(pickDefaultModel([{ id: "gemini-4-argon" }]), "gemini-4-argon");
});

test("키가 없으면 API 모드의 Gemini는 agy 자리에 있되 부를 수 없고, 키 넣는 곳을 알린다", async () => {
  const provider = createGeminiApiProvider({ credentials: fakeCredentials(), fetch: async () => assert.fail("키 없이 묻지 않는다") });
  const record = await provider.record(agyDef);
  assert.equal(record.id, "agy");
  assert.equal(record.name, "Gemini");
  assert.equal(record.status, "absent");
  assert.equal(record.connection, "api-key");
  assert.equal(record.reason, NO_KEY_REASON);
  assert.match(record.reason, /설정 > 계정/);
  assert.equal(toPublicProvider(record).available, false);
  assert.deepEqual(await provider.keyStatus(), { source: "none" });
});

test("아틀리에 키로 모델을 묻고, 글을 내지 않는 모델은 뺀다. 이름·색·별칭은 AGY 정의를 따른다", async () => {
  const credentials = fakeCredentials({ [ATELIER_CREDENTIAL_TARGET]: "AIzaTest" });
  const calls = [];
  const provider = createGeminiApiProvider({
    credentials,
    fetch: async (url, init) => { calls.push({ url, key: init.headers["x-goog-api-key"] }); return jsonResponse(MODEL_LIST); },
  });
  const record = await provider.record(agyDef);
  assert.deepEqual(credentials.calls.map((call) => call[1]), [AGORA_CREDENTIAL_TARGET, ATELIER_CREDENTIAL_TARGET], "Agora 항목을 먼저 본다");
  assert.equal(calls[0].key, "AIzaTest");
  assert.equal(record.status, "api");
  assert.equal(record.color, agyDef.color);
  assert.deepEqual(record.aliases, [...agyDef.aliases]);
  assert.ok(record.aliases.includes("제미나이"));
  assert.ok(!record.aliases.includes("gemini-api"));
  assert.deepEqual(record.models, ["gemini-3.8-flash", "gemini-4-argon"]);
  assert.equal(record.modelOptions.find((option) => option.isDefault).id, "gemini-3.8-flash");
  assert.equal(toPublicProvider(record).available, true);
  assert.equal(roomAgentFromCapability(record, {}).available, true);
  assert.equal(roomAgentFromCapability(record, {}).effort, "medium");
  assert.deepEqual(await provider.keyStatus(), { source: "atelier" });
  // 캐시 안에서는 다시 묻지 않는다.
  await provider.record(agyDef);
  assert.equal(calls.length, 1);
});

test("Agora에 저장한 키가 아틀리에 키보다 먼저다", async () => {
  const credentials = fakeCredentials({ [AGORA_CREDENTIAL_TARGET]: "AIzaOwn", [ATELIER_CREDENTIAL_TARGET]: "AIzaAtelier" });
  const keys = [];
  const provider = createGeminiApiProvider({ credentials, fetch: async (url, init) => { keys.push(init.headers["x-goog-api-key"]); return jsonResponse(MODEL_LIST); } });
  await provider.record(agyDef);
  assert.deepEqual(keys, ["AIzaOwn"]);
  assert.deepEqual(await provider.keyStatus(), { source: "agora" });
  assert.equal(await provider.readKey(), "AIzaOwn");
});

test("모델 목록을 못 받아도 레코드를 돌려주고 키를 드러내지 않는다", async () => {
  const provider = createGeminiApiProvider({
    credentials: fakeCredentials({ [ATELIER_CREDENTIAL_TARGET]: "AIzaSecretKey" }),
    fetch: async () => jsonResponse({ error: { message: "API key not valid: AIzaSecretKey" } }, 400),
  });
  const record = await provider.record(agyDef);
  assert.equal(record.status, "absent");
  assert.match(record.reason, /모델 목록을 받지 못했습니다/);
  assert.ok(!JSON.stringify(record).includes("AIzaSecretKey"));
});

test("키 저장은 모델 목록으로 먼저 확인하고 Agora 항목에만 쓴다. 상태는 출처만 돌려준다", async () => {
  const credentials = fakeCredentials({ [ATELIER_CREDENTIAL_TARGET]: "AIzaAtelier" });
  const keys = [];
  const provider = createGeminiApiProvider({ credentials, fetch: async (url, init) => { keys.push(init.headers["x-goog-api-key"]); return jsonResponse(MODEL_LIST); } });
  assert.deepEqual(await provider.keyStatus(), { source: "atelier" });
  const reads = credentials.calls.length;
  await provider.keyStatus();
  assert.equal(credentials.calls.length, reads, "출처는 들고 있다가 다시 읽지 않는다");

  const saved = await provider.saveKey("  AIzaNewKey  ");
  assert.deepEqual(saved, { source: "agora", modelCount: 2 });
  assert.ok(!JSON.stringify(saved).includes("AIzaNewKey"));
  assert.deepEqual(keys, ["AIzaNewKey"], "저장 전에 입력한 키로 묻는다");
  assert.deepEqual(credentials.calls.filter((call) => call[0] === "write"), [["write", AGORA_CREDENTIAL_TARGET, "agora"]]);
  assert.equal(credentials.store.get(ATELIER_CREDENTIAL_TARGET), JSON.stringify("AIzaAtelier"), "아틀리에 항목은 그대로다");
  assert.deepEqual(await provider.keyStatus(), { source: "agora" }, "저장 뒤에는 출처를 다시 읽는다");

  await provider.clearKey();
  assert.deepEqual(credentials.calls.filter((call) => call[0] === "delete"), [["delete", AGORA_CREDENTIAL_TARGET]]);
  assert.deepEqual(await provider.keyStatus(), { source: "atelier" });
  // 아틀리에가 자기 키를 지워도 들고 있던 출처는 그대로다. 설정 창을 열 때(refresh) 다시 읽는다.
  credentials.store.delete(ATELIER_CREDENTIAL_TARGET);
  assert.deepEqual(await provider.keyStatus(), { source: "atelier" });
  assert.deepEqual(await provider.keyStatus({ refresh: true }), { source: "none" });
  for (const call of credentials.calls) {
    if (call[0] !== "read") assert.notEqual(call[1], ATELIER_CREDENTIAL_TARGET, "아틀리에 항목에 쓰거나 지우지 않는다");
  }
});

test("확인되지 않는 키는 저장하지 않고, 까닭에 키를 담지 않는다", async () => {
  const credentials = fakeCredentials();
  const provider = createGeminiApiProvider({ credentials, fetch: async () => jsonResponse({ error: { message: "API key not valid: AIzaBadKey" } }, 400) });
  await assert.rejects(provider.saveKey("AIzaBadKey"), (error) => {
    assert.match(error.message, /저장하지 않았습니다/);
    assert.ok(!error.message.includes("AIzaBadKey"));
    return true;
  });
  await assert.rejects(provider.saveKey("   "), /키를 입력하세요/);
  await assert.rejects(provider.saveKey("AIza Bad"), /형식/);
  assert.equal(credentials.calls.filter((call) => call[0] === "write").length, 0);
});

test("자격 증명 저장을 지원하지 않는 운영체제에서는 깨지지 않고 까닭을 보인다", async () => {
  const unsupported = () => Promise.reject(new Error("이 플랫폼(sunos)에서는 보안 자격 증명 저장을 지원하지 않습니다."));
  const provider = createGeminiApiProvider({
    credentials: { read: unsupported, write: unsupported, delete: unsupported },
    fetch: async () => jsonResponse(MODEL_LIST),
  });
  assert.deepEqual(await provider.keyStatus(), { source: "none" });
  assert.equal((await provider.record(agyDef)).status, "absent");
  await assert.rejects(provider.saveKey("AIzaGood"), (error) => {
    assert.match(error.message, /키를 저장하지 못했습니다: .*지원하지 않습니다/);
    assert.ok(!error.message.includes("AIzaGood"));
    return true;
  });
  await assert.rejects(provider.clearKey(), /지우지 못했습니다: .*지원하지 않습니다/);
});

test("API 모드는 Gemini(agy) 정의에만 켜지고 앱 설정을 따른다", () => {
  let mode = false;
  const provider = createGeminiApiProvider({ getMode: () => mode, setMode: (value) => { mode = value; } });
  assert.equal(provider.providerId, "agy");
  assert.equal(provider.isEnabled("agy"), false);
  provider.setModeEnabled(true);
  assert.equal(mode, true);
  assert.equal(provider.isEnabled("agy"), true);
  assert.equal(provider.isEnabled("claude"), false);
  assert.equal(provider.modeEnabled(), true);
});

// 기본은 API 모드다(사용자 결정 2026-12-18). main.js는 settings.json의 geminiApiMode를 그대로 넘긴다.
test("API 모드는 설정 값이 없으면 켜지고, 직접 끈(false) 사용자만 CLI 모드다", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-api-default-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const { readSettingsFile, writeSettingsFile } = require("../src/settings-file");
  const modeFor = (file) => createGeminiApiProvider({ getMode: () => readSettingsFile(file).geminiApiMode });

  const fresh = modeFor(path.join(dir, "new", "settings.json"));
  assert.equal(fresh.modeEnabled(), true, "새 프로필(설정 파일 없음)");
  assert.equal(fresh.isEnabled("agy"), true);

  const old = path.join(dir, "old.json");
  writeSettingsFile(old, { fontSize: 15 });
  assert.equal(modeFor(old).modeEnabled(), true, "기존 프로필(값 없음)");

  const off = path.join(dir, "off.json");
  writeSettingsFile(off, { fontSize: 15, geminiApiMode: false });
  assert.equal(modeFor(off).modeEnabled(), false, "기존 프로필(false)");
  assert.equal(modeFor(off).isEnabled("agy"), false);

  const on = path.join(dir, "on.json");
  writeSettingsFile(on, { geminiApiMode: true });
  assert.equal(modeFor(on).modeEnabled(), true);
});

// 사용자 문서가 바뀐 기본값(API 모드)과 CLI 모드의 한계(읽기·쓰기 방에서만, 대화만 방 불가, 약관·계정 정지 위험)를 말한다.
test("사용 안내·설치 가이드는 API 모드가 기본이고 CLI 모드는 읽기·쓰기 방에서만 쓴다고 말한다", () => {
  const root = path.join(__dirname, "..");
  for (const file of ["사용-안내.md", "설치-가이드.md"]) {
    const text = fs.readFileSync(path.join(root, file), "utf8");
    assert.match(text, /기본으로 \*\*API 모드\*\*/, file);
    assert.match(text, /CLI 모드[^\n]*읽기·쓰기 방에서만[^\n]*대화만[^\n]*부를 수 없습니다/, file);
    assert.match(text, /Antigravity 약관[^\n]*계정이 정지될 수 있습니다/, file);
    assert.doesNotMatch(text, /Gemini는 기본으로 Antigravity `agy` CLI/, file);
  }
});

test("대화 전용에서는 도구를 보내지 않는다", async () => {
  const bodies = [];
  const turn = runGeminiTurn({
    key: "k", model: "gemini-3.8-flash", effort: "high", prompt: "안녕", permissionMode: "chat", workspace: tempWorkspace(),
    fetch: async (url, init) => {
      bodies.push(JSON.parse(init.body));
      return jsonResponse({ candidates: [{ content: { role: "model", parts: [{ text: "생각", thought: true }, { text: "반갑습니다" }] } }] });
    },
  });
  const result = await turn.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "반갑습니다");
  assert.equal(bodies[0].tools, undefined);
  assert.equal(bodies[0].generationConfig.thinkingConfig.thinkingLevel, "high");
  assert.match(bodies[0].systemInstruction.parts[0].text, /수정하거나 명령을 실행할 수 없습니다/);
});

test("읽기 권한에서는 도구를 부르고 결과를 되돌려 보낸 뒤 답한다", async () => {
  const root = tempWorkspace();
  const bodies = [];
  const events = [];
  const replies = [
    { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "search_files", args: { query: "answer" } }, thoughtSignature: "sig" }] } }] },
    { candidates: [{ content: { role: "model", parts: [{ functionCall: { name: "read_file", args: { file: ".env" } } }] } }] },
    { candidates: [{ content: { role: "model", parts: [{ text: "answer는 42입니다." }] } }], usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } },
  ];
  const turn = runGeminiTurn({
    key: "k", model: "gemini-4-argon", effort: "default", prompt: "answer 값은?", permissionMode: "workspace-write", workspace: root,
    emitEvent: (event) => events.push(event),
    fetch: async (url, init) => { bodies.push(JSON.parse(init.body)); return jsonResponse(replies.shift()); },
  });
  const result = await turn.promise;
  assert.equal(result.ok, true);
  assert.equal(result.output.toolCalls, 2);
  assert.deepEqual(bodies[0].tools[0].functionDeclarations.map((tool) => tool.name), ["list_files", "read_file", "search_files"]);
  assert.equal(bodies[0].generationConfig, undefined);
  // 모델 차례를 서명째 되돌려 보낸다.
  assert.equal(bodies[1].contents[1].parts[0].thoughtSignature, "sig");
  const hits = bodies[1].contents[2].parts[0].functionResponse.response.hits;
  assert.deepEqual([...new Set(hits.map((hit) => hit.file))], ["src/app.js"], "node_modules는 찾지 않는다");
  assert.match(bodies[2].contents[4].parts[0].functionResponse.response.error, /비밀값/);
  assert.deepEqual(events.filter((event) => event.kind === "tool-started").map((event) => event.tool), ["search_files", "read_file"]);
});

test("파일 도구는 워크스페이스 밖과 비밀 파일을 막는다", () => {
  const root = tempWorkspace();
  const tools = createWorkspaceFileTools({ root });
  assert.throws(() => tools.readFile({ file: "../outside.txt" }), /찾지 못했습니다|밖은/);
  assert.throws(() => tools.readFile({ file: path.join(root, "src", "app.js") }), /상대 경로/);
  assert.throws(() => tools.readFile({ file: ".env" }), /비밀값/);
  assert.match(tools.readFile({ file: "src/app.js" }).text, /answer = 42/);
  const listed = tools.listFiles().files.map((entry) => entry.path);
  assert.ok(listed.includes("src/app.js"));
  assert.ok(!listed.some((entry) => entry.startsWith("node_modules")));
});

test("중지하면 요청을 끊고 중지됨으로 끝난다", async () => {
  const turn = runGeminiTurn({
    key: "k", model: "gemini-3.8-flash", prompt: "길게", permissionMode: "chat",
    fetch: (url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
    }),
  });
  setTimeout(() => turn.cancel(), 10);
  const result = await turn.promise;
  assert.equal(result.cancelled, true);
});

test("HTTP 오류는 실패로 돌려주고 키를 담지 않는다", async () => {
  const turn = runGeminiTurn({
    key: "AIzaSecretKey", model: "gemini-3.8-flash", prompt: "x", permissionMode: "chat",
    fetch: async () => jsonResponse({ error: { message: "quota" } }, 429),
  });
  const result = await turn.promise;
  assert.equal(result.ok, false);
  assert.match(result.error, /한도/);
  assert.equal(result.rateLimited, true, "한도 넘기기 제안(room/limit-handoff.js)이 Gemini 한도도 알아본다");
  assert.ok(!result.error.includes("AIzaSecretKey"));
});

test("@gemini·@agy·@제미나이는 모두 Gemini(agy) 한 참여자다", () => {
  const { parseMentions } = require("../src/chat/chat-mention");
  const agents = [{ id: "agy", aliases: [...agyDef.aliases] }, { id: "claude", aliases: ["claude"] }];
  assert.deepEqual(parseMentions("@제미나이야 읽어 줘", agents), ["agy"]);
  assert.deepEqual(parseMentions("@gemini 이거", agents), ["agy"]);
  assert.deepEqual(parseMentions("@agy 이거", agents), ["agy"]);
  assert.deepEqual(parseMentions("@gemini-api 이거", agents), [], "옛 별칭은 없다");
});

test("키를 찾은 항목을 기억해 다음에는 그 항목부터 읽고, 저장·지우기나 키가 사라지면 처음 순서로 다시 찾는다", async () => {
  const credentials = fakeCredentials({ [ATELIER_CREDENTIAL_TARGET]: "AIzaAtelier" });
  const provider = createGeminiApiProvider({ credentials, fetch: async () => jsonResponse(MODEL_LIST) });
  const reads = () => credentials.calls.filter((call) => call[0] === "read").map((call) => call[1]);
  assert.equal(await provider.readKey(), "AIzaAtelier");
  assert.deepEqual(reads(), [AGORA_CREDENTIAL_TARGET, ATELIER_CREDENTIAL_TARGET]);
  credentials.calls.length = 0;
  assert.equal(await provider.readKey(), "AIzaAtelier");
  assert.deepEqual(reads(), [ATELIER_CREDENTIAL_TARGET], "아틀리에 키를 쓰는 사람도 차례마다 한 번만 읽는다");

  await provider.saveKey("AIzaOwn");
  credentials.calls.length = 0;
  assert.equal(await provider.readKey(), "AIzaOwn", "저장 뒤에는 기억을 비우고 Agora 항목부터 본다");
  assert.deepEqual(reads(), [AGORA_CREDENTIAL_TARGET]);

  // 기억한 항목에서 키가 사라지면(다른 곳에서 지움) 다른 항목을 본다.
  credentials.store.delete(AGORA_CREDENTIAL_TARGET);
  credentials.calls.length = 0;
  assert.equal(await provider.readKey(), "AIzaAtelier");
  assert.deepEqual(reads(), [AGORA_CREDENTIAL_TARGET, ATELIER_CREDENTIAL_TARGET]);
});

test("지휘 AI 프롬프트는 API 모드 참가자가 읽기만 한다는 것을 알린다(대화 전용 방에서는 적지 않는다)", () => {
  const { buildAgentPrompt } = require("../src/chat/chat-prompt");
  const agents = [
    { id: "claude", name: "Claude", aliases: ["claude"], connection: "cli" },
    { id: "agy", name: "Gemini", aliases: ["gemini"], connection: "api-key" },
  ];
  const prompt = (permissionMode) => buildAgentPrompt({
    agent: agents[0], agents, messages: [], permissionMode, orchestration: { role: "lead", leadId: "claude" },
  });
  assert.match(prompt("workspace-write"), /@agy은\(는\) 파일을 읽기만 하고 고치거나 명령을 실행하지 못합니다/);
  assert.match(prompt("workspace-read"), /@agy은\(는\) 파일을 읽기만/, "지휘 AI만 읽기 전용인 쓰기 방에서도 알린다");
  assert.doesNotMatch(prompt("chat"), /읽기만 하고 고치거나/);
  const cliOnly = buildAgentPrompt({
    agent: agents[0], agents: [agents[0], { ...agents[1], connection: "cli" }], messages: [], permissionMode: "workspace-write",
    orchestration: { role: "lead", leadId: "claude" },
  });
  assert.doesNotMatch(cliOnly, /읽기만 하고 고치거나/);
});

test("모델 목록 조회가 한 번 실패해도 마지막으로 받은 목록으로 부를 수 있게 두고(오래됨 표시), 키가 없어지면 키 없음이다", async () => {
  const credentials = fakeCredentials({ [ATELIER_CREDENTIAL_TARGET]: "AIzaTest" });
  let failing = false;
  let clock = 0;
  const provider = createGeminiApiProvider({
    credentials,
    now: () => clock,
    fetch: async () => (failing ? jsonResponse({ error: { message: "backend unavailable" } }, 503) : jsonResponse(MODEL_LIST)),
  });
  assert.equal((await provider.record(agyDef)).status, "api");
  failing = true;
  clock += 11 * 60 * 1000; // 모델 목록 캐시(10분)가 지났다.
  const stale = await provider.record(agyDef);
  assert.equal(stale.status, "api", "마지막 목록으로 계속 부를 수 있다");
  assert.deepEqual(stale.models, ["gemini-3.8-flash", "gemini-4-argon"]);
  assert.equal(stale.catalogStale, true);
  assert.match(stale.reason, /마지막으로 받은 목록/);
  const forced = await provider.record(agyDef, { force: true });
  assert.equal(forced.status, "api", "다시 탐지(force)도 같다");
  // 키가 없어지면(아틀리에에서 지움) 마지막 목록이 있어도 키 없음이다.
  credentials.store.delete(ATELIER_CREDENTIAL_TARGET);
  provider.invalidate();
  assert.equal((await provider.record(agyDef, { force: true })).status, "absent");
  // 지운 뒤 처음 받는 실패는 마지막 목록이 없어 부를 수 없음이다.
  failing = true;
  await provider.saveKey("AIzaNew").catch(() => {});
  assert.equal((await provider.record(agyDef, { force: true })).status, "absent");
});
