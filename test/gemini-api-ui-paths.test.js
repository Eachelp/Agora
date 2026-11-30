"use strict";
// Gemini API 레코드를 실제 화면 경로에 통과시킨다. gemini-api.test.js는 레코드·차례만 보고 진단·외부 주소·방 참가자
// 경로를 지나지 않아서, "API 레코드를 모르는 CLI 전용 분기"(진단의 실행 오류, [설치 안내] 거절, 방에서 빠짐)를 놓쳤다.
// 레코드는 손으로 만들지 않고 gemini-api.js가 만든 것을 쓴다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { createGeminiApiProvider } = require("../src/providers/gemini-api");
const { createCapabilityService } = require("../src/providers/provider-capabilities");
const { toDiagnostic, isHealthy } = require("../src/providers/provider-diagnostics");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { rendererDeclarations, rendererSection } = require("./source-helpers.cjs");

const MODEL_LIST = {
  models: [
    { name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", supportedGenerationMethods: ["generateContent"], thinking: true },
  ],
};

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

function readyProvider() {
  return createGeminiApiProvider({ readKey: async () => "AIzaTest", fetch: async () => jsonResponse(MODEL_LIST) });
}

function keylessProvider() {
  return createGeminiApiProvider({ readKey: async () => "", fetch: async () => assert.fail("키 없이 묻지 않는다") });
}

async function recordOf(provider) {
  const [record] = await provider.records();
  return record;
}

// 진단 창 함수(doctor.js)를 화면 묶음에서 이름으로 골라 vm에서 돌린다. renderDoctor는 아주 작은 가짜 DOM 위에서 돈다.
function fakeElement(tag) {
  const element = {
    tagName: tag,
    children: [],
    textContent: "",
    className: "",
    dataset: {},
    attributes: {},
    classList: { toggle() {}, add() {} },
    append(...nodes) { element.children.push(...nodes); },
    setAttribute(name, value) { element.attributes[name] = value; },
    addEventListener(type, handler) { element[`on${type}`] = handler; },
  };
  return element;
}

function loadDoctor(diagnostics) {
  const doctorList = fakeElement("div");
  const opened = [];
  const context = {
    diagnostics,
    doctorList,
    doctorSummary: fakeElement("p"),
    document: { createElement: fakeElement },
    window: { chatApi: { openExternal: (url) => { opened.push(url); return Promise.resolve({ ok: true }); } } },
    call: (promise) => promise,
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("doctorStatus", "renderDoctor"), context);
  return { context, doctorList, opened };
}

function buttonsOf(item) {
  const actions = item.children.find((child) => child.className === "doctor-item-actions");
  return actions ? actions.children : [];
}

test("준비된 Gemini API 레코드는 진단에서 준비됨이고 API 키·읽기 전용을 알린다", async () => {
  const diagnostic = toDiagnostic(await recordOf(readyProvider()));
  assert.equal(diagnostic.connection, "api-key");
  assert.equal(diagnostic.installed, true);
  assert.equal(diagnostic.loggedIn, true);
  assert.equal(diagnostic.errorCode, null);
  assert.equal(diagnostic.model, "gemini-3.8-flash", "API 레코드도 기본 모델을 알린다");
  assert.equal(isHealthy(diagnostic), true);

  const { context, doctorList } = loadDoctor([diagnostic]);
  const status = context.doctorStatus(diagnostic);
  assert.equal(status.tone, "ready");
  assert.equal(status.label, "준비됨");
  assert.match(status.detail, /API 키 확인됨/);
  assert.match(status.detail, /읽기 전용/);
  assert.doesNotMatch(status.detail, /CLI/);

  context.renderDoctor();
  assert.equal(doctorList.children.length, 1);
  assert.equal(buttonsOf(doctorList.children[0]).length, 0, "준비됐으면 해결 단추가 없다");
});

test("키가 없거나 모델 목록을 못 받은 Gemini API는 설치가 아니라 키 문제로 보이고 [키 발급 안내]를 단다", async () => {
  const keyless = await recordOf(keylessProvider());
  const failing = await recordOf(createGeminiApiProvider({
    readKey: async () => "AIzaTest",
    fetch: async () => jsonResponse({ error: { message: "API key not valid" } }, 400),
  }));
  for (const record of [keyless, failing]) {
    const diagnostic = toDiagnostic(record);
    assert.equal(diagnostic.connection, "api-key");
    assert.equal(diagnostic.installed, false);
    assert.equal(diagnostic.errorCode, "api-key-missing");
    assert.equal(diagnostic.message, record.reason, "레코드의 까닭을 그대로 보인다");

    const { context, doctorList, opened } = loadDoctor([diagnostic]);
    const status = context.doctorStatus(diagnostic);
    assert.equal(status.label, "키 필요");
    assert.equal(status.detail, record.reason);
    assert.doesNotMatch(`${status.label} ${status.detail}`, /CLI|설치|실행 오류/);

    context.renderDoctor();
    const [button] = buttonsOf(doctorList.children[0]);
    assert.equal(button.textContent, "키 발급 안내");
    button.onclick();
    assert.deepEqual(opened, ["https://aistudio.google.com/apikey"]);
  }
});

test("CLI 공급자의 진단 표시는 그대로다", () => {
  const cli = {
    id: "codex", name: "GPT", status: "absent", reason: "Codex CLI가 필요합니다.",
    installUrl: "https://developers.openai.com/codex/cli", loginCommand: "codex login",
  };
  const diagnostic = toDiagnostic(cli);
  assert.equal(diagnostic.connection, "cli");
  assert.equal(diagnostic.errorCode, "cli-not-found");
  const { context, doctorList } = loadDoctor([diagnostic]);
  assert.equal(context.doctorStatus(diagnostic).label, "설치 필요");
  context.renderDoctor();
  assert.equal(buttonsOf(doctorList.children[0])[0].textContent, "설치 안내");
});

test("부를 수 없는 API 참여자의 짧은 사유는 'CLI 없음'이 아니라 '키 없음'이다", () => {
  const body = rendererSection("function agentUnavailableReason(agent) {", "function closeMentionPopup(");
  const context = { agents: [] };
  vm.createContext(context);
  vm.runInContext(body, context);
  assert.equal(context.agentUnavailableShort({ id: "gemini-api", available: false, connection: "api-key" }), "키 없음");
  assert.equal(context.agentUnavailableShort({ id: "codex", available: false, connection: "cli" }), "CLI 없음");
});

// 실제 탐지 서비스(CLI 프로브만 막음)에 Gemini API 공급자를 붙여 채팅 기능을 세운다.
async function makeFeature(geminiApi, extraOptions = {}) {
  const capabilities = createCapabilityService({
    runCommand: async () => ({ ok: false, stdout: "", stderr: "" }),
    env: { PATH: "" },
    fs: { existsSync: () => false, statSync: () => { throw new Error("없음"); } },
    cache: { get: () => null, set() {} },
    extraProviders: (options) => geminiApi.records(options),
  });
  const handlers = new Map();
  const opened = [];
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-gemini-ui-")));
  const feature = createChatFeature({
    electron: {
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} },
      dialog: {},
      BrowserWindow: class BrowserWindow {},
      shell: { openExternal: async (url) => { opened.push(url); } },
    },
    storeRoot: root,
    capabilities,
    geminiApi,
    ...extraOptions,
  });
  feature.registerIpcHandlers();
  return {
    capabilities, opened, root,
    invoke: (channel, input = {}) => handlers.get(channel)({}, input),
    quit: () => feature.shutdown(),
  };
}

