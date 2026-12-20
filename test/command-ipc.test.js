"use strict";

// 6-3a 명령 실행기 채널(chat:command:run·stop)의 배선: 설정이 꺼져 있으면(options.commandRunnerOn) command-runner.js를 불러오지 않고 거절하고,
// 켜져 있으면 방이 속한 프로젝트의 작업 폴더에서 가짜 spawn(options.commandSpawn)으로 실행해 출력과 종료 코드를 chat:command:update로 보낸다.
// 첫 시험(꺼짐)이 command-runner.js를 불러오기 전의 모듈 캐시를 본다. node --test는 파일마다 따로 돌고 이 파일은 그 모듈을 직접 불러오지 않는다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { readSource, jsFilesUnder } = require("./source-helpers.cjs");

const loadedRunner = () => Object.keys(require.cache).filter((file) => /chat[\\/]command-runner\.js$/.test(file));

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
  const sent = [];
  const windowEvents = {};
  const webEvents = {};
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-cmd-ipc-")));
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { send: (channel, payload) => sent.push([channel, payload]), on: (name, handler) => { (webEvents[name] ||= []).push(handler); } };
      this.isDestroyed = () => false;
      this.isMinimized = () => false;
      this.on = (name, handler) => { (windowEvents[name] ||= []).push(handler); };
      for (const name of ["show", "focus", "restore", "once", "setMenuBarVisibility", "loadFile", "close"]) this[name] = () => {};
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
    feature, sent, windowEvents, webEvents, invoke,
    updates: () => sent.filter(([channel]) => channel === "chat:command:update").map(([, payload]) => payload),
    async room(workspace) {
      const created = await invoke("chat:projects:create", { name: "명령", workspace });
      assert.equal(created.ok, true);
      return created.session.meta.id;
    },
  };
}

// pid가 없는 가짜 자식: 중지가 진짜 프로세스를 건드리지 않고(process-tree는 pid가 없으면 child.kill만 부른다), kill이 오면 close를 낸다.
function fakeSpawn() {
  const calls = [];
  const spawn = (file, args, options) => {
    const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), kills: 0, kill() { child.kills += 1; setImmediate(() => child.emit("close", 1, null)); } });
    calls.push({ file, args, options, child });
    return child;
  };
  return { spawn, calls };
}

test("꺼짐: 실행은 거절하고(방이 없어도 같다) command-runner.js는 모듈 캐시에 없고 spawn을 부르지 않으며, 중지는 스위치와 상관없이 받는다", async (t) => {
  const fake = fakeSpawn();
  for (const options of [{}, { commandRunnerOn: () => false, commandSpawn: fake.spawn }]) {
    const app = makeApp(t, options);
    const sessionId = await app.room(null);
    for (const input of [{ sessionId, command: "echo hi" }, { sessionId: "없는-방", command: "echo hi" }]) {
      const result = await app.invoke("chat:command:run", input);
      assert.equal(result.ok, false);
      assert.match(result.error, /꺼져 있습니다/);
    }
    assert.deepEqual(await app.invoke("chat:command:stop"), { ok: true });
  }
  assert.deepEqual(loadedRunner(), []);
  assert.equal(fake.calls.length, 0);
});

test("켬: 프로젝트 작업 폴더에서 명령을 실행해 출력과 종료 코드를 보내고, 거절할 것(빈 명령·없는 방·작업 폴더 없음·이미 실행 중)은 띄우지 않는다", async (t) => {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-cmd-ipc-ws-")));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const fake = fakeSpawn();
  const app = makeApp(t, { commandRunnerOn: () => true, commandSpawn: fake.spawn });
  const sessionId = await app.room(workspace);

  assert.deepEqual(await app.invoke("chat:command:run", { sessionId, command: "echo 안녕" }), { ok: true });
  assert.equal(loadedRunner().length, 1, "켜진 뒤 처음 실행할 때 불러온다");
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].options.cwd, workspace, "프로젝트 작업 폴더에서 돈다");
  assert.match(fake.calls[0].args.join(" "), /echo 안녕/);
  assert.deepEqual(app.updates().map(({ running, text }) => [running, text]), [[true, ""]], "시작하면 실행 중 상태를 바로 보낸다");

  assert.match((await app.invoke("chat:command:run", { sessionId, command: "echo 둘째" })).error, /이미 실행 중/);
  assert.equal(fake.calls.length, 1);
  fake.calls[0].child.stdout.emit("data", Buffer.from("안녕\n"));
  fake.calls[0].child.emit("close", 0, null);
  const last = app.updates().at(-1);
  assert.deepEqual([last.sessionId, last.running, last.text, last.exit.code], [sessionId, false, "안녕\n", 0], "끝나면 바로 출력과 종료 코드를 보낸다");

  for (const [input, pattern] of [[{ sessionId, command: "   " }, /입력하세요/], [{ sessionId, command: 5 }, /입력하세요/], [{ sessionId: "없는-방", command: "ls" }, /세션을 찾을 수 없습니다/], [{ sessionId: await app.room(null), command: "ls" }, /작업 폴더가 없어/]]) {
    const result = await app.invoke("chat:command:run", input);
    assert.equal(result.ok, false);
    assert.match(result.error, pattern);
  }
  assert.equal(fake.calls.length, 1, "거절한 요청은 명령을 띄우지 않는다");
});

