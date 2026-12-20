"use strict";

// 6-2b 기억의 작업 증거의 배선(진입점 createChatFeature + 가짜 ipcMain, 가짜 실행기·가짜 git): 설정이 꺼져 있으면(options.memoryWorkEvidenceOn)
// work-evidence.js·workspace-git.js를 불러오지 않고 git을 부르지 않으며 저장 레코드에 칸이 없다. 켜져 있으면 REMEMBER 줄이 붙은 차례에 관찰된
// 변경 파일의 내용 지문이 레코드 출처에 붙고, 그 파일의 내용이 그 뒤 달라지면 다음 차례 프롬프트의 기억 줄과 기억 탭 목록에 표시가 붙는다.
// 첫 시험(꺼짐)이 두 모듈을 불러오기 전의 모듈 캐시를 본다. node --test는 파일마다 따로 돌고 이 파일은 그 모듈을 직접 불러오지 않는다.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { waitFor } = require("./question-helpers.cjs");

const loaded = () => Object.keys(require.cache).filter((file) => /chat[\\/](?:work-evidence|workspace-git)\.js$/.test(file));
const sha1 = (text) => crypto.createHash("sha1").update(text).digest("hex");
const MEMORY = "배포는 승인을 받은 뒤에만 한다";

function fakeRecord(id, name, aliases) {
  return {
    id, name, color: "#333333", aliases, status: "cli", reason: "", commandPath: null, needsShell: false, version: "1.0.0", models: ["default"],
    modelOptions: [{ id: "default", label: "default", efforts: ["medium"] }], efforts: ["medium"], allowCustomModel: true, supportsImages: false,
    permissions: Object.fromEntries(["chat", "workspace-read", "workspace-write"].map((mode) => [mode, { supported: true, enforcement: "tool-policy" }])),
    guiInstalled: false, authStatus: "authenticated", authReason: "", installUrl: null, loginCommand: null,
  };
}

// 가짜 git: 저장소 맨 위 폴더를 workspace라고 답한다. 부르는 것은 이 질문뿐이어야 한다. hang이면 끝내 답하지 않는다.
function fakeRepo(workspace) {
  const state = { hang: false, calls: [] };
  const impl = (file, args, options, callback) => {
    const command = args.slice(args.indexOf("--literal-pathspecs") + 1);
    state.calls.push(command);
    if (state.hang) return;
    const known = command[0] === "rev-parse" && command.includes("--show-toplevel");
    setImmediate(() => (known ? callback(null, `true\n${workspace}\n`) : callback(Object.assign(new Error("부르면 안 되는 명령"), { code: 1 }), "")));
  };
  return { state, impl };
}

