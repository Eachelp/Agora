"use strict";

// 6-4a 기억 동기화의 배선: options.memorySyncConfig가 꺼져 있으면 동기화 코어를 불러오지 않고 아무것도 예약하지 않으며,
// 켜져 있으면 앱을 켤 때·설정을 바꿀 때·[지금 동기화]에 읽고 쓰고, 기억이 바뀐 30초 뒤에는 쓰기만 한다.
// 폴더는 임시 폴더이고 실제 claude·codex는 부르지 않는다(실행기는 쓰이지 않는 가짜). 첫 시험(꺼짐)이 sync.js를 불러오기 전의 모듈 캐시를 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createChatFeature } = require("../src/chat/chat-ipc");

const DEVICE = "0a1b2c3d";
const loadedCore = () => Object.keys(require.cache).filter((file) => /agora[\\/]memory[\\/]sync\.js$/.test(file));
const loadedGit = () => Object.keys(require.cache).filter((file) => /agora[\\/]memory[\\/]sync-git\.js$/.test(file));
const keyOf = (name) => crypto.createHash("sha256").update(name.normalize("NFKC").trim().toLowerCase()).digest("hex").slice(0, 16);
const pause = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(check, label) {
  for (let i = 0; i < 300; i += 1) {
    if (await check()) return;
    await pause();
  }
  assert.fail(`기다리던 일이 일어나지 않았다: ${label}`);
}

