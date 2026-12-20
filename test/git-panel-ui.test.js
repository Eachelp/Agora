"use strict";

// 6-2a 변경 파일 패널의 화면: 켜진 동안에만 스크립트를 싣는 것(shell.js의 syncGitPanel), 패널 파일(src/renderer/git-panel.js)의 배치 규칙과 diff 줄 나누기,
// 가짜 DOM에서 단추·패널이 만들어지고 걷히는 것과 상태별 안내, main·preload·html·CSS 배선. 실제 그림은 scripts/smoke.js가 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readSource } = require("./source-helpers.cjs");

// --- 가짜 DOM: 패널 파일이 쓰는 만큼만 ---

class FakeElement {
  constructor(tag, id = "") {
    Object.assign(this, { tag, id, className: "", textContent: "", title: "", hidden: false, tabIndex: -1, parent: null, children: [], listeners: {}, attrs: {}, dataset: {}, styles: {}, focused: 0, type: "" });
    this.style = { setProperty: (name, value) => { this.styles[name] = value; } };
    const classes = () => this.className.split(/\s+/).filter(Boolean);
    this.classList = {
      contains: (name) => classes().includes(name),
      toggle: (name, force) => { this.className = [...classes().filter((c) => c !== name), ...(force ? [name] : [])].join(" "); },
    };
  }
  append(...nodes) { for (const node of nodes) { node.parent = this; this.children.push(node); } }
  replaceChildren(...nodes) { for (const child of this.children) child.parent = null; this.children = []; this.append(...nodes); }
  before(node) { node.parent = this.parent; this.parent.children.splice(this.parent.children.indexOf(this), 0, node); }
  remove() { if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this); this.parent = null; }
  setAttribute(name, value) { this.attrs[name] = String(value); }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  async fire(type, event = {}) { for (const handler of this.listeners[type] || []) await handler({ key: "", preventDefault() {}, ...event }); }
  focus() { this.focused += 1; }
  walk() { return [this, ...this.children.flatMap((child) => child.walk())]; }
  all(className) { return this.walk().filter((node) => node.classList.contains(className)); }
  querySelector(selector) { return this.all(selector.slice(1))[0] || null; }
  getBoundingClientRect() { return { right: 1000, left: 0 }; }
}

function loadPanel({ shellWidth = 1000, sidebarWidth = 220, savedWidth, status, diff } = {}) {
  const roomMenu = new FakeElement("button", "btn-room-menu");
  const actions = new FakeElement("div");
  actions.append(roomMenu);
  const shell = new FakeElement("div", "workspace-shell");
  shell.clientWidth = shellWidth;
  const sidebar = new FakeElement("aside", "sidebar");
  sidebar.offsetWidth = sidebarWidth;
  shell.append(sidebar);
  const byId = { "btn-room-menu": roomMenu, "workspace-shell": shell, sidebar };
  const turnHandlers = [];
  const observers = [];
  const requests = [];
  const store = savedWidth ? { "agora.chat.gitPanelWidth": String(savedWidth) } : {};
  const context = {
    document: { getElementById: (id) => byId[id] || null, createElement: (tag) => new FakeElement(tag) },
    localStorage: { getItem: (key) => store[key] ?? null, setItem: (key, value) => { store[key] = String(value); } },
    ResizeObserver: class { constructor(callback) { this.callback = callback; this.watching = []; observers.push(this); } observe(node) { this.watching.push(node); } disconnect() { this.disconnected = true; } },
    window: {
      chatApi: {
        gitStatus: async (sessionId) => { requests.push(["status", sessionId]); return status(sessionId); },
        gitDiff: async (sessionId, path) => { requests.push(["diff", sessionId, path]); return diff(sessionId, path); },
        onTurnState: (handler) => { turnHandlers.push(handler); return () => turnHandlers.splice(turnHandlers.indexOf(handler), 1); },
      },
    },
  };
  vm.createContext(context);
  vm.runInContext("let activeSessionId = 'r1';", context);
  vm.runInContext(readSource("src/renderer/git-panel.js"), context);
  const panel = () => shell.children.find((child) => child.id === "git-panel");
  const button = () => actions.children.find((child) => child.id === "btn-git-panel");
  return { api: context.window.gitPanel, context, roomMenu, actions, shell, panel, button, turnHandlers, observers, requests, store, setSession: (id) => vm.runInContext(`activeSessionId = ${JSON.stringify(id)}`, context) };
}

