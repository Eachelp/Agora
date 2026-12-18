"use strict";
// Gemini CLI 모드(API 모드를 끈 상태)의 대화만 차례 막기(사용자 결정 2026-12-18). Antigravity 약관 6조 (b)는 하네스를
// "raw model proxy for an external agent loop"로 쓰는 것을 금지한다. 도구를 모두 막고 글만 받는 대화만 차례가 여기에
// 가장 가까우므로 CLI 모드에서는 그 차례에 agy를 띄우지 않는다. 읽기·쓰기 방(도구를 쓰는 차례)은 그대로 부른다.
// 실제 탐지 서비스·방·실행 경로를 지나고, 실행기는 가짜다(agy를 실행하지 않는다).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createGeminiApiProvider } = require("../src/providers/gemini-api");
const { createCapabilityService } = require("../src/providers/provider-capabilities");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { buildAgentInvocation } = require("../src/chat/chat-argv");
const { roomAgentFromCapability } = require("../src/chat/chat-agents");
const agy = require("../src/providers/agy");

const HOME = "/home/none";
const BIN = `${HOME}/.local/bin`;
const CLIS = ["claude", "codex", "agy"];
const CONTINUE = "[[CODEPET_DISCUSSION:CONTINUE]]";
const CONCLUDE = "[[CODEPET_DISCUSSION:CONCLUDE]]";
const API_ONLY = /API 모드에서만 쓸 수 있습니다/;

const settle = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(check, timeoutMs = 4000) {
  const started = Date.now();
  while (!(await check())) {
    if (Date.now() - started > timeoutMs) throw new Error("기다리다 시간이 지났다");
    await settle(10);
  }
}

// 실제 탐지 서비스. 세 CLI가 ~/.local/bin에 있고 --version·로그인 확인만 답한다. API 모드는 꺼져 있다(CLI 모드).
async function cliModeCapabilities() {
  const files = new Set(CLIS.map((name) => `${BIN}/${name}`));
  const service = createCapabilityService({
    platform: "linux",
    env: { PATH: "" },
    home: HOME,
    fs: {
      existsSync: (file) => files.has(file),
      statSync: (file) => {
        if (!files.has(file)) throw new Error("ENOENT");
        return { mtimeMs: 1, size: 1 };
      },
    },
    runCommand: async (file, args) => ({
      ok: true,
      stdout: args[0] === "--version" ? `${path.basename(file)} 1.0.0` : args[0] === "auth" ? '{"loggedIn":true}' : "",
      stderr: "",
    }),
    cache: { get: () => null, set() {} },
    apiMode: createGeminiApiProvider({ getMode: () => false }),
  });
  await service.discover();
  return service;
}