function makeApp(t, options = {}) {
  const records = [fakeRecord("claude", "Claude", ["claude"])];
  const handlers = new Map();
  const sent = [];
  const prompts = [];
  const answers = [];
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-work-ipc-")));
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-work-ws-")));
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
      return { promise: Promise.resolve({ ok: true, text: "네.", ...(answers.shift() || {}) }), cancel: () => {} };
    },
    builtinMemoryOn: () => true,
    ...options,
  });
  feature.registerIpcHandlers();
  feature.openWindow();
  t.after(() => {
    feature.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const invoke = (channel, input = {}) => handlers.get(channel)({}, input);
  const agentMessages = () => sent.filter((entry) => entry.channel === "chat:message").map((entry) => entry.payload.message).filter((message) => message.authorType === "agent");
  const app = {
    workspace, invoke, answers,
    async setup() {
      const created = await invoke("chat:projects:create", { name: "배포", workspace });
      app.projectId = created.activeProjectId;
      return created.session.meta.id;
    },
    // answer = { text?, evidence? }는 이 차례 가짜 실행기의 결과에 덮어쓴다. 프롬프트를 돌려준다.
    async ask(sessionId, text, answer) {
      const answered = agentMessages().length;
      const before = prompts.length;
      if (answer) answers.push(answer);
      assert.equal((await invoke("chat:send", { sessionId, text })).ok, true);
      await waitFor(() => agentMessages().length > answered, 4000);
      return prompts[before];
    },
    list: async () => (await invoke("chat:memories:list", { projectId: app.projectId, scope: "project" })).records,
    // 저장은 git을 읽은 뒤에 일어나므로 count건이 보일 때까지 기다린다.
    async saved(count) {
      const deadline = Date.now() + 3000;
      let records = await app.list();
      while (records.length < count && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        records = await app.list();
      }
      return records;
    },
  };
  return app;
}

const memoryLines = (prompt) => {
  const start = prompt.indexOf("\n=== 기억 ===\n");
  return start < 0 ? [] : prompt.slice(start, prompt.indexOf("\n=== 기억 끝 ===", start)).split("\n").filter((line) => line.startsWith("- ["));
};
const remembering = (workspace) => ({
  text: `정리했습니다.\nREMEMBER: 결정 | ${MEMORY}`,
  evidence: { toolSummary: { changedFiles: [path.join(workspace, "src", "deploy.js")], changedFilesDropped: 0 } },
});

test("꺼짐: 변경 파일이 있어도 두 모듈을 불러오지 않고 git을 부르지 않으며, 저장 레코드에 칸이 없고 표시도 없다", async (t) => {
  let ran = 0;
  for (const options of [{}, { memoryWorkEvidenceOn: () => false, gitExecFile: () => { ran += 1; } }]) {
    const app = makeApp(t, options);
    const sessionId = await app.setup();
    await app.ask(sessionId, "@claude 배포 규칙을 정리해 줘", remembering(app.workspace));
    const records = await app.saved(1);
    assert.equal(records.length, 1);
    assert.equal(Object.hasOwn(records[0].source, "work"), false);
    assert.equal(Object.hasOwn(records[0], "workChanged"), false);
    const lines = memoryLines(await app.ask(sessionId, "@claude 배포 일정은 어떻게 돼?"));
    assert.equal(lines.length, 1);
    assert.doesNotMatch(lines[0], /관련 파일/);
  }
  assert.deepEqual(loaded(), []);
  assert.equal(ran, 0);
});

test("켬: 저장할 때 아직 커밋하지 않은 변경 파일의 지문이 붙고, 그 파일의 내용이 달라진 뒤에는 프롬프트의 기억 줄과 기억 탭 목록에 표시가 붙는다", async (t) => {
  const probe = { current: null };
  const app = makeApp(t, { memoryWorkEvidenceOn: () => true, gitExecFile: (...args) => probe.current.impl(...args) });
  probe.current = fakeRepo(app.workspace);
  const git = probe.current;
  const deploy = path.join(app.workspace, "src", "deploy.js");
  fs.mkdirSync(path.dirname(deploy));
  fs.writeFileSync(deploy, "v1\n");
  const sessionId = await app.setup();

  await app.ask(sessionId, "@claude 배포 규칙을 정리해 줘", remembering(app.workspace));
  const records = await app.saved(1);
  assert.equal(records.length, 1);
  assert.deepEqual(records[0].source.work, { files: { "src/deploy.js": sha1("v1\n") } }, "에이전트가 쓴 파일이 아직 커밋되지 않았어도 붙는다");
  assert.equal(records[0].workChanged, undefined, "바뀌지 않았다");
  assert.equal(loaded().length, 2, "켜진 뒤 처음 쓸 때 불러온다");

  const plain = memoryLines(await app.ask(sessionId, "@claude 배포 일정은 어떻게 돼?"));
  assert.equal(plain.length, 1);
  assert.doesNotMatch(plain[0], /관련 파일/);

  fs.writeFileSync(deploy, "v2\n");
  const marked = memoryLines(await app.ask(sessionId, "@claude 배포 일정은 어떻게 돼?"));
  assert.equal(marked.length, 1);
  assert.ok(marked[0].endsWith(`${MEMORY} (관련 파일이 그 뒤 바뀜)`), marked[0]);
  assert.equal((await app.list())[0].workChanged, true);
  assert.deepEqual([...new Set(git.state.calls.map((command) => command[0]))], ["rev-parse"], "git은 맨 위 폴더를 묻는 것뿐이다");
  assert.equal(git.state.calls.length, 1, "폴더마다 한 번만 묻는다");

  fs.writeFileSync(deploy, "v1\n");
  assert.equal((await app.list())[0].workChanged, undefined, "내용이 처음으로 돌아오면 표시가 사라진다");
});

test("켬: git이 답하지 않으면 저장은 1초쯤 기다린 뒤 칸 없이 이루어지고, 기억은 사라지지 않는다", async (t) => {
  const probe = { current: null };
  const app = makeApp(t, { memoryWorkEvidenceOn: () => true, gitExecFile: (...args) => probe.current.impl(...args) });
  probe.current = fakeRepo(app.workspace);
  probe.current.state.hang = true;
  fs.mkdirSync(path.join(app.workspace, "src"));
  fs.writeFileSync(path.join(app.workspace, "src", "deploy.js"), "v1\n");
  const sessionId = await app.setup();
  const started = Date.now();
  await app.ask(sessionId, "@claude 배포 규칙을 정리해 줘", remembering(app.workspace));
  const records = await app.saved(1);
  assert.equal(records.length, 1);
  assert.equal(Object.hasOwn(records[0].source, "work"), false);
  assert.ok(Date.now() - started < 4000, "5초 시간 제한까지 기다리지 않는다");
});

test("켬: 변경 파일이 없는 차례와 작업 폴더가 git이 아닌 프로젝트는 칸 없이 저장한다", async (t) => {
  const probe = { current: null };
  const app = makeApp(t, { memoryWorkEvidenceOn: () => true, gitExecFile: (...args) => probe.current.impl(...args) });
  probe.current = fakeRepo(app.workspace);
  fs.mkdirSync(path.join(app.workspace, "src"));
  fs.writeFileSync(path.join(app.workspace, "src", "deploy.js"), "v1\n");
  const sessionId = await app.setup();
  await app.ask(sessionId, "@claude 정리해 줘", { text: "네.\nREMEMBER: 사실 | 첫째 기억은 변경 파일이 없는 차례다" });
  probe.current.impl = (file, args, options, callback) => setImmediate(() => callback(Object.assign(new Error("fatal"), { code: 128 }), ""));
  await app.ask(sessionId, "@claude 마지막으로 정리해 줘", { ...remembering(app.workspace), text: "네.\nREMEMBER: 사실 | 둘째 기억은 git 폴더가 아닌 곳이다" });
  const records = await app.saved(2);
  assert.equal(records.length, 2);
  assert.ok(records.every((record) => !Object.hasOwn(record.source, "work")), JSON.stringify(records.map((record) => record.source)));
});
