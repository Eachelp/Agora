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