// 가짜 실행기: 띄우려던 실행을 기록하고 reply(누구, 실행)로 답한다. agy는 실행하지 않는다.
async function makeApp(t, reply = () => ({ ok: true, text: "답" })) {
  const handlers = new Map();
  const sent = [];
  const runs = [];
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { send: (channel, payload) => sent.push({ channel, payload }) };
      for (const name of ["show", "focus", "restore", "on", "once", "setMenuBarVisibility", "loadFile", "close"]) this[name] = () => {};
      this.isDestroyed = () => false;
      this.isMinimized = () => false;
    }
  }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-agy-guard-")));
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-agy-guard-ws-")));
  const feature = createChatFeature({
    electron: {
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {}, send() {} },
      dialog: { async showOpenDialog() { return { canceled: true, filePaths: [] }; } },
      BrowserWindow: FakeBrowserWindow,
      shell: {},
    },
    storeRoot: root,
    capabilities: await cliModeCapabilities(),
    harnessAdapter: {
      runTurn: ({ invocation }) => {
        const run = { id: path.basename(invocation.commandPath), argv: invocation.argv, prompt: invocation.prompt };
        runs.push(run);
        return { promise: Promise.resolve(reply(run.id, run)), cancel() {} };
      },
    },
  });
  feature.registerIpcHandlers();
  feature.openWindow();
  t.after(() => {
    feature.shutdown();
    for (const dir of [root, workspace]) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const invoke = (channel, input = {}) => handlers.get(channel)({}, input);
  const app = { invoke, runs, workspace, sent };
  app.agyRuns = () => runs.filter((run) => run.id === "agy");
  app.session = async (sessionId) => (await invoke("chat:state", { sessionId })).session;
  app.systemTexts = async (sessionId) => (await app.session(sessionId)).messages
    .filter((message) => message.authorType === "system").map((message) => message.text);
  // 작업 폴더를 연결한 프로젝트의 방. 권한을 바로 정한다.
  app.room = async (mode) => {
    const created = await invoke("chat:projects:create", { name: "가드", workspace });
    const sessionId = created.session.meta.id;
    assert.equal((await invoke("chat:permission:set", { sessionId, mode })).ok, true);
    return { sessionId, projectId: created.activeProjectId };
  };
  return app;
}

const agyRecord = (status = "cli") => ({
  id: "agy", name: "Gemini", color: "#4285f4", aliases: ["agy"], status, reason: "", commandPath: `${BIN}/agy`,
  needsShell: false, version: "1.0.0", models: [], modelOptions: [], efforts: [], permissions: agy.definition.permissions,
  authStatus: "unknown",
});

test("CLI 모드 agy 레코드는 대화만 차례의 실행 인자를 만들지 않고, 읽기·쓰기 차례는 그대로 만든다", () => {
  const common = { provider: agyRecord(), chatCwd: "/tmp/chat", workspace: "/work" };
  const chat = buildAgentInvocation({ ...common, permissionMode: "chat" });
  assert.equal(chat.ok, false);
  assert.match(chat.error, API_ONLY);
  assert.equal(chat.argv, undefined);
  assert.equal(buildAgentInvocation({ ...common, permissionMode: "workspace-read" }).ok, true);
  assert.equal(buildAgentInvocation({ ...common, permissionMode: "workspace-write" }).ok, true);
  // 레코드가 대화만을 허용한다고 잘못 적혀 와도 인자 조립이 대화만 인자를 만들지 않는다(쓰기 인자로 새지도 않는다).
  assert.throws(() => agy.invocation.argv({ permissionMode: "chat" }), API_ONLY);
});

test("대화만 방에서 CLI 모드 Gemini는 참가자에서 빠지고 까닭을 싣는다. API 모드와 읽기·쓰기 방은 그대로다", () => {
  const blocked = roomAgentFromCapability(agyRecord(), {}, "chat");
  assert.equal(blocked.available, false);
  assert.match(blocked.reason, API_ONLY);
  assert.equal(roomAgentFromCapability(agyRecord(), {}, "workspace-read").available, true);
  assert.equal(roomAgentFromCapability(agyRecord(), {}, "workspace-write").available, true);
  const { PERMISSIONS } = require("../src/providers/gemini-api");
  assert.equal(roomAgentFromCapability({ ...agyRecord("api"), permissions: PERMISSIONS }, {}, "chat").available, true);
});

test("대화만 방: @agy·@모두·토론·지휘 어느 길로도 agy를 띄우지 않고, 부르면 까닭이 대화에 보인다", async (t) => {
  let leadReply = "완료";
  const app = await makeApp(t, (id) => ({ ok: true, text: id === "claude" ? leadReply : "완료" }));
  const sessionId = (await app.invoke("chat:state")).activeSessionId;
  const agents = (await app.session(sessionId)).agents;
  const gemini = agents.find((agent) => agent.id === "agy");
  assert.equal(gemini.available, false);
  assert.match(gemini.reason, API_ONLY);

  await app.invoke("chat:send", { sessionId, text: "@agy 안녕" });
  await settle();
  assert.ok((await app.systemTexts(sessionId)).some((text) => API_ONLY.test(text)), "직접 부르면 까닭이 대화에 남는다");

  await app.invoke("chat:send", { sessionId, text: "@모두 의견 주세요" });
  await waitFor(() => app.runs.length >= 2);
  await settle();
  assert.deepEqual(app.runs.map((run) => run.id).sort(), ["claude", "codex"]);

  const pair = await app.invoke("chat:discussion:start", { sessionId, agentIds: ["claude", "agy"], turnBudget: 3 });
  assert.equal(pair.ok, false, "Gemini를 빼면 토론할 참가자가 모자란다");
  const lead = await app.invoke("chat:orchestrator:set", { sessionId, enabled: true, leadId: "agy" });
  assert.equal(lead.ok, false, "Gemini는 지휘 AI가 될 수 없다");

  // 지휘 AI(Claude)가 Gemini에게 맡겨도 작업자로 띄우지 않는다.
  assert.equal((await app.invoke("chat:orchestrator:set", { sessionId, enabled: true, leadId: "claude" })).ok, true);
  leadReply = "@codex @agy 각자 맡아줘";
  const before = app.runs.length;
  await app.invoke("chat:send", { sessionId, text: "@claude 나눠 맡겨 줘" });
  await waitFor(() => app.runs.length >= before + 2);
  await settle(60);
  assert.equal(app.agyRuns().length, 0);
});

test("대화만 방의 토론은 Gemini를 빼고 돈다", async (t) => {
  const app = await makeApp(t, () => ({ ok: true, text: `의견 ${CONTINUE}` }));
  const sessionId = (await app.invoke("chat:state")).activeSessionId;
  await app.invoke("chat:send", { sessionId, text: "@claude 주제" });
  await waitFor(() => app.runs.length >= 1);
  const started = await app.invoke("chat:discussion:start", { sessionId, agentIds: ["claude", "codex", "agy"], turnBudget: 3 });
  assert.equal(started.ok, true, started.error);
  await waitFor(() => app.runs.length >= 4);
  await settle(60);
  assert.equal(app.agyRuns().length, 0);
});

test("읽기 방(대조): CLI 모드 Gemini는 그대로 불리고 읽기 방 인자로 실행한다", async (t) => {
  const app = await makeApp(t);
  const { sessionId } = await app.room("workspace-read");
  await app.invoke("chat:send", { sessionId, text: "@agy 읽어 줘" });
  await waitFor(() => app.agyRuns().length === 1);
  const { argv } = app.agyRuns()[0];
  assert.equal(argv[argv.indexOf("--add-dir") + 1], app.workspace);
  assert.deepEqual(JSON.parse(argv[argv.indexOf("--settings") + 1]).permissions, { deny: ["write_file(*)", "command(*)"] });
});

test("쓰기 방이어도 대화만으로 도는 결론 종합·쉽게 설명은 Gemini를 띄우지 않고 까닭을 보이고, 기록 담당이 Gemini면 기록을 조용히 건너뛴다", async (t) => {
  const app = await makeApp(t, () => ({ ok: true, text: `의견 ${CONCLUDE}` }));
  const { sessionId, projectId } = await app.room("workspace-write");
  assert.equal((await app.invoke("chat:projects:update", { projectId, patch: { recordAgent: "agy" } })).ok, true);
  await app.invoke("chat:send", { sessionId, text: "@claude 주제" });
  await waitFor(() => app.runs.length >= 1);
  const started = await app.invoke("chat:discussion:start", { sessionId, agentIds: ["claude", "agy"], turnBudget: 3 });
  assert.equal(started.ok, true, started.error);
  // 토론 발언은 쓰기 방 인자로 돈다. 끝난 뒤의 토론 기록은 대화만 차례라 Gemini가 맡을 수 없으니, 쓸 수 없는 담당처럼
  // 건너뛴다. 실패 말풍선도 "토론 자동 기록을 만들지 못했습니다" 줄도 남지 않는다.
  await waitFor(async () => (await app.session(sessionId)).messages.some((message) => message.discussionMeta));
  await waitFor(async () => (await app.session(sessionId)).turnState.current === null);
  await settle(150);
  const messages = (await app.session(sessionId)).messages;
  const blocked = (list) => list.filter((message) => message.author === "agy" && API_ONLY.test(message.text || message.error || ""));
  assert.deepEqual(messages.filter((message) => message.authorType === "system" && /토론 자동 기록을 만들지 못했습니다/.test(message.text)), []);
  assert.deepEqual(blocked(messages), [], "기록 차례의 실패 말풍선을 남기지 않는다");
  const discussionRuns = app.agyRuns().length;
  assert.ok(app.agyRuns().every((run) => run.argv.includes("accept-edits")));

  // 화면을 거치지 않고 IPC로 바로 맡겨도 실행 관문이 막고 까닭을 보인다.
  const conclusion = messages.find((message) => message.discussionMeta);
  await app.invoke("chat:discussion:summarize", { sessionId, discussionId: conclusion.discussionMeta.discussionId, agentId: "agy" });
  const source = messages.find((message) => message.authorType === "agent" && message.author === "claude");
  await app.invoke("chat:message:handoff", { sessionId, targetAgentId: "agy", messageId: source.id, intent: "SIMPLIFY" });
  await waitFor(async () => blocked((await app.session(sessionId)).messages).length >= 2);
  assert.equal(app.agyRuns().length, discussionRuns, "대화만 차례는 실행기에 닿지 않는다");
});

test("대화만 방에서 지휘 AI가 Gemini에게 맡기면 방 때문이라는 까닭이 사용자와 지휘 AI에게 보인다", async (t) => {
  const leadReplies = ["@agy 맡아줘", "@codex @agy 각자 맡아줘"];
  const app = await makeApp(t, (id) => ({ ok: true, text: id === "claude" ? leadReplies.shift() || "완료" : "완료" }));
  const sessionId = (await app.invoke("chat:state")).activeSessionId;
  assert.equal((await app.invoke("chat:orchestrator:set", { sessionId, enabled: true, leadId: "claude" })).ok, true);
  await app.invoke("chat:send", { sessionId, text: "@claude 맡겨 줘" });
  await waitFor(async () => (await app.systemTexts(sessionId)).some((text) => /⟦agy⟧을 부를 수 없어 맡기지 못했습니다/.test(text)));
  const ended = (await app.systemTexts(sessionId)).find((text) => /⟦agy⟧을 부를 수 없어 맡기지 못했습니다/.test(text));
  assert.match(ended, API_ONLY, "사용자에게 보이는 안내에 방 까닭이 붙는다");

  await app.invoke("chat:send", { sessionId, text: "@claude 다시 나눠 줘" });
  const leadRuns = () => app.runs.filter((run) => run.id === "claude");
  await waitFor(() => leadRuns().length >= 3);
  const block = leadRuns()[2].prompt.split(/=== 작업자 결과\(라운드 \d+\) ===/)[1] || "";
  assert.match(block, /\[@agy\] 사용할 수 없음\(Gemini는 대화만/, "지휘 AI에게 가는 결과 줄에도 방 까닭이 붙는다");
  assert.equal(app.agyRuns().length, 0);
});

test("승인을 기다리는 사이 방을 대화만으로 바꾸면, 승인해도 다시 실행하지 않는다", async (t) => {
  const app = await makeApp(t, () => ({ ok: false, approvalRequired: true, approval: { summary: "도구 실행 권한", detail: "명령" } }));
  const { sessionId } = await app.room("workspace-write");
  await app.invoke("chat:send", { sessionId, text: "@agy 고쳐 줘" });
  await waitFor(async () => (await app.session(sessionId)).pendingApprovals.length === 1);
  const [approval] = (await app.session(sessionId)).pendingApprovals;
  assert.equal((await app.invoke("chat:permission:set", { sessionId, mode: "chat" })).ok, true);
  assert.equal((await app.invoke("chat:approval:respond", { sessionId, approvalId: approval.approvalId, decision: "approve" })).ok, true);
  await waitFor(async () => (await app.session(sessionId)).turnState.current === null);
  assert.equal(app.agyRuns().length, 1, "승인 뒤 다시 실행이 대화만 권한으로 agy에 닿지 않는다");
});

test("줄을 서 있던 Gemini 차례는 방이 대화만으로 바뀌면 실행하지 않는다", async (t) => {
  t.mock.method(Math, "random", () => 0.999); // 순서를 섞지 않는다(Claude 먼저)
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  const app = await makeApp(t, (id) => (id === "claude" ? held : { ok: true, text: "답" }));
  const { sessionId } = await app.room("workspace-read");
  await app.invoke("chat:send", { sessionId, text: "@claude @agy 차례로 답해 줘" });
  await waitFor(() => app.runs.length === 1);
  assert.equal(app.runs[0].id, "claude");
  const { queue, deferred } = (await app.session(sessionId)).turnState;
  assert.ok([...queue, ...deferred].some((item) => item.agentId === "agy"), "Gemini 차례가 줄에 있다");
  assert.equal((await app.invoke("chat:permission:set", { sessionId, mode: "chat" })).ok, true);
  release({ ok: true, text: "먼저 답" });
  await waitFor(async () => (await app.session(sessionId)).turnState.current === null);
  await settle(60);
  assert.equal(app.agyRuns().length, 0);
});
