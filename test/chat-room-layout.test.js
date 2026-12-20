"use strict";

// 4단계 H4: 방 고정·순서·보관. 순서 규칙(chat-room-layout.js)과 저장소 칸(setSessionLayout).
// 이어지는 IPC·사이드바 payload 시험은 아래 이어진다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ChatStore } = require("../src/chat/chat-store");
const { layoutOf, orderRooms, reorderIds } = require("../src/chat/chat-room-layout");

function tmpRoot(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-room-layout-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

const ids = (entries) => entries.map((entry) => entry.id);

test("순서 규칙: 고정은 맨 위, 보관은 맨 끝, 손으로 놓지 않은 새 방은 놓은 방 위에, 놓은 방은 order 순이다", () => {
  const rooms = [
    { id: "old", updatedAt: 1 },
    { id: "new", updatedAt: 9 },
    { id: "mid", updatedAt: 5 },
    { id: "placed-2", updatedAt: 99, order: 2 },
    { id: "placed-1", updatedAt: 1, order: 1 },
    { id: "pinned-old", updatedAt: 1, pinned: true },
    { id: "pinned-new", updatedAt: 8, pinned: true },
    { id: "pinned-placed", updatedAt: 7, pinned: true, order: 1 },
    { id: "kept", updatedAt: 100, archived: true },
  ];
  assert.deepEqual(ids(orderRooms(rooms)), [
    "pinned-new", "pinned-old", "pinned-placed",
    "new", "mid", "old", "placed-1", "placed-2",
    "kept",
  ]);
  assert.deepEqual(ids(rooms), rooms.map((room) => room.id), "받은 배열은 그대로 둔다");
  assert.deepEqual(ids(orderRooms([{ id: "a", updatedAt: 2, order: 3 }, { id: "b", updatedAt: 9, order: 3 }])), ["b", "a"], "order가 같으면 최근 갱신이 위");
});

test("칸 읽기: 참인 칸만 남기고, 보관한 방은 고정으로 보지 않으며, 엉뚱한 값은 칸이 없는 것으로 본다", () => {
  assert.deepEqual(layoutOf({}), {});
  assert.deepEqual(layoutOf({ pinned: true, order: 3 }), { pinned: true, order: 3 });
  assert.deepEqual(layoutOf({ archived: true }), { archived: true });
  assert.deepEqual(layoutOf({ pinned: true, archived: true, order: 2 }), { archived: true, order: 2 });
  assert.deepEqual(layoutOf({ pinned: "yes", archived: 1, order: "3" }), {});
  assert.deepEqual(layoutOf({ pinned: false, order: NaN }), {});
});

test("순서 바꾸기: 앞이나 뒤에 끼우고, 같은 방이거나 목록에 없으면 null이다", () => {
  const list = ["a", "b", "c", "d"];
  assert.deepEqual(reorderIds(list, { id: "d", targetId: "b", before: true }), ["a", "d", "b", "c"]);
  assert.deepEqual(reorderIds(list, { id: "a", targetId: "c", before: false }), ["b", "c", "a", "d"]);
  assert.deepEqual(reorderIds(list, { id: "b", targetId: "a", before: true }), ["b", "a", "c", "d"]);
  assert.deepEqual(reorderIds(list, { id: "a", targetId: "b", before: true }), ["a", "b", "c", "d"], "제자리");
  assert.equal(reorderIds(list, { id: "a", targetId: "a", before: true }), null);
  assert.equal(reorderIds(list, { id: "a", targetId: "x", before: true }), null);
  assert.equal(reorderIds(list, { id: "x", targetId: "a", before: true }), null);
  assert.equal(reorderIds(list, { id: "a", targetId: "b", before: "yes" }), null, "앞뒤는 참거짓으로만 받는다");
});

test("저장소: 칸을 meta와 색인에 쓰되 updatedAt은 올리지 않고, 색인을 다시 만들어도 남는다", (t) => {
  const root = tmpRoot(t);
  const store = new ChatStore({ root }).init();
  const older = store.createSession({ title: "오래된 방" });
  const newer = store.createSession({ title: "새 방" });
  const snapshot = () => store.listSessions().map((entry) => [entry.id, entry.updatedAt]);
  const before = snapshot();

  assert.equal(store.setSessionLayout(older.id, { pinned: true, order: 2 }), true);
  assert.deepEqual([store.readMeta(older.id).pinned, store.readMeta(older.id).order], [true, 2]);
  const entry = store.listSessions().find((item) => item.id === older.id);
  assert.deepEqual([entry.pinned, entry.order], [true, 2]);
  const plain = store.listSessions().find((item) => item.id === newer.id);
  assert.equal("pinned" in plain || "archived" in plain || "order" in plain, false, "칸을 안 쓴 방의 색인은 옛 모양 그대로다");
  assert.equal(store.setSessionLayout(older.id, { pinned: true, order: 2 }), false, "같은 값을 다시 쓰면 바뀐 것이 없다");
  assert.deepEqual(snapshot(), before, "고정해도 최근 갱신 순서가 바뀌지 않는다");

  fs.rmSync(path.join(root, "index.json"), { force: true });
  const reopened = new ChatStore({ root }).init();
  const again = reopened.listSessions().find((item) => item.id === older.id);
  assert.deepEqual([again.pinned, again.order], [true, 2], "색인은 meta에서 다시 만든다");

  assert.equal(store.setSessionLayout(older.id, { pinned: null, order: null }), true);
  assert.equal("pinned" in store.readMeta(older.id) || "order" in store.readMeta(older.id), false, "거짓·null은 칸을 지운다");
  assert.equal(store.setSessionLayout("없는-방", { pinned: true }), false);
});

test("저장소: 더 새로운 버전이 만든 방(읽기 전용)에는 쓰지 않는다", (t) => {
  const store = new ChatStore({ root: tmpRoot(t) }).init();
  const meta = store.createSession({ title: "미래의 방" });
  const file = store.metaPath(meta.id);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), schemaVersion: 99 }));
  assert.equal(store.setSessionLayout(meta.id, { archived: true }), false);
  assert.equal(JSON.parse(fs.readFileSync(file, "utf8")).archived, undefined);
});

