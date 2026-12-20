"use strict";

// v1.15.0에서 AnchorMind 기억 애드온을 걷은 뒤에도 옛 데이터를 지우거나 고치지 않는다.
// 이 파일만 옛 칸의 이름(settings.json의 anchorMind, 프로젝트 파일의 anchorMindEnabled)을 적는다. 앱은 그 칸을 읽을 때 무시만 한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { readSettingsFile, writeSettingsFile } = require("../src/settings-file");
const { optionalState } = require("../src/optional-features");
const { ProjectStore } = require("../src/agora/project-store");
const { createProjectMemory } = require("../src/chat/ipc/project-memory");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { readSource } = require("./source-helpers.cjs");

const tmp = (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-legacy-addon-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
};
const LEGACY_SETTINGS = { enabled: true, folder: "D:/AnchorMind", startCommand: "start", stopCommand: "stop", lastConsolidateAt: 123 };

test("1. settings.json에 남은 옛 칸은 선택 기능 상태에 끼지 않고, 이어지는 설정 저장이 그 칸을 지우거나 고치지 않는다", (t) => {
  const file = path.join(tmp(t), "settings.json");
  writeSettingsFile(file, { fontSize: 14, builtinMemory: true, anchorMind: LEGACY_SETTINGS });
  const settings = readSettingsFile(file);
  assert.deepEqual(optionalState(settings), optionalState({ fontSize: 14, builtinMemory: true }), "옛 칸은 읽지 않는다");
  writeSettingsFile(file, { builtinMemory: false });
  writeSettingsFile(file, { fontSize: 16 });
  assert.deepEqual(readSettingsFile(file), { fontSize: 16, builtinMemory: false, anchorMind: LEGACY_SETTINGS });
});

test("1. 프로젝트 파일에 남은 옛 칸은 읽을 때 무시되고, 저장해도 디스크의 그 칸은 그대로다(보내도 바뀌지 않는다)", (t) => {
  const root = tmp(t);
  const projects = new ProjectStore({ root }).init();
  const { id } = projects.createProject({ name: "옛 프로젝트" });
  const file = path.join(root, "projects", `${id}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), anchorMindEnabled: true }));
  assert.equal(projects.getProject(id).name, "옛 프로젝트");
  assert.ok(projects.listProjects().some((project) => project.id === id));
  projects.updateProject(id, { name: "새 이름", memoryOff: true });
  projects.updateProject(id, { anchorMindEnabled: false });
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual([onDisk.name, onDisk.memoryOff, onDisk.anchorMindEnabled], ["새 이름", true, true]);
});

test("2. 옛 칸이 켜져 있던 프로젝트의 기억 방식은 memoryOff와 전역 내장 스위치만 따른다", () => {
  const projects = {
    old: { id: "old", anchorMindEnabled: true },
    oldOff: { id: "oldOff", anchorMindEnabled: true, memoryOff: true },
    oldLocked: { id: "oldLocked", anchorMindEnabled: true, readOnly: true },
    plain: { id: "plain" },
  };
  const memoryFor = (builtin, store = { readOnly: false }) => createProjectMemory({
    store,
    ensureProjectStore: () => ({ getProject: (id) => projects[id] }),
    options: { builtinMemoryOn: () => builtin },
  });
  const modes = (memory) => Object.fromEntries(["old", "oldOff", "oldLocked", "plain", "gone"].map((id) => [id, memory.memoryModeOf(id)]));
  assert.deepEqual(modes(memoryFor(true)), { old: "builtin", oldOff: "off", oldLocked: "off", plain: "builtin", gone: "off" });
  assert.deepEqual(modes(memoryFor(false)), { old: "off", oldOff: "off", oldLocked: "off", plain: "off", gone: "off" }, "전역이 꺼지면 모두 끔이다");
  assert.deepEqual(modes(memoryFor(true, { readOnly: true })), { old: "off", oldOff: "off", oldLocked: "off", plain: "off", gone: "off" }, "읽기 전용 저장소는 끔이다");
  assert.equal(memoryFor(true).memoryModeOfProject(projects.old, false), "off", "목록이 넘긴 스위치 값이 이긴다");
});

test("1·2. 옛 칸이 있는 프로젝트도 앱이 켜지고 목록에는 내장으로 실리며, 기억 방식을 바꿔 저장해도 옛 칸은 그대로다", async (t) => {
  const root = tmp(t);
  const handlers = new Map();
  const feature = createChatFeature({
    electron: {
      ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} },
      dialog: {},
      BrowserWindow: class BrowserWindow {},
      shell: {},
    },
    storeRoot: root,
    capabilities: { defs: [], getRecord: () => null, discover: async () => [] },
    builtinMemoryOn: () => true,
  });
  feature.registerIpcHandlers();
  t.after(() => feature.shutdown());
  const invoke = (channel, input = {}) => handlers.get(channel)({}, input);
  const projectId = (await invoke("chat:projects:create", { name: "옛 프로젝트" })).activeProjectId;
  const file = path.join(root, "projects", `${projectId}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), anchorMindEnabled: true }));
  const modeOf = async () => (await invoke("chat:state")).projects.find((project) => project.id === projectId).memoryMode;
  assert.equal(await modeOf(), "builtin");
  for (const [patch, expected] of [[{ memoryOff: true }, "off"], [{ memoryOff: false }, "builtin"], [{ name: "고친 이름", anchorMindEnabled: false }, "builtin"]]) {
    const result = await invoke("chat:projects:update", { projectId, patch });
    assert.equal(result.ok, true, result.error);
    assert.equal(await modeOf(), expected, JSON.stringify(patch));
  }
  const onDisk = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.deepEqual([onDisk.name, onDisk.memoryOff, onDisk.anchorMindEnabled], ["고친 이름", false, true]);
});

test("4. 앱은 AnchorMind 서버를 켜거나 끄는 코드도, 그 채널과 모듈도 갖지 않는다", () => {
  const main = readSource("src/main.js");
  // main.js에 AnchorMind라는 말이 한 번도 없다: 설정 저장이 옛 anchorMind 칸을 읽거나 쓰거나 지우는 코드도 없다(불변식 1).
  assert.doesNotMatch(main, /anchormind/i);
  assert.doesNotMatch(readSource("src/settings.js") + readSource("src/settings.html") + readSource("src/chat-preload.js"), /anchormind/i);
  for (const gone of ["src/agora/anchormind-client.js", "src/agora/anchormind-process.js", "src/chat/ipc/channels-anchormind.js", "src/renderer/chat/anchormind.js"]) {
    assert.equal(fs.existsSync(path.join(__dirname, "..", gone)), false, gone);
  }
});
