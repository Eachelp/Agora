"use strict";

// 6-1b AI 기억 정리의 배선: 기억 탭 채널(chat:memories:consolidate·-apply·-stop)이 설정(options.memoryConsolidateConfig)을 따라
// 꺼져 있으면 정리 코어를 불러오지 않고 거절하고, 켜져 있으면 정리 담당 CLI를 한 번 부르고(가짜 실행기) 돌아온 제안을 검증해 돌려준다.
// 실제 claude·codex는 부르지 않는다: options.harnessAdapter가 가짜다. 첫 시험(꺼짐)이 consolidate.js를 불러오기 전의 모듈 캐시를 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { waitFor } = require("./question-helpers.cjs");

// 꺼져 있으면 정리 코어(consolidate.js)와 CLI 실행기(consolidate-run.js) 모두 불러오지 않는다.
const loadedCore = () => Object.keys(require.cache).filter((file) => /agora[\\/]memory[\\/]consolidate\.js$|ipc[\\/]consolidate-run\.js$/.test(file));

function fakeRecord(id, name) {
  return {
    id, name, color: "#333333", aliases: [id], status: "cli", reason: "", commandPath: `/fake/${id}`, needsShell: false, version: "1.0.0", models: ["default"],
    modelOptions: [{ id: "default", label: "default", efforts: ["medium"] }], efforts: ["medium"], allowCustomModel: true, supportsImages: false,
    permissions: Object.fromEntries(["chat", "workspace-read", "workspace-write"].map((mode) => [mode, { supported: true, enforcement: "tool-policy" }])),
    guiInstalled: false, authStatus: "authenticated", authReason: "", installUrl: null, loginCommand: null,
  };
}