// ---- IPC: 고정·보관·순서 채널과 사이드바 payload(진짜 저장소) ----

const { createChatFeature } = require("../src/chat/chat-ipc");
const { readSource } = require("./source-helpers.cjs");

function makeFeature(t) {
  const handlers = new Map();
  const storeRoot = tmpRoot(t);
  const feature = createChatFeature({
    electron: { ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} }, dialog: {}, BrowserWindow: class BrowserWindow {}, shell: {} },
    storeRoot,
    // 이 PC에 설치된 CLI를 찾거나 띄우지 않는다.
    capabilities: { defs: [], getRecord: () => null, discover: async () => [] },
  });
  feature.registerIpcHandlers();
  return Object.assign((channel, input = {}) => handlers.get(channel)({}, input), { storeRoot });
}

// 프로젝트 하나에 방 셋(맨 위가 가장 최근)을 만든다. 방 id는 위에서부터 [c, b, a].
async function threeRooms(t) {
  const invoke = makeFeature(t);
  const project = (await invoke("chat:projects:create", { name: "배치 프로젝트" })).activeProjectId;
  const made = [];
  for (let n = 0; n < 3; n += 1) {
    made.push((await invoke("chat:sessions:create", { projectId: project })).activeSessionId);
    await new Promise((resolve) => setTimeout(resolve, 3));
  }
  const [a, b, c] = made;
  const order = async () => ids((await invoke("chat:state")).sessionsByProject[project]).filter((id) => made.includes(id));
  return { invoke, project, a, b, c, order };
}

