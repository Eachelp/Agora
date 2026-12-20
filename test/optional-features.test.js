"use strict";

// 6-1a "선택 기능" 구역: 설정 키 처리(src/optional-features.js), 설정 창 구역(settings-optional.js, vm의 가짜 DOM), main·preload·html 배선.
// 꺼진 기능의 코드는 불러오지 않는다: 이 파일을 불러오고 설정을 처리해도 embed.js는 모듈 캐시에 없고, 화면에도 그 칸이 없다.
// 이 파일의 첫 시험이 그것을 본다(node --test는 파일마다 따로 돌고, 연결 확인 시험이 embed.js를 불러오기 전이다).
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { optionalState, optionalPatch, memoryEmbedConfig, memoryConsolidateConfig, memorySyncConfig, optionalFeatureOptions, registerOptionalChannels } = require("../src/optional-features");
const { readSource } = require("./source-helpers.cjs");

const DEFAULT_URL = "http://127.0.0.1:11434/v1/embeddings";
const loadedEmbed = () => Object.keys(require.cache).filter((file) => /agora[\\/]memory[\\/]embed\.js$/.test(file));
const loadedConsolidate = () => Object.keys(require.cache).filter((file) => /agora[\\/]memory[\\/]consolidate\.js$/.test(file));
const loadedSync = () => Object.keys(require.cache).filter((file) => /agora[\\/]memory[\\/]sync\.js$/.test(file));
const DEFAULTS = { memoryEmbed: false, memoryEmbedUrl: DEFAULT_URL, memoryEmbedModel: "", memoryConsolidate: false, memoryConsolidateAgent: "", gitPanel: false, memoryWorkEvidence: false, commandRunner: false, browserPanel: false, memorySync: false, memorySyncFolder: "", memorySyncDevice: "", memorySyncGit: false };

test("꺼짐: 설정을 처리해도 embed.js·consolidate.js를 불러오지 않고, 정적 html에는 그 칸이 없다", () => {
  assert.equal(optionalPatch({ memoryEmbed: false, memoryConsolidate: false }, {}).patch.memoryEmbed, false);
  assert.equal(memoryEmbedConfig({}), null);
  assert.equal(memoryEmbedConfig({ memoryEmbed: false, memoryEmbedModel: "m" }), null);
  assert.equal(memoryConsolidateConfig({}), null);
  assert.equal(memoryConsolidateConfig({ memoryConsolidate: false, memoryConsolidateAgent: "claude" }), null);
  assert.equal(memorySyncConfig({}), null);
  assert.deepEqual(loadedEmbed(), []);
  assert.deepEqual(loadedConsolidate(), []);
  assert.deepEqual(loadedSync(), []);
  const html = readSource("src/settings.html");
  assert.match(html, /<h2 id="optional-title">선택 기능<\/h2>/);
  assert.doesNotMatch(html, /memoryEmbed|memoryConsolidate|optional-memory/);
  assert.ok(html.indexOf('src="./settings-optional.js"') > 0 && html.indexOf('src="./settings-optional.js"') < html.indexOf('src="./settings.js"'), "settings.js보다 먼저 싣는다");
});

test("선택 기능 옵션: main이 넘기는 스위치·설정 읽기 함수는 부를 때마다 설정을 읽는다", () => {
  let settings = {};
  const options = optionalFeatureOptions(() => settings);
  assert.deepEqual(Object.keys(options).sort(), ["browserPanelOn", "commandRunnerOn", "gitPanelOn", "memoryConsolidateConfig", "memoryEmbedConfig", "memorySyncConfig", "memoryWorkEvidenceOn"]);
  assert.deepEqual([options.gitPanelOn(), options.commandRunnerOn(), options.browserPanelOn(), options.memoryWorkEvidenceOn()], [false, false, false, false]);
  assert.deepEqual([options.memoryEmbedConfig(), options.memoryConsolidateConfig(), options.memorySyncConfig()], [null, null, null]);
  settings = { gitPanel: true, commandRunner: true, browserPanel: true, memoryWorkEvidence: true, memoryEmbed: true, memoryEmbedModel: "m", memoryConsolidate: true, memoryConsolidateAgent: "claude", memorySync: true, memorySyncFolder: path.resolve("sync"), memorySyncDevice: "0a1b2c3d" };
  assert.deepEqual([options.gitPanelOn(), options.commandRunnerOn(), options.browserPanelOn(), options.memoryWorkEvidenceOn()], [true, true, true, true]);
  assert.deepEqual(options.memoryEmbedConfig(), { url: DEFAULT_URL, model: "m" });
  assert.deepEqual(options.memoryConsolidateConfig(), { agent: "claude" });
  assert.deepEqual(options.memorySyncConfig(), { folder: path.resolve("sync"), device: "0a1b2c3d", git: false });
});

test("기본값: 끔, 로컬 Ollama 주소, 빈 모델. 모양이 다른 칸은 기본값이다", () => {
  assert.deepEqual(optionalState({}), DEFAULTS);
  assert.deepEqual(optionalState({ memoryEmbed: "yes", memoryEmbedUrl: 5, memoryEmbedModel: null, memoryConsolidate: 1, memoryConsolidateAgent: false }), optionalState(undefined));
  assert.deepEqual(optionalState({ memoryEmbed: true, memoryEmbedUrl: "http://localhost:1/e", memoryEmbedModel: "bge-m3", memoryConsolidate: true, memoryConsolidateAgent: "codex" }),
    { memoryEmbed: true, memoryEmbedUrl: "http://localhost:1/e", memoryEmbedModel: "bge-m3", memoryConsolidate: true, memoryConsolidateAgent: "codex", gitPanel: false, memoryWorkEvidence: false, commandRunner: false, browserPanel: false, memorySync: false, memorySyncFolder: "", memorySyncDevice: "", memorySyncGit: false });
});