// 가짜 실행기: 부를 때마다 invocation을 쌓고, reply(invocation)가 돌려준 { promise, cancel } 또는 결과를 쓴다.
function makeApp(t, { config } = {}) {
  const records = [fakeRecord("claude", "Claude"), fakeRecord("codex", "GPT")];
  const handlers = new Map();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-consolidate-ipc-")));
  class FakeBrowserWindow {
    constructor() {
      this.webContents = { send() {} };
      this.isDestroyed = () => false;
      this.isMinimized = () => false;
      for (const name of ["show", "focus", "restore", "on", "once", "setMenuBarVisibility", "loadFile", "close"]) this[name] = () => {};
    }
  }
  const harness = {
    calls: [],
    reply: () => ({ ok: true, text: "" }),
    runTurn({ invocation }) {
      harness.calls.push(invocation);
      const made = harness.reply(invocation);
      return made?.promise ? made : { promise: Promise.resolve(made), cancel() {} };
    },
  };
  const feature = createChatFeature({
    electron: { ipcMain: { handle: (channel, handler) => handlers.set(channel, handler), on() {} }, dialog: {}, BrowserWindow: FakeBrowserWindow, shell: {} },
    storeRoot: root,
    capabilities: { defs: records.map((record) => ({ id: record.id })), getRecord: (id) => records.find((record) => record.id === id) || null, discover: async () => records },
    harnessAdapter: harness,
    builtinMemoryOn: () => true,
    ...(config === undefined ? {} : { memoryConsolidateConfig: () => config }),
  });
  feature.registerIpcHandlers();
  feature.openWindow();
  t.after(() => {
    feature.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  const invoke = (channel, input = {}) => handlers.get(channel)({}, input);
  const app = {
    root, harness, invoke, shutdown: () => feature.shutdown(),
    async setup(...texts) {
      app.projectId = (await invoke("chat:projects:create", { name: "배포" })).activeProjectId;
      for (const text of texts) assert.equal((await invoke("chat:memories:add", { projectId: app.projectId, scope: "project", type: "decision", text })).ok, true);
      return app;
    },
    list: async (scope = "project") => (await invoke("chat:memories:list", { projectId: app.projectId, scope })),
    consolidate: (scope = "project") => invoke("chat:memories:consolidate", { projectId: app.projectId, scope }),
    apply: (proposalId, scope = "project") => invoke("chat:memories:consolidate-apply", { projectId: app.projectId, scope, proposalId }),
  };
  return app;
}

// 안내문에 실린 "- <id> [유형] 본문" 줄들.
const shown = (invocation) => [...invocation.prompt.matchAll(/^- ([0-9a-f-]{36}) \[\w+\] (.+)$/gm)].map((match) => ({ id: match[1], text: match[2] }));
const merge = (ids, text) => JSON.stringify({ op: "merge", ids, text });
const A = "배포는 금요일 오후에만 한다";
const B = "긴급 수정은 승인을 받은 뒤 배포는 금요일 오후에만 한다";
const C = "점심 메뉴는 한식으로 정한다";
const MERGED = "긴급 수정은 승인을 받은 뒤, 배포는 금요일 오후에만 한다";

test("꺼짐: 목록은 정리 칸을 켜지 않고, 정리·적용 채널은 거절하며, consolidate.js는 모듈 캐시에 없고 CLI는 부르지 않는다", async (t) => {
  for (const config of [undefined, null]) {
    const app = makeApp(t, { config });
    await app.setup(A, B);
    assert.equal((await app.list()).consolidate, false);
    for (const result of [await app.consolidate(), await app.apply("x")]) {
      assert.equal(result.ok, false);
      assert.match(result.error, /AI 기억 정리가 꺼져 있습니다/);
    }
    assert.deepEqual(app.harness.calls, []);
    assert.deepEqual(loadedCore(), []);
  }
});

test("켬: 목록이 정리 칸을 켜고, 후보가 없으면 CLI를 부르지 않는다", async (t) => {
  const app = makeApp(t, { config: { agent: "claude" } });
  await app.setup(A, C);
  assert.equal((await app.list()).consolidate, true);
  assert.deepEqual(await app.consolidate(), { ok: true, groups: 0, proposals: [], rejected: 0 });
  assert.deepEqual(app.harness.calls, [], "겹치는 기억이 없으면 CLI를 부르지 않는다");
});

test("정상: 대화만 권한·작업 폴더 없음·180초로 정리 담당을 한 번 부르고, 제안을 [적용]하면 합친 기억이 이력과 함께 남는다", async (t) => {
  const app = makeApp(t, { config: { agent: "claude" } });
  await app.setup(A, B, C);
  app.harness.reply = (invocation) => ({ ok: true, text: merge(shown(invocation).map((item) => item.id), MERGED) });
  const run = await app.consolidate();
  assert.equal(run.ok, true);
  assert.equal(app.harness.calls.length, 1);
  const call = app.harness.calls[0];
  assert.equal(call.commandPath, "/fake/claude");
  assert.deepEqual(call.argv.slice(call.argv.indexOf("--tools"), call.argv.indexOf("--tools") + 2), ["--tools", "Skill"], "대화만(도구 없음)과 같은 제한");
  assert.equal(call.cwd, path.join(app.root, "runtime", "chat"), "작업 폴더 없이 빈 채팅 폴더에서 돈다");
  assert.equal(call.timeoutMs, 180000);
  assert.equal(call.outputFile, null);
  assert.deepEqual(shown(call).map((item) => item.text).sort(), [A, B].sort(), "겹치는 묶음만 싣고 C는 싣지 않는다");
  assert.equal(run.groups, 1);
  assert.equal(run.rejected, 0);
  assert.equal(run.proposals.length, 1);
  const [proposal] = run.proposals;
  assert.deepEqual([proposal.op, proposal.text], ["merge", MERGED]);
  assert.deepEqual([...proposal.from].sort(), [A, B].sort());
  assert.equal(Object.keys(proposal).sort().join(), "from,id,op,text", "화면에는 기억 id를 보내지 않는다");

  assert.deepEqual((await app.list()).records.length, 3, "적용 전에는 아무것도 바뀌지 않는다");
  assert.deepEqual(await app.apply(proposal.id), { ok: true });
  const after = await app.list();
  assert.deepEqual(after.records.map((record) => record.text).sort(), [C, MERGED].sort());
  const merged = after.records.find((record) => record.text === MERGED);
  assert.deepEqual([merged.source.author, merged.trust, merged.history.length], ["consolidate", "user", 2], "원래 기억 둘이 이력에 남는다");
  assert.deepEqual(merged.history.map((old) => old.text).sort(), [A, B].sort());
  assert.equal(after.deletedCount, 0, "합쳐진 기억은 지운 것이 아니라 대체된 것이다");
  assert.match((await app.apply(proposal.id)).error, /더 쓸 수 없습니다/, "한 번 적용한 제안은 다시 쓰지 못한다");
});

test("적용: 제안을 받은 뒤 기억이 바뀌었으면 거절하고, 모르는 제안 id·다른 범위는 거절한다", async (t) => {
  const app = makeApp(t, { config: { agent: "claude" } });
  await app.setup(A, B);
  app.harness.reply = (invocation) => ({ ok: true, text: merge(shown(invocation).map((item) => item.id), MERGED) });
  const [proposal] = (await app.consolidate()).proposals;
  const target = (await app.list()).records.find((record) => record.text === A);
  assert.equal((await app.invoke("chat:memories:delete", { projectId: app.projectId, scope: "project", id: target.id })).ok, true);
  assert.match((await app.apply(proposal.id)).error, /그 사이 기억이 바뀌어/);
  assert.equal((await app.list()).records.some((record) => record.text === MERGED), false, "거절하면 아무것도 쓰지 않는다");
  assert.match((await app.apply("없는-제안")).error, /더 쓸 수 없습니다/);
  assert.match((await app.apply(proposal.id, "user")).error, /더 쓸 수 없습니다/, "다른 범위에서는 이 제안을 쓰지 못한다");
  assert.match((await app.apply(undefined)).error, /더 쓸 수 없습니다/);
});

test("검증을 통과하지 못한 제안은 보이지 않고 센다: 잘못된 JSON·없는 id·다른 범위 id·비밀값", async (t) => {
  const app = makeApp(t, { config: { agent: "claude" } });
  const warn = t.mock.method(console, "warn", () => {});
  await app.setup(A, B);
  assert.equal((await app.invoke("chat:memories:add", { projectId: app.projectId, scope: "user", type: "preference", text: "개인 선호는 짧은 답이다" })).ok, true);
  const userId = (await app.list("user")).records[0].id;
  const cases = {
    "잘못된 JSON": () => "{op: merge, ids: [",
    "없는 id": ([first]) => merge([first, "00000000-0000-0000-0000-000000000000"], MERGED),
    "다른 범위 id": ([first]) => merge([first, userId], MERGED),
    "비밀값": (ids) => merge(ids, `${MERGED} 키는 sk-abcdefghijklmnopqrstuvwxyz123456`),
    "근거 없는 새 사실": (ids) => merge(ids, "배포는 목요일 오전 9시에 서버 3번에서 한다"),
  };
  for (const [label, make] of Object.entries(cases)) {
    app.harness.reply = (invocation) => ({ ok: true, text: make(shown(invocation).map((item) => item.id)) });
    assert.deepEqual(await app.consolidate(), { ok: true, groups: 1, proposals: [], rejected: 1 }, label);
  }
  assert.equal(warn.mock.calls.filter((call) => String(call.arguments[0]).includes("검증을 통과하지 못해")).length, Object.keys(cases).length, "진단에 센다");
  app.harness.reply = () => ({ ok: true, text: "합칠 기억이 없습니다." });
  assert.deepEqual(await app.consolidate(), { ok: true, groups: 1, proposals: [], rejected: 0 });
});

test("개인 범위도 지금 보고 있는 범위만 정리하고, 정리 담당이 codex면 출력 파일을 쓰고 끝나면 지운다", async (t) => {
  const app = makeApp(t, { config: { agent: "codex" } });
  await app.setup(A, B);
  for (const text of [A, `${A} 그대로`]) assert.equal((await app.invoke("chat:memories:add", { projectId: app.projectId, scope: "user", type: "decision", text })).ok, true);
  let outputFile = null;
  app.harness.reply = (invocation) => {
    outputFile = invocation.outputFile;
    fs.writeFileSync(outputFile, "x");
    return { ok: true, text: "" };
  };
  const run = await app.consolidate("user");
  assert.deepEqual([run.ok, run.groups], [true, 1]);
  const call = app.harness.calls[0];
  assert.deepEqual(shown(call).map((item) => item.text).sort(), [A, `${A} 그대로`].sort(), "프로젝트 범위의 기억은 싣지 않는다");
  assert.equal(call.commandPath, "/fake/codex");
  assert.ok(call.argv.includes("-o") && call.argv.includes("read-only"), "대화만 권한(읽기 전용 샌드박스)");
  assert.ok(outputFile && !fs.existsSync(outputFile), "끝나면 출력 파일을 지운다");
});

test("실행 실패·시간 초과는 오류로 알리고 다음 정리를 막지 않는다", async (t) => {
  const app = makeApp(t, { config: { agent: "claude" } });
  await app.setup(A, B);
  app.harness.reply = () => ({ ok: false, error: "시간 초과 (180초)" });
  const timedOut = await app.consolidate();
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /정리 담당\(claude\)이 답하지 못했습니다\. \(시간 초과 \(180초\)\)/);
  app.harness.reply = () => ({ ok: false });
  assert.match((await app.consolidate()).error, /알 수 없는 오류/);
  app.harness.reply = (invocation) => ({ ok: true, text: merge(shown(invocation).map((item) => item.id), MERGED) });
  assert.equal((await app.consolidate()).proposals.length, 1);
});

test("중지: 도는 정리를 끊고 { cancelled }로 돌려주며, 도는 중에 다시 시작하지 못한다. 중지 뒤에는 다시 정리할 수 있다", async (t) => {
  const app = makeApp(t, { config: { agent: "claude" } });
  await app.setup(A, B);
  const cancelled = [];
  app.harness.reply = () => {
    let finish;
    const promise = new Promise((resolve) => { finish = resolve; });
    return { promise, cancel: () => { cancelled.push(true); finish({ ok: false, error: "중지됨", cancelled: true }); } };
  };
  const running = app.consolidate();
  await waitFor(() => app.harness.calls.length === 1, 3000, "정리 시작");
  assert.match((await app.consolidate()).error, /이미 정리가 진행 중입니다/);
  assert.deepEqual(await app.invoke("chat:memories:consolidate-stop"), { ok: true });
  assert.deepEqual(await running, { ok: true, cancelled: true, groups: 1, proposals: [], rejected: 0 });
  assert.equal(cancelled.length, 1);
  // 중지는 도는 정리가 없을 때 아무 일도 하지 않고, 앱 종료(feature.shutdown)는 도는 정리를 끊는다(t.after가 한 번 더 불러도 탈이 없다).
  assert.deepEqual(await app.invoke("chat:memories:consolidate-stop"), { ok: true });
  assert.equal(cancelled.length, 1);
  const second = app.consolidate();
  await waitFor(() => app.harness.calls.length === 2, 3000, "다시 시작");
  app.shutdown();
  assert.equal((await second).cancelled, true);
  assert.equal(cancelled.length, 2);
});

test("분류되지 않음 프로젝트에서는 개인 범위만 정리할 수 있다", async (t) => {
  const app = makeApp(t, { config: { agent: "claude" } });
  app.projectId = "uncategorized";
  assert.match((await app.consolidate("project")).error, /분류되지 않음에는 내 기억만/);
  assert.equal((await app.consolidate("user")).ok, true);
});