test("IPC: 고정하면 그 프로젝트 목록의 맨 위로, 풀면 제자리로 돌아간다", async (t) => {
  const { invoke, a, b, c, order } = await threeRooms(t);
  assert.deepEqual(await order(), [c, b, a], "처음은 최근 갱신 순");
  const pinned = await invoke("chat:sessions:pin", { sessionId: a, pinned: true });
  assert.equal(pinned.ok, true);
  assert.deepEqual(ids(Object.values(pinned.sessionsByProject).flat()).filter((id) => [a, b, c].includes(id)), [a, c, b]);
  assert.equal(pinned.sessions.find((entry) => entry.id === a).pinned, true, "활성 프로젝트의 sessions도 같은 순서·칸이다");
  assert.equal(pinned.sessions[0].id, a);
  assert.deepEqual(await order(), [a, c, b]);
  assert.equal((await invoke("chat:sessions:pin", { sessionId: a, pinned: false })).ok, true);
  assert.deepEqual(await order(), [c, b, a]);
  assert.equal((await invoke("chat:sessions:pin", { sessionId: "없는-방", pinned: true })).ok, false);
});

test("IPC: 보관하면 맨 끝으로 가고 고정이 풀리며, 보관한 방은 고정할 수 없고, 되돌리면 목록으로 돌아온다", async (t) => {
  const { invoke, a, b, c, order } = await threeRooms(t);
  await invoke("chat:sessions:pin", { sessionId: c, pinned: true });
  const archived = await invoke("chat:sessions:archive", { sessionId: c, archived: true });
  assert.equal(archived.ok, true);
  const entry = Object.values(archived.sessionsByProject).flat().find((item) => item.id === c);
  assert.deepEqual([entry.archived, entry.pinned], [true, undefined], "보관하면 고정이 풀린다");
  assert.deepEqual(await order(), [b, a, c]);
  const refused = await invoke("chat:sessions:pin", { sessionId: c, pinned: true });
  assert.equal(refused.ok, false);
  assert.match(refused.error, /보관한 방/);
  assert.equal((await invoke("chat:sessions:archive", { sessionId: c, archived: false })).ok, true);
  assert.deepEqual(await order(), [c, b, a], "되돌린 방은 새 방처럼 맨 위에 선다");
  assert.equal((await invoke("chat:sessions:archive", { sessionId: "없는-방", archived: true })).ok, false);
});

test("IPC: 끌어서 놓으면 같은 목록 안에서 순서가 바뀌고, 그 뒤 새 방은 맨 위에 선다", async (t) => {
  const { invoke, project, a, b, c, order } = await threeRooms(t);
  const moved = await invoke("chat:sessions:reorder", { sessionId: a, targetId: c, before: true });
  assert.equal(moved.ok, true);
  assert.deepEqual(await order(), [a, c, b]);
  assert.equal((await invoke("chat:sessions:reorder", { sessionId: a, targetId: b, before: false })).ok, true);
  assert.deepEqual(await order(), [c, b, a]);
  await invoke("chat:sessions:pin", { sessionId: a, pinned: false });
  await invoke("chat:sessions:archive", { sessionId: a, archived: false });
  assert.deepEqual(await order(), [c, b, a], "이미 그 상태로 다시 정해도 손으로 놓은 자리는 그대로다");
  const fresh = (await invoke("chat:sessions:create", { projectId: project })).activeSessionId;
  const all = ids((await invoke("chat:state")).sessionsByProject[project]);
  assert.equal(all[0], fresh, "손으로 놓은 방들 위에 새 방이 선다");
});

test("IPC: 칸이 다른 방(고정·일반, 다른 프로젝트, 보관)끼리, 제자리로의 끌기는 오류이고 아무것도 바꾸지 않는다", async (t) => {
  const { invoke, a, b, c, order } = await threeRooms(t);
  await invoke("chat:sessions:pin", { sessionId: a, pinned: true });
  const other = (await invoke("chat:projects:create", { name: "다른 프로젝트" })).session.meta.id;
  await invoke("chat:sessions:archive", { sessionId: b, archived: true });
  const before = await order();
  for (const input of [
    { sessionId: a, targetId: c, before: true },
    { sessionId: c, targetId: a, before: true },
    { sessionId: c, targetId: other, before: true },
    { sessionId: c, targetId: b, before: true },
    { sessionId: b, targetId: c, before: true },
    { sessionId: c, targetId: c, before: true },
    { sessionId: c, targetId: a, before: "yes" },
    { sessionId: c, targetId: "없는-방", before: true },
  ]) {
    assert.equal((await invoke("chat:sessions:reorder", input)).ok, false, JSON.stringify(input));
  }
  assert.deepEqual(await order(), before);
});

