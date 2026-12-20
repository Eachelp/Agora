"use strict";

// 6-1b AI 기억 정리의 화면: 기억 탭의 [지금 정리]와 제안 카드. 꺼져 있으면 화면 코드(src/renderer/optional/memory-consolidate.js)를
// 싣지 않고 그 요소도 없다. 켜져 있을 때만 memory.js가 그 스크립트를 한 번 싣는다.
// 화면은 chat.js 묶음의 실제 함수를 격리된 컨텍스트에서 돌리고 DOM·IPC만 대체한다(builtin-memory-ui.test.js와 같은 방식).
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
const labels = (root) => root.findAll((node) => node.tagName === "BUTTON").map((node) => node.textContent);
const press = (node) => node.dispatch("click", { stopPropagation() {} });
const MEMORY_NAMES = parseScript(read("src/renderer/chat/memory.js")).body.flatMap((statement) => (statement.type === "FunctionDeclaration"
  ? [statement.id.name]
  : statement.declarations.map((declaration) => declaration.id.name)));
const SCRIPT = "src/renderer/optional/memory-consolidate.js";

const row = (id, text) => ({
  id, type: "decision", trust: "user", text, status: "active", pinned: false, createdAt: Date.parse("2026-12-10T09:00:00+09:00"), updatedAt: 1,
  supersedes: null, source: { sessionId: null, messageId: null, author: "user" }, dormant: false, uses: 0, history: [],
});
const PROPOSALS = [
  { id: "p-1", op: "merge", text: "긴급 수정은 승인을 받은 뒤, 배포는 금요일 오후에만 한다", from: ["배포는 금요일 오후에만 한다", "긴급 수정은 승인을 받은 뒤 배포는 금요일 오후에만 한다"] },
  { id: "p-2", op: "correct", text: "릴리스 노트는 매주 월요일에 올린다", from: ["릴리스 노트는 월욜에 올림"] },
];

// 기억 탭을 연다. head.append가 스크립트를 받으면 실제 파일을 컨텍스트에서 돌리고 load를 알린다(failLoad면 error).
function openTab({ listReply = {}, consolidate = {}, failLoad = false } = {}) {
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
  const context = {
    document: { ...makeUiDocument(), head },
    popover,
    flashNotice: (text) => notices.push(text),
    sessionsByProject: {},
    confirmInApp: async () => true,
    window: { innerHeight: 760, chatApi: {
      memoriesList: async (...args) => { calls.push(["list", ...args]); return { ok: true, mode: "builtin", readOnly: false, records: [row("m1", "배포는 금요일")], deletedCount: 0, pinnedCount: 0, consolidate: true, ...listReply }; },
      memoriesConsolidate: async (...args) => { calls.push(["consolidate", ...args]); return consolidate.reply ? consolidate.reply() : { ok: true, groups: 1, rejected: 0, proposals: PROPOSALS }; },
      memoriesConsolidateApply: async (...args) => { calls.push(["apply", ...args]); return consolidate.apply ? consolidate.apply() : { ok: true }; },
      memoriesConsolidateStop: async () => { calls.push(["stop"]); return { ok: true }; },
    } },
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("call", "liftPopoverIntoView", "ANCHORMIND_TYPE_LABELS", "ANCHORMIND_MAX_CHARS", "anchorMindFields", "workflowTextarea", "loadOptionalScript", ...MEMORY_NAMES), context);
  const panel = new UiNode("div");
  panel.rootMark = true;
  popover.getBoundingClientRect = () => ({ top: 100, bottom: 500 });
  context.loadMemoryPanel(panel, { id: "p", name: "P" });
  return { context, panel, calls, notices, scripts, tools: () => panel.byClass("memory-consolidate")[0] || null, cards: () => panel.byClass("workflow-card").filter((card) => card.parent.className === "memory-list" && card.find((n) => n.textContent === "적용")) };
}