const FILES = { ok: true, kind: "ok", truncated: false, files: [
  { path: "src/a.js", status: "M", added: 3, removed: 1 },
  { path: "새 파일.txt", status: "?", added: null, removed: null },
  { path: "old.png", status: "D", added: null, removed: null },
] };
const tick = () => new Promise((resolve) => setImmediate(resolve));
const texts = (node, className) => node.all(className).map((child) => child.textContent);

test("배치: 대화 쪽에 400px을 남기면 자리를 차지하고, 모자라면 대화 위에 겹쳐 뜨되 대화 쪽 너비를 넘지 않는다", () => {
  const { layoutFor } = loadPanel().api;
  assert.deepEqual({ ...layoutFor(1000, 220, 360) }, { mode: "dock", width: 360 }, "창 1000: 대화 쪽 780 중 360을 주고 420이 남는다");
  assert.deepEqual({ ...layoutFor(1000, 260, 360) }, { mode: "overlay", width: 360 }, "사이드바를 키워 380만 남으면 겹친다");
  assert.deepEqual({ ...layoutFor(560, 220, 360) }, { mode: "overlay", width: 340 }, "창 560: 대화 쪽 340 전체까지만");
  assert.deepEqual({ ...layoutFor(560, 0, 360) }, { mode: "overlay", width: 360 }, "사이드바를 접어도 560에서는 겹친다");
  assert.deepEqual({ ...layoutFor(1600, 220, 640) }, { mode: "dock", width: 640 });
  for (const [wanted, width] of [[100, 280], [9999, 640], [0, 360], [NaN, 360], ["abc", 360], [-5, 280]]) assert.equal(layoutFor(2000, 0, wanted).width, width, String(wanted));
});

test("diff 줄 나누기: 첫 @@ 앞 머리는 버리고, 줄 종류를 가르고, @@가 없으면 그대로 보인다", () => {
  const { diffRows } = loadPanel().api;
  const text = "diff --git a/x b/x\nindex 1..2 100644\n--- a/x\n+++ b/x\n@@ -1,3 +1,3 @@ fn\n ctx\n-old\n--dash\n+new\n+++plus\n\\ No newline at end of file\n";
  const rows = (source) => [...diffRows(source)];
  assert.deepEqual(rows(text).map((row) => [row.kind, row.text]), [
    ["hunk", "@@ -1,3 +1,3 @@ fn"], ["ctx", " ctx"], ["del", "-old"], ["del", "--dash"], ["add", "+new"], ["add", "+++plus"], ["meta", "\\ No newline at end of file"],
  ]);
  assert.deepEqual(rows("old mode 100644\nnew mode 100755\n").map((row) => row.kind), ["meta", "meta"]);
  assert.deepEqual(rows(""), []);
});

test("꺼짐: 켜지 않으면 단추도 패널도 만들지 않고, 스크립트도 싣지 않는다", () => {
  const chatHtml = readSource("src/chat.html");
  assert.doesNotMatch(chatHtml, /git-panel|gitPanel/, "chat.html은 패널 파일을 싣지 않는다");
  const { api, panel, button } = loadPanel();
  assert.equal(panel(), undefined);
  assert.equal(button(), undefined);
  assert.deepEqual(Object.keys(api).sort(), ["diffRows", "layoutFor", "setEnabled", "sync"], "싣는 순간 하는 일은 window.gitPanel을 두는 것뿐이다");
});

