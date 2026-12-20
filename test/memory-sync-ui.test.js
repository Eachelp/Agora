"use strict";

// 6-4a 기억 동기화 폴더의 화면: 기억 탭의 [지금 동기화]와 상태 줄. 꺼져 있으면 화면 코드(src/renderer/optional/memory-sync.js)를
// 싣지 않고 그 요소도 없다. 켜져 있을 때만 memory.js가 그 스크립트를 한 번 싣는다. AI 기억 정리와 같은 로더를 쓴다(memory-consolidate-ui.test.js).
// 화면은 chat.js 묶음의 실제 함수를 격리된 컨텍스트에서 돌리고 DOM·IPC만 대체한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { UiNode, makeUiDocument } = require("./regress-ui-dom.cjs");
const { rendererDeclarations, parseScript } = require("./source-helpers.cjs");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setImmediate(resolve)); };
const plain = (value) => JSON.parse(JSON.stringify(value));
const button = (root, label) => root.find((node) => node.tagName === "BUTTON" && node.textContent === label);
const press = (node) => node.dispatch("click", { stopPropagation() {} });
const MEMORY_NAMES = parseScript(read("src/renderer/chat/memory.js")).body.flatMap((statement) => (statement.type === "FunctionDeclaration"
  ? [statement.id.name]
  : statement.declarations.map((declaration) => declaration.id.name)));
const SCRIPT = "src/renderer/optional/memory-sync.js";

const row = (id, text) => ({
  id, type: "decision", trust: "user", text, status: "active", pinned: false, createdAt: Date.parse("2026-12-10T09:00:00+09:00"), updatedAt: 1,
  supersedes: null, source: { sessionId: null, messageId: null, author: "user" }, dormant: false, uses: 0, history: [],
});

function openTab({ listReply = {}, sync = {}, failLoad = false, status: first = "동기화함 09:00 · 가져옴 0건 · 쓴 파일 1개" } = {}) {
  const calls = [];
  const notices = [];
  const head = new UiNode("head");
  const scripts = [];
  head.append = (script) => {
    scripts.push(script);
    setImmediate(() => {
      if (failLoad) return script.dispatch("error");
      vm.runInContext(read(SCRIPT), context);
      return script.dispatch("load");
    });
  };
  const popover = new UiNode("div");
  popover.rootMark = true;
  let status = first; // 서버가 기억해 둔 마지막 상태 줄
  const context = {
    document: { ...makeUiDocument(), head },
    popover,
    flashNotice: (text) => notices.push(text),
    sessionsByProject: {},
    confirmInApp: async () => true,
    window: { innerHeight: 760, chatApi: {
      memoriesList: async (...args) => { calls.push(["list", ...args]); return { ok: true, mode: "builtin", readOnly: false, records: [row("m1", "배포는 금요일")], deletedCount: 0, pinnedCount: 0, consolidate: false, sync: { status }, ...listReply }; },
      memoriesSync: async () => { calls.push(["sync"]); return sync.reply ? sync.reply() : { ok: true, status: "동기화함 09:05 · 가져옴 2건 · 쓴 파일 1개" }; },
    } },
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("call", "liftPopoverIntoView", "ANCHORMIND_TYPE_LABELS", "ANCHORMIND_MAX_CHARS", "anchorMindFields", "workflowTextarea", "loadOptionalScript", ...MEMORY_NAMES), context);
  const panel = new UiNode("div");
  panel.rootMark = true;
  popover.getBoundingClientRect = () => ({ top: 100, bottom: 500 });
  context.loadMemoryPanel(panel, { id: "p", name: "P" });
  return { context, panel, calls, notices, scripts, setStatus: (text) => { status = text; }, tools: () => panel.byClass("memory-sync")[0] || null };
}

test("꺼짐: 기억 탭에 [지금 동기화]·상태 줄이 없고 동기화 스크립트를 싣지 않으며, chat.html에도 그 스크립트가 없다", async () => {
  const tab = openTab({ listReply: { sync: null } });
  await settle();
  assert.equal(tab.tools(), null);
  assert.equal(button(tab.panel, "지금 동기화"), null);
  assert.deepEqual(tab.scripts, []);
  assert.equal(tab.context.loadOptionalScript.pending, undefined, "싣기를 시작하지 않았다");
  assert.equal(typeof tab.context.memorySyncTools, "undefined");
  assert.deepEqual(plain(tab.calls), [["list", "p", "project", ""]]);
  assert.doesNotMatch(read("src/chat.html"), /memory-sync|renderer\/optional/);
});

