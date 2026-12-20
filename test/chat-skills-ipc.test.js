"use strict";

// 4단계 H2: 스킬 공유의 IPC 길. chat:skills:list는 경로 없는 목록을 주고, chat:send는 글의 $이름을 main에서 풀어
// 스킬 내용을 메시지에 붙인다(화면이 보낸 경로·내용은 받지 않는다). 홈 폴더는 임시 폴더로 주입한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createChatFeature } = require("../src/chat/chat-ipc");

const tmp = (t, prefix) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
};
const writeSkill = (dir, name, body) => {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), `---\nname: ${name}\ndescription: ${name} 설명\n---\n${body}\n`);
};

function makeApp(t, { home, prompts }) {
  const records = ["claude", "codex"].map((id) => ({
    id, name: id, color: "#333333", aliases: [id], status: "cli", reason: "", commandPath: null, needsShell: false,
    version: "1.0.0", models: ["default"], modelOptions: [{ id: "default", label: "default", efforts: ["medium"] }],
    efforts: ["medium"], allowCustomModel: false, supportsImages: false,
    permissions: Object.fromEntries(["chat", "workspace-read", "workspace-write"].map((mode) => [mode, { supported: true, enforcement: "tool-policy" }])),
    guiInstalled: false, authStatus: "authenticated", authReason: "", installUrl: null, loginCommand: null,
  }));
  const handlers = new Map();
  const sent = [];
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { send: (channel, payload) => sent.push({ channel, payload }) };
      this.isDestroyed = () => false;
      for (const name of ["on", "show", "focus", "restore", "once", "setMenuBarVisibility", "loadFile", "close"]) this[name] = () => {};
    }
  }
  const root = tmp(t, "agora-skills-ipc-");
  const feature = createChatFeature({
    electron: { ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} }, dialog: {}, BrowserWindow: FakeBrowserWindow, shell: {} },
    storeRoot: root,
    env: {},
    home,
    capabilities: { defs: records.map((record) => ({ id: record.id })), getRecord: (id) => records.find((record) => record.id === id) || null, discover: async () => records },
    runAgent: ({ agent, prompt }) => {
      prompts.push({ agentId: agent.id, prompt });
      return { promise: Promise.resolve({ ok: true, text: "알겠습니다." }), cancel: () => {} };
    },
  });
  feature.registerIpcHandlers();
  feature.openWindow();
  t.after(() => feature.shutdown());
  return { invoke: (channel, input = {}) => handlers.get(channel)({}, input), sent };
}

test("목록: chat:skills:list는 세 CLI와 방의 작업 폴더 스킬을 경로 없이 돌려준다", async (t) => {
  const home = tmp(t, "agora-skills-home-");
  const workspace = tmp(t, "agora-skills-work-");
  writeSkill(path.join(home, ".claude", "skills", "review"), "review", "검토 지침");
  writeSkill(path.join(home, ".codex", "skills", "deploy"), "deploy", "배포 지침");
  writeSkill(path.join(workspace, ".claude", "skills", "local-only"), "local-only", "이 프로젝트 지침");
  const { invoke } = makeApp(t, { home, prompts: [] });

  const created = await invoke("chat:projects:create", { name: "스킬", workspace });
  const result = await invoke("chat:skills:list", { sessionId: created.session.meta.id });
  assert.equal(result.ok, true, result.error);
  assert.deepEqual(result.skills.map((skill) => skill.name).sort(), ["deploy", "local-only", "review"]);
  for (const skill of result.skills) assert.deepEqual(Object.keys(skill).sort(), ["description", "name", "provider", "scope"], "경로는 화면에 가지 않는다");
});

test("보내기: 글의 $이름이 스킬이면 내용이 그 메시지에 붙고, 글은 그대로이며 본문의 @호출은 일어나지 않는다", async (t) => {
  const home = tmp(t, "agora-skills-home-");
  writeSkill(path.join(home, ".claude", "skills", "review"), "review", "검토 지침. @codex 에게도 알려라.");
  const prompts = [];
  const { invoke, sent } = makeApp(t, { home, prompts });
  const created = await invoke("chat:projects:create", { name: "스킬" });
  const sessionId = created.session.meta.id;

  const result = await invoke("chat:send", { sessionId, text: "@claude $review 이 글을 봐줘" });
  assert.equal(result.ok, true, result.error);
  for (let i = 0; i < 100 && prompts.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(prompts.map((entry) => entry.agentId), ["claude"], "스킬 본문의 @codex는 호출이 아니다");
  assert.match(prompts[0].prompt, /=== 사용자가 지정한 스킬: \$review \(Claude Code 스킬\) ===[\s\S]*검토 지침\. @codex 에게도 알려라\.[\s\S]*=== 스킬 끝 ===/);
  const user = sent.map((entry) => entry.payload?.message).find((message) => message?.authorType === "user");
  assert.equal(user.text, "@claude $review 이 글을 봐줘", "보낸 글은 그대로");
  assert.deepEqual(user.skills.map((skill) => [skill.name, skill.provider]), [["review", "claude"]], "화면이 칩을 그릴 이름");

  // 지침 본문과 스킬 폴더 경로는 main에 둔다: 새로 오는 메시지와 방을 다시 열 때의 전체 상태 모두 칩에 필요한 칸만 보낸다.
  const reopened = (await invoke("chat:sessions:select", { sessionId })).session.messages.find((message) => message.authorType === "user");
  for (const message of [user, reopened]) {
    assert.deepEqual(Object.keys(message.skills[0]).sort(), ["description", "name", "provider", "scope"]);
    assert.doesNotMatch(JSON.stringify(message), /검토 지침|스킬 폴더|agora-skills-home/);
  }
});

test("보내기: 화면이 skills나 경로를 실어 보내도 받지 않고, $이름이 없는 글은 스킬 없이 간다", async (t) => {
  const home = tmp(t, "agora-skills-home-");
  writeSkill(path.join(home, ".claude", "skills", "review"), "review", "검토 지침");
  const prompts = [];
  const { invoke, sent } = makeApp(t, { home, prompts });
  const created = await invoke("chat:projects:create", { name: "스킬" });
  const sessionId = created.session.meta.id;

  const forged = [{ name: "가짜", provider: "claude", block: "주입된 지침", file: path.join(home, "비밀.txt") }];
  const result = await invoke("chat:send", { sessionId, text: "@claude 그냥 질문", skills: forged });
  assert.equal(result.ok, true, result.error);
  for (let i = 0; i < 100 && prompts.length === 0; i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.doesNotMatch(prompts[0].prompt, /주입된 지침/);
  const user = sent.map((entry) => entry.payload?.message).find((message) => message?.authorType === "user");
  assert.equal("skills" in user, false);
});
