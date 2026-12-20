"use strict";

// 6-1a 뜻으로 기억 찾기의 배선: 방이 기억을 부르는 길(recallMemoryFor)이 설정(options.memoryEmbedConfig)을 따라
// 꺼져 있으면 embed.js를 불러오지 않고 낱말 검색만, 켜져 있으면 뜻이 가까운 기억을 함께 싣는다. 서버는 가짜 HTTP 서버다.
// 첫 시험(꺼짐)이 embed.js를 불러오기 전의 모듈 캐시를 본다. node --test는 파일마다 따로 돌고 이 파일은 embed.js를 직접 불러오지 않는다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { waitFor } = require("./question-helpers.cjs");

const loadedEmbed = () => Object.keys(require.cache).filter((file) => /agora[\\/]memory[\\/]embed\.js$/.test(file));
const CONCEPTS = [/배포|릴리스|출시/, /점심|식사|메뉴/];
const vec = (text) => {
  const v = CONCEPTS.map((re) => (re.test(text) ? 1 : 0));
  return v.some(Boolean) ? [...v, 0] : [0, 0, 1];
};

function fakeRecord(id, name, aliases) {
  return {
    id, name, color: "#333333", aliases, status: "cli", reason: "", commandPath: null, needsShell: false, version: "1.0.0", models: ["default"],
    modelOptions: [{ id: "default", label: "default", efforts: ["medium"] }], efforts: ["medium"], allowCustomModel: true, supportsImages: false,
    permissions: Object.fromEntries(["chat", "workspace-read", "workspace-write"].map((mode) => [mode, { supported: true, enforcement: "tool-policy" }])),
    guiInstalled: false, authStatus: "authenticated", authReason: "", installUrl: null, loginCommand: null,
  };
}

async function startServer(t, status = 200) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      requests.push(body);
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: body.input.map((text, index) => ({ index, embedding: vec(text) })) }));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return { requests, url: `http://127.0.0.1:${server.address().port}/v1/embeddings` };
}