test("preload는 세 채널을 열고, 조립 구역이 채널을 등록한다", () => {
  const preload = readSource("src/chat-preload.js");
  for (const channel of ["pin", "archive", "reorder"]) assert.match(preload, new RegExp(`SESSIONS_${channel.toUpperCase()}: "chat:sessions:${channel}"`));
  assert.match(preload, /sessionsPin: \(sessionId, pinned\) => ipcRenderer\.invoke\(INVOKE\.SESSIONS_PIN, \{ sessionId, pinned \}\)/);
  assert.match(preload, /sessionsArchive: \(sessionId, archived\) => ipcRenderer\.invoke\(INVOKE\.SESSIONS_ARCHIVE, \{ sessionId, archived \}\)/);
  assert.match(preload, /sessionsReorder: \(sessionId, targetId, before\) => ipcRenderer\.invoke\(INVOKE\.SESSIONS_REORDER, \{ sessionId, targetId, before \}\)/);
  assert.match(readSource("src/chat/chat-ipc.js"), /registerLayoutChannels\(ctx\)/);
});

test("IPC: 다른 프로젝트로 옮긴 방은 옛 프로젝트에서 놓은 자리를 잃고 새 목록 맨 위에 서며, 고정은 그대로다", async (t) => {
  const { invoke, a, b, c } = await threeRooms(t);
  await invoke("chat:sessions:reorder", { sessionId: a, targetId: c, before: true });
  await invoke("chat:sessions:pin", { sessionId: b, pinned: true });
  const other = (await invoke("chat:projects:create", { name: "옮겨 갈 프로젝트" })).activeProjectId;
  for (const id of [a, b]) assert.equal((await invoke("chat:sessions:move", { sessionId: id, projectId: other })).ok, true);
  const rooms = Object.values((await invoke("chat:state")).sessionsByProject).flat();
  const [moved, pinned] = [a, b].map((id) => rooms.find((entry) => entry.id === id));
  assert.equal(moved.order, undefined);
  assert.deepEqual([pinned.pinned, pinned.order], [true, undefined]);
});

test("IPC: 프로젝트를 지워 분류되지 않음으로 옮겨진 방도 놓은 자리를 잃는다", async (t) => {
  const { invoke, project, a, b, c } = await threeRooms(t);
  await invoke("chat:sessions:reorder", { sessionId: a, targetId: c, before: true });
  assert.equal((await invoke("chat:projects:delete", { projectId: project })).ok, true);
  const rooms = Object.values((await invoke("chat:state")).sessionsByProject).flat();
  for (const id of [a, b, c]) assert.equal(rooms.find((entry) => entry.id === id).order, undefined, id);
});

test("IPC: 더 새로운 버전이 만든 방은 고정·보관·순서를 바꿀 수 없다는 오류를 돌려주고, 성공한 척하지 않는다", async (t) => {
  const { invoke, a, b, c, order } = await threeRooms(t);
  const file = new ChatStore({ root: invoke.storeRoot }).metaPath(b);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), schemaVersion: 99 }));
  const before = await order();
  for (const [channel, input] of [
    ["chat:sessions:pin", { sessionId: b, pinned: true }],
    ["chat:sessions:archive", { sessionId: b, archived: true }],
    ["chat:sessions:reorder", { sessionId: b, targetId: a, before: false }],
  ]) {
    const result = await invoke(channel, input);
    assert.equal(result.ok, false, channel);
    assert.match(result.error, /읽기 전용/, channel);
  }
  assert.deepEqual(await order(), before);
  assert.equal((await invoke("chat:sessions:pin", { sessionId: c, pinned: true })).ok, true, "다른 방은 그대로 된다");
});