test("켬: 스크립트를 한 번만 싣고 상태 줄과 [지금 동기화]를 검색 칸 위에 만든다. 다시 읽어도 줄은 그대로고 상태 글만 바뀐다", async () => {
  const tab = openTab();
  await settle();
  assert.deepEqual(tab.scripts.map((script) => script.src), ["./renderer/optional/memory-sync.js"]);
  const tools = tab.tools();
  assert.ok(tools);
  assert.ok(button(tools, "지금 동기화"));
  assert.equal(tools.byClass("popover-hint")[0].textContent, "동기화함 09:00 · 가져옴 0건 · 쓴 파일 1개");
  const frame = tools.parent;
  assert.ok(frame.children.indexOf(tools) < frame.children.indexOf(frame.children.find((node) => node.tagName === "INPUT")), "검색 칸 위에 있다");
  // 검색·범위 바꿈으로 다시 읽어도 줄은 새로 만들지 않는다. 그 사이 백그라운드 동기화가 끝났으면 상태 글을 바꾼다.
  tab.setStatus("폴더에 씀 09:03 · 쓴 파일 1개");
  tab.panel.find((node) => node.tagName === "INPUT").type_("배포");
  await settle();
  assert.deepEqual([tab.scripts.length, tab.tools() === tools], [1, true]);
  assert.equal(tools.byClass("popover-hint")[0].textContent, "폴더에 씀 09:03 · 쓴 파일 1개");
  press(button(tab.panel, "내 기억"));
  await settle();
  assert.equal(tab.scripts.length, 1, "스크립트는 한 번만 싣는다");
  assert.equal(tab.tools(), tools);
});

test("아직 동기화한 적이 없으면 그렇게 말하고, [지금 동기화]는 도는 동안 막히며 끝나면 새 상태와 목록 새로 읽기를 보인다", async () => {
  let finish;
  const tab = openTab({ status: "", sync: { reply: () => new Promise((resolve) => { finish = resolve; }) } });
  await settle();
  const line = () => tab.tools().byClass("popover-hint")[0];
  assert.equal(line().textContent, "아직 동기화하지 않았습니다.");
  const listCalls = () => tab.calls.filter((call) => call[0] === "list").length;
  press(button(tab.panel, "지금 동기화"));
  assert.equal(button(tab.panel, "지금 동기화").disabled, true);
  assert.equal(line().textContent, "동기화하는 중입니다…");
  // 도는 동안 목록을 다시 읽어도(검색) 상태 줄을 덮어쓰지 않는다.
  tab.panel.find((node) => node.tagName === "INPUT").type_("배");
  await settle();
  assert.equal(line().textContent, "동기화하는 중입니다…");
  const before = listCalls();
  tab.setStatus("동기화함 09:05 · 가져옴 2건 · 쓴 파일 1개");
  finish({ ok: true, status: "동기화함 09:05 · 가져옴 2건 · 쓴 파일 1개" });
  await settle();
  assert.equal(button(tab.panel, "지금 동기화").disabled, false);
  assert.ok(plain(tab.calls).some((call) => call[0] === "sync"));
  assert.equal(listCalls(), before + 1, "가져온 기억이 보이도록 목록을 다시 읽는다");
  assert.equal(line().textContent, "동기화함 09:05 · 가져옴 2건 · 쓴 파일 1개");
});

test("[지금 동기화]가 실패하면 안내하고 목록을 다시 읽지 않는다. 스크립트를 못 불러오면 알리고 줄을 만들지 않는다", async () => {
  const failing = openTab({ sync: { reply: () => ({ ok: false, error: "기억 동기화가 꺼져 있습니다." }) } });
  await settle();
  const before = failing.calls.filter((call) => call[0] === "list").length;
  press(button(failing.panel, "지금 동기화"));
  await settle();
  assert.equal(failing.tools().byClass("popover-hint")[0].textContent, "동기화하지 못했습니다.");
  assert.equal(failing.calls.filter((call) => call[0] === "list").length, before);

  const broken = openTab({ failLoad: true });
  await settle();
  assert.deepEqual(broken.notices, ["동기화 화면을 불러오지 못했습니다."]);
  assert.equal(broken.tools(), null);
  const retry = broken.context.loadOptionalScript("./renderer/optional/memory-sync.js", "다시");
  assert.equal(broken.scripts.length, 2, "다음에 다시 시도할 수 있다");
  await assert.rejects(retry, /다시/);
});

test("동기화 화면 파일은 함수 선언만 두고, 채팅 화면 묶음 밖(chat.html이 싣지 않는 곳)에 있다", () => {
  const statements = parseScript(read(SCRIPT)).body;
  assert.deepEqual(statements.filter((st) => st.type !== "FunctionDeclaration").map((st) => st.type), []);
  assert.deepEqual(statements.map((st) => st.id.name), ["memorySyncTools"]);
});
