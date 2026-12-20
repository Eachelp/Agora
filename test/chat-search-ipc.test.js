"use strict";

// 4단계 B의 IPC(src/chat/ipc/channels-search.js): 검색 채널이 저장소의 방 목록을 최근 갱신 순으로 워커에 넘기고,
// 내보내기 채널이 저장 창으로 고른 곳에 방을 .md로 쓰고, preload가 채널을 열고, 조립 구역(chat-ipc.js)이 채널을 등록한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { registerSearchChannels } = require("../src/chat/ipc/channels-search");
const { readSource } = require("./source-helpers.cjs");

function tempDir(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-search-ipc-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

const wrap = (handler) => async (_event, input) => {
  try { return { ok: true, ...((await handler(input || {})) || {}) }; } catch (error) { return { ok: false, error: error.message }; }
};

function register(extra) {
  const handlers = new Map();
  registerSearchChannels({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn) }, wrap, ...extra });
  return (channel, input) => handlers.get(channel)({}, input);
}

test("검색 채널: 저장소의 모든 방을 찾아 결과를 돌려주고, 저장소가 없으면 빈 결과다", async (t) => {
  const dir = tempDir(t);
  const entries = [{ id: "a", title: "첫 방", updatedAt: 2 }, { id: "b", title: "둘째 방", updatedAt: 1 }];
  for (const entry of entries) {
    fs.writeFileSync(path.join(dir, `${entry.id}.jsonl`), JSON.stringify({ v: 1, ts: 5, kind: "message", message: { id: "m", ts: 5, authorType: "user", text: `${entry.id} 바늘` } }) + "\n");
  }
  const store = { listSessions: () => entries, transcriptPath: (id) => path.join(dir, `${id}.jsonl`) };
  const invoke = register({ ensureStore: () => store });
  const found = await invoke("chat:sessions:search", { query: "바늘" });
  assert.equal(found.ok, true);
  assert.deepEqual(found.results.map((hit) => [hit.sessionId, hit.title, hit.snippet]), [["a", "첫 방", "a 바늘"], ["b", "둘째 방", "b 바늘"]]);
  assert.deepEqual((await invoke("chat:sessions:search", { query: "바" })).results, []);
  assert.deepEqual((await invoke("chat:sessions:search", {})).results, []);
  const none = register({ ensureStore: () => null });
  assert.deepEqual(await none("chat:sessions:search", { query: "바늘" }), { ok: true, results: [] });
});

function exportCtx(dir, saveDialog) {
  const calls = [];
  const messages = [{ authorType: "user", author: "user", text: "안녕", ts: new Date(2026, 11, 20, 10, 0).getTime() }];
  return {
    calls,
    ctx: {
      requireSession: (id) => { if (id !== "r1") throw new Error("세션을 찾을 수 없습니다."); },
      store: { readMeta: () => ({ id: "r1", title: "릴리스/논의" }) },
      projectForSession: () => ({ name: "Agora" }),
      getRoom: () => ({ messages, publicAgents: () => [{ id: "claude", name: "Claude", available: true, enabled: true }] }),
      chatWindow: { id: "window" },
      dialog: { showSaveDialog: async (parent, options) => { calls.push({ parent, options }); return saveDialog; } },
    },
  };
}

test("내보내기 채널: 저장 창의 기본 이름은 <방 제목>-<날짜>.md이고, 고른 곳에 방을 쓴다", async (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, "내 파일.md");
  const { ctx, calls } = exportCtx(dir, { canceled: false, filePath: target });
  const invoke = register(ctx);
  const result = await invoke("chat:sessions:export", { sessionId: "r1" });
  assert.deepEqual(result, { ok: true, saved: true, name: "내 파일.md" });
  assert.equal(calls[0].parent.id, "window");
  assert.match(calls[0].options.defaultPath, /^릴리스-논의-\d{4}-\d{2}-\d{2}\.md$/);
  assert.deepEqual(calls[0].options.filters, [{ name: "Markdown", extensions: ["md"] }]);
  const written = fs.readFileSync(target, "utf8");
  assert.ok(written.startsWith("# 릴리스/논의\n\n- 프로젝트: Agora\n"));
  assert.ok(written.includes("### 나 · 2026-12-20 10:00\n\n안녕\n"));
});

test("내보내기 채널: 저장 창을 취소하면 쓰지 않고, 없는 방·쓸 수 없는 곳은 오류로 알린다", async (t) => {
  const dir = tempDir(t);
  const canceled = register(exportCtx(dir, { canceled: true }).ctx);
  assert.deepEqual(await canceled("chat:sessions:export", { sessionId: "r1" }), { ok: true, saved: false });
  assert.deepEqual(fs.readdirSync(dir), []);
  assert.equal((await canceled("chat:sessions:export", { sessionId: "nope" })).ok, false);
  const blocked = register(exportCtx(dir, { canceled: false, filePath: path.join(dir, "없는폴더", "a.md") }).ctx);
  const failure = await blocked("chat:sessions:export", { sessionId: "r1" });
  assert.equal(failure.ok, false);
  assert.match(failure.error, /^저장하지 못했습니다: /);
});

test("preload는 두 채널을 열고, 조립 구역이 채널을 등록한다", () => {
  const preload = readSource("src/chat-preload.js");
  assert.match(preload, /SESSIONS_SEARCH: "chat:sessions:search"/);
  assert.match(preload, /sessionsSearch: \(query\) => ipcRenderer\.invoke\(INVOKE\.SESSIONS_SEARCH, \{ query \}\)/);
  assert.match(preload, /SESSIONS_EXPORT: "chat:sessions:export"/);
  assert.match(preload, /sessionsExport: \(sessionId\) => ipcRenderer\.invoke\(INVOKE\.SESSIONS_EXPORT, \{ sessionId \}\)/);
  assert.match(readSource("src/chat/chat-ipc.js"), /registerSearchChannels\(ctx\)/);
});