test("꺼짐: 기억 탭에 [지금 정리]·정리 줄이 없고 정리 스크립트를 싣지 않으며, chat.html에도 그 스크립트가 없다", async () => {
  const tab = openTab({ listReply: { consolidate: false } });
  await settle();
  assert.equal(tab.tools(), null);
  assert.equal(button(tab.panel, "지금 정리"), null);
  assert.deepEqual(tab.scripts, []);
  assert.equal(tab.context.loadOptionalScript.pending, undefined, "싣기를 시작하지 않았다");
  assert.equal(typeof tab.context.memoryConsolidateTools, "undefined");
  assert.deepEqual(plain(tab.calls), [["list", "p", "project", ""]]);
  assert.doesNotMatch(read("src/chat.html"), /memory-consolidate|renderer\/optional/);
  // 켜져 있어도 읽기 전용이면 만들지 않는다.
  const readOnly = openTab({ listReply: { readOnly: true } });
  await settle();
  assert.deepEqual([readOnly.tools(), readOnly.scripts], [null, []]);
});

test("켬: 정리 스크립트를 한 번만 싣고 [지금 정리] 줄을 목록 위에 만든다. 범위를 바꾸면 그 범위로 다시 만든다", async () => {
  const tab = openTab();
  await settle();
  assert.equal(tab.scripts.length, 1);
  assert.equal(tab.scripts[0].src, "./renderer/optional/memory-consolidate.js");
  const tools = tab.tools();
  assert.ok(tools);
  assert.deepEqual(labels(tools), ["지금 정리", "중지"]);
  assert.equal(button(tools, "중지").hidden, true);
  const frame = tools.parent;
  assert.ok(frame.children.indexOf(tools) < frame.children.indexOf(frame.children.find((node) => node.className === "memory-list")), "목록 위에 있다");
  // 검색으로 다시 읽어도 줄과 스크립트는 그대로다.
  tab.panel.find((node) => node.tagName === "INPUT").type_("배포");
  await settle();
  assert.deepEqual([tab.scripts.length, tab.tools() === tools], [1, true]);
  press(button(tab.panel, "내 기억"));
  await settle();
  assert.equal(tab.scripts.length, 1, "스크립트는 한 번만 싣는다");
  assert.notEqual(tab.tools(), tools);
  press(button(tab.panel, "지금 정리"));
  await settle();
  assert.deepEqual(plain(tab.calls.at(-1)), ["consolidate", "p", "user"], "지금 보고 있는 범위만 정리한다");
});

test("켬: [지금 정리]는 도는 동안 [중지]를 보이고, 제안마다 원래 기억과 함께 합치기·고치기 카드를 만든다", async () => {
  let finish;
  const tab = openTab({ consolidate: { reply: () => new Promise((resolve) => { finish = resolve; }) } });
  await settle();
  press(button(tab.panel, "지금 정리"));
  assert.equal(button(tab.panel, "지금 정리").disabled, true);
  assert.equal(button(tab.panel, "중지").hidden, false);
  assert.match(tab.tools().byClass("popover-hint")[0].textContent, /살펴보는 중/);
  press(button(tab.panel, "중지"));
  assert.deepEqual(plain(tab.calls.at(-1)), ["stop"]);
  finish({ ok: true, groups: 1, rejected: 0, proposals: PROPOSALS });
  await settle();
  assert.equal(button(tab.panel, "지금 정리").disabled, false);
  assert.equal(button(tab.panel, "중지").hidden, true);
  assert.equal(tab.tools().byClass("popover-hint")[0].textContent, "제안 2건 · 적용한 것만 반영됩니다");
  const [merge, fix] = tab.cards();
  assert.deepEqual([merge, fix].map((card) => card.byClass("workflow-card-title")[0].textContent), ["합치기 · 2건", "고치기"]);
  assert.deepEqual([merge, fix].map((card) => card.byClass("workflow-card-text")[0].textContent), PROPOSALS.map((p) => p.text));
  assert.equal(merge.byClass("memory-detail")[0].textContent, `원래 기억 · ${PROPOSALS[0].from[0]}\n원래 기억 · ${PROPOSALS[0].from[1]}`);
  assert.deepEqual(labels(merge), ["버림", "적용"]);
});

test("켬: 정리가 도는 중에 범위를 바꾸면 [중지]가 사라지는 줄에서 도는 정리를 끊는다", async () => {
  const tab = openTab({ consolidate: { reply: () => new Promise(() => {}) } });
  await settle();
  press(button(tab.panel, "지금 정리"));
  assert.equal(plain(tab.calls).some((call) => call[0] === "stop"), false);
  press(button(tab.panel, "내 기억"));
  await settle();
  assert.equal(plain(tab.calls).filter((call) => call[0] === "stop").length, 1);
  assert.equal(button(tab.panel, "중지").hidden, true, "새 범위의 줄은 처음 상태다");
});