test("중지·창 닫기·앱 종료는 도는 명령을 끝내고, 도는 중에 스위치를 꺼도 중지할 수 있다", async (t) => {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-cmd-ipc-ws-")));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const fake = fakeSpawn();
  let on = true;
  const app = makeApp(t, { commandRunnerOn: () => on, commandSpawn: fake.spawn });
  const sessionId = await app.room(workspace);
  const done = () => new Promise((resolve) => setTimeout(resolve, 30));
  const running = () => app.updates().at(-1).running;

  await app.invoke("chat:command:run", { sessionId, command: "sleep 100" });
  on = false;
  assert.deepEqual(await app.invoke("chat:command:stop"), { ok: true });
  await done();
  assert.equal(running(), false);
  assert.equal(app.updates().at(-1).exit.stopped, true);

  on = true;
  await app.invoke("chat:command:run", { sessionId, command: "sleep 100" });
  for (const handler of app.windowEvents.closed) handler();
  await done();
  assert.equal(fake.calls.at(-1).child.kills, 1, "창을 닫으면 끝낸다(받을 창이 없어 끝 알림은 가지 않는다)");

  await app.invoke("chat:command:run", { sessionId, command: "sleep 100" });
  app.feature.shutdown();
  await done();
  assert.equal(fake.calls.at(-1).child.kills, 1, "앱을 끌 때 끝낸다");
  assert.equal(fake.calls.length, 3);
});

test("채팅 화면이 새로 실리면(새로 고침·렌더러 재시작) 화면은 모르는 도는 명령을 끝낸다", async (t) => {
  const workspace = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-cmd-ipc-ws-")));
  t.after(() => fs.rmSync(workspace, { recursive: true, force: true }));
  const fake = fakeSpawn();
  const app = makeApp(t, { commandRunnerOn: () => true, commandSpawn: fake.spawn });
  const sessionId = await app.room(workspace);
  await app.invoke("chat:command:run", { sessionId, command: "sleep 100" });
  assert.equal(app.webEvents["did-start-loading"].length, 1);
  for (const handler of app.webEvents["did-start-loading"]) handler();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(fake.calls.at(-1).child.kills, 1);
  assert.equal(app.updates().at(-1).running, false);
  assert.equal(app.updates().at(-1).exit.stopped, true);
  // 도는 명령이 없을 때의 새로 실림은 아무 일도 하지 않는다.
  for (const handler of app.webEvents["did-start-loading"]) handler();
  assert.equal(fake.calls.length, 1);
});

test("에이전트가 명령을 실행하는 길은 없다: 실행기는 채널 모듈 하나만 불러오고, 실행 채널은 패널 입력 칸만 부르며, 명령과 출력은 파일·로그에 쓰지 않는다", () => {
  const sources = (dir) => jsFilesUnder(dir).map((file) => [file, readSource(file)]);
  const requirers = sources("src").filter(([file, text]) => file !== "src/chat/command-runner.js" && /command-runner/.test(text)).map(([file]) => file);
  assert.deepEqual(requirers, ["src/chat/ipc/channels-command.js"]);
  const callers = sources("src").filter(([, text]) => /commandRun\b|chat:command:run/.test(text)).map(([file]) => file).sort();
  assert.deepEqual(callers, ["src/chat-preload.js", "src/chat/ipc/channels-command.js", "src/renderer/command-panel.js"]);
  assert.match(readSource("src/chat/ipc/channels-command.js"), /ctx\.ipcMain\.handle\(\s*"chat:command:run"/);
  for (const file of ["src/chat/command-runner.js", "src/chat/ipc/channels-command.js"]) {
    assert.doesNotMatch(readSource(file), /require\("(?:node:)?fs"\)|console\.|appendSystem|writeFile|appendFile/, `${file}은 명령과 출력을 남기지 않는다`);
  }
});