test("싣기(shell.js): 꺼져 있으면 아무것도 싣지 않고, 켜지면 스크립트를 한 번만 넣고 마지막 값으로 켠다. 이미 실렸으면 setEnabled로 켜고 끈다", () => {
  const head = new FakeElement("head");
  const created = [];
  const calls = [];
  const context = {
    document: {
      head,
      getElementById: (id) => head.children.find((child) => child.id === id) || null,
      createElement: (tag) => { const node = new FakeElement(tag); created.push(node); return node; },
    },
  };
  vm.createContext(context);
  vm.runInContext(readSource("src/renderer/chat/shell.js"), context);
  context.syncGitPanel(false);
  assert.equal(created.length, 0, "꺼진 채로는 <script>를 만들지 않는다");

  context.syncGitPanel(true);
  context.syncGitPanel(false);
  context.syncGitPanel(true);
  assert.equal(created.length, 1);
  const [script] = created;
  assert.deepEqual([script.tag, script.id, script.src], ["script", "git-panel-script", "./renderer/git-panel.js"]);
  assert.equal(script.dataset.on, "true", "싣는 사이 바뀌면 마지막 값을 쓴다");
  context.gitPanel = { setEnabled: (on) => calls.push(on) };
  script.listeners.load[0]();
  context.syncGitPanel(false);
  context.syncGitPanel(true);
  assert.deepEqual(calls, [true, false, true]);
  assert.equal(created.length, 1, "다시 싣지 않는다");
  // 호출하는 곳: 화면 설정을 받을 때마다 신호를 따르고, 방을 옮기면 패널에 알린다.
  const shell = readSource("src/renderer/chat/shell.js");
  assert.match(shell, /syncGitPanel\(appearance\?\.gitPanel === true\);/);
  assert.match(shell, /activeSessionId = nextId;\n\s+globalThis\.gitPanel\?\.sync\(\);/);
});

test("켬: 머리줄 ⋯ 앞에 단추, 채팅 옆에 닫힌 패널이 서고, 끄면 둘 다 걷히며 관찰·구독도 끝난다", () => {
  const app = loadPanel();
  app.api.setEnabled(true);
  assert.deepEqual(app.actions.children.map((child) => child.id), ["btn-git-panel", "btn-room-menu"]);
  const button = app.button();
  assert.deepEqual([button.attrs["aria-expanded"], button.attrs["aria-controls"], button.className], ["false", "git-panel", "room-menu-button git-panel-button"]);
  assert.equal(app.panel().hidden, true);
  assert.equal(app.panel().all("button-small").length, 2, "← 목록(숨김)과 새로 고침");
  assert.equal(app.panel().all("button-small").find((node) => node.textContent === "← 목록").hidden, true);
  assert.deepEqual(app.requests, [], "열기 전에는 git을 읽지 않는다");
  assert.equal(app.turnHandlers.length, 1);
  app.api.setEnabled(true);
  assert.equal(app.actions.children.length, 2, "두 번 켜도 하나다");

  app.api.setEnabled(false);
  assert.equal(app.panel(), undefined);
  assert.equal(app.button(), undefined);
  assert.equal(app.observers[0].disconnected, true);
  assert.equal(app.turnHandlers.length, 0);
});

test("열기: 이 방의 목록을 읽어 파일마다 상태·경로·줄 수를 보이고, 닫으면 낡은 답을 버린다", async () => {
  let release;
  const app = loadPanel({ status: () => new Promise((resolve) => { release = () => resolve(FILES); }) });
  app.api.setEnabled(true);
  await app.button().fire("click");
  await tick();
  assert.equal(app.panel().hidden, false);
  assert.equal(app.panel().focused, 1, "열면 초점이 패널로 간다");
  assert.equal(app.button().attrs["aria-expanded"], "true");
  assert.deepEqual(app.requests, [["status", "r1"]]);
  assert.equal(app.panel().querySelector(".git-panel-note").textContent, "불러오는 중…");
  await app.button().fire("click");
  assert.equal(app.panel().hidden, true);
  release();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(app.panel().all("git-file").length, 0, "닫은 사이에 온 답은 그리지 않는다");

  const opened = loadPanel({ status: async () => FILES });
  opened.api.setEnabled(true);
  await opened.button().fire("click");
  await tick();
  const panel = opened.panel();
  assert.deepEqual(texts(panel, "git-status"), ["M", "?", "D"]);
  assert.deepEqual(texts(panel, "git-file-dir"), ["src/", "", ""]);
  assert.deepEqual(texts(panel, "git-file-name"), ["a.js", "새 파일.txt", "old.png"]);
  assert.deepEqual(texts(panel, "is-added"), ["+3"]);
  assert.deepEqual(texts(panel, "is-removed"), ["−1"]);
  assert.equal(panel.querySelector(".git-panel-title").textContent, "변경 파일 3개");
});

