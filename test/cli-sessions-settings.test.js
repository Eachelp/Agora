"use strict";

// 4단계 G: 끄는 스위치("CLI 세션 이어 쓰기", 기본 켬)의 연결. 설정 창 일반 탭 채팅 구역의 알림 아래 한 줄, settings.json 맨 위의 chatCliSessions,
// main이 채팅 기능에 넘기는 cliSessionsOn, 방이 그 스위치로 이어받기 계획을 세우는 길.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { ChatStore } = require("../src/chat/chat-store");
const { readSource } = require("./source-helpers.cjs");

const SESSION = "6b33e44c-41a4-4692-a633-2f52c6b99a41";

test("스위치: 설정 창 일반 탭 채팅 구역의 알림 아래 한 줄, settings.json 맨 위의 chatCliSessions(없으면 켜짐)", () => {
  const main = readSource("src/main.js");
  const html = readSource("src/settings.html");
  const settings = readSource("src/settings.js");
  assert.match(main, /cliSessionsOn: \(\) => readSettings\(\)\.chatCliSessions !== false/);
  assert.match(main, /typeof next\.chatCliSessions === "boolean"\) patch\.chatCliSessions = next\.chatCliSessions/);
  assert.match(main, /chatCliSessions: settings\.chatCliSessions !== false/);
  assert.match(settings, /\$\("#chat-cli-sessions"\)\.checked = state\.chatCliSessions !== false/);
  assert.match(settings, /chatCliSessions: \$\("#chat-cli-sessions"\)\.checked/);
  const section = html.slice(html.indexOf('aria-labelledby="chat-behavior-title"'));
  const chatSection = section.slice(0, section.indexOf("</section>"));
  assert.ok(chatSection.indexOf('id="chat-cli-sessions"') > chatSection.indexOf('id="chat-attention"'), "알림 아래, 구역 끝에 놓는다");
  const row = chatSection.slice(chatSection.indexOf('for="chat-cli-sessions"'));
  assert.match(row, /Claude·Codex/, "설명에 어느 CLI인지 적는다");
  assert.match(row, /~\/\.codex\/sessions/, "Codex 기록이 남는 곳도 적는다");
  assert.match(row, /기록/, "사용자의 CLI 기록에 남고 Agora는 지우지 않는다는 것을 설정 설명에 적는다");
});

function makeApp(t, { on }) {
  const records = ["claude", "codex"].map((id) => ({
    id, name: id, color: "#333333", aliases: [id], status: "cli", reason: "", commandPath: null, needsShell: false,
    version: "1.0.0", models: ["default"], modelOptions: [{ id: "default", label: "default", efforts: ["medium"] }],
    efforts: ["medium"], allowCustomModel: false, supportsImages: false,
    permissions: Object.fromEntries(["chat", "workspace-read", "workspace-write"].map((mode) => [mode, { supported: true, enforcement: "tool-policy" }])),
    guiInstalled: false, authStatus: "authenticated", authReason: "", installUrl: null, loginCommand: null,
  }));
  const handlers = new Map();
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { send() {} };
      this.isDestroyed = () => false;
      for (const name of ["on", "show", "focus", "restore", "once", "setMenuBarVisibility", "loadFile", "close"]) this[name] = () => {};
    }
  }
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-cli-sessions-ipc-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const requests = [];
  const feature = createChatFeature({
    electron: { ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} }, dialog: {}, BrowserWindow: FakeBrowserWindow, shell: {} },
    storeRoot: root,
    env: {},
    capabilities: { defs: records.map((record) => ({ id: record.id })), getRecord: (id) => records.find((record) => record.id === id) || null, discover: async () => records },
    ...(on === undefined ? {} : { cliSessionsOn: () => on }),
    runAgent: (request) => {
      requests.push(request);
      const plan = request.cliSession;
      const result = { ok: true, text: "알겠습니다.", ...(plan ? { cliSession: { sessionId: SESSION, lastMessageId: plan.lastMessageId, fingerprint: plan.fingerprint } } : {}) };
      return { promise: Promise.resolve(result), cancel: () => {} };
    },
  });
  feature.registerIpcHandlers();
  feature.openWindow();
  t.after(() => feature.shutdown());
  const invoke = (channel, input = {}) => handlers.get(channel)({}, input);
  const waitFor = async (count) => {
    for (let i = 0; i < 100 && requests.length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    await new Promise((resolve) => setTimeout(resolve, 30));
  };
  return { invoke, requests, waitFor, root };
}

test("연결: 스위치가 켜져 있으면 방이 이어받기 계획을 세워 두 번째 차례부터 차이를 싣고, 저장은 방 메타에 남는다", async (t) => {
  const { invoke, requests, waitFor, root } = makeApp(t, { on: true });
  const created = await invoke("chat:projects:create", { name: "이어받기" });
  const sessionId = created.session.meta.id;
  await invoke("chat:send", { sessionId, text: "@claude 첫 질문" });
  await waitFor(1);
  assert.equal(requests[0].cliSession.resume, null);
  await invoke("chat:send", { sessionId, text: "@claude 둘째 질문" });
  await waitFor(2);
  assert.equal(requests[1].cliSession.resume.sessionId, SESSION);
  assert.doesNotMatch(requests[1].cliSession.resume.prompt, /첫 질문/);
  // 같은 방을 다시 여는 저장소: 메타에 참가자별 { sessionId, lastMessageId, fingerprint, runId }가 남는다.
  const entry = new ChatStore({ root }).init().readMeta(sessionId).cliSessions.claude;
  assert.equal(entry.sessionId, SESSION);
  assert.ok(entry.lastMessageId && entry.fingerprint && entry.runId);
});

test("연결: 스위치가 꺼져 있거나 입구가 없으면 계획을 세우지 않는다", async (t) => {
  for (const on of [false, undefined]) {
    const { invoke, requests, waitFor } = makeApp(t, { on });
    const created = await invoke("chat:projects:create", { name: "이어받기" });
    await invoke("chat:send", { sessionId: created.session.meta.id, text: "@claude 질문" });
    await waitFor(1);
    assert.equal(requests[0].cliSession, undefined, String(on));
  }
});