test("저장 검사: 주소는 localhost·127.0.0.1·[::1]만 받고, 켜려면 모델이 있어야 하며, 끄는 저장은 막지 않는다", () => {
  for (const url of ["http://127.0.0.1:11434/v1/embeddings", "http://localhost:8080/v1/embeddings", "http://[::1]:11434/x", "https://127.0.0.1/x", "http://LOCALHOST:11434/x"]) {
    assert.deepEqual(optionalPatch({ memoryEmbedUrl: ` ${url} ` }, {}), { patch: { memoryEmbedUrl: url } }, url);
  }
  for (const url of ["https://api.example.com/v1/embeddings", "http://192.168.0.5:11434/x", "http://127.0.0.1.evil.com/x", "http://user:pw@127.0.0.1/x", "ftp://127.0.0.1/x", "127.0.0.1:11434", "", "http://0.0.0.0:11434/x", "http://[::ffff:127.0.0.1]/x", "http://127.0.0.1:80@evil.com/x", "http://evil.com#@127.0.0.1/x"]) {
    assert.match(optionalPatch({ memoryEmbedUrl: url }, {}).error, /localhost, 127\.0\.0\.1, \[::1\]만/, url);
  }
  assert.match(optionalPatch({ memoryEmbed: true }, {}).error, /모델 이름/);
  assert.match(optionalPatch({ memoryEmbed: true, memoryEmbedModel: "   " }, {}).error, /모델 이름/);
  assert.deepEqual(optionalPatch({ memoryEmbed: true, memoryEmbedModel: " bge-m3 " }, {}), { patch: { memoryEmbed: true, memoryEmbedModel: "bge-m3" } });
  assert.deepEqual(optionalPatch({ memoryEmbed: true }, { memoryEmbedModel: "bge-m3" }), { patch: { memoryEmbed: true } });
  // 끄는 저장과 관련 없는 저장은, 손으로 고친 settings.json이 어떤 값이어도 막지 않는다.
  const handEdited = { memoryEmbed: true, memoryEmbedUrl: "https://api.example.com/x", memoryEmbedModel: "" };
  assert.deepEqual(optionalPatch({ memoryEmbed: false }, handEdited), { patch: { memoryEmbed: false } });
  assert.deepEqual(optionalPatch({ fontSize: 14, memoryEmbedFoo: 1 }, handEdited), { patch: {} });
  assert.equal(optionalPatch({ memoryEmbedModel: "x" }, handEdited).error !== undefined, true, "켜진 채 모델만 고칠 때는 나쁜 주소를 알린다");
  assert.equal(optionalPatch({ memoryEmbedModel: "a".repeat(500) }, {}).patch.memoryEmbedModel.length, 200);
});

test("저장 검사(AI 기억 정리): 켜려면 정리 담당 claude·codex가 있어야 하고 AGY는 받지 않으며, 끄는 저장은 막지 않는다", () => {
  assert.match(optionalPatch({ memoryConsolidate: true }, {}).error, /정리 담당/);
  assert.match(optionalPatch({ memoryConsolidate: true, memoryConsolidateAgent: "" }, {}).error, /정리 담당/);
  for (const agent of ["agy", "gemini", "Claude", "claude --x"]) {
    assert.match(optionalPatch({ memoryConsolidate: true, memoryConsolidateAgent: agent }, {}).error, /정리 담당/, agent);
    assert.match(optionalPatch({ memoryConsolidateAgent: agent }, {}).error, /정리 담당/, "끈 채로 고르는 값도 목록 밖이면 받지 않는다: " + agent);
  }
  assert.deepEqual(optionalPatch({ memoryConsolidate: true, memoryConsolidateAgent: " codex " }, {}), { patch: { memoryConsolidate: true, memoryConsolidateAgent: "codex" } });
  assert.deepEqual(optionalPatch({ memoryConsolidate: true }, { memoryConsolidateAgent: "claude" }), { patch: { memoryConsolidate: true } });
  assert.deepEqual(optionalPatch({ memoryConsolidate: false, memoryConsolidateAgent: "" }, { memoryConsolidate: true, memoryConsolidateAgent: "agy" }), { patch: { memoryConsolidate: false, memoryConsolidateAgent: "" } },
    "손으로 고친 값이 어떻든 끄는 저장은 막지 않는다");
});

test("읽기(AI 기억 정리): 켜짐과 claude·codex가 맞을 때만 { agent }를 돌려주고, 손으로 고친 agy는 꺼짐처럼 다룬다", () => {
  assert.deepEqual(memoryConsolidateConfig({ memoryConsolidate: true, memoryConsolidateAgent: "claude" }), { agent: "claude" });
  assert.deepEqual(memoryConsolidateConfig({ memoryConsolidate: true, memoryConsolidateAgent: "codex" }), { agent: "codex" });
  for (const agent of ["agy", "", "gemini", 5, null]) assert.equal(memoryConsolidateConfig({ memoryConsolidate: true, memoryConsolidateAgent: agent }), null, String(agent));
  assert.deepEqual(loadedConsolidate(), []);
});

test("읽기: 켜짐·모델·로컬 주소가 모두 맞을 때만 설정을 돌려주고, 손으로 고친 원격 주소는 꺼짐처럼 다룬다", () => {
  assert.deepEqual(memoryEmbedConfig({ memoryEmbed: true, memoryEmbedModel: "bge-m3" }), { url: DEFAULT_URL, model: "bge-m3" });
  assert.equal(memoryEmbedConfig({ memoryEmbed: true, memoryEmbedModel: "" }), null);
  assert.equal(memoryEmbedConfig({ memoryEmbed: true, memoryEmbedModel: "m", memoryEmbedUrl: "https://api.example.com/v1/embeddings" }), null);
  assert.equal(memoryEmbedConfig({ memoryEmbed: true, memoryEmbedModel: "m", memoryEmbedUrl: "not a url" }), null);
  assert.deepEqual(loadedEmbed(), []);
});

