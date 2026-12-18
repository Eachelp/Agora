"use strict";
// Gemini(@agy)의 API 모드를 실제 화면·IPC·방 경로에 통과시킨다. 레코드는 손으로 만들지 않고 gemini-api.js와 실제 탐지
// 서비스가 만든 것을 쓴다(1단계에서 손으로 만든 레코드 시험이 진단·외부 주소·방 참가 버그를 놓쳤다).
// 자격 증명은 가짜 저장소만 쓴다. 이 PC의 실제 자격 증명 저장소에는 닿지 않는다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const { ATELIER_CREDENTIAL_TARGET, KEY_URL, createGeminiApiProvider } = require("../src/providers/gemini-api");
const { createCapabilityService } = require("../src/providers/provider-capabilities");
const { toDiagnostic, isHealthy } = require("../src/providers/provider-diagnostics");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { rendererDeclarations, rendererSection } = require("./source-helpers.cjs");

const SECRET = "AIzaUiPathSecret";
const MODEL_LIST = {
  models: [
    { name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", supportedGenerationMethods: ["generateContent"], thinking: true },
    { name: "models/gemini-4-argon", displayName: "Gemini 4 Argon", supportedGenerationMethods: ["generateContent"], thinking: true },
  ],
};

function jsonResponse(body, status = 200) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(body) };
}

function credentials(key) {
  return {
    read: async (target) => {
      if (key && target === ATELIER_CREDENTIAL_TARGET) return JSON.stringify(key);
      throw new Error("없음");
    },
    write: async () => assert.fail("이 시험은 키를 쓰지 않는다"),
    delete: async () => assert.fail("이 시험은 키를 지우지 않는다"),
  };
}

function provider({ mode, key = SECRET, listStatus = 200 }) {
  return createGeminiApiProvider({
    credentials: credentials(key),
    fetch: async () => (listStatus === 200 ? jsonResponse(MODEL_LIST) : jsonResponse({ error: { message: "API key not valid" } }, listStatus)),
    getMode: () => mode.on,
    setMode: (value) => { mode.on = value; },
  });
}

// 실제 탐지 서비스. 다른 CLI는 없고, API 모드일 때 agy 명령을 부르면 실패한다.
function capabilityService(geminiApi, mode) {
  return createCapabilityService({
    platform: "linux",
    env: { PATH: "" },
    home: "/home/none",
    fs: { existsSync: () => false, statSync: () => { throw new Error("없음"); } },
    runCommand: async (file, args) => {
      if (mode.on && /agy/.test([file, ...args].join(" "))) assert.fail("API 모드에서 agy를 불렀다");
      return { ok: false, stdout: "", stderr: "" };
    },
    agyModelProbe: async () => assert.fail("agy models를 불렀다"),
    agyAccessPaused: true,
    cache: { get: () => null, set() {} },
    apiMode: geminiApi,
  });
}

