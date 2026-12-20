"use strict";

// 4단계 H5(스레드 분기): 메시지의 ⋯ 메뉴 "여기서 새 방으로"가 그 메시지까지를 복사한 새 방을 만든다.
// 저장소 쪽(src/chat/chat-fork.js), IPC(channels-projects.js의 chat:sessions:fork), 화면(src/renderer/chat/message-menu.js)을 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { ChatStore } = require("../src/chat/chat-store");
const { forkSession } = require("../src/chat/chat-fork");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { FakeNode, makeDocument } = require("./question-fake-dom.cjs");
const { readSource, rendererDeclarations } = require("./source-helpers.cjs");

function tempRoot(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-fork-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

const say = (id, authorType, text, extra = {}) => ({
  kind: "message",
  message: { id, ts: 1000, authorType, author: authorType === "user" ? "user" : authorType === "agent" ? "claude" : "system", text, ...extra },
});

// 원본 방: 토론 하나가 끝나 있고(d1), 둘째 토론(d2)은 a4에서 자르면 결론이 잘려 나간다.
function seedSource(store) {
  const meta = store.createSession({
    title: "릴리스 논의", projectId: "p-1", workspace: "D:/work", permissionMode: "workspace-read",
    agents: { claude: { model: "opus", effort: "high" } },
  });
  const id = meta.id;
  fs.writeFileSync(path.join(store.attachmentsDir(id), "aaaa.txt"), "첨부 A");
  fs.writeFileSync(path.join(store.attachmentsDir(id), "bbbb.txt"), "첨부 B");
  const events = [
    say("u1", "user", "첫 질문", { attachments: [{ id: "aaaa", name: "a.txt", fileName: "aaaa.txt", kind: "text", size: 4 }] }),
    say("a1", "agent", "첫 답", { runId: "run-1", turnRootId: "u1" }),
    say("s1", "system", "자율 토론 시작", { discussionStart: { discussionId: "d1", startMessageId: "u1", participants: ["claude", "codex"], budget: 9 } }),
    say("a2", "agent", "토론 발언 1"),
    say("a3", "agent", "토론 발언 2"),
    say("c1", "system", "토론 결론", { discussionMeta: { discussionId: "d1", startMessageId: "u1", endMessageId: "a3", concluded: true } }),
    say("u2", "user", "둘째 질문", { attachments: [{ id: "bbbb", name: "b.txt", fileName: "bbbb.txt", kind: "text", size: 4 }] }),
    say("s2", "system", "자율 토론 시작", { discussionStart: { discussionId: "d2", startMessageId: "u2", participants: ["claude", "codex"], budget: 9 } }),
    say("a4", "agent", "둘째 토론 발언 1", { simplifyMeta: { messageId: "a1", text: "첫 답", fromAgentId: "claude" } }),
    say("a5", "agent", "둘째 토론 발언 2"),
    say("c2", "system", "토론 결론", { discussionMeta: { discussionId: "d2", startMessageId: "u2", endMessageId: "a5", concluded: true } }),
  ];
  for (const event of events) store.appendEvent(id, event);
  store.appendEvent(id, { kind: "user_question_open", question: { questionId: "q1" } });
  fs.writeFileSync(store.runSummaryPath(id), "{\"runId\":\"run-1\"}\n");
  store.updateMeta(id, {
    keepCalling: true,
    orchestrator: { enabled: true, leadId: "claude" },
    pendingDiscussionRecord: "d1",
    attention: "done",
    status: "running",
  });
  return id;
}

function makeStore(t) {
  const store = new ChatStore({ root: tempRoot(t) });
  store.init();
  return store;
}

test("그 메시지까지만 복사하고, 모든 메시지 id를 새로 만들어 기억 키가 겹치지 않는다", (t) => {
  const store = makeStore(t);
  const sourceId = seedSource(store);
  const before = fs.readFileSync(store.transcriptPath(sourceId), "utf8");
  const sourceMeta = store.readMeta(sourceId);

  const forked = forkSession(store, sourceId, "a4");
  const copy = store.readMessages(forked.id);
  assert.deepEqual(copy.map((m) => m.text), ["첫 질문", "첫 답", "자율 토론 시작", "토론 발언 1", "토론 발언 2", "토론 결론", "둘째 질문", "자율 토론 시작", "둘째 토론 발언 1"]);

  const oldIds = new Set(store.readMessages(sourceId).map((m) => m.id));
  const newIds = copy.map((m) => m.id);
  assert.equal(new Set(newIds).size, newIds.length, "새 방 안에서 id가 겹치지 않는다");
  assert.ok(newIds.every((id) => typeof id === "string" && !oldIds.has(id)), "원본의 id를 하나도 쓰지 않는다");
  const keys = (ids) => new Set(ids.map((id) => `agora-r-${id}-0`));
  assert.equal([...keys(newIds)].filter((key) => keys([...oldIds]).has(key)).length, 0, "기억 키가 겹치지 않는다");

  assert.equal(fs.readFileSync(store.transcriptPath(sourceId), "utf8"), before, "원본 기록은 그대로다");
  assert.deepEqual(store.readMeta(sourceId), sourceMeta, "원본 방 메타도 그대로다");
});

test("메시지가 서로 가리키는 id를 새 id로 고치고, 결론이 잘린 토론의 표시는 걷는다", (t) => {
  const store = makeStore(t);
  const forked = forkSession(store, seedSource(store), "a4");
  const [u1, a1, s1, , a3, c1, u2, s2, a4] = store.readMessages(forked.id);
  assert.equal(a1.turnRootId, u1.id);
  assert.deepEqual([c1.discussionMeta.startMessageId, c1.discussionMeta.endMessageId], [u1.id, a3.id]);
  assert.equal(c1.discussionMeta.discussionId, "d1");
  assert.equal(s1.discussionStart.startMessageId, u1.id, "끝난 토론의 시작 표시는 남고 새 id를 가리킨다");
  assert.equal(a4.simplifyMeta.messageId, a1.id);
  assert.equal(s2.discussionStart, undefined, "결론이 잘린 토론의 표시(discussionStart)는 복사하지 않는다");
  assert.equal(s2.text, "자율 토론 시작", "글은 그대로 남는다");
  assert.ok(u2.id);
  assert.equal(a1.runId, "run-1");
});

test("한도 넘기기 제안의 원 요청 id도 새 id로 고치고, 요청이 복사되지 않았으면 제안 칸을 걷는다", (t) => {
  const store = makeStore(t);
  const meta = store.createSession({ title: "한도", projectId: "p-1", workspace: "D:/work", permissionMode: "workspace-read", agents: {} });
  const handoff = (requestId) => ({ limitHandoff: { fromAgentId: "claude", toAgentId: "codex", requestId } });
  for (const event of [
    say("u1", "user", "@claude 해 줘"),
    say("h1", "system", "한도에 걸렸습니다.", handoff("u1")),
    say("h2", "system", "한도에 걸렸습니다.", handoff("없는-id")),
  ]) store.appendEvent(meta.id, event);
  const forked = forkSession(store, meta.id, "h2");
  const [u1, h1, h2] = store.readMessages(forked.id);
  assert.deepEqual(h1.limitHandoff, { fromAgentId: "claude", toAgentId: "codex", requestId: u1.id });
  assert.equal(h2.limitHandoff, undefined, "가리키는 요청이 새 방에 없으면 단추가 그려지지 않게 칸을 뺀다");
  assert.equal(h2.text, "한도에 걸렸습니다.");
});

test("방 설정은 정해 둔 것만 가져오고, 토론·지휘·주의·실행 상태는 가져오지 않는다", (t) => {
  const store = makeStore(t);
  const sourceId = seedSource(store);
  const forked = forkSession(store, sourceId, "a4");
  const meta = store.readMeta(forked.id);
  assert.notEqual(forked.id, sourceId);
  assert.equal(meta.title, "릴리스 논의 (분기)");
  assert.equal(meta.autoTitle, false);
  assert.deepEqual([meta.projectId, meta.workspace, meta.permissionMode], ["p-1", "D:/work", "workspace-read"]);
  assert.deepEqual(meta.agents, { claude: { model: "opus", effort: "high" } });
  assert.equal(meta.keepCalling, true);
  assert.equal(meta.preview, "둘째 토론 발언 1");
  assert.equal(meta.status, "idle");
  for (const key of ["orchestrator", "pendingDiscussionRecord", "attention", "forkedFrom"]) assert.equal(meta[key], undefined, key);
  assert.equal(store.listSessions().find((entry) => entry.id === forked.id).attention, undefined);
  assert.ok(!fs.existsSync(store.runSummaryPath(forked.id)), "실행 기록은 복사하지 않는다");
  assert.ok(!store.readTranscript(forked.id).some((event) => event.kind !== "message"), "질문 기록 같은 메시지 아닌 이벤트는 복사하지 않는다");
});

test("복사한 메시지가 쓰는 첨부 파일만 새 방으로 복사하고, 원본에는 손대지 않는다", (t) => {
  const store = makeStore(t);
  const sourceId = seedSource(store);
  const early = forkSession(store, sourceId, "a1");
  assert.equal(fs.readFileSync(path.join(store.attachmentsDir(early.id), "aaaa.txt"), "utf8"), "첨부 A");
  assert.ok(!fs.existsSync(path.join(store.attachmentsDir(early.id), "bbbb.txt")), "잘려 나간 메시지의 첨부는 가져오지 않는다");
  const late = forkSession(store, sourceId, "a5");
  assert.ok(fs.existsSync(path.join(store.attachmentsDir(late.id), "bbbb.txt")));
  assert.ok(fs.existsSync(path.join(store.attachmentsDir(sourceId), "bbbb.txt")));
});

test("마지막 메시지에서도, 처음 메시지에서도 나뉘고, 결론이 들어온 토론은 그대로 닫혀 있다", (t) => {
  const store = makeStore(t);
  const sourceId = seedSource(store);
  const whole = forkSession(store, sourceId, "c2");
  const messages = store.readMessages(whole.id);
  assert.equal(messages.length, 11);
  assert.ok(messages[7].discussionStart && messages[10].discussionMeta, "토론 시작 표시와 결론이 둘 다 있으면 표시를 남긴다");
  assert.equal(store.readMessages(forkSession(store, sourceId, "u1").id).length, 1);
});

test("없는 메시지·없는 방·읽기 전용 저장소는 새 방을 만들지 않고 던진다", (t) => {
  const store = makeStore(t);
  const sourceId = seedSource(store);
  const rooms = store.listSessions().length;
  assert.throws(() => forkSession(store, sourceId, "nope"), /분기할 메시지를 찾을 수 없습니다/);
  assert.throws(() => forkSession(store, sourceId, ""), /분기할 메시지를 찾을 수 없습니다/);
  assert.throws(() => forkSession(store, "없는-방", "a1"), /분기할 방을 찾을 수 없습니다/);
  store.readOnly = true;
  assert.throws(() => forkSession(store, sourceId, "a1"), /읽기 전용/);
  store.readOnly = false;
  assert.equal(store.listSessions().length, rooms);
});

test("긴 제목은 (분기)가 잘리지 않게 앞을 줄인다", (t) => {
  const store = makeStore(t);
  const meta = store.createSession({ title: "가".repeat(80) });
  store.appendEvent(meta.id, say("m1", "user", "안녕"));
  const title = store.readMeta(forkSession(store, meta.id, "m1").id).title;
  assert.equal(title.length, 80);
  assert.ok(title.endsWith(" (분기)"));
});

// IPC: 진짜 채팅 기능을 임시 저장소 위에 올려 채널로 부른다.
function makeFeature(root) {
  const handlers = new Map();
  const feature = createChatFeature({
    electron: { ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} }, dialog: {}, BrowserWindow: class BrowserWindow {}, shell: {} },
    storeRoot: root,
    capabilities: { defs: [], getRecord: () => null, discover: async () => [] },
  });
  feature.registerIpcHandlers();
  return (channel, input = {}) => handlers.get(channel)({}, input);
}