async function listen(handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      requests.push(JSON.parse(raw || "{}"));
      const out = handler();
      res.writeHead(out.status || 200, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body));
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { requests, url: `http://127.0.0.1:${server.address().port}/v1/embeddings`, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }) };
}

test("연결 확인 채널: 원격 주소·빈 모델은 서버에 묻지 않고 거절하며, 로컬 서버에는 한 번 묻고 차원 수를 돌려준다", async (t) => {
  const handlers = new Map();
  registerOptionalChannels({ handle: (channel, handler) => handlers.set(channel, handler) });
  const check = (input) => handlers.get("settings:embed-check")({}, input);
  assert.deepEqual([...handlers.keys()], ["settings:embed-check", "settings:sync-folder"]);
  const server = await listen(() => ({ body: { data: [{ embedding: [0.1, 0.2, 0.3] }] } }));
  t.after(server.close);

  assert.match((await check({ url: "https://api.example.com/v1/embeddings", model: "m" })).error, /localhost/);
  assert.match((await check({ url: server.url, model: " " })).error, /모델 이름/);
  assert.match((await check(null)).error, /localhost/);
  assert.equal(server.requests.length, 0);

  assert.deepEqual(await check({ url: ` ${server.url} `, model: " bge-m3 " }), { ok: true, dims: 3 });
  assert.deepEqual(server.requests, [{ model: "bge-m3", input: ["연결 확인"] }]);
  assert.equal(loadedEmbed().length, 1, "연결 확인을 눌렀을 때만 embed.js를 불러온다");

  const down = await listen(() => ({ body: {} }));
  const downUrl = down.url;
  await down.close();
  assert.deepEqual(await check({ url: downUrl, model: "m" }), { ok: false, error: "서버에 연결하지 못했습니다." });
});

// --- 설정 창 구역(vm의 가짜 DOM) ---