test("안내: 상태마다 한 줄만 보이고, 오류는 오류 색이며, 변경이 없으면 그렇게 안내한다", async () => {
  const cases = [
    [{ ok: true, kind: "no-workspace" }, /작업 폴더가 없습니다/, false],
    [{ ok: true, kind: "no-git" }, /git을 실행하지 못했습니다/, false],
    [{ ok: true, kind: "not-repo" }, /git 저장소가 아닙니다/, false],
    [{ ok: true, kind: "no-commit" }, /아직 커밋이 없습니다/, false],
    [{ ok: true, kind: "ok", files: [], truncated: false }, /변경된 파일이 없습니다/, false],
    [{ ok: false, error: "변경 파일 패널이 꺼져 있습니다." }, /꺼져 있습니다/, true],
  ];
  for (const [result, pattern, isError] of cases) {
    const app = loadPanel({ status: async () => result });
    app.api.setEnabled(true);
    await app.button().fire("click");
    await tick();
    const notes = app.panel().all("git-panel-note");
    assert.equal(notes.length, 1);
    assert.match(notes[0].textContent, pattern);
    assert.equal(notes[0].classList.contains("is-error"), isError);
    assert.equal(app.panel().all("git-file").length, 0);
  }
});

test("파일을 누르면 그 파일의 diff를 줄 종류별로 보이고, 바이너리·잘림·오류를 안내하며, ← 목록으로 돌아간다", async () => {
  const diffs = {
    "src/a.js": { ok: true, kind: "text", diff: "diff --git a/src/a.js b/src/a.js\n@@ -1 +1 @@\n-a\n+b\n", truncated: true },
    "새 파일.txt": { ok: true, kind: "binary" },
    "old.png": { ok: false, error: "변경 목록에 없는 파일입니다." },
  };
  const app = loadPanel({ status: async () => FILES, diff: async (sessionId, path) => diffs[path] });
  app.api.setEnabled(true);
  await app.button().fire("click");
  await tick();
  const files = app.panel().all("git-file");
  await files[0].fire("click");
  assert.deepEqual(app.requests.at(-1), ["diff", "r1", "src/a.js"]);
  const panel = app.panel();
  assert.deepEqual(panel.all("git-diff-line").map((line) => [line.className, line.textContent]), [
    ["git-diff-line is-hunk", "@@ -1 +1 @@"], ["git-diff-line is-del", "-a"], ["git-diff-line is-add", "+b"],
  ]);
  const head = panel.querySelector(".git-panel-title");
  assert.deepEqual([texts(head, "git-file-dir"), texts(head, "git-file-name"), head.title], [["src/"], ["a.js"], "src/a.js"], "폴더 부분이 먼저 줄고 파일 이름이 남도록 나눠 그린다");
  const back = panel.all("button-small").find((node) => node.textContent === "← 목록");
  assert.equal(back.hidden, false);
  assert.equal(back.focused, 1, "diff로 들어가면 초점이 ← 목록으로 간다");
  assert.match(texts(panel, "git-panel-note").join(""), /너무 커서 앞부분만/);

  await back.fire("click");
  assert.equal(panel.all("git-file").length, 3);
  assert.equal(back.hidden, true);
  await panel.all("git-file")[1].fire("click");
  assert.match(panel.querySelector(".git-panel-note").textContent, /바이너리 파일/);
  await back.fire("click");
  await panel.all("git-file")[2].fire("click");
  assert.equal(panel.querySelector(".git-panel-note").classList.contains("is-error"), true);
});