async function makeFeature(t, { mode, geminiApi = provider({ mode }), extraOptions = {}, root } = {}) {
  const handlers = new Map();
  const opened = [];
  const sent = [];
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { send: (channel, payload) => sent.push({ channel, payload }) };
      for (const name of ["show", "focus", "restore", "on", "once", "setMenuBarVisibility", "loadFile", "close"]) this[name] = () => {};
      this.isDestroyed = () => false;
      this.isMinimized = () => false;
    }
  }
  const storeRoot = root || fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-gemini-ui-")));
  const capabilities = capabilityService(geminiApi, mode);
  const feature = createChatFeature({
    electron: {
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {}, send() {} },
      dialog: { async showOpenDialog() { return { canceled: true, filePaths: [] }; } },
      BrowserWindow: FakeBrowserWindow,
      shell: { openExternal: async (url) => { opened.push(url); } },
    },
    storeRoot,
    capabilities,
    geminiApi,
    harnessAdapter: { runTurn: () => assert.fail("API 모드 Gemini는 CLI 프로세스를 띄우지 않는다") },
    ...extraOptions,
  });
  feature.registerIpcHandlers();
  feature.openWindow();
  t.after(() => {
    feature.shutdown();
    if (!root) fs.rmSync(storeRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const invoke = (channel, input = {}) => handlers.get(channel)({}, input);
  return { feature, capabilities, geminiApi, opened, sent, root: storeRoot, invoke };
}

// 실행 차례마다 Gemini REST 호출을 가짜로 받는다. replies의 글을 차례로 돌려준다(마지막 글은 되풀이).
function stubGenerate(t, replies = ["안녕하세요"]) {
  const original = globalThis.fetch;
  const bodies = [];
  let gate = null;
  globalThis.fetch = async (url, init) => {
    bodies.push({ url: String(url), body: JSON.parse(init.body), key: init.headers["x-goog-api-key"] });
    if (gate) await gate.promise;
    const text = replies.length > 1 ? replies.shift() : replies[0];
    return jsonResponse({ candidates: [{ content: { role: "model", parts: [{ text }] } }], modelVersion: "gemini-3.8-flash" });
  };
  t.after(() => { globalThis.fetch = original; });
  return {
    bodies,
    hold() { gate = Promise.withResolvers(); },
    release() { gate?.resolve(); gate = null; },
  };
}

async function waitFor(check, timeoutMs = 3000) {
  const started = Date.now();
  for (;;) {
    if (await check()) return;
    if (Date.now() - started > timeoutMs) throw new Error("기다리다 시간이 지났다");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const agentReplies = async (app, author = "agy") => (await app.invoke("chat:state")).session.messages
  .filter((message) => message.authorType === "agent" && message.author === author);

// 진단 창 함수(doctor.js)를 화면 묶음에서 이름으로 골라 vm에서 돌린다. renderDoctor는 아주 작은 가짜 DOM 위에서 돈다.
function fakeElement(tag) {
  const element = {
    tagName: tag, children: [], textContent: "", className: "", dataset: {}, attributes: {},
    classList: { toggle() {}, add() {} },
    append(...nodes) { element.children.push(...nodes); },
    setAttribute(name, value) { element.attributes[name] = value; },
    addEventListener(type, handler) { element[`on${type}`] = handler; },
    focus() {},
  };
  return element;
}

function loadDoctor(diagnostics) {
  const doctorList = fakeElement("div");
  const opened = [];
  const settings = [];
  const context = {
    diagnostics, doctorList, doctorSummary: fakeElement("p"),
    document: { createElement: fakeElement },
    window: { chatApi: {
      openExternal: (url) => { opened.push(url); return Promise.resolve({ ok: true }); },
      openSettings: (section) => settings.push(section),
    } },
    call: (promise) => promise,
    closeDoctor: () => {},
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("doctorStatus", "renderDoctor"), context);
  return { context, doctorList, opened, settings };
}

const buttonsOf = (item) => item.children.find((child) => child.className === "doctor-item-actions")?.children || [];

async function diagnosticsFor(mode, options = {}) {
  const geminiApi = provider({ mode, ...options });
  return (await capabilityService(geminiApi, mode).discover()).map(toDiagnostic);
}

test("환경 진단은 Gemini 한 줄이다: 모드 꺼짐은 CLI 표시, 켜짐은 준비됨(읽기 전용) 또는 키 필요와 [키 입력]·[키 발급 안내]", async () => {
  const off = await diagnosticsFor({ on: false });
  assert.deepEqual(off.map((entry) => entry.provider), ["claude", "codex", "agy"]);
  assert.equal(off.find((entry) => entry.provider === "agy").connection, "cli");

  const ready = (await diagnosticsFor({ on: true })).find((entry) => entry.provider === "agy");
  assert.equal(ready.name, "Gemini");
  assert.equal(ready.connection, "api-key");
  assert.equal(isHealthy(ready), true);
  const readyUi = loadDoctor([ready]);
  const readyStatus = readyUi.context.doctorStatus(ready);
  assert.equal(readyStatus.tone, "ready");
  assert.equal(readyStatus.label, "준비됨");
  assert.match(readyStatus.detail, /API 키 확인됨 · 읽기 전용/);
  readyUi.context.renderDoctor();
  assert.equal(buttonsOf(readyUi.doctorList.children[0]).length, 0);

  for (const options of [{ key: "" }, { listStatus: 400 }]) {
    const missing = (await diagnosticsFor({ on: true }, options)).find((entry) => entry.provider === "agy");
    const ui = loadDoctor([missing]);
    const status = ui.context.doctorStatus(missing);
    assert.equal(status.label, "키 필요");
    assert.doesNotMatch(`${status.label} ${status.detail}`, /CLI|설치|실행 오류/);
    ui.context.renderDoctor();
    const buttons = buttonsOf(ui.doctorList.children[0]);
    assert.deepEqual(buttons.map((button) => button.textContent), ["키 입력", "키 발급 안내"]);
    buttons[0].onclick();
    assert.deepEqual(ui.settings, ["accounts"], "[키 입력]은 설정의 계정 탭을 연다");
    buttons[1].onclick();
    assert.deepEqual(ui.opened, [KEY_URL]);
    assert.ok(!JSON.stringify(missing).includes(SECRET));
  }
});

test("팝오버의 API 모드 토글은 저장을 요청하고, 키가 없을 때의 [키 입력]은 설정의 계정 탭을 연다", async () => {
  const requests = [];
  const settings = [];
  const context = {
    document: { createElement: fakeElement },
    makeField: (label, control) => ({ label, control }),
    call: (promise) => promise,
    window: { chatApi: {
      setGeminiApiMode: async (enabled) => { requests.push(enabled); return { ok: true, providers: [{ id: "agy", apiMode: { enabled } }], diagnostics: [] }; },
      openSettings: (section) => settings.push(section),
    } },
    renderHeader() {}, renderDoctor() {}, closePopover() {},
    doctorBackdrop: { hidden: true }, popover: { hidden: true }, agentChips: { querySelector: () => null },
    providers: [], diagnostics: [],
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("makeApiModeField", "makeApiKeyActions"), context);
  const field = context.makeApiModeField("agy", { id: "agy", apiMode: { enabled: false } }).children[0];
  assert.equal(field.label, "API 모드");
  assert.equal(field.control.checked, false);
  field.control.checked = true;
  await field.control.onchange();
  assert.deepEqual(requests, [true]);
  assert.equal(context.providers[0].apiMode.enabled, true, "응답의 새 목록을 화면 상태에 넣는다");
  const actions = context.makeApiKeyActions();
  const keyButton = actions.children[1].children[0];
  assert.equal(keyButton.textContent, "키 입력");
  keyButton.onclick();
  assert.deepEqual(settings, ["accounts"]);
  // 토글은 참여 토글처럼 '부를 수 있을 때만'으로 막지 않는다. 일시 중지·키 없음에서 빠져나오는 길이다.
  const popoverCode = rendererSection("function openAgentPopover(", "async function configureAgent(");
  assert.match(popoverCode, /if \(provider\.apiMode\) root\.append\(makeApiModeField\(agentId, provider\)\);/);
});

// 항목 P-3: API 모드에서 CLI 모드로 바꿀 때 한 번 짧게 알린다. 켜기는 바로 저장하고, 끄기는 같은 패널 안의 확인을 거친다.
test("API 모드를 끌 때는 CLI 모드에서 되는 방·안 되는 방과 약관·계정 정지 위험을 한 번 알리고, 확인해야 바꾼다", async () => {
  const requests = [];
  const context = {
    document: { createElement: fakeElement },
    makeField: (label, control) => ({ label, control }),
    call: (promise) => promise,
    window: { chatApi: {
      setGeminiApiMode: async (enabled) => { requests.push(enabled); return { ok: true, providers: [{ id: "agy", apiMode: { enabled } }], diagnostics: [] }; },
    } },
    renderHeader() {}, renderDoctor() {},
    doctorBackdrop: { hidden: true }, popover: { hidden: true }, agentChips: { querySelector: () => null },
    providers: [], diagnostics: [],
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("makeApiModeField"), context);
  const box = context.makeApiModeField("agy", { id: "agy", apiMode: { enabled: true } });
  const [field, notice] = box.children;
  assert.equal(field.control.checked, true);
  assert.equal(notice.hidden, true, "처음에는 알림이 없다");
  const [text, actions] = notice.children;
  const [cancel, confirm] = actions.children;

  field.control.checked = false;
  await field.control.onchange();
  assert.deepEqual(requests, [], "끄기는 확인 전에는 저장하지 않는다");
  assert.equal(field.control.checked, true, "확인 전까지 체크는 지금 설정(켜짐)이다");
  assert.equal(notice.hidden, false);
  assert.match(text.textContent, /읽기·쓰기 방/);
  assert.match(text.textContent, /대화만/);
  assert.match(text.textContent, /Antigravity 약관/);
  assert.match(text.textContent, /정지/);
  assert.ok(text.textContent.length <= 140, "짧게 알린다: " + text.textContent.length);

  cancel.onclick();
  assert.equal(notice.hidden, true);
  assert.deepEqual(requests, [], "취소하면 바꾸지 않는다");

  field.control.checked = false;
  await field.control.onchange();
  await confirm.onclick();
  assert.deepEqual(requests, [false], "확인하면 CLI 모드로 저장한다");
  assert.equal(notice.hidden, true);
});

test("일시 중지 팝오버는 까닭을 한 번만 적는다", () => {
  const popoverCode = rendererSection("function openAgentPopover(", "function makeApiModeField(");
  assert.equal((popoverCode.match(/provider\.reason/g) || []).length, 1, "상태 줄 한 곳에서만 provider.reason을 적는다");
});

test("외부 주소 열기는 탐지된 레코드의 installUrl(키 발급 주소 포함)만 받는다", async (t) => {
  const mode = { on: true };
  const app = await makeFeature(t, { mode, geminiApi: provider({ mode, key: "" }) });
  const records = await app.capabilities.discover();
  const urls = records.map((record) => record.installUrl).filter(Boolean);
  assert.ok(urls.includes(KEY_URL));
  for (const url of urls) assert.equal((await app.invoke("chat:open-external", { url })).ok, true, url);
  for (const url of ["https://example.com/", `${KEY_URL}/`, `${KEY_URL}?x=1`, "https://aistudio.google.com/", KEY_URL.replace("https", "http")]) {
    assert.equal((await app.invoke("chat:open-external", { url })).ok, false, url);
  }
  assert.deepEqual(app.opened, urls);
});

test("참여자는 셋이고, API 모드 Gemini는 @agy·@제미나이·@모두로 불려도 HTTP 한 차례로만 답한다", async (t) => {
  const mode = { on: true };
  const app = await makeFeature(t, { mode });
  const generate = stubGenerate(t, ["안녕하세요"]);
  const state = await app.invoke("chat:state");
  assert.deepEqual(state.session.agents.map((agent) => agent.id), ["claude", "codex", "agy"]);
  const gemini = state.session.agents.find((agent) => agent.id === "agy");
  assert.equal(gemini.name, "Gemini");
  assert.equal(gemini.available, true);
  assert.equal(gemini.connection, "api-key");
  assert.equal(state.providers.find((entry) => entry.id === "agy").apiMode.enabled, true);
  for (const [index, text] of ["@agy 안녕", "@제미나이 안녕", "@모두 안녕"].entries()) {
    const sent = await app.invoke("chat:send", { sessionId: state.activeSessionId, text });
    assert.equal(sent.ok, true, sent.error);
    await waitFor(async () => (await agentReplies(app)).length >= index + 1);
  }
  assert.equal(generate.bodies.length, 3);
  assert.ok(generate.bodies.every((entry) => /gemini-3\.8-flash:generateContent$/.test(entry.url)));
});

test("API 모드 토글은 모든 방의 참가자와 진단을 바로 바꾸고, Gemini가 답하는 중에는 거절한다", async (t) => {
  const mode = { on: false };
  const app = await makeFeature(t, { mode });
  const generate = stubGenerate(t, ["네"]);
  const first = await app.invoke("chat:state");
  assert.equal(first.session.agents.find((agent) => agent.id === "agy").connection, "cli");
  const on = await app.invoke("chat:gemini-api-mode:set", { enabled: true });
  assert.equal(on.ok, true, on.error);
  assert.equal(mode.on, true);
  assert.equal(on.providers.find((entry) => entry.id === "agy").apiMode.enabled, true);
  assert.equal(on.diagnostics.find((entry) => entry.provider === "agy").connection, "api-key");
  const agentsEvent = app.sent.filter((entry) => entry.channel === "chat:agents").at(-1);
  assert.ok(agentsEvent, "방 참가자 알림이 나간다");
  assert.equal(agentsEvent.payload.agents.find((agent) => agent.id === "agy").connection, "api-key");
  assert.ok(app.sent.some((entry) => entry.channel === "chat:providers"), "공급자 목록 알림이 나간다");

  generate.hold();
  await app.invoke("chat:send", { sessionId: first.activeSessionId, text: "@agy 길게" });
  await waitFor(() => generate.bodies.length === 1);
  const refused = await app.invoke("chat:gemini-api-mode:set", { enabled: false });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /답하는 중/);
  assert.equal(mode.on, true, "답하는 중에는 설정을 바꾸지 않는다");
  generate.release();
  await waitFor(async () => (await agentReplies(app)).length === 1);
  const off = await app.invoke("chat:gemini-api-mode:set", { enabled: false });
  assert.equal(off.ok, true, off.error);
  assert.equal(mode.on, false);
});

test("지휘 AI로 둔 API 모드 Gemini는 쓰기 방에서도 읽기 도구만 받고, 단계를 다른 참여자에게 맡긴다", async (t) => {
  const mode = { on: true };
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-gemini-ws-")));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const workerRuns = [];
  // claude를 부를 수 있게 실제 탐지 결과에 끼운다(실행 파일 경로만 가짜). 작업자 실행은 아래 가짜 harnessAdapter가 받는다.
  const geminiApi = provider({ mode });
  const capabilities = capabilityService(geminiApi, mode);
  await capabilities.discover();
  Object.assign(capabilities.getRecord("claude"), {
    status: "cli", commandPath: "/fake/claude", version: "2.1.0", authStatus: "authenticated",
    modelOptions: [{ id: "default", label: "기본", efforts: [] }], models: ["default"],
  });
  const lead = await makeFeature(t, {
    mode,
    geminiApi,
    extraOptions: {
      capabilities,
      harnessAdapter: {
        runTurn: ({ invocation }) => {
          assert.equal(invocation.commandPath, "/fake/claude", "Gemini가 프로세스로 갔다");
          workerRuns.push(invocation.prompt);
          return { promise: Promise.resolve({ ok: true, text: "구조를 정리했습니다." }), cancel() {} };
        },
      },
    },
  });
  const generate = stubGenerate(t, ["STAGE: @claude 구조를 정리해 줘", "DONE"]);
  const project = await lead.invoke("chat:projects:create", { name: "지휘", workspace });
  const sessionId = project.session.meta.id;
  assert.equal((await lead.invoke("chat:permission:set", { sessionId, mode: "workspace-write" })).ok, true);
  const set = await lead.invoke("chat:orchestrator:set", { sessionId, enabled: true, leadId: "agy" });
  assert.equal(set.ok, true, set.error);
  await lead.invoke("chat:send", { sessionId, text: "@agy 계획 세워 줘" });
  await waitFor(() => generate.bodies.length >= 2 && workerRuns.length >= 1);
  const readTools = ["list_files", "read_file", "search_files"];
  assert.ok(generate.bodies.every((entry) => entry.body.tools[0].functionDeclarations.every((tool) => readTools.includes(tool.name))));
  assert.match(generate.bodies[0].body.systemInstruction.parts[0].text, /수정하거나 명령을 실행할 수 없습니다/);
});

test("저장된 대화에 남은 옛 @gemini-api 설정·발화·지휘 설정이 있어도 불러오기와 표시가 깨지지 않는다", async (t) => {
  const mode = { on: true };
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-gemini-legacy-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  // 먼저 한 번 열어 세션을 만들고, 옛 참여자의 흔적을 저장소에 직접 적는다.
  const seed = await makeFeature(t, { mode, root });
  const sessionId = (await seed.invoke("chat:state")).activeSessionId;
  seed.feature.shutdown();
  const sessionDir = path.join(root, "sessions", sessionId);
  const metaPath = path.join(sessionDir, "meta.json");
  const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  meta.agents = { ...(meta.agents || {}), "gemini-api": { enabled: true, model: "gemini-4-argon", effort: "low" } };
  meta.orchestrator = { enabled: true, leadId: "gemini-api" };
  fs.writeFileSync(metaPath, JSON.stringify(meta));
  const legacy = { id: "legacy-1", authorType: "agent", author: "gemini-api", text: "예전 답", createdAt: new Date().toISOString(), agentMeta: { model: "gemini-4-argon" } };
  fs.appendFileSync(path.join(sessionDir, "transcript.jsonl"), `${JSON.stringify({ v: 1, ts: Date.now(), kind: "message", message: legacy })}\n`);

  const app = await makeFeature(t, { mode, root });
  const state = await app.invoke("chat:state", { sessionId });
  assert.equal(state.ok, true, state.error);
  assert.deepEqual(state.session.agents.map((agent) => agent.id), ["claude", "codex", "agy"]);
  assert.ok(state.session.messages.some((message) => message.author === "gemini-api"), "옛 발화는 그대로 보인다");
  const generate = stubGenerate(t, ["네"]);
  const sent = await app.invoke("chat:send", { sessionId, text: "@agy 안녕" });
  assert.equal(sent.ok, true, sent.error);
  await waitFor(() => generate.bodies.length === 1);
});

test("키 값은 화면 응답·알림·세션 파일 어디에도 남지 않는다", async (t) => {
  const mode = { on: true };
  const app = await makeFeature(t, { mode });
  const generate = stubGenerate(t, ["네"]);
  const state = await app.invoke("chat:state");
  await app.invoke("chat:send", { sessionId: state.activeSessionId, text: "@agy 안녕" });
  await waitFor(async () => (await agentReplies(app)).length === 1);
  await app.invoke("chat:gemini-api-mode:set", { enabled: true });
  assert.equal(generate.bodies[0].key, SECRET, "키는 Gemini 요청 머리글에만 간다");
  assert.ok(!JSON.stringify(await app.invoke("chat:state")).includes(SECRET));
  assert.ok(!JSON.stringify(app.sent).includes(SECRET));
  for (const name of fs.readdirSync(app.root, { recursive: true })) {
    const file = path.join(app.root, String(name));
    if (fs.statSync(file).isFile()) assert.ok(!fs.readFileSync(file, "utf8").includes(SECRET), `${file}에 키가 남았다`);
  }
});

test("키를 넣거나 지운 뒤 refreshApiProvider는 Gemini를 바로 부를 수 있게(또는 없게) 알리고, 모드가 꺼져 있으면 아무것도 다시 탐지하지 않는다", async (t) => {
  const mode = { on: true };
  const store = new Map();
  const geminiApi = createGeminiApiProvider({
    credentials: {
      read: async (target) => { if (!store.has(target)) throw new Error("없음"); return store.get(target); },
      write: async (target, value) => { store.set(target, JSON.stringify(value)); },
      delete: async (target) => { store.delete(target); },
    },
    fetch: async () => jsonResponse(MODEL_LIST),
    getMode: () => mode.on,
    setMode: (value) => { mode.on = value; },
  });
  const app = await makeFeature(t, { mode, geminiApi });
  const lastAgy = (channel) => {
    const event = app.sent.filter((entry) => entry.channel === channel).at(-1);
    return channel === "chat:agents"
      ? event?.payload.agents.find((agent) => agent.id === "agy")
      : event?.payload.providers.find((provider) => provider.id === "agy");
  };
  assert.equal((await app.invoke("chat:state")).session.agents.find((agent) => agent.id === "agy").available, false, "처음에는 키가 없다");

  await geminiApi.saveKey(SECRET);
  await app.feature.refreshApiProvider();
  assert.equal(lastAgy("chat:agents").available, true);
  assert.equal(lastAgy("chat:providers").status, "api");

  await geminiApi.clearKey();
  await app.feature.refreshApiProvider();
  assert.equal(lastAgy("chat:agents").available, false);
  assert.equal(lastAgy("chat:providers").status, "absent");

  mode.on = false;
  const published = app.sent.length;
  await geminiApi.saveKey(SECRET);
  assert.equal(await app.feature.refreshApiProvider(), null);
  assert.equal(app.sent.length, published, "모드가 꺼져 있으면 알릴 것이 없다");
  assert.ok(!JSON.stringify(app.sent).includes(SECRET));
});

test("쓰기 방에서 지휘 AI(Claude)가 API 모드 Gemini에게 단계를 맡겨도 Gemini는 읽기 도구만 받고 프로세스로 가지 않는다", async (t) => {
  const mode = { on: true };
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-gemini-ws-")));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const geminiApi = provider({ mode });
  const capabilities = capabilityService(geminiApi, mode);
  await capabilities.discover();
  Object.assign(capabilities.getRecord("claude"), {
    status: "cli", commandPath: "/fake/claude", version: "2.1.0", authStatus: "authenticated",
    modelOptions: [{ id: "default", label: "기본", efforts: [] }], models: ["default"],
  });
  const leadReplies = ["STAGE: @agy src를 읽고 고칠 곳을 정리해 줘", "DONE"];
  const app = await makeFeature(t, {
    mode,
    geminiApi,
    extraOptions: {
      capabilities,
      harnessAdapter: {
        runTurn: ({ invocation }) => {
          assert.equal(invocation.commandPath, "/fake/claude", "Gemini가 프로세스로 갔다");
          return { promise: Promise.resolve({ ok: true, text: leadReplies.length > 1 ? leadReplies.shift() : leadReplies[0] }), cancel() {} };
        },
      },
    },
  });
  const generate = stubGenerate(t, ["src/app.js 3번째 줄을 고치면 됩니다. 수정은 Claude에게 넘깁니다."]);
  const project = await app.invoke("chat:projects:create", { name: "작업자", workspace });
  const sessionId = project.session.meta.id;
  assert.equal((await app.invoke("chat:permission:set", { sessionId, mode: "workspace-write" })).ok, true);
  assert.equal((await app.invoke("chat:orchestrator:set", { sessionId, enabled: true, leadId: "claude" })).ok, true);
  await app.invoke("chat:send", { sessionId, text: "@claude 고쳐 줘" });
  await waitFor(() => generate.bodies.length >= 1);
  const tools = generate.bodies[0].body.tools[0].functionDeclarations.map((tool) => tool.name);
  assert.deepEqual(tools, ["list_files", "read_file", "search_files"]);
  assert.match(generate.bodies[0].body.systemInstruction.parts[0].text, /Claude나 Codex에게 넘기세요/);
});

test("저장돼 있던 지휘 모델이 지금 무효여도 다른 칸만 저장할 때 거절·삭제하지 않고, 실행 때는 지금 모드의 모델로 풀린다", async (t) => {
  const mode = { on: true };
  let models = MODEL_LIST;
  const geminiApi = createGeminiApiProvider({
    credentials: credentials(SECRET),
    fetch: async () => jsonResponse(models),
    getMode: () => mode.on,
    setMode: (value) => { mode.on = value; },
  });
  const app = await makeFeature(t, { mode, geminiApi });
  const sessionId = (await app.invoke("chat:state")).activeSessionId;
  const saved = await app.invoke("chat:orchestrator:set", { sessionId, enabled: true, leadId: "agy", leadModel: "gemini-4-argon", leadEffort: "low" });
  assert.equal(saved.ok, true, saved.error);
  assert.equal(saved.meta.orchestrator.leadModel, "gemini-4-argon");
  // 모델 목록이 바뀐다(모드 전환·키 교체와 같은 효과). 저장된 지휘 모델은 이제 목록에 없다.
  models = { models: [MODEL_LIST.models[0]] };
  await app.feature.refreshApiProvider();
  const other = await app.invoke("chat:orchestrator:set", { sessionId, enabled: true, leadId: "agy", leadReadOnly: true });
  assert.equal(other.ok, true, other.error);
  assert.equal(other.meta.orchestrator.leadReadOnly, true);
  assert.equal(other.meta.orchestrator.leadModel, "gemini-4-argon", "건드리지 않은 저장값은 그대로 둔다");
  assert.equal(other.meta.orchestrator.leadEffort, "low");
  // 지휘 차례는 저장된 무효 모델 대신 지금 목록의 기본 모델로 돈다(run-agent.js의 fitModelToMode).
  const generate = stubGenerate(t, ["DONE"]);
  await app.invoke("chat:send", { sessionId, text: "@agy 정리해 줘" });
  await waitFor(() => generate.bodies.length >= 1);
  assert.match(generate.bodies[0].url, /gemini-3\.8-flash:generateContent$/);
  const chosen = await app.invoke("chat:orchestrator:set", { sessionId, enabled: true, leadId: "agy", leadModel: "gemini-4-argon" });
  assert.equal(chosen.ok, false);
  assert.match(chosen.error, /지휘 모델로 쓸 수 없는 모델/);
});
