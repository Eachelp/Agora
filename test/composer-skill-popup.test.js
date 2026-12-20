"use strict";

// 4단계 H2: 입력창 $ 목록. $이름을 쓰다 보면 스킬 목록이 뜨고, 고르면 $이름이 글에 들어간다(보낼 때 main이 내용을 붙인다).
// 실제 화면 선언을 격리된 컨텍스트에서 돌리고 DOM·IPC만 대체한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { rendererDeclarations } = require("./source-helpers.cjs");
const { FakeNode, makeDocument } = require("./question-fake-dom.cjs");

const SKILLS = [
  { name: "review", description: "코드를 검토한다. path 도 본다", provider: "claude" },
  { name: "tools:lint", description: "린트를 돌린다", provider: "claude" },
  { name: "deploy", description: "배포한다", provider: "codex" },
  { name: "translate", description: "번역한다", provider: "agy" },
  { name: "reread", description: "다시 읽는다", provider: "codex" },
];

function load({ skills = SKILLS } = {}) {
  const requests = [];
  const clock = { now: 1_000_000 };
  const input = Object.assign(new FakeNode("textarea"), {
    selectionStart: 0,
    selectionEnd: 0,
    setSelectionRange(start, end) { input.selectionStart = start; input.selectionEnd = end; },
    focus() {},
  });
  const document = makeDocument();
  document.activeElement = input;
  const context = {
    document,
    Date: { now: () => clock.now },
    activeSessionId: "room-1",
    mentionState: null,
    skillCatalog: null,
    composerInput: input,
    mentionPopup: new FakeNode("div"),
    agents: [
      { id: "claude", name: "Claude", color: "#d97757", aliases: ["claude"], available: true, enabled: true },
      { id: "codex", name: "GPT", color: "#10a37f", aliases: ["gpt", "codex"], available: true, enabled: true },
      { id: "agy", name: "Gemini", color: "#4285f4", aliases: ["gemini"], available: true, enabled: true },
    ],
    window: {
      chatApi: {
        listSkills: (sessionId) => {
          requests.push(sessionId);
          return Promise.resolve({ ok: true, skills });
        },
      },
    },
    autoresize() {},
    roomPermissionBlock: () => null,
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations(
    "agentById", "mentionTargets", "agentUnavailableReason", "agentUnavailableShort", "closeMentionPopup", "updateMentionPopup",
    "acceptMention", "moveMentionSelection", "mentionEnterPicks", "loadSkillCatalog", "updateSkillPopup",
  ), context);
  const type = async (value) => {
    input.value = value;
    input.selectionStart = input.selectionEnd = value.length;
    context.updateMentionPopup();
    await new Promise((resolve) => setImmediate(resolve));
  };
  const names = () => context.mentionPopup.children.map((button) => button.children[1].children[0].textContent);
  return { ui: context, input, requests, clock, type, names };
}

test("$를 치면 목록을 읽어 스킬이 뜨고, 이름이 맞는 것만 남는다(설명 속 글자는 보지 않는다)", async () => {
  const { ui, type, names } = load();
  await type("$");
  assert.equal(ui.mentionPopup.hidden, false);
  assert.deepEqual(names(), ["$deploy", "$reread", "$review", "$tools:lint", "$translate"], "이름 순");
  assert.equal(ui.mentionState.kind, "skill");
  assert.match(ui.mentionPopup.children[0].className, /is-active/);

  await type("$re");
  assert.deepEqual(names(), ["$reread", "$review"], "이름이 re로 시작하는 것");
  await type("$lin");
  assert.deepEqual(names(), ["$tools:lint"], "플러그인 이름도 가운데 글자로 찾는다");
  await type("$path");
  assert.equal(ui.mentionPopup.hidden, true, "설명에만 path가 있으면 목록은 닫힌다(Enter가 스킬로 새지 않는다)");
});

test("목록 항목: 이름과 설명, 만든 CLI(앱의 참가자 이름)와 그 색을 보인다", async () => {
  const { ui, type } = load();
  await type("$dep");
  const [button] = ui.mentionPopup.children;
  assert.equal(button.children[1].children[0].textContent, "$deploy");
  assert.equal(button.children[1].children[1].textContent, "배포한다");
  assert.equal(button.children[2].textContent, "GPT");
  assert.equal(button.style.props["--agent-color"], "#10a37f");
  assert.equal(button.title, "배포한다");
});

test("고르면 $ 뒤의 글자가 스킬 이름과 띄어쓰기로 바뀌고 목록이 닫힌다", async () => {
  const { ui, input, type } = load();
  await type("먼저 $rev");
  ui.acceptMention(0);
  assert.equal(input.value, "먼저 $review ");
  assert.equal(input.selectionStart, "먼저 $review ".length);
  assert.equal(ui.mentionPopup.hidden, true);
  assert.equal(ui.mentionState, null);
});

test("$로 열린 목록도 방향키로 고른다", async () => {
  const { ui, input, type } = load();
  await type("$re");
  ui.moveMentionSelection(1);
  ui.acceptMention(ui.mentionState.index);
  assert.equal(input.value, "$review ");
});