test("새로 고침: 방을 옮길 때와 이 방의 실행이 끝날 때(열려 있을 때만), 새로 고침 단추로 목록을 다시 읽는다", async () => {
  const app = loadPanel({ status: async (sessionId) => ({ ...FILES, files: FILES.files.slice(0, sessionId === "r2" ? 1 : 3) }) });
  app.api.setEnabled(true);
  const turn = (sessionId, state) => app.turnHandlers[0]({ sessionId, ...state });
  turn("r1", { current: "claude", running: [] });
  turn("r1", { current: null, running: [] });
  app.setSession("r2");
  app.api.sync();
  assert.deepEqual(app.requests, [], "닫혀 있으면 읽지 않는다");

  await app.button().fire("click");
  await tick();
  assert.deepEqual(app.requests, [["status", "r2"]]);
  assert.equal(app.panel().all("git-file").length, 1);
  turn("r2", { current: "claude", running: [] });
  assert.equal(app.requests.length, 1, "실행이 시작될 때는 읽지 않는다");
  turn("r2", { current: null, running: ["codex"] });
  turn("r1", { current: null, running: [] });
  assert.equal(app.requests.length, 1, "다른 방의 상태와 아직 도는 중인 실행은 무시한다");
  turn("r2", { current: null, running: [] });
  assert.equal(app.requests.length, 2, "실행이 끝나면 읽는다");
  assert.equal(app.panel().all("git-file").length, 1, "자동 새로 고침은 답이 올 때까지 보던 목록을 그대로 둔다(깜박이지 않는다)");

  app.setSession("r1");
  app.api.sync();
  app.api.sync();
  assert.deepEqual(app.requests.at(-1), ["status", "r1"]);
  assert.equal(app.requests.length, 3, "같은 방이면 다시 읽지 않는다");
  await app.panel().all("button-small").find((node) => node.textContent === "새로 고침").fire("click");
  assert.equal(app.requests.length, 4);
  await tick();
  assert.equal(app.panel().all("git-file").length, 3);
  // 방에 들어온 때 실행 중이었는지 알 수 없어 바쁜 것으로 두므로, 처음 오는 한가하다는 알림에 한 번 더 읽는다.
  turn("r1", { current: null, running: [] });
  assert.equal(app.requests.length, 5);
});

test("너비: 손잡이를 끌거나 화살표 키로 바꾸고, 범위 안에서 기억하며, 창이 좁으면 겹침으로 바뀐다", async () => {
  const app = loadPanel({ status: async () => FILES });
  app.api.setEnabled(true);
  await app.button().fire("click");
  await tick();
  const panel = app.panel();
  const resizer = panel.children[0];
  assert.equal(panel.styles["--git-panel-width"], "360px");
  assert.equal(panel.classList.contains("is-overlay"), false);
  assert.deepEqual([resizer.attrs["aria-valuemin"], resizer.attrs["aria-valuemax"], resizer.attrs["aria-valuenow"]], ["280", "640", "360"]);

  await resizer.fire("keydown", { key: "ArrowLeft" });
  assert.equal(panel.styles["--git-panel-width"], "376px");
  assert.equal(app.store["agora.chat.gitPanelWidth"], "376");
  await resizer.fire("keydown", { key: "ArrowRight" });
  await resizer.fire("keydown", { key: "ArrowRight" });
  assert.equal(app.store["agora.chat.gitPanelWidth"], "344");
  assert.equal(panel.classList.contains("is-overlay"), false);

  // 창이 좁아지면(ResizeObserver) 같은 너비로도 겹쳐 뜨고, 값은 대화 쪽 너비를 넘지 않는다.
  app.shell.clientWidth = 560;
  app.observers[0].callback();
  assert.equal(panel.classList.contains("is-overlay"), true);
  assert.equal(panel.styles["--git-panel-width"], "340px");
  assert.equal(app.store["agora.chat.gitPanelWidth"], "344", "겹칠 때 줄인 너비는 저장한 값을 바꾸지 않는다");

  // 저장된 값에서 시작한다.
  const restarted = loadPanel({ savedWidth: 500, shellWidth: 1600, status: async () => FILES });
  restarted.api.setEnabled(true);
  await restarted.button().fire("click");
  assert.equal(restarted.panel().styles["--git-panel-width"], "500px");
});