class FakeElement {
  constructor(tag) {
    Object.assign(this, { tag, className: "", textContent: "", id: "", value: "", checked: false, parent: null, children: [], listeners: {}, attrs: {} });
  }
  append(...nodes) {
    for (const node of nodes) {
      node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    for (const child of this.children) child.parent = null;
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }
  setAttribute(name, value) { this.attrs[name] = value; }
  addEventListener(type, handler) { (this.listeners[type] ||= []).push(handler); }
  async fire(type) { for (const handler of this.listeners[type] || []) await handler(); }
  find(id) { return this.id === id ? this : this.children.reduce((found, child) => found || child.find(id), null); }
  walk() { return [this, ...this.children.flatMap((child) => child.walk())]; }
}

function loadSection(state, embedCheck = async () => ({ ok: true, dims: 1024 }), syncFolder = async () => ({ ok: true, folder: null })) {
  const root = new FakeElement("div");
  root.id = "optional-features";
  const calls = [];
  const context = {
    $: (selector) => root.find(selector.slice(1)),
    createElement: (tag, className, text) => {
      const element = new FakeElement(tag);
      if (className) element.className = className;
      if (text !== undefined) element.textContent = String(text);
      return element;
    },
    api: { embedCheck: async (input) => { calls.push(input); return embedCheck(input); }, syncFolder },
    loginAction: async (input, button, request) => { const response = await request(input); return response?.ok ? response : null; },
  };
  vm.createContext(context);
  vm.runInContext(`let state = ${JSON.stringify(state)};\n${readSource("src/settings-optional.js")}`, context);
  const run = (code) => vm.runInContext(code, context);
  run("renderOptionalFeatures()");
  return { root, calls, run, setState: (next) => run(`state = ${JSON.stringify(next)}`) };
}

const OFF = DEFAULTS;

test("구역(꺼짐): 스위치 줄 하나만 있고 주소·모델 칸·연결 확인은 화면에 없다", () => {
  const ui = loadSection(OFF);
  const ids = ui.root.walk().map((element) => element.id).filter(Boolean);
  assert.deepEqual(ids, ["optional-features", "optional-memoryEmbed", "optional-memoryConsolidate", "optional-gitPanel", "optional-memoryWorkEvidence", "optional-commandRunner", "optional-browserPanel", "optional-memorySync", "optional-memorySyncGit"]);
  assert.equal(ui.root.find("optional-memoryEmbed").checked, false);
  const rows = ui.root.walk().filter((element) => element.className === "switch-row");
  assert.deepEqual(rows.map((row) => row.children[0].children[0].textContent), ["뜻으로 기억 찾기", "AI로 기억 정리", "변경 파일 패널", "기억의 작업 증거", "명령 실행기", "내장 브라우저", "기억 동기화 폴더", "기억 동기화의 원격 git"]);
  assert.deepEqual(rows[0].children[0].children.map((child) => child.textContent), ["뜻으로 기억 찾기", "낱말이 달라도 뜻이 가까운 기억을 함께 고릅니다."]);
  assert.deepEqual(JSON.parse(JSON.stringify(ui.run("optionalSettings()"))), OFF, "칸이 없으면 서버가 보낸 값 그대로다(바뀐 것으로 치지 않는다)");
});

test("구역(켬): 스위치를 켜면 주소·모델·연결 확인이 생기고 끄면 사라진다. 값은 칸에서 읽는다", async () => {
  const ui = loadSection(OFF);
  const toggle = ui.root.find("optional-memoryEmbed");
  toggle.checked = true;
  await toggle.fire("change");
  const url = ui.root.find("optional-memoryEmbedUrl");
  const model = ui.root.find("optional-memoryEmbedModel");
  assert.equal(url.value, DEFAULT_URL);
  assert.equal(model.value, "");
  assert.match(model.placeholder, /bge-m3/, "안내 예를 보인다");
  assert.ok(ui.root.find("optional-memoryEmbed-check") && ui.root.find("optional-memoryEmbed-status"));
  model.value = "bge-m3";
  assert.deepEqual(JSON.parse(JSON.stringify(ui.run("optionalSettings()"))), { ...DEFAULTS, memoryEmbed: true, memoryEmbedModel: "bge-m3" });
  toggle.checked = false;
  await toggle.fire("change");
  assert.equal(ui.root.find("optional-memoryEmbedUrl"), null);
  assert.equal(ui.root.find("optional-memoryEmbed-check"), null);
  assert.equal(ui.run("optionalSettings()").memoryEmbed, false);
});

test("구역(켬): 서버가 켠 값으로 그려지고, 연결 확인은 화면의 주소·모델을 보내 차원 수를 보이며 실패하면 안내한다", async () => {
  const ui = loadSection({ memoryEmbed: true, memoryEmbedUrl: "http://localhost:8080/v1/embeddings", memoryEmbedModel: "bge-m3" });
  assert.equal(ui.root.find("optional-memoryEmbed").checked, true);
  assert.equal(ui.root.find("optional-memoryEmbedModel").value, "bge-m3");
  assert.equal(ui.root.find("optional-memoryEmbed-status").textContent, "확인 전");
  ui.root.find("optional-memoryEmbedUrl").value = "http://127.0.0.1:9/e";
  await ui.root.find("optional-memoryEmbed-check").fire("click");
  assert.deepEqual(JSON.parse(JSON.stringify(ui.calls)), [{ url: "http://127.0.0.1:9/e", model: "bge-m3" }]);
  assert.equal(ui.root.find("optional-memoryEmbed-status").textContent, "연결됨 · 1024차원");

  const failing = loadSection({ ...OFF, memoryEmbed: true, memoryEmbedModel: "m" }, async () => ({ ok: false, error: "서버에 연결하지 못했습니다." }));
  await failing.root.find("optional-memoryEmbed-check").fire("click");
  assert.equal(failing.root.find("optional-memoryEmbed-status").textContent, "연결하지 못했습니다");
});

test("구역(AI 기억 정리): 켜면 정리 담당 목록과 안내가 생기고 AGY는 목록에 없으며, 끄면 사라진다", async () => {
  const ui = loadSection(OFF);
  assert.equal(ui.root.find("optional-memoryConsolidateAgent"), null, "꺼져 있으면 칸이 없다");
  const toggle = ui.root.find("optional-memoryConsolidate");
  toggle.checked = true;
  await toggle.fire("change");
  const agent = ui.root.find("optional-memoryConsolidateAgent");
  assert.equal(agent.tag, "select");
  assert.deepEqual(agent.children.map((option) => [option.value, option.textContent]), [["", "고르세요"], ["claude", "Claude"], ["codex", "Codex"]]);
  assert.equal(agent.value, "");
  assert.equal(ui.root.find("optional-memoryConsolidate-check"), null, "연결 확인 단추는 이 기능에 없다");
  const note = ui.root.walk().find((element) => element.className === "inline-note" && /그 CLI 한도/.test(element.textContent));
  assert.match(note.textContent, /^정리할 기억 내용이 고른 CLI로 보내지고, 실행마다 그 CLI 한도를 씁니다\./);
  agent.value = "codex";
  assert.deepEqual(JSON.parse(JSON.stringify(ui.run("optionalSettings()"))), { ...DEFAULTS, memoryConsolidate: true, memoryConsolidateAgent: "codex" });
  toggle.checked = false;
  await toggle.fire("change");
  assert.equal(ui.root.find("optional-memoryConsolidateAgent"), null);
  assert.equal(ui.run("optionalSettings()").memoryConsolidate, false);
  const saved = loadSection({ ...OFF, memoryConsolidate: true, memoryConsolidateAgent: "claude" });
  assert.equal(saved.root.find("optional-memoryConsolidateAgent").value, "claude", "저장된 담당으로 그려진다");
});

test("배선: main.js는 얇은 호출만 하고, 설정 창·preload는 구역과 채널을 이어 준다", () => {
  const main = readSource("src/main.js");
  assert.match(main, /const \{ optionalState, optionalPatch, optionalFeatureOptions, registerOptionalChannels \} = require\("\.\/optional-features"\)/);
  assert.match(main, /\.\.\.optionalFeatureOptions\(readSettings\),/);
  assert.doesNotMatch(main, /agora\/memory\/consolidate/, "main.js는 consolidate.js를 직접 불러오지 않는다");
  assert.match(main, /const optional = optionalPatch\(next, readSettings\(\)\);\n\s+if \(optional\.error\) return \{ ok: false, error: optional\.error \};\n\s+Object\.assign\(patch, optional\.patch\);/);
  assert.match(main, /\.\.\.optionalState\(settings\),/);
  assert.match(main, /function registerIpcHandlers\(\) \{\n\s+registerOptionalChannels\(ipcMain, \{ chooseFolder: \(title\) => chatFeature\.chooseWorkspace\(title, settingsWindow\) \}\);/);
  assert.doesNotMatch(main, /agora\/memory\/embed/, "main.js는 embed.js를 직접 불러오지 않는다");
  const settings = readSource("src/settings.js");
  assert.match(settings, /\n\s+renderOptionalFeatures\(\);\n/);
  assert.match(settings, /\n\s+\.\.\.optionalSettings\(\),\n/);
  // 구역 시험은 loginAction을 가짜로 바꾸므로, 진짜 loginAction이 셋째 인자(선택 기능이 넘긴 API)를 부르는지는 여기서 지킨다.
  // v1.15.0 작업 중 이 인자가 빠져 [연결 확인]·[폴더 고르기]가 계정 API를 불렀다.
  assert.match(settings, /async function loginAction\(input, sourceButton, request = api\.account\) \{/);
  assert.match(settings, /const response = await request\(input\);/);
  const preload = readSource("src/settings-preload.js");
  assert.match(preload, /EMBED_CHECK: "settings:embed-check"/);
  assert.match(preload, /embedCheck: \(value\) => ipcRenderer\.invoke\(CHANNELS\.EMBED_CHECK, value\)/);
  assert.match(preload, /SYNC_FOLDER: "settings:sync-folder"/);
  assert.match(preload, /syncFolder: \(\) => ipcRenderer\.invoke\(CHANNELS\.SYNC_FOLDER\)/);
  assert.match(readSource("src/chat/ipc/project-memory.js"), /require\("\.\.\/\.\.\/agora\/memory\/embed"\)/);
  assert.doesNotMatch(readSource("src/chat/ipc/project-memory.js").split("\n").slice(0, 15).join("\n"), /memory\/embed/, "파일 머리에서 불러오지 않고 켜졌을 때 지연 require한다");
});

// --- 6-2a 변경 파일 패널: 같은 구역의 둘째 기능(스위치 하나, 입력 칸 없음) ---

test("변경 파일 패널 설정: 기본은 꺼짐이고, 불리언만 받으며, 켜는 데 다른 칸이 필요 없다", () => {
  assert.equal(optionalState({}).gitPanel, false);
  assert.equal(optionalState({ gitPanel: "yes" }).gitPanel, false);
  assert.equal(optionalState({ gitPanel: true }).gitPanel, true);
  assert.deepEqual(optionalPatch({ gitPanel: true }, {}), { patch: { gitPanel: true } });
  assert.deepEqual(optionalPatch({ gitPanel: false }, { gitPanel: true }), { patch: { gitPanel: false } });
  assert.deepEqual(optionalPatch({ gitPanel: "yes" }, {}), { patch: {} });
});

test("구역(변경 파일 패널): 스위치를 켜면 안내 한 줄만 생기고 입력 칸·연결 확인은 없다", async () => {
  const ui = loadSection(OFF);
  const toggle = ui.root.find("optional-gitPanel");
  const row = ui.root.walk().filter((element) => element.className === "switch-row")[2];
  assert.deepEqual(row.children[0].children.map((child) => child.textContent), ["변경 파일 패널", "작업 폴더의 변경 파일과 diff를 읽습니다."]);
  assert.equal(ui.root.walk().filter((element) => element.className === "inline-note").length, 0);
  toggle.checked = true;
  await toggle.fire("change");
  assert.deepEqual(ui.root.walk().filter((element) => element.className === "inline-note").map((element) => element.textContent),
    ["작업 폴더가 git 저장소일 때만 보입니다. 파일을 바꾸는 git 명령은 쓰지 않습니다."]);
  assert.equal(ui.root.walk().some((element) => element.className.includes("optional-fields")), false, "빈 칸 묶음을 만들지 않는다");
  assert.equal(ui.run("optionalSettings()").gitPanel, true);
  toggle.checked = false;
  await toggle.fire("change");
  assert.equal(ui.root.walk().filter((element) => element.className === "inline-note").length, 0);
  assert.equal(ui.run("optionalSettings()").gitPanel, false);
});

// --- 6-2b 기억의 작업 증거: 같은 구역의 셋째 기능(스위치 하나, 입력 칸 없음) ---

test("기억의 작업 증거 설정: 기본은 꺼짐이고, 불리언만 받으며, 변경 파일 패널과 따로 켠다", () => {
  assert.equal(optionalState({}).memoryWorkEvidence, false);
  assert.equal(optionalState({ memoryWorkEvidence: "yes" }).memoryWorkEvidence, false);
  assert.deepEqual([optionalState({ memoryWorkEvidence: true }).memoryWorkEvidence, optionalState({ memoryWorkEvidence: true }).gitPanel], [true, false]);
  assert.deepEqual(optionalPatch({ memoryWorkEvidence: true }, {}), { patch: { memoryWorkEvidence: true } });
  assert.deepEqual(optionalPatch({ memoryWorkEvidence: false }, { memoryWorkEvidence: true, gitPanel: true }), { patch: { memoryWorkEvidence: false } });
  assert.deepEqual(optionalPatch({ memoryWorkEvidence: 1 }, {}), { patch: {} });
});

test("구역(기억의 작업 증거): 스위치를 켜면 안내만 생기고 입력 칸·연결 확인은 없다", async () => {
  const ui = loadSection(OFF);
  const toggle = ui.root.find("optional-memoryWorkEvidence");
  const row = ui.root.walk().filter((element) => element.className === "switch-row")[3];
  assert.deepEqual(row.children[0].children.map((child) => child.textContent), ["기억의 작업 증거", "기억의 관련 파일이 바뀌었는지 알립니다."]);
  toggle.checked = true;
  await toggle.fire("change");
  const notes = ui.root.walk().filter((element) => element.className === "inline-note").map((element) => element.textContent);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /git 저장소일 때만/);
  assert.match(notes[0], /\(관련 파일이 그 뒤 바뀜\)/);
  assert.match(notes[0], /커밋 여부와 상관없이 파일 내용으로 견줍니다/);
  assert.equal(ui.root.walk().some((element) => element.className.includes("optional-fields")), false);
  assert.equal(ui.run("optionalSettings()").memoryWorkEvidence, true);
  assert.equal(ui.run("optionalSettings()").gitPanel, false);
});

// --- 6-3a 명령 실행기: 같은 구역의 넷째 기능(스위치 하나, 입력 칸 없음) ---

test("명령 실행기 설정: 기본은 꺼짐이고, 불리언만 받으며, 다른 패널 기능과 따로 켠다", () => {
  assert.equal(optionalState({}).commandRunner, false);
  assert.equal(optionalState({ commandRunner: "yes" }).commandRunner, false);
  assert.deepEqual([optionalState({ commandRunner: true }).commandRunner, optionalState({ commandRunner: true }).gitPanel], [true, false]);
  assert.deepEqual(optionalPatch({ commandRunner: true }, {}), { patch: { commandRunner: true } });
  assert.deepEqual(optionalPatch({ commandRunner: false }, { commandRunner: true, gitPanel: true }), { patch: { commandRunner: false } });
  assert.deepEqual(optionalPatch({ commandRunner: 1 }, {}), { patch: {} });
});

test("구역(명령 실행기): 스위치를 켜면 권한·대화형 안내만 생기고 입력 칸·연결 확인은 없다", async () => {
  const ui = loadSection(OFF);
  const toggle = ui.root.find("optional-commandRunner");
  const row = ui.root.walk().filter((element) => element.className === "switch-row")[4];
  assert.deepEqual(row.children[0].children.map((child) => child.textContent), ["명령 실행기", "패널에서 입력한 명령을 실행합니다."]);
  toggle.checked = true;
  await toggle.fire("change");
  const notes = ui.root.walk().filter((element) => element.className === "inline-note").map((element) => element.textContent);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /에이전트 권한과 상관없이, 직접 입력한 명령을 이 방의 작업 폴더에서 실행합니다/);
  assert.match(notes[0], /입력을 받는 프로그램\(대화형\)은 쓸 수 없습니다/);
  assert.equal(ui.root.walk().some((element) => element.className.includes("optional-fields")), false);
  assert.equal(ui.run("optionalSettings()").commandRunner, true);
});

// --- 6-3b 내장 브라우저: 같은 구역의 다섯째 기능(스위치 하나, 입력 칸 없음) ---

test("내장 브라우저 설정: 기본은 꺼짐이고, 불리언만 받으며, 다른 패널 기능과 따로 켠다", () => {
  assert.equal(optionalState({}).browserPanel, false);
  assert.equal(optionalState({ browserPanel: "yes" }).browserPanel, false);
  assert.deepEqual([optionalState({ browserPanel: true }).browserPanel, optionalState({ browserPanel: true }).commandRunner, optionalState({ browserPanel: true }).gitPanel], [true, false, false]);
  assert.deepEqual(optionalPatch({ browserPanel: true }, {}), { patch: { browserPanel: true } });
  assert.deepEqual(optionalPatch({ browserPanel: false }, { browserPanel: true, commandRunner: true }), { patch: { browserPanel: false } });
  assert.deepEqual(optionalPatch({ browserPanel: 1 }, {}), { patch: {} });
});

test("구역(내장 브라우저): 스위치를 켜면 로그인·권한 안내만 생기고 입력 칸·연결 확인은 없다", async () => {
  const ui = loadSection(OFF);
  const toggle = ui.root.find("optional-browserPanel");
  const row = ui.root.walk().filter((element) => element.className === "switch-row")[5];
  assert.deepEqual(row.children[0].children.map((child) => child.textContent), ["내장 브라우저", "패널에서 웹 페이지를 엽니다."]);
  toggle.checked = true;
  await toggle.fire("change");
  const notes = ui.root.walk().filter((element) => element.className === "inline-note").map((element) => element.textContent);
  assert.equal(notes.length, 1);
  assert.match(notes[0], /로그인·쿠키는 앱을 끄면 지워지고/);
  assert.match(notes[0], /다운로드·알림·카메라 같은 권한과 새 창은 막습니다/);
  assert.equal(ui.root.walk().some((element) => element.className.includes("optional-fields")), false);
  assert.equal(ui.run("optionalSettings()").browserPanel, true);
  assert.equal(ui.run("optionalSettings()").commandRunner, false);
});

// --- 6-4a 기억 동기화 폴더: 같은 구역의 여섯째 기능(스위치 하나, 폴더 칸과 기기 id 칸) ---

const SYNC_FOLDER = path.join(os.tmpdir(), "agora-sync-folder");

test("기억 동기화 설정: 기본은 꺼짐이고, 켜려면 전체 경로 폴더가 있어야 하며, 기기 id는 처음 켤 때 앱이 정한다", () => {
  assert.deepEqual([optionalState({}).memorySync, optionalState({}).memorySyncFolder, optionalState({}).memorySyncDevice], [false, "", ""]);
  assert.equal(optionalState({ memorySync: "yes", memorySyncFolder: 5, memorySyncDevice: null }).memorySync, false);
  assert.match(optionalPatch({ memorySync: true }, {}).error, /동기화 폴더/);
  assert.match(optionalPatch({ memorySync: true, memorySyncFolder: "   " }, {}).error, /동기화 폴더/);
  for (const folder of ["상대/폴더", "agora", "..\\밖"]) {
    assert.match(optionalPatch({ memorySyncFolder: folder }, {}).error, /전체 경로/, `끈 채로 고르는 값도 전체 경로가 아니면 받지 않는다: ${folder}`);
    assert.match(optionalPatch({ memorySync: true, memorySyncFolder: folder }, {}).error, /전체 경로/, folder);
  }
  assert.deepEqual(optionalPatch({ memorySyncFolder: "" }, { memorySyncFolder: SYNC_FOLDER }), { patch: { memorySyncFolder: "" } }, "폴더를 비우는 저장은 끈 채로 된다");

  const first = optionalPatch({ memorySync: true, memorySyncFolder: ` ${SYNC_FOLDER} ` }, {}).patch;
  assert.deepEqual([first.memorySync, first.memorySyncFolder], [true, SYNC_FOLDER]);
  assert.match(first.memorySyncDevice, /^[0-9a-f]{8}$/);
  assert.notEqual(optionalPatch({ memorySync: true, memorySyncFolder: SYNC_FOLDER }, {}).patch.memorySyncDevice, first.memorySyncDevice, "켤 때마다 무작위다(같은 기기는 아래처럼 이미 있는 값을 쓴다)");
  // 이미 정한 기기 id는 껐다 켜도 그대로고, 화면이 보낸 기기 id는 받지 않는다.
  const has = { memorySyncFolder: SYNC_FOLDER, memorySyncDevice: "0a1b2c3d" };
  assert.deepEqual(optionalPatch({ memorySync: true }, has), { patch: { memorySync: true } });
  assert.deepEqual(optionalPatch({ memorySync: true, memorySyncDevice: "ffffffff" }, has), { patch: { memorySync: true } });
  assert.deepEqual(optionalPatch({ memorySyncDevice: "../evil" }, {}), { patch: {} });
  for (const device of ["../evil", "0A1B2C3D", "abc", "0a1b2c3d4", "0a1b2c3/"]) {
    const fixed = optionalPatch({ memorySync: true }, { ...has, memorySyncDevice: device }).patch;
    assert.match(fixed.memorySyncDevice, /^[0-9a-f]{8}$/, `손으로 고친 기기 id는 파일 이름이 되기 전에 새로 정한다: ${device}`);
  }
  // 끄는 저장은 손으로 고친 값이 어떻든 막지 않는다.
  assert.deepEqual(optionalPatch({ memorySync: false }, { memorySync: true, memorySyncFolder: "상대", memorySyncDevice: "x" }), { patch: { memorySync: false } });
});

test("읽기(기억 동기화): 켜짐·전체 경로 폴더·모양이 맞는 기기 id가 모두 있을 때만 설정을 돌려주고 코어는 불러오지 않는다", () => {
  assert.deepEqual(memorySyncConfig({ memorySync: true, memorySyncFolder: SYNC_FOLDER, memorySyncDevice: "0a1b2c3d" }), { folder: SYNC_FOLDER, device: "0a1b2c3d", git: false });
  assert.equal(memorySyncConfig({ memorySync: false, memorySyncFolder: SYNC_FOLDER, memorySyncDevice: "0a1b2c3d" }), null);
  assert.equal(memorySyncConfig({ memorySync: true, memorySyncFolder: "", memorySyncDevice: "0a1b2c3d" }), null);
  assert.equal(memorySyncConfig({ memorySync: true, memorySyncFolder: "상대/폴더", memorySyncDevice: "0a1b2c3d" }), null);
  for (const device of ["", "../evil", "0A1B2C3D", "0a1b2c3d4", 5, null]) {
    assert.equal(memorySyncConfig({ memorySync: true, memorySyncFolder: SYNC_FOLDER, memorySyncDevice: device }), null, String(device));
  }
  assert.deepEqual(loadedSync(), []);
});

test("폴더 고르기 채널: 고른 경로만 돌려주고, 취소하면 null이며, 대화 상자가 실패하면 안내한다", async () => {
  const handlers = new Map();
  const titles = [];
  let answer = SYNC_FOLDER;
  registerOptionalChannels({ handle: (channel, handler) => handlers.set(channel, handler) }, { chooseFolder: async (title) => { titles.push(title); if (answer instanceof Error) throw answer; return answer; } });
  const pick = () => handlers.get("settings:sync-folder")({});
  assert.deepEqual(await pick(), { ok: true, folder: SYNC_FOLDER });
  answer = null;
  assert.deepEqual(await pick(), { ok: true, folder: null });
  answer = new Error("선택한 폴더를 확인할 수 없습니다.");
  assert.deepEqual(await pick(), { ok: false, error: "선택한 폴더를 확인할 수 없습니다." });
  assert.deepEqual(titles, ["기억 동기화 폴더 선택", "기억 동기화 폴더 선택", "기억 동기화 폴더 선택"]);
});

test("구역(기억 동기화): 켜면 폴더 칸·[폴더 고르기]·읽기 전용 기기 id·안내가 생기고, 끄면 사라지며, 고른 경로가 칸에 들어간다", async () => {
  const ui = loadSection(OFF, undefined, async () => ({ ok: true, folder: SYNC_FOLDER }));
  assert.equal(ui.root.find("optional-memorySyncFolder"), null, "꺼져 있으면 칸이 없다");
  const row = ui.root.walk().filter((element) => element.className === "switch-row")[6];
  assert.deepEqual(row.children[0].children.map((child) => child.textContent), ["기억 동기화 폴더", "기억을 고른 폴더로 주고받습니다."]);
  const toggle = ui.root.find("optional-memorySync");
  toggle.checked = true;
  await toggle.fire("change");
  const folder = ui.root.find("optional-memorySyncFolder");
  const device = ui.root.find("optional-memorySyncDevice");
  assert.equal(folder.value, "");
  assert.equal(device.readOnly, true, "기기 id는 보여 주기만 한다");
  assert.equal(folder.readOnly, undefined, "폴더는 손으로 적어도 된다");
  assert.equal(device.placeholder, "저장하면 정해집니다");
  assert.equal(ui.root.find("optional-memorySync-check"), null, "연결 확인 단추는 이 기능에 없다");
  const note = ui.root.walk().find((element) => element.className === "inline-note");
  assert.match(note.textContent, /^기억 본문이 고른 폴더에 저장됩니다\. 그 폴더를 다른 PC와 함께 쓰는 방법\(클라우드 폴더, git 저장소\)은 직접 정하세요\. 이름이 같은 프로젝트끼리 기억을 합칩니다\./);
  await ui.root.find("optional-memorySyncFolder-pick").fire("click");
  assert.equal(folder.value, SYNC_FOLDER);
  assert.deepEqual(JSON.parse(JSON.stringify(ui.run("optionalSettings()"))), { ...DEFAULTS, memorySync: true, memorySyncFolder: SYNC_FOLDER });
  toggle.checked = false;
  await toggle.fire("change");
  assert.equal(ui.root.find("optional-memorySyncFolder"), null);
  assert.equal(ui.run("optionalSettings()").memorySync, false);

  // 취소하면 칸을 바꾸지 않는다. 저장된 값으로 그려진다.
  const saved = loadSection({ ...OFF, memorySync: true, memorySyncFolder: "D:\\클라우드\\기억", memorySyncDevice: "0a1b2c3d" }, undefined, async () => ({ ok: true, folder: null }));
  await saved.root.find("optional-memorySyncFolder-pick").fire("click");
  assert.equal(saved.root.find("optional-memorySyncFolder").value, "D:\\클라우드\\기억");
  assert.equal(saved.root.find("optional-memorySyncDevice").value, "0a1b2c3d");
});

test("6-4b 저장 검사: 원격 git은 기억 동기화 폴더가 켜져 있어야 켤 수 있고, 폴더를 끄면 함께 꺼지며, 끄는 저장은 막지 않는다", () => {
  const folder = { memorySyncFolder: SYNC_FOLDER, memorySyncDevice: "0a1b2c3d" };
  assert.match(optionalPatch({ memorySyncGit: true }, {}).error, /동기화 폴더를 켠 뒤에/);
  assert.match(optionalPatch({ memorySyncGit: true }, { ...folder, memorySync: false }).error, /동기화 폴더를 켠 뒤에/);
  assert.deepEqual(optionalPatch({ memorySyncGit: true }, { ...folder, memorySync: true }), { patch: { memorySyncGit: true } });
  const both = optionalPatch({ memorySync: true, memorySyncGit: true, memorySyncFolder: SYNC_FOLDER }, {}).patch;
  assert.deepEqual([both.memorySync, both.memorySyncGit], [true, true], "폴더와 함께 한 번에 켜도 된다");
  assert.match(optionalPatch({ memorySync: true, memorySyncGit: true }, {}).error, /동기화 폴더/, "폴더가 비면 폴더 안내가 먼저다");
  // 화면은 저장할 때마다 모든 값을 보낸다: 폴더를 끄는 저장은 git 스위치가 켜진 채 와도 git까지 꺼서 막히지 않는다.
  assert.deepEqual(optionalPatch({ memorySync: false, memorySyncGit: true }, { ...folder, memorySync: true, memorySyncGit: true }), { patch: { memorySync: false, memorySyncGit: false } });
  assert.deepEqual(optionalPatch({ memorySyncGit: false }, {}), { patch: { memorySyncGit: false } });
  // 화면은 모든 칸을 보낸다: 폴더를 끈 채 git만 켜려는 저장은 되돌리지 않고 안내한다(스위치가 말없이 꺼지지 않는다).
  assert.match(optionalPatch({ ...DEFAULTS, memorySyncGit: true }, {}).error, /동기화 폴더를 켠 뒤에/);
  assert.match(optionalPatch({ ...DEFAULTS, memorySyncGit: true }, { ...folder, memorySync: false }).error, /동기화 폴더를 켠 뒤에/);
  assert.deepEqual(optionalPatch({ ...DEFAULTS, memorySync: true, memorySyncFolder: SYNC_FOLDER, memorySyncGit: true }, {}).patch.memorySyncGit, true);
  // 손으로 고친 settings.json(폴더는 꺼져 있고 git만 켜짐)이 다른 저장을 막지는 않고, 읽을 때는 폴더가 꺼져 있어 쓰이지 않는다.
  const handEdited = { ...folder, memorySync: false, memorySyncGit: true };
  assert.deepEqual(optionalPatch({ memorySyncGit: true, fontSize: 14 }, handEdited), { patch: { memorySyncGit: true } });
  assert.equal(memorySyncConfig(handEdited), null);
  assert.equal(optionalState({ memorySyncGit: "yes" }).memorySyncGit, false);
  assert.equal(memorySyncConfig({ ...folder, memorySync: true, memorySyncGit: true }).git, true);
  assert.deepEqual(loadedSync(), []);
});

test("구역(원격 git): 칸 없이 스위치 줄과 안내만 있고, 켜도 폴더·기기 id 칸은 생기지 않는다", async () => {
  const ui = loadSection({ ...OFF, memorySync: true, memorySyncFolder: SYNC_FOLDER, memorySyncDevice: "0a1b2c3d" });
  const row = ui.root.walk().filter((element) => element.className === "switch-row")[7];
  assert.deepEqual(row.children[0].children.map((child) => child.textContent), ["기억 동기화의 원격 git", "동기화 폴더의 git 저장소로 올리고 받습니다."]);
  const toggle = ui.root.find("optional-memorySyncGit");
  assert.equal(toggle.checked, false);
  toggle.checked = true;
  await toggle.fire("change");
  const notes = ui.root.walk().filter((element) => element.className === "inline-note").map((element) => element.textContent);
  assert.match(notes.at(-1), /^동기화 폴더가 git 저장소이고 원격\(origin\)을 직접 만들어 두었을 때만 씁니다\. 로그인·인증은 git의 자격 증명 관리자가 맡고, Agora는 토큰을 읽지 않습니다\./);
  assert.equal(ui.root.walk().filter((element) => /^optional-memorySyncGit-/.test(element.id || "")).length, 0, "이 기능에는 입력 칸·단추가 없다");
  assert.equal(ui.run("optionalSettings()").memorySyncGit, true);
});