// root를 넘기면 그 홈을 다시 연다(앱을 껐다 켠 것과 같다).
function makeApp(t, { config, root: reopen } = {}) {
  const handlers = new Map();
  const root = reopen || fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-sync-ipc-")));
  const folder = path.join(root, "shared");
  fs.mkdirSync(folder, { recursive: true });
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { send() {} };
      this.isDestroyed = () => false;
      this.isMinimized = () => false;
      for (const name of ["show", "focus", "restore", "on", "once", "setMenuBarVisibility", "loadFile", "close"]) this[name] = () => {};
    }
  }
  const app = { root, folder, config: config === undefined ? undefined : config(folder) };
  const feature = createChatFeature({
    electron: { ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} }, dialog: {}, BrowserWindow: FakeBrowserWindow, shell: {} },
    storeRoot: path.join(root, "home"),
    capabilities: { defs: [], getRecord: () => null, discover: async () => [] },
    harnessAdapter: { runTurn() { throw new Error("이 시험은 CLI를 부르지 않는다"); } },
    builtinMemoryOn: () => true,
    ...(config === undefined ? {} : { memorySyncConfig: () => app.config }),
  });
  feature.registerIpcHandlers();
  feature.openWindow();
  let shutdown = false;
  app.shutdown = () => { shutdown = true; feature.shutdown(); };
  t.after(() => {
    if (!shutdown) feature.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  Object.assign(app, {
    feature,
    invoke: (channel, input = {}) => handlers.get(channel)({}, input),
    handlers,
    file: (name = "배포") => path.join(folder, "agora-memory", keyOf(name), `${DEVICE}.json`),
    async setup() {
      app.projectId = (await app.invoke("chat:projects:create", { name: "배포" })).activeProjectId;
      // 켜진 채 시작한 앱은 부팅 뒤 동기화를 한 번 한다. 그것이 끝난 뒤부터 시험이 본다.
      if (app.config) await until(async () => (await app.list()).sync.status !== "", "앱을 켤 때의 동기화");
      return app;
    },
    add: async (text) => assert.equal((await app.invoke("chat:memories:add", { projectId: app.projectId, scope: "project", type: "decision", text })).ok, true),
    list: () => app.invoke("chat:memories:list", { projectId: app.projectId, scope: "project" }),
  });
  return app;
}

const on = (folder) => ({ folder, device: DEVICE });

test("꺼짐: 동기화 코어를 불러오지 않고, 타이머를 예약하지 않으며, [지금 동기화]는 켜 달라고 거절하고, 기억 탭 목록에 동기화 줄이 없다", async (t) => {
  const app = await makeApp(t, { config: () => null }).setup();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await app.add("배포는 금요일 오후에만 한다");
  assert.equal((await app.list()).sync, null);
  const refused = await app.invoke("chat:memories:sync");
  assert.deepEqual([refused.ok, refused.error], [false, "기억 동기화가 꺼져 있습니다. 설정의 선택 기능에서 켜 주세요."]);
  app.feature.memorySyncChanged();
  t.mock.timers.tick(60_000);
  t.mock.timers.reset();
  await pause(30);
  assert.deepEqual(loadedCore(), []);
  assert.deepEqual(loadedGit(), []);
  assert.deepEqual(fs.readdirSync(app.folder), []);
  // 옵션이 아예 없는 앱(시험·옛 배선)도 같다.
  const bare = await makeApp(t).setup();
  await bare.add("옵션이 없어도 기억은 된다");
  assert.equal((await bare.list()).sync, null);
  assert.deepEqual(loadedCore(), []);
});

test("켬: [지금 동기화]는 읽고 쓴 뒤 상태 줄을 돌려주고, 기억 탭 목록이 그 줄을 싣는다. 폴더에는 자기 기기 파일이 생긴다", async (t) => {
  const app = await makeApp(t, { config: on }).setup();
  assert.match((await app.list()).sync.status, /^동기화함 \d\d:\d\d · 가져옴 0건 · 쓴 파일 0개$/, "부팅 뒤 동기화는 기억이 없어 쓴 것이 없다");
  await app.add("배포는 금요일 오후에만 한다");
  const done = await app.invoke("chat:memories:sync");
  assert.equal(done.ok, true);
  assert.match(done.status, /^동기화함 \d\d:\d\d · 가져옴 0건 · 쓴 파일 1개$/);
  assert.deepEqual((await app.list()).sync, { status: done.status });
  const snapshot = JSON.parse(fs.readFileSync(app.file(), "utf8"));
  assert.deepEqual(snapshot.records.map((r) => r.text), ["배포는 금요일 오후에만 한다"]);
  assert.equal(loadedCore().length, 1, "켜진 뒤 처음 동기화한 순간에 불러온다");
  assert.deepEqual(loadedGit(), [], "원격 git 설정이 꺼져 있으면 동기화가 돌아도 git 모듈은 불러오지 않는다");
  // 처음 합치기 전의 백업이 이 앱의 기억 폴더 옆에 생겼다.
  assert.ok(fs.readdirSync(path.join(app.root, "home", "memory")).some((name) => name.startsWith("builtin-backup-")));
});

test("폴더가 없으면 상태 줄에 한 줄로 알리고 기억과 대화는 막지 않는다", async (t) => {
  const app = await makeApp(t, { config: () => on(path.join(os.tmpdir(), "agora-없는-동기화-폴더")) }).setup();
  await app.add("폴더가 없어도 기억은 된다");
  const done = await app.invoke("chat:memories:sync");
  assert.equal(done.ok, true);
  assert.equal(done.status, "동기화하지 못했습니다: 동기화 폴더를 찾을 수 없습니다.");
  await app.add("그 뒤에도 기억은 된다");
  assert.equal((await app.list()).records.length, 2);
});

test("기억이 바뀌면 처음 바뀐 때부터 30초 뒤 한 번, 쓰기만 한다(합치지 않는다). 앱을 끄면 예약이 사라진다", async (t) => {
  const app = await makeApp(t, { config: on }).setup();
  // 다른 기기가 이미 올려 둔 레코드: 쓰기만 하는 동기화는 이것을 합치지 않는다.
  const other = path.join(app.folder, "agora-memory", keyOf("배포"));
  fs.mkdirSync(other, { recursive: true });
  const stranger = { id: "r-other", type: "fact", text: "다른 기기의 기억", trust: "user", status: "active", pinned: false, createdAt: 1, updatedAt: 1, supersedes: null, source: { author: "user" } };
  fs.writeFileSync(path.join(other, "ffffffff.json"), JSON.stringify({ v: 1, records: [stranger] }));

  t.mock.timers.enable({ apis: ["setTimeout"] });
  await app.add("첫 번째 기억");
  t.mock.timers.tick(20_000);
  await app.add("두 번째 기억"); // 타이머를 미루지 않는다
  t.mock.timers.tick(9_999);
  assert.equal(fs.existsSync(app.file()), false, "29.999초에는 쓰지 않는다");
  t.mock.timers.tick(1);
  t.mock.timers.reset();
  await until(() => fs.existsSync(app.file()), "30초 뒤 쓰기");
  await until(async () => /^폴더에 씀 /.test((await app.list()).sync.status), "상태 줄");
  assert.match((await app.list()).sync.status, /^폴더에 씀 \d\d:\d\d · 쓴 파일 1개$/);
  // 같은 ms에 만든 둘은 id(무작위) 순서로 쓰이므로 순서는 보지 않는다.
  assert.deepEqual(JSON.parse(fs.readFileSync(app.file(), "utf8")).records.map((r) => r.text).sort(), ["두 번째 기억", "첫 번째 기억"], "두 번의 변경이 한 번에 나갔다");
  assert.equal((await app.list()).records.length, 2, "다른 기기의 레코드는 합치지 않았다");

  // 앱을 끄면 예약된 쓰기도 일어나지 않는다.
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await app.add("세 번째 기억");
  app.shutdown();
  t.mock.timers.tick(60_000);
  t.mock.timers.reset();
  await pause(60);
  assert.equal(JSON.parse(fs.readFileSync(app.file(), "utf8")).records.length, 2);
});

test("앱을 켤 때 한 번 읽고 쓰고, 설정이 켜지거나 폴더가 바뀔 때만 다시 한다(같은 설정을 다시 저장해도 하지 않는다)", async (t) => {
  const before = await makeApp(t, { config: () => null }).setup();
  await before.add("켤 때 이미 있던 기억");
  before.shutdown();
  // 켜진 채 다시 시작: 부팅 뒤 한 번 읽고 쓴다.
  const app = makeApp(t, { config: on, root: before.root });
  app.projectId = before.projectId;
  await until(() => fs.existsSync(app.file()), "앱을 켤 때의 동기화");
  assert.deepEqual(JSON.parse(fs.readFileSync(app.file(), "utf8")).records.map((r) => r.text), ["켤 때 이미 있던 기억"]);

  // 같은 설정을 다시 저장: 동기화하지 않는다(지운 자기 파일이 다시 생기지 않는다). [지금 동기화]는 다시 만든다.
  fs.rmSync(app.file());
  app.feature.memorySyncChanged();
  await pause(60);
  assert.equal(fs.existsSync(app.file()), false);
  assert.equal((await app.invoke("chat:memories:sync")).ok, true);
  assert.equal(fs.existsSync(app.file()), true);

  // 폴더를 바꿔 저장하면 새 폴더에 한 번 읽고 쓴다.
  const second = path.join(app.root, "second");
  fs.mkdirSync(second);
  app.config = on(second);
  app.feature.memorySyncChanged();
  await until(() => fs.existsSync(path.join(second, "agora-memory", keyOf("배포"), `${DEVICE}.json`)), "폴더를 바꾼 뒤의 동기화");

  // 끄면 아무것도 하지 않고 폴더의 파일은 그대로 둔다. 기억 탭의 동기화 줄도 사라진다.
  app.config = null;
  app.feature.memorySyncChanged();
  await pause(60);
  assert.equal((await app.list()).sync, null);
  assert.ok(fs.existsSync(app.file()), "꺼도 폴더의 파일은 지우지 않는다");
});

test("더 새로운 앱이 만든 프로젝트와 저장소는 기억 탭처럼 동기화에서도 건드리지 않는다", async (t) => {
  const newer = (file) => fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), schemaVersion: 999 }));
  const app = await makeApp(t, { config: on }).setup();
  const other = (await app.invoke("chat:projects:create", { name: "릴리스" })).activeProjectId;
  await app.add("배포 기억");
  assert.equal((await app.invoke("chat:memories:add", { projectId: other, scope: "project", type: "decision", text: "릴리스 기억" })).ok, true);
  const theirs = path.join(app.folder, "agora-memory", keyOf("릴리스"));
  fs.mkdirSync(theirs, { recursive: true });
  const stranger = { id: "r-other", type: "fact", text: "다른 기기의 릴리스 기억", trust: "user", status: "active", pinned: false, createdAt: 1, updatedAt: 1, supersedes: null, source: { author: "user" } };
  fs.writeFileSync(path.join(theirs, "ffffffff.json"), JSON.stringify({ v: 1, records: [stranger] }));
  newer(path.join(app.root, "home", "projects", `${other}.json`));
  assert.match((await app.invoke("chat:memories:sync")).status, /^동기화함 /);
  assert.equal(fs.existsSync(app.file()), true, "읽기 전용이 아닌 프로젝트는 동기화한다");
  assert.equal(fs.existsSync(path.join(theirs, `${DEVICE}.json`)), false, "읽기 전용 프로젝트의 기억은 폴더에 쓰지 않는다");
  assert.doesNotMatch(fs.readFileSync(path.join(app.root, "home", "memory", "builtin", `project-${other}.jsonl`), "utf8"), /다른 기기의 릴리스 기억/, "읽기 전용 프로젝트에는 합치지 않는다");

  // 저장소 전체가 읽기 전용이면 아무것도 읽거나 쓰지 않고 백업도 만들지 않는다.
  const before = await makeApp(t, { config: () => null }).setup();
  await before.add("읽기 전용이 될 저장소의 기억");
  before.shutdown();
  newer(path.join(before.root, "home", "config.json"));
  const frozen = makeApp(t, { config: on, root: before.root });
  const done = await frozen.invoke("chat:memories:sync");
  assert.equal(done.status, "동기화하지 못했습니다: 이 저장소는 더 새로운 버전에서 만들어져 읽기 전용입니다.");
  assert.deepEqual(fs.readdirSync(path.join(before.root, "home", "memory")), ["builtin"]);
  assert.deepEqual(fs.readdirSync(before.folder), []);
});