test("chat:sessions:fork는 새 방을 만들어 지금 방으로 열고, 새 방의 대화를 돌려준다", async (t) => {
  const root = tempRoot(t);
  const seeded = new ChatStore({ root });
  seeded.init();
  const sourceId = seedSource(seeded);
  const invoke = makeFeature(root);

  const result = await invoke("chat:sessions:fork", { sessionId: sourceId, messageId: "a1" });
  assert.equal(result.ok, true, result.error);
  assert.notEqual(result.activeSessionId, sourceId);
  assert.equal(result.session.meta.id, result.activeSessionId);
  assert.equal(result.session.meta.title, "릴리스 논의 (분기)");
  assert.deepEqual(result.session.messages.map((m) => m.text), ["첫 질문", "첫 답"]);
  assert.ok(Object.values(result.sessionsByProject).flat().some((entry) => entry.id === result.activeSessionId));
  assert.ok(Object.values(result.sessionsByProject).flat().some((entry) => entry.id === sourceId), "원본 방은 그대로 목록에 있다");
  assert.deepEqual(result.session.meta.orchestrator, { enabled: false, leadId: null });

  assert.equal((await invoke("chat:sessions:fork", { sessionId: sourceId, messageId: "nope" })).ok, false);
  assert.equal((await invoke("chat:sessions:fork", { sessionId: "없는-방", messageId: "a1" })).ok, false);
});