test("$ 목록은 방향키로 고르기 전에는 Enter가 고르지 않는다 — 글 속 셸 변수($f·$USER) 뒤의 Enter는 전송이다", async () => {
  const { ui, type } = load();
  await type("for f in *.md; do echo $re");
  assert.equal(ui.mentionPopup.hidden, false, "이름이 맞는 스킬이 있어 목록은 열린다");
  assert.equal(ui.mentionEnterPicks(), false, "고르지 않았으면 Enter는 목록을 지나쳐 전송으로 간다");
  ui.moveMentionSelection(1);
  assert.equal(ui.mentionEnterPicks(), true, "방향키로 고른 뒤에는 Enter가 그 항목을 고른다");
  ui.updateMentionPopup(); // chat.js의 keydown은 Enter 앞에서 목록을 한 번 더 맞춘다. 같은 글이면 고른 것이 남는다.
  assert.equal(ui.mentionEnterPicks(), true);
  await type("for f in *.md; do echo $rev");
  assert.equal(ui.mentionEnterPicks(), false, "글자를 더 치면 다시 고르지 않은 상태");
});

test("@ 목록의 Enter는 그대로 고른다", async () => {
  const { ui, type } = load();
  await type("@cl");
  assert.equal(ui.mentionEnterPicks(), true);
});

test("값·이메일·낱말 가운데의 $는 목록을 열지 않고 읽지도 않는다", async () => {
  const { ui, type, requests } = load();
  for (const text of ["비용은 $100", "a$review", "$5", "그냥 글"]) {
    await type(text);
    assert.equal(ui.mentionPopup.hidden, true, text);
  }
  assert.deepEqual(requests, [], "목록을 읽지도 않는다");
});

test("목록은 한 번 읽어 두고 타자마다 다시 읽지 않는다. 10초가 지난 뒤 $를 다시 치면 새로 읽는다", async () => {
  const { type, requests, clock } = load();
  await type("$");
  await type("$r");
  await type("$re");
  assert.deepEqual(requests, ["room-1"]);
  clock.now += 11_000;
  await type("$");
  assert.deepEqual(requests, ["room-1", "room-1"], "새로 만든 스킬이 곧 보인다");
});

test("목록이 낡아 다시 읽는 동안에도 열린 목록은 닫히지 않고 방향키로 고른 것이 남는다", async () => {
  const { ui, input, type, clock, names } = load();
  await type("$rev");
  ui.moveMentionSelection(1);
  clock.now += 11_000;
  // chat.js의 keydown은 Enter·Tab 앞에서 목록을 한 번 더 맞춘다. 이때 닫히면 고른 것이 사라져 Enter가 전송으로 간다.
  ui.updateMentionPopup();
  assert.equal(ui.mentionPopup.hidden, false);
  assert.deepEqual(names(), ["$review"]);
  assert.equal(ui.mentionEnterPicks(), true);
  ui.acceptMention(ui.mentionState.index);
  assert.equal(input.value, "$review ");
});

test("목록이 오기 전에 방을 옮기면 방 1의 낡은 목록은 쓰지 않고 새 방의 목록을 읽는다", async () => {
  const { ui, input, names } = load();
  ui.window.chatApi.listSkills = (sessionId) => Promise.resolve({ ok: true, skills: [{ name: sessionId === "room-1" ? "from-one" : "from-two", description: "", provider: "claude" }] });
  input.value = "$";
  input.selectionStart = input.selectionEnd = 1;
  ui.updateMentionPopup();
  ui.activeSessionId = "room-2";
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(names(), ["$from-two"]);
  assert.equal(ui.skillCatalog.sessionId, "room-2");
});

test("목록이 오기 전에 입력창을 떠났으면(blur) 늦게 와도 열지 않는다", async () => {
  const { ui, input } = load();
  input.value = "$";
  input.selectionStart = input.selectionEnd = 1;
  ui.updateMentionPopup();
  ui.document.activeElement = null;
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(ui.mentionPopup.hidden, true);
});

test("스킬이 하나도 없거나 읽지 못하면 목록은 뜨지 않는다", async () => {
  const { ui, type } = load({ skills: [] });
  await type("$");
  assert.equal(ui.mentionPopup.hidden, true);
});

test("@ 목록은 그대로다", async () => {
  const { ui, type } = load();
  await type("@cl");
  assert.equal(ui.mentionPopup.hidden, false);
  assert.equal(ui.mentionState.kind, undefined);
  assert.equal(ui.mentionPopup.children[0].children[1].textContent, "@claude");
});

// ---- 메시지의 스킬 칩 ----

test("스킬을 붙인 사용자 메시지에는 그 스킬이 칩으로 보이고, 붙지 않은 메시지에는 칩이 없다", () => {
  const { makeUiDocument } = require("./regress-ui-dom.cjs");
  const document = makeUiDocument();
  const context = {
    document,
    agentById: (id) => ({ claude: { id, name: "Claude", color: "#d97757" } })[id] || null,
    formatTime: () => "",
    renderTextWithMentions: (bubble, text) => { bubble.textContent = text; },
    makeCopyButton: () => document.createElement("button"),
    makeMessageMenuButton: () => document.createElement("button"),
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("renderMessage", "makeSkillChips"), context);

  const withSkills = context.renderMessage({
    id: "m1", authorType: "user", author: "user", text: "$review 봐줘", ts: 1,
    skills: [{ name: "review", description: "코드를 검토한다", provider: "claude" }, { name: "x", provider: "agy" }],
  });
  const chips = withSkills.querySelectorAll(".message-skill");
  assert.deepEqual(chips.map((chip) => chip.textContent), ["$review · Claude", "$x · agy"], "참가자 이름이 없으면 공급자 id");
  assert.equal(chips[0].style.props["--agent-color"], "#d97757");
  assert.equal(chips[0].title, "코드를 검토한다");

  assert.equal(context.renderMessage({ id: "m2", authorType: "user", author: "user", text: "그냥", ts: 1 }).querySelectorAll(".message-skill").length, 0);
});