test("배선: 채널·preload·저장소 손잡이·종료 정리가 이어져 있고, main.js는 얇은 연결만 한다", () => {
  const { readSource } = require("./source-helpers.cjs");
  assert.match(readSource("src/chat-preload.js"), /MEMORIES_SYNC: "chat:memories:sync"/);
  assert.match(readSource("src/chat-preload.js"), /memoriesSync: \(\) => ipcRenderer\.invoke\(INVOKE\.MEMORIES_SYNC\)/);
  const host = readSource("src/chat/chat-ipc.js");
  assert.match(host, /onChange: \(\) => ctx\.touchMemorySync\(\)/);
  assert.match(host, /registerMemorySyncChannels\(ctx\);/);
  assert.match(host, /ctx\.stopMemorySync\(\);/);
  assert.doesNotMatch(host.split("\n").slice(0, 70).join("\n"), /agora\/memory\/sync"/, "chat-ipc.js는 동기화 코어를 직접 불러오지 않는다");
  const main = readSource("src/main.js");
  assert.match(main, /memorySyncConfig: \(\) => memorySyncConfig\(readSettings\(\)\)/);
  assert.match(main, /chatFeature\.memorySyncChanged\(\);/);
  assert.doesNotMatch(main, /agora\/memory\/sync/, "main.js는 동기화 코어를 직접 불러오지 않는다");
  assert.match(readSource("src/chat/ipc/channels-memory-sync.js"), /require\("\.\.\/\.\.\/agora\/memory\/sync"\)/);
  assert.match(readSource("src/chat/ipc/channels-memory-sync.js"), /on\.git \? require\("\.\.\/\.\.\/agora\/memory\/sync-git"\)\.createSyncGit\(\) : undefined/);
  assert.doesNotMatch(host, /memory\/sync-git/);
  assert.doesNotMatch(main, /memory\/sync-git/);
});

test("원격 git을 켬: 그 순간 처음 git 모듈을 불러오고, 저장소가 아닌 폴더는 상태 줄에 한 줄로 알리되 폴더 동기화는 끝난다(대화·기억은 막지 않는다)", async (t) => {
  const app = await makeApp(t, { config: (folder) => ({ ...on(folder), git: false }) }).setup();
  assert.deepEqual(loadedGit(), []);
  // 스위치만 켜도(폴더·기기 id는 그대로) 한 번 동기화한다.
  app.config = { ...app.config, git: true };
  app.feature.memorySyncChanged();
  await until(async () => /원격 git: /.test((await app.list()).sync.status), "원격 git을 켠 뒤의 동기화");
  assert.equal(loadedGit().length, 1);
  await app.add("저장소가 아니어도 기억은 된다");
  const done = await app.invoke("chat:memories:sync");
  assert.equal(done.ok, true);
  assert.match(done.status, /^동기화함 \d\d:\d\d · 가져옴 0건 · 쓴 파일 1개 · 원격 git: (동기화 폴더가 git 저장소가 아닙니다\.|git을 찾을 수 없습니다\. git을 설치하거나 PATH를 확인해 주세요\.)$/);
  assert.equal(fs.existsSync(app.file()), true, "git이 실패해도 폴더에는 썼다");
  assert.deepEqual((await app.list()).sync, { status: done.status });
  await app.add("그 뒤에도 기억은 된다");
  assert.equal((await app.list()).records.length, 2);
});
