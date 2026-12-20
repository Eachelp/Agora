"use strict";

// 6-3a 패널 틀(src/renderer/side-panel.js)의 탭 줄과 기능 파일 싣기(shell.js): 탭이 하나면 탭 줄이 없고 둘이면 정해진 순서로 보이며,
// 탭을 바꾸면 보이기·그치기가 불리고, 닫았다 열면 마지막에 본 탭이 열리고, 탭이 모두 걷히면 단추와 패널도 걷힌다. 켜진 기능의 파일만 싣고 꺼진 기능은 싣지 않는다.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readSource, rendererDeclarations } = require("./source-helpers.cjs");
const { FakeElement, loadSidePanel } = require("./fake-dom.cjs");

const tick = () => new Promise((resolve) => setImmediate(resolve));

// 틀에 탭을 더해 보는 가짜 기능: 불린 것을 log에 남긴다.
function fakeTab(app, id, label, log) {
  const pane = new FakeElement("div");
  app.side.addTab({ id, label, pane, show: () => log.push(`${id}:show`), hide: () => log.push(`${id}:hide`), sync: () => log.push(`${id}:sync`) });
  return pane;
}
const tabButtons = (app) => app.panel().querySelector(".side-panel-tabs").children.map((node) => [node.textContent, node.attrs["aria-pressed"]]);

test("탭이 하나면 탭 줄이 숨고, 둘이면 싣는 순서와 상관없이 정해진 순서(변경, 명령)로 보인다", () => {
  const app = loadSidePanel();
  const log = [];
  fakeTab(app, "command", "명령", log);
  assert.equal(app.panel().querySelector(".side-panel-tabs").hidden, true);
  fakeTab(app, "git", "변경", log);
  assert.equal(app.panel().querySelector(".side-panel-tabs").hidden, false);
  assert.deepEqual(tabButtons(app), [["변경", "false"], ["명령", "true"]], "처음 더한 탭이 보이고 순서는 목록을 따른다");
  assert.deepEqual(app.panel().querySelector(".side-panel-tabs").attrs, { role: "group", "aria-label": "패널 기능" });
  assert.equal(app.actions.children.filter((node) => node.id === "btn-side-panel").length, 1, "머리줄 단추는 하나다");
  assert.deepEqual(log, []);
});

test("탭을 바꾸면 보이던 탭은 그치고 새 탭이 보이며, 닫았다 열면 마지막에 본 탭이 열리고, 방을 옮기면 모든 탭에 알린다", async () => {
  const app = loadSidePanel();
  const log = [];
  const git = fakeTab(app, "git", "변경", log);
  const command = fakeTab(app, "command", "명령", log);
  assert.deepEqual([git.hidden, command.hidden], [false, true]);
  await app.button().fire("click");
  assert.deepEqual(log, ["git:show"], "열면 보이는 탭만 보이기 시작한다");

  const buttonsBefore = [...app.panel().querySelector(".side-panel-tabs").children];
  await app.panel().querySelector(".side-panel-tabs").children[1].fire("click");
  assert.deepEqual(app.panel().querySelector(".side-panel-tabs").children, buttonsBefore, "탭을 바꿔도 단추는 그대로라 키보드 초점이 사라지지 않는다");
  assert.deepEqual(log.slice(1), ["git:hide", "command:show"]);
  assert.deepEqual([git.hidden, command.hidden], [true, false]);
  assert.deepEqual(tabButtons(app), [["변경", "false"], ["명령", "true"]]);
  await app.panel().querySelector(".side-panel-tabs").children[1].fire("click");
  assert.equal(log.length, 3, "보이는 탭을 다시 눌러도 아무 일도 없다");

  await app.button().fire("click");
  assert.equal(log.at(-1), "command:hide");
  await app.panel().querySelector(".side-panel-tabs").children[0].fire("click");
  assert.equal(log.at(-1), "command:hide", "닫혀 있으면 탭을 바꿔도 보이기를 부르지 않는다");
  await app.button().fire("click");
  assert.equal(log.at(-1), "git:show", "닫았다 열면 마지막에 본 탭이다");

  app.side.sync();
  assert.deepEqual(log.slice(-2), ["git:sync", "command:sync"], "열려 있어도 닫혀 있어도 방을 옮기면 모든 탭이 안다");
  assert.equal(app.side.isShown("git"), true);
  assert.equal(app.side.isShown("command"), false);
});