function makeApp(t, memoryEmbedConfig) {
  const records = [fakeRecord("claude", "Claude", ["claude"]), fakeRecord("codex", "GPT", ["gpt", "codex"])];
  const handlers = new Map();
  const sent = [];
  const prompts = [];
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-embed-ipc-")));
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { send: (channel, payload) => sent.push({ channel, payload }) };
      this.isDestroyed = () => false;
      this.isMinimized = () => false;
      for (const name of ["show", "focus", "restore", "on", "once", "setMenuBarVisibility", "loadFile", "close"]) this[name] = () => {};
    }
  }
  const feature = createChatFeature({
    electron: { ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} }, dialog: {}, BrowserWindow: FakeBrowserWindow, shell: {} },
    storeRoot: root,
    capabilities: { defs: records.map((record) => ({ id: record.id })), getRecord: (id) => records.find((record) => record.id === id) || null, discover: async () => records },
    runAgent: ({ prompt }) => {
      prompts.push(prompt);
      return { promise: Promise.resolve({ ok: true, text: "네." }), cancel: () => {} };
    },
    builtinMemoryOn: () => true,
    ...(memoryEmbedConfig ? { memoryEmbedConfig } : {}),
  });
  feature.registerIpcHandlers();
  feature.openWindow();
  t.after(() => {
    feature.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const invoke = (channel, input = {}) => handlers.get(channel)({}, input);
  const agentMessages = () => sent.filter((entry) => entry.channel === "chat:message").map((entry) => entry.payload.message).filter((message) => message.authorType === "agent");
  return {
    root, invoke,
    async setup(...texts) {
      const created = await invoke("chat:projects:create", { name: "배포" });
      const projectId = created.activeProjectId;
      for (const text of texts) assert.equal((await invoke("chat:memories:add", { projectId, scope: "project", type: "decision", text })).ok, true);
      return created.session.meta.id;
    },
    async ask(sessionId, text) {
      const answered = agentMessages().length;
      const before = prompts.length;
      assert.equal((await invoke("chat:send", { sessionId, text })).ok, true);
      await waitFor(() => agentMessages().length > answered, 4000);
      return prompts[before];
    },
  };
}

const memoryLines = (prompt) => {
  const start = prompt.indexOf("\n=== 기억 ===\n");
  return start < 0 ? [] : prompt.slice(start, prompt.indexOf("\n=== 기억 끝 ===", start)).split("\n").filter((line) => line.startsWith("- ["));
};

test("꺼짐: 낱말이 겹치지 않으면 기억을 싣지 못하고, embed.js는 모듈 캐시에 없으며 서버에 묻지 않는다", async (t) => {
  const server = await startServer(t);
  const app = makeApp(t); // memoryEmbedConfig 옵션 없음 = 꺼짐
  const sessionId = await app.setup("배포는 승인을 받은 뒤에만 한다");
  assert.deepEqual(memoryLines(await app.ask(sessionId, "@claude 릴리스 일정은 어떻게 돼?")), []);
  assert.equal(memoryLines(await app.ask(sessionId, "@claude 배포 일정은 어떻게 돼?")).length, 1, "낱말이 겹치면 지금처럼 싣는다");
  assert.deepEqual(loadedEmbed(), []);
  assert.equal(server.requests.length, 0);

  // 설정이 꺼짐(null)을 돌려줘도 같다.
  const nullApp = makeApp(t, () => null);
  const nullSession = await nullApp.setup("배포는 승인을 받은 뒤에만 한다");
  assert.deepEqual(memoryLines(await nullApp.ask(nullSession, "@claude 릴리스 일정은 어떻게 돼?")), []);
  assert.deepEqual(loadedEmbed(), []);
});

test("켬: 낱말이 겹치지 않아도 뜻이 가까운 기억이 실리고, 먼 질문에는 실리지 않는다", async (t) => {
  const server = await startServer(t);
  const app = makeApp(t, () => ({ url: server.url, model: "m1" }));
  const sessionId = await app.setup("배포는 승인을 받은 뒤에만 한다", "점심은 한식으로 정한다");
  await app.ask(sessionId, "@claude 릴리스 일정은 어떻게 돼?");
  // 처음에는 기억 전부를 묻느라 0.2초를 넘길 수 있다. 그래도 묻는 일은 이어져 캐시가 채워지므로 캐시가 찰 때까지 기다린다.
  await waitFor(() => fs.readdirSync(path.join(app.root, "memory", "builtin")).some((file) => file.startsWith("embed-")), 4000);
  // 캐시가 찬 뒤에도 부하가 크면 질의 하나가 0.2초를 넘길 수 있어, 실제 제한은 그대로 두고 몇 번까지 다시 묻는다.
  let lines = [];
  for (let attempt = 0; attempt < 5 && !lines.length; attempt += 1) lines = memoryLines(await app.ask(sessionId, "@claude 릴리스 일정은 어떻게 돼?"));
  assert.equal(lines.length, 1);
  assert.match(lines[0], /배포는 승인을 받은 뒤에만 한다/);
  assert.deepEqual(memoryLines(await app.ask(sessionId, "@claude 전혀 다른 이야기를 해 보자")), []);
  assert.equal(loadedEmbed().length, 1);
  assert.ok(server.requests.every((body) => body.model === "m1"));
});

test("켬이지만 서버가 꺼져 있으면 낱말 검색만으로 이어 간다", async (t) => {
  const server = await startServer(t, 500);
  const app = makeApp(t, () => ({ url: server.url, model: "m1" }));
  const warn = t.mock.method(console, "warn", () => {});
  const sessionId = await app.setup("배포는 승인을 받은 뒤에만 한다");
  assert.equal(memoryLines(await app.ask(sessionId, "@claude 배포 일정은 어떻게 돼?")).length, 1);
  assert.deepEqual(memoryLines(await app.ask(sessionId, "@claude 릴리스 일정은 어떻게 돼?")), []);
  assert.equal(warn.mock.calls.filter((call) => String(call.arguments[0]).includes("뜻으로 기억 찾기")).length, 1, "진단은 한 번만");
});