test("chat:sessions:fork는 새로 만드는 방과 같이 읽기 전용 프로젝트에서는 새 방을 만들지 않는다", async (t) => {
  const root = tempRoot(t);
  const first = makeFeature(root);
  const created = await first("chat:projects:create", { name: "새 버전" });
  const { activeProjectId: projectId, session } = created;
  const sessionId = session.meta.id;
  const store = new ChatStore({ root });
  store.init();
  store.appendEvent(sessionId, say("u1", "user", "첫 질문"));
  // 더 새 버전이 만든 프로젝트 파일처럼 바꾼다(새 방 만들기는 이 프로젝트에서 막힌다).
  const file = path.join(root, "projects", `${projectId}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), schemaVersion: 999 }));
  const invoke = makeFeature(root);
  const refused = await invoke("chat:sessions:create", { projectId });
  assert.equal(refused.ok, false);
  const before = fs.readdirSync(path.join(root, "sessions")).length;
  const result = await invoke("chat:sessions:fork", { sessionId, messageId: "u1" });
  assert.equal(result.ok, false, "읽기 전용 프로젝트의 방은 분기로도 새 방이 생기지 않는다");
  assert.match(result.error, /읽기 전용/);
  assert.equal(fs.readdirSync(path.join(root, "sessions")).length, before);
});

test("preload가 채널을 열고, 채널은 channels-projects.js에 등록된다", () => {
  const preload = readSource("src/chat-preload.js");
  assert.match(preload, /SESSIONS_FORK: "chat:sessions:fork"/);
  assert.match(preload, /sessionsFork: \(sessionId, messageId\) => ipcRenderer\.invoke\(INVOKE\.SESSIONS_FORK, \{ sessionId, messageId \}\)/);
  assert.match(readSource("src/chat/ipc/channels-projects.js"), /"chat:sessions:fork"/);
});

// 화면: 메시지의 ⋯ 단추가 메뉴를 열고, "여기서 새 방으로"가 지금 방과 그 메시지로 채널을 부른다.
function loadMenu() {
  const log = { forked: [], applied: [], closed: 0, notices: [], menus: [] };
  const context = {
    document: makeDocument(),
    window: { chatApi: { sessionsFork: (sessionId, messageId) => { log.forked.push([sessionId, messageId]); return Promise.resolve({ ok: true, state: "new-room" }); } } },
    activeSessionId: "room-1",
    call: (promise) => promise,
    applyFullState: (result) => { log.applied.push(result); },
    flashNotice: (text) => { log.notices.push(text); },
    closePopover: () => { log.closed += 1; },
    openPopover: (anchor, build) => { const target = new FakeNode("div"); build(target); log.menus.push({ anchor, target }); },
    buildPopoverMenu: (target, items) => { target.items = items; },
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("makeMessageMenuButton", "forkFromMessage"), context);
  return { ui: context, log };
}

test("메시지 메뉴 단추: ⋯를 누르면 '여기서 새 방으로' 하나가 든 메뉴가 열리고, 고르면 분기해 새 방을 연다", async () => {
  const { ui, log } = loadMenu();
  const button = ui.makeMessageMenuButton({ id: "m7", author: "claude" });
  assert.equal(button.className, "message-menu-button");
  assert.equal(button.textContent, "⋯");
  assert.equal(button.getAttribute("aria-label"), "메시지 메뉴");
  let stopped = 0;
  button.dispatch("click", { stopPropagation: () => { stopped += 1; } });
  assert.equal(stopped, 1, "누름이 말풍선으로 번지지 않는다");
  assert.equal(log.menus.length, 1);
  assert.equal(log.menus[0].anchor, button);
  const [item, ...rest] = log.menus[0].target.items;
  assert.equal(rest.length, 0);
  assert.equal(item.label, "여기서 새 방으로");
  await item.run();
  assert.equal(log.closed, 1, "메뉴를 먼저 닫는다");
  assert.deepEqual(log.forked, [["room-1", "m7"]]);
  assert.deepEqual(log.applied, [{ ok: true, state: "new-room" }]);
  assert.equal(log.notices.length, 1);
});

test("메시지 메뉴 단추: 채널이 실패하면(call이 빈 값을 돌려줌) 방을 바꾸지 않는다", async () => {
  const { ui, log } = loadMenu();
  ui.window.chatApi.sessionsFork = () => Promise.resolve(undefined);
  await ui.forkFromMessage("m7");
  assert.deepEqual(log.applied, []);
  assert.deepEqual(log.notices, []);
});

test("화면 묶음이 새 파일을 싣고, 사용자 말과 AI 답에 단추를 붙이며, 기억 방식과 상관없이 동작 줄이 보인다", () => {
  assert.match(readSource("src/chat.html"), /<script src="\.\/renderer\/chat\/message-menu\.js"><\/script>/);
  const messages = readSource("src/renderer/chat/messages.js");
  assert.match(messages, /actions\.append\(rememberBtn, makeMessageMenuButton\(message\)\);/);
  const css = readSource("src/chat.css");
  assert.doesNotMatch(css, /\.message-list:not\(\.is-memory\) \.message\.is-user \.message-actions/, "사용자 말의 동작 줄을 기억 끔일 때 통째로 숨기지 않는다(⋯ 단추가 있다)");
  assert.match(css, /\.message-menu-button\b/);
});