test("켬: [적용]은 제안 id만 보내고 성공하면 카드를 지우며 목록을 다시 읽는다. 실패하면 카드가 남고, [버림]은 아무것도 보내지 않는다", async () => {
  let fail = true;
  const tab = openTab({ consolidate: { apply: () => (fail ? { ok: false, error: "그 사이 기억이 바뀌어 적용하지 못했습니다." } : { ok: true }) } });
  await settle();
  press(button(tab.panel, "지금 정리"));
  await settle();
  const lists = () => tab.calls.filter((call) => call[0] === "list").length;
  const before = lists();
  press(button(tab.cards()[0], "적용"));
  await settle();
  assert.deepEqual(plain(tab.calls.at(-1)), ["apply", "p", "project", "p-1"]);
  assert.deepEqual(tab.notices, ["그 사이 기억이 바뀌어 적용하지 못했습니다."]);
  assert.equal(tab.cards().length, 2, "실패하면 카드가 남는다");
  assert.equal(button(tab.cards()[0], "적용").disabled, false, "다시 누를 수 있다");
  assert.equal(lists(), before);
  fail = false;
  press(button(tab.cards()[0], "적용"));
  await settle();
  assert.deepEqual(tab.cards().map((card) => card.byClass("workflow-card-title")[0].textContent), ["고치기"]);
  assert.equal(lists(), before + 1, "적용하면 기억 목록을 다시 읽는다");
  const calls = tab.calls.length;
  press(button(tab.cards()[0], "버림"));
  assert.equal(tab.cards().length, 0);
  assert.equal(tab.calls.length, calls, "버림은 서버를 부르지 않는다");
  assert.equal(tab.tools().byClass("popover-hint")[0].textContent, "제안을 모두 처리했습니다.");
});

test("켬: 후보가 없거나 제안이 없거나 중지했거나 실패했을 때 그 사실을 알리고 카드는 만들지 않는다", async () => {
  const cases = [
    [{ ok: true, groups: 0, rejected: 0, proposals: [] }, "정리할 것이 없습니다."],
    [{ ok: true, groups: 1, rejected: 0, proposals: [] }, "합치거나 고칠 기억이 없다고 봤습니다."],
    [{ ok: true, groups: 1, rejected: 2, proposals: [] }, "제안 2건은 검증을 통과하지 못했습니다."],
    [{ ok: true, cancelled: true, groups: 1, rejected: 0, proposals: [] }, "정리를 중지했습니다."],
    [{ ok: false, error: "시간 초과" }, "정리하지 못했습니다."],
  ];
  for (const [reply, text] of cases) {
    const tab = openTab({ consolidate: { reply: () => reply } });
    await settle();
    press(button(tab.panel, "지금 정리"));
    await settle();
    assert.equal(tab.tools().byClass("popover-hint")[0].textContent, text);
    assert.equal(tab.cards().length, 0);
    assert.equal(button(tab.panel, "지금 정리").disabled, false);
  }
});

test("켬: 정리 스크립트를 불러오지 못하면 알리고 정리 줄을 만들지 않는다", async () => {
  const tab = openTab({ failLoad: true });
  await settle();
  assert.deepEqual(tab.notices, ["정리 화면을 불러오지 못했습니다."]);
  assert.equal(tab.tools(), null);
  const retry = tab.context.loadOptionalScript("./renderer/optional/memory-consolidate.js", "다시");
  assert.equal(tab.scripts.length, 2, "다음에 다시 시도할 수 있다");
  await assert.rejects(retry, /다시/);
});

test("정리 화면 파일은 함수 선언만 두고, 채팅 화면 묶음 밖(chat.html이 싣지 않는 곳)에 있다", () => {
  const statements = parseScript(read(SCRIPT)).body;
  assert.deepEqual(statements.filter((st) => st.type !== "FunctionDeclaration").map((st) => st.type), []);
  assert.deepEqual(statements.map((st) => st.id.name), ["memoryConsolidateCard", "memoryConsolidateTools"]);
});
