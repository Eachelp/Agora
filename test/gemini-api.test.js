"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  CREDENTIAL_TARGET, createGeminiApiProvider, normalizeKey, pickDefaultModel, thinkingEffortsForModel,
} = require("../src/providers/gemini-api");
const { runGeminiTurn } = require("../src/chat/gemini-api-turn");
const { createWorkspaceFileTools } = require("../src/chat/gemini-file-tools");
const { createCapabilityService, toPublicProvider } = require("../src/providers/provider-capabilities");
const { roomAgentFromCapability } = require("../src/chat/chat-agents");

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

function tempWorkspace() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-gemini-"));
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

test("키가 없으면 참여자는 목록에 오르되 부를 수 없다", async () => {
  const provider = createGeminiApiProvider({ readKey: async () => "", fetch: async () => assert.fail("키 없이 묻지 않는다") });
  const [record] = await provider.records();
  assert.equal(record.id, "gemini-api");
  assert.equal(record.status, "absent");
  assert.equal(toPublicProvider(record).available, false);
});

test("아틀리에 키로 모델을 묻고, 글을 내지 않는 모델은 뺀다", async () => {
  const targets = [];
  const calls = [];
  const provider = createGeminiApiProvider({
    readKey: async (target) => { targets.push(target); return '"AIzaTest"'; },
    fetch: async (url, init) => { calls.push({ url, key: init.headers["x-goog-api-key"] }); return jsonResponse(MODEL_LIST); },
  });
  const [record] = await provider.records();
  assert.deepEqual(targets, [CREDENTIAL_TARGET]);
  assert.equal(calls[0].key, "AIzaTest");
  assert.equal(record.status, "api");
  assert.deepEqual(record.models, ["gemini-3.8-flash", "gemini-4-argon"]);
  assert.equal(record.modelOptions.find((option) => option.isDefault).id, "gemini-3.8-flash");
  assert.ok(!record.aliases.includes("gemini"), "gemini는 AGY의 별칭이다");
  assert.equal(toPublicProvider(record).available, true);
  assert.equal(roomAgentFromCapability(record, {}).available, true);
  assert.equal(roomAgentFromCapability(record, {}).effort, "medium");
  // 캐시 안에서는 다시 묻지 않는다.
  await provider.records();
  assert.equal(calls.length, 1);
});

test("모델 목록을 못 받아도 레코드를 돌려주고 키를 드러내지 않는다", async () => {
  const provider = createGeminiApiProvider({
    readKey: async () => "AIzaSecretKey",
    fetch: async () => jsonResponse({ error: { message: "API key not valid" } }, 400),
  });
  const [record] = await provider.records();
  assert.equal(record.status, "absent");
  assert.ok(!JSON.stringify(record).includes("AIzaSecretKey"));
});

test("탐지 서비스는 extraProviders를 CLI 목록 뒤에 붙이고, 실패해도 CLI 탐지를 막지 않는다", async () => {
  const fake = { id: "gemini-api", status: "api", name: "Gemini API", modelOptions: [], models: [] };
  const base = { runCommand: async () => ({ ok: false, stdout: "", stderr: "" }), env: { PATH: "" }, fs: { existsSync: () => false, statSync: () => null } };
  const service = createCapabilityService({ ...base, extraProviders: async () => [fake] });
  const records = await service.discover({ force: true });
  assert.equal(records.at(-1).id, "gemini-api");
  assert.equal(service.getRecord("gemini-api").status, "api");
  const broken = createCapabilityService({ ...base, extraProviders: async () => { throw new Error("boom"); } });
  const others = await broken.discover({ force: true });
  assert.ok(others.length >= 3);
  assert.equal(broken.getRecord("gemini-api"), null);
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
  assert.ok(!result.error.includes("AIzaSecretKey"));
});

test("@gemini-api·@제미나이는 AGY(@gemini)와 갈린다", () => {
  const { parseMentions } = require("../src/chat/chat-mention");
  const agents = [
    { id: "agy", aliases: ["gemini", "agy", "antigravity"] },
    { id: "gemini-api", aliases: ["gemini-api", "제미나이"] },
  ];
  assert.deepEqual(parseMentions("@gemini-api 이거 봐 줘", agents), ["gemini-api"]);
  assert.deepEqual(parseMentions("@제미나이야 읽어 줘", agents), ["gemini-api"]);
  assert.deepEqual(parseMentions("@gemini 이거", agents), ["agy"]);
});

test("방의 실행 경로(makeRunAgent)는 API 레코드를 프로세스 없이 HTTP로 돌린다", async () => {
  const { createRunAgent } = require("../src/chat/ipc/run-agent");
  const root = tempWorkspace();
  const record = (await createGeminiApiProvider({
    readKey: async () => "k", fetch: async () => jsonResponse(MODEL_LIST),
  }).records())[0];
  const ctx = {
    options: {},
    ensureCapabilityService: () => ({ getRecord: (id) => (id === "gemini-api" ? record : null) }),
    store: { readMeta: () => ({ permissionMode: "workspace-read", agents: {} }), attachmentsDir: () => root },
    canonicalWorkspaceForMeta: () => root,
    geminiApi: { readKey: async () => "k" },
    harnessAdapter: { runTurn: () => assert.fail("CLI 프로세스를 띄우지 않는다") },
  };
  const original = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push({ url, body: JSON.parse(init.body) });
    return jsonResponse({ candidates: [{ content: { role: "model", parts: [{ text: "읽었습니다" }] } }], modelVersion: "gemini-4-argon" });
  };
  try {
    const runAgent = createRunAgent(ctx).makeRunAgent("s1");
    const run = runAgent({ agent: { id: "gemini-api", model: "gemini-4-argon", effort: "low" }, prompt: "봐 줘", runId: 1, attachments: [] });
    const result = await run.promise;
    assert.equal(result.ok, true);
    assert.equal(result.text, "읽었습니다");
    assert.match(bodies[0].url, /gemini-4-argon:generateContent$/);
    assert.equal(bodies[0].body.generationConfig.thinkingConfig.thinkingLevel, "low");
    assert.ok(bodies[0].body.tools, "읽기 방에서는 읽기 도구를 준다");
    // 키를 읽기 전에 중지해도 요청을 보내지 않는다.
    const early = runAgent({ agent: { id: "gemini-api", model: "gemini-4-argon" }, prompt: "x", runId: 2, attachments: [] });
    early.cancel();
    assert.equal((await early.promise).cancelled, true);
    assert.equal(bodies.length, 1);
  } finally {
    globalThis.fetch = original;
  }
});