test("탭을 걷으면 남은 탭으로 넘어가고, 마지막 탭이 걷히면 단추와 패널과 관찰이 없어진다", async () => {
  const app = loadSidePanel();
  const log = [];
  fakeTab(app, "git", "변경", log);
  fakeTab(app, "command", "명령", log);
  await app.button().fire("click");
  await app.panel().querySelector(".side-panel-tabs").children[1].fire("click");
  log.length = 0;
  app.side.removeTab("command");
  assert.deepEqual(log, ["command:hide", "git:show"], "보던 탭이 걷히면 남은 탭이 보인다");
  assert.equal(app.panel().querySelector(".side-panel-tabs").hidden, true, "하나가 남으면 탭 줄이 숨는다");
  app.side.removeTab("command");
  app.side.removeTab("git");
  assert.equal(app.panel(), undefined);
  assert.equal(app.button(), undefined);
  assert.equal(app.observers[0].disconnected, true);
  fakeTab(app, "command", "명령", log);
  assert.equal(app.panel().hidden, true, "다시 서면 닫힌 채로 시작한다");
});

test("싣기(shell.js): 꺼져 있으면 아무것도 싣지 않고, 켜진 기능이 있으면 틀부터 한 번만 싣고 기능 파일은 그 기능이 켜졌을 때만 싣는다", async () => {
  const head = new FakeElement("head");
  const created = [];
  const calls = [];
  const context = {
    document: {
      head,
      createElement: (tag) => { const node = new FakeElement(tag); created.push(node); return node; },
    },
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("loadOptionalScript"), context);
  vm.runInContext(readSource("src/renderer/chat/shell.js"), context);
  context.syncPanelFeatures({});
  context.syncPanelFeatures({ gitPanel: false, commandRunner: false });
  assert.equal(created.length, 0, "꺼진 채로는 <script>를 만들지 않는다");

  context.syncPanelFeatures({ commandRunner: true });
  context.syncPanelFeatures({ commandRunner: false });
  context.syncPanelFeatures({ commandRunner: true });
  assert.deepEqual(created.map((script) => [script.tag, script.src]), [["script", "./renderer/side-panel.js"]], "틀부터 한 번만 싣는다");
  assert.equal(created[0].async, false, "넣은 순서대로 실행한다(첫 탭이 늘 같다)");
  created[0].listeners.load[0]();
  await tick();
  assert.deepEqual(created.map((script) => script.src), ["./renderer/side-panel.js", "./renderer/command-panel.js"], "명령만 켜졌으면 변경 파일 쪽은 싣지 않는다");
  context.commandPanel = { setEnabled: (on) => calls.push(["command", on]) };
  created[1].listeners.load[0]();
  await tick();
  assert.deepEqual(calls, [["command", true]], "싣는 사이 바뀌면 마지막 값을 쓴다");

  context.syncPanelFeatures({ commandRunner: false });
  context.syncPanelFeatures({ commandRunner: true, gitPanel: true });
  await tick();
  assert.deepEqual(calls.slice(-2), [["command", false], ["command", true]], "이미 실렸으면 setEnabled로 켜고 끈다");
  assert.deepEqual(created.map((script) => script.src), ["./renderer/side-panel.js", "./renderer/command-panel.js", "./renderer/git-panel.js"], "틀은 다시 싣지 않고 변경 파일은 켜진 뒤에 싣는다");
  context.gitPanel = { setEnabled: (on) => calls.push(["git", on]) };
  created[2].listeners.load[0]();
  await tick();
  assert.deepEqual(calls.at(-1), ["git", true]);
  assert.equal(created.length, 3);

  // 호출하는 곳: 화면 설정을 받을 때마다 신호를 따르고, 방을 옮기면 패널 틀에 알린다.
  const shell = readSource("src/renderer/chat/shell.js");
  assert.match(shell, /syncPanelFeatures\(appearance\);/);
  assert.match(shell, /activeSessionId = nextId;\n\s+globalThis\.sidePanel\?\.sync\(\);/);
  assert.doesNotMatch(readSource("src/chat.html"), /side-panel|git-panel|command-panel/, "chat.html은 패널 파일을 싣지 않는다");
});

test("싣기(shell.js): 파일을 못 불러오면 그 기능은 싣는 중으로 남지 않고 다음 설정 신호가 다시 싣는다", async () => {
  const head = new FakeElement("head");
  const created = [];
  const calls = [];
  const context = { document: { head, createElement: (tag) => { const node = new FakeElement(tag); created.push(node); return node; } } };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("loadOptionalScript"), context);
  vm.runInContext(readSource("src/renderer/chat/shell.js"), context);
  context.syncPanelFeatures({ commandRunner: true });
  context.syncPanelFeatures({ commandRunner: true });
  assert.equal(created.length, 1, "싣는 중에는 다시 넣지 않는다");
  created[0].listeners.error[0]();
  await tick();
  context.syncPanelFeatures({ commandRunner: true });
  assert.deepEqual(created.map((script) => script.src), ["./renderer/side-panel.js", "./renderer/side-panel.js"], "틀을 못 불러왔으면 다음 신호가 틀부터 다시 싣는다");
  created[1].listeners.load[0]();
  await tick();
  assert.equal(created[2].src, "./renderer/command-panel.js");
  context.commandPanel = { setEnabled: (on) => calls.push(on) };
  created[2].listeners.load[0]();
  await tick();
  assert.deepEqual(calls, [true]);
});
