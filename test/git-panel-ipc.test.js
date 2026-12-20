"use strict";

// 6-2a 변경 파일 패널 채널(chat:git:status·chat:git:diff)의 배선: 설정이 꺼져 있으면(options.gitPanelOn) workspace-git.js를 불러오지 않고 거절하고,
// 켜져 있으면 방이 속한 프로젝트의 작업 폴더로 목록과 diff를 읽는다. git은 가짜 실행기(options.gitExecFile)다.
// 첫 시험(꺼짐)이 workspace-git.js를 불러오기 전의 모듈 캐시를 본다. node --test는 파일마다 따로 돌고 이 파일은 그 모듈을 직접 불러오지 않는다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createChatFeature } = require("../src/chat/chat-ipc");

const loadedGit = () => Object.keys(require.cache).filter((file) => /chat[\\/]workspace-git\.js$/.test(file));

function fakeRecord(id) {
  return {
    id, name: id, color: "#333333", aliases: [id], status: "cli", reason: "", commandPath: null, needsShell: false, version: "1.0.0", models: ["default"],
    modelOptions: [{ id: "default", label: "default", efforts: ["medium"] }], efforts: ["medium"], allowCustomModel: true, supportsImages: false,
    permissions: Object.fromEntries(["chat", "workspace-read", "workspace-write"].map((mode) => [mode, { supported: true, enforcement: "tool-policy" }])),
    guiInstalled: false, authStatus: "authenticated", authReason: "", installUrl: null, loginCommand: null,
  };
}

function makeApp(t, options = {}) {
  const records = [fakeRecord("claude")];
  const handlers = new Map();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-git-ipc-")));
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { send() {} };
      this.isDestroyed = () => false;
      this.isMinimized = () => false;
      for (const name of ["show", "focus", "restore", "on", "once", "setMenuBarVisibility", "loadFile", "close"]) this[name] = () => {};
    }
  }
  const feature = createChatFeature({
    electron: { ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} }, dialog: {}, BrowserWindow: FakeBrowserWindow, shell: {} },
    storeRoot: root,
    capabilities: { defs: records.map((record) => ({ id: record.id })), getRecord: (id) => records.find((record) => record.id === id) || null, discover: async () => records },
    runAgent: () => ({ promise: Promise.resolve({ ok: true, text: "네." }), cancel: () => {} }),
    ...options,
  });
  feature.registerIpcHandlers();
  feature.openWindow();
  t.after(() => {
    feature.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const invoke = (channel, input = {}) => handlers.get(channel)({}, input);
  return {
    root, invoke,
    async room(workspace) {
      const created = await invoke("chat:projects:create", { name: "변경", workspace });
      assert.equal(created.ok, true);
      return created.session.meta.id;
    },
  };
}

test("꺼짐: 두 채널 모두 거절하고(방이 없어도 같다), workspace-git.js는 모듈 캐시에 없고 git을 부르지 않는다", async (t) => {
  let ran = 0;
  for (const options of [{}, { gitPanelOn: () => false, gitExecFile: () => { ran += 1; } }]) {
    const app = makeApp(t, options);
    const sessionId = await app.room(null);
    for (const [channel, input] of [["chat:git:status", { sessionId }], ["chat:git:diff", { sessionId, path: "a.txt" }], ["chat:git:status", { sessionId: "없는-방" }]]) {
      const result = await app.invoke(channel, input);
      assert.equal(result.ok, false, channel);
      assert.match(result.error, /꺼져 있습니다/);
    }
  }
  assert.deepEqual(loadedGit(), []);
  assert.equal(ran, 0);
});

test("켬: 방이 속한 프로젝트의 작업 폴더로 목록과 diff를 읽고, 목록에 없는 경로·없는 방·작업 폴더 없음은 거절하거나 안내한다", async (t) => {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-git-ipc-ws-")));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const calls = [];
  const gitExecFile = (file, args, options, callback) => {
    calls.push(args);
    const command = args.slice(args.indexOf("--literal-pathspecs") + 1);
    const out = { "rev-parse": `true\n${workspace}\n`, status: " M a.txt\0", diff: command.includes("--numstat") ? "1\t1\ta.txt\0" : "@@ -1 +1 @@\n-a\n+b\n" }[command[0]];
    setImmediate(() => callback(null, out));
  };
  const app = makeApp(t, { gitPanelOn: () => true, gitExecFile });
  const sessionId = await app.room(workspace);

  const status = await app.invoke("chat:git:status", { sessionId });
  assert.deepEqual(status, { ok: true, kind: "ok", files: [{ path: "a.txt", status: "M", added: 1, removed: 1 }], truncated: false });
  assert.equal(loadedGit().length, 1, "켜진 뒤 처음 부를 때 불러온다");
  assert.ok(calls.every((args) => args[args.indexOf("-C") + 1] === workspace), "프로젝트 작업 폴더에서 돈다");
  assert.deepEqual(await app.invoke("chat:git:diff", { sessionId, path: "a.txt" }), { ok: true, kind: "text", diff: "@@ -1 +1 @@\n-a\n+b\n", truncated: false });

  const ran = calls.length;
  assert.match((await app.invoke("chat:git:diff", { sessionId, path: "../secret" })).error, /목록에 없는/);
  assert.match((await app.invoke("chat:git:status", { sessionId: "없는-방" })).error, /세션을 찾을 수 없습니다/);
  assert.equal(calls.length, ran, "거절한 요청은 git을 부르지 않는다");

  const bare = await app.room(null);
  assert.deepEqual(await app.invoke("chat:git:status", { sessionId: bare }), { ok: true, kind: "no-workspace" });
  assert.match((await app.invoke("chat:git:diff", { sessionId: bare, path: "a.txt" })).error, /작업 폴더가 없습니다/);
  assert.equal(calls.length, ran);
});