test("외부 주소 열기는 탐지된 모든 레코드의 installUrl을 받고, 그 밖의 주소는 거절한다", async (t) => {
  const { capabilities, opened, invoke, quit, root } = await makeFeature(keylessProvider());
  t.after(() => {
    quit();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const records = await capabilities.discover();
  assert.ok(records.some((record) => record.id === "gemini-api"), "Gemini API 레코드가 탐지 목록에 있다");
  const urls = records.map((record) => record.installUrl).filter(Boolean);
  assert.ok(urls.includes("https://aistudio.google.com/apikey"));
  for (const url of urls) {
    const result = await invoke("chat:open-external", { url });
    assert.equal(result.ok, true, `${url}을 열어야 한다: ${result.error}`);
  }
  assert.deepEqual(opened, urls);

  for (const url of [
    "https://example.com/",
    "https://aistudio.google.com/apikey/",
    "https://aistudio.google.com/apikey?x=1",
    "https://aistudio.google.com/",
    "http://aistudio.google.com/apikey",
  ]) {
    const result = await invoke("chat:open-external", { url });
    assert.equal(result.ok, false, `${url}은 거절해야 한다`);
    assert.match(result.error, /허용되지 않은 외부 주소/);
  }
  assert.equal(opened.length, urls.length);
});

test("탐지된 API 참여자는 방 참가자에 든다(defs만 돌면 빠진다)", async (t) => {
  const { invoke, quit, root } = await makeFeature(readyProvider());
  t.after(() => {
    quit();
    fs.rmSync(root, { recursive: true, force: true });
  });
  const state = await invoke("chat:state");
  assert.equal(state.ok, true, state.error);
  const agent = state.session.agents.find((entry) => entry.id === "gemini-api");
  assert.ok(agent, "Gemini API가 방 참가자 목록에 있어야 한다");
  assert.equal(agent.available, true);
  assert.equal(agent.connection, "api-key");
  assert.equal(state.diagnostics.find((entry) => entry.provider === "gemini-api").installed, true);
});

test("방에서 @gemini-api를 부르면 프로세스 없이 HTTP 한 차례로 답한다", async (t) => {
  const app = await makeFeature(readyProvider(), {
    harnessAdapter: { runTurn: () => assert.fail("API 참여자는 CLI 프로세스를 띄우지 않는다") },
  });
  t.after(() => {
    app.quit();
    fs.rmSync(app.root, { recursive: true, force: true });
  });
  const original = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push({ url: String(url), body: JSON.parse(init.body) });
    return jsonResponse({ candidates: [{ content: { role: "model", parts: [{ text: "안녕하세요" }] } }], modelVersion: "gemini-3.8-flash" });
  };
  t.after(() => { globalThis.fetch = original; });

  const before = await app.invoke("chat:state");
  const sent = await app.invoke("chat:send", { sessionId: before.activeSessionId, text: "@gemini-api 안녕" });
  assert.equal(sent.ok, true, sent.error);
  const replyOf = (state) => (state.session?.messages || [])
    .find((message) => message.authorType === "agent" && message.author === "gemini-api");
  const started = Date.now();
  let reply = null;
  while (!(reply = replyOf(await app.invoke("chat:state")))) {
    if (Date.now() - started > 3000) throw new Error("Gemini API 답을 기다리다 시간이 지났다");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.match(reply.text, /안녕하세요/);
  assert.equal(bodies.length, 1);
  assert.match(bodies[0].url, /gemini-3.8-flash:generateContent$/);
});