test("닫기: Esc와 닫기 단추는 패널을 닫고 초점을 머리줄 단추로 돌려준다", async () => {
  const app = loadPanel({ status: async () => FILES });
  app.api.setEnabled(true);
  await app.button().fire("click");
  await tick();
  await app.panel().fire("keydown", { key: "Escape" });
  assert.equal(app.panel().hidden, true);
  assert.equal(app.button().focused, 1);
  await app.button().fire("click");
  await app.panel().all("room-menu-button")[0].fire("click");
  assert.equal(app.panel().hidden, true);
  assert.equal(app.button().focused, 2);
});

test("배선: main은 스위치와 화면 신호만 이어 주고, preload 채널이 채널 모듈과 맞고, 머리줄 한 줄 최소 폭이 단추만큼 늘어난다", () => {
  const main = readSource("src/main.js");
  assert.match(main, /gitPanelOn: \(\) => optionalState\(readSettings\(\)\)\.gitPanel,/);
  assert.match(main, /showAwaiting: settings\.showAwaiting !== false,\n(?:.*\n)?\s+gitPanel: optionalState\(settings\)\.gitPanel,/);
  assert.doesNotMatch(main, /workspace-git/, "main.js는 git 코드를 직접 불러오지 않는다");
  assert.doesNotMatch(readSource("src/chat/chat-ipc.js"), /workspace-git/, "채널 모듈만 켜졌을 때 지연 require한다");
  assert.match(readSource("src/chat/ipc/channels-git.js"), /require\("\.\.\/workspace-git"\)/);
  assert.match(readSource("src/chat/chat-ipc.js"), /registerGitChannels\(ctx\);/);
  const preload = readSource("src/chat-preload.js");
  assert.match(preload, /GIT_STATUS: "chat:git:status"/);
  assert.match(preload, /GIT_DIFF: "chat:git:diff"/);
  assert.match(preload, /gitStatus: \(sessionId\) => ipcRenderer\.invoke\(INVOKE\.GIT_STATUS, \{ sessionId \}\)/);
  assert.match(preload, /gitDiff: \(sessionId, path\) => ipcRenderer\.invoke\(INVOKE\.GIT_DIFF, \{ sessionId, path \}\)/);
  for (const channel of ["chat:git:status", "chat:git:diff"]) assert.ok(readSource("src/chat/ipc/channels-git.js").includes(`"${channel}"`), channel);

  // 한 줄 최소 폭: 단추가 없을 때 744, 있을 때 744 + 단추 너비 + 칸 사이 간격.
  const css = readSource("src/chat.css");
  const pixels = (selector, property) => Number(new RegExp(`${selector.replace(/[.]/g, "\\.")} \\{[^}]*?\\b${property}: (\\d+)px`).exec(css)?.[1]);
  const one = Number(/@container chat-main \(max-width: (\d+)px\) \{\n\s+\.room-bar \{\n\s+flex-wrap: wrap;/.exec(css)?.[1]);
  const withButton = Number(/@container chat-main \(max-width: (\d+)px\) \{\n\s+\.room-bar:has\(\.git-panel-button\) \{\n\s+flex-wrap: wrap;/.exec(css)?.[1]);
  assert.equal(one, 744);
  assert.equal(withButton, one + pixels(".room-menu-button", "width") + pixels(".room-controls-actions", "gap"));
  assert.match(css, /\.room-bar:has\(\.git-panel-button\) \.room-info \{\n\s+flex: 1 0 100%;/);
  assert.match(css, /\.git-panel\.is-overlay \{\n\s+position: absolute;/);
  assert.match(css, /\.workspace-shell \{\n(?:.*\n)*?\s+position: relative;/);
});
