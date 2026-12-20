"use strict";

// 6-1a "선택 기능" 구역: 설정 키 처리(src/optional-features.js), 설정 창 구역(settings-optional.js, vm의 가짜 DOM), main·preload·html 배선.
// 꺼진 기능의 코드는 불러오지 않는다: 이 파일을 불러오고 설정을 처리해도 embed.js는 모듈 캐시에 없고, 화면에도 그 칸이 없다.
// 이 파일의 첫 시험이 그것을 본다(node --test는 파일마다 따로 돌고, 연결 확인 시험이 embed.js를 불러오기 전이다).
const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const vm = require("node:vm");
const { optionalState, optionalPatch, memoryEmbedConfig, registerOptionalChannels } = require("../src/optional-features");
const { readSource } = require("./source-helpers.cjs");

const DEFAULT_URL = "http://127.0.0.1:11434/v1/embeddings";
const loadedEmbed = () => Object.keys(require.cache).filter((file) => /agora[\\/]memory[\\/]embed\.js$/.test(file));

test("꺼짐: 설정을 처리해도 embed.js를 불러오지 않고, 정적 html에는 그 칸이 없다", () => {
  assert.equal(optionalPatch({ memoryEmbed: false }, {}).patch.memoryEmbed, false);
  assert.equal(memoryEmbedConfig({}), null);
  assert.equal(memoryEmbedConfig({ memoryEmbed: false, memoryEmbedModel: "m" }), null);
  assert.deepEqual(loadedEmbed(), []);
  const html = readSource("src/settings.html");
  assert.match(html, /<h2 id="optional-title">선택 기능<\/h2>/);
  assert.doesNotMatch(html, /memoryEmbed|optional-memory/);
  assert.ok(html.indexOf('src="./settings-optional.js"') > 0 && html.indexOf('src="./settings-optional.js"') < html.indexOf('src="./settings.js"'), "settings.js보다 먼저 싣는다");
});

test("기본값: 끔, 로컬 Ollama 주소, 빈 모델. 모양이 다른 칸은 기본값이다", () => {
  assert.deepEqual(optionalState({}), { memoryEmbed: false, memoryEmbedUrl: DEFAULT_URL, memoryEmbedModel: "" });
  assert.deepEqual(optionalState({ memoryEmbed: "yes", memoryEmbedUrl: 5, memoryEmbedModel: null }), optionalState(undefined));
  assert.deepEqual(optionalState({ memoryEmbed: true, memoryEmbedUrl: "http://localhost:1/e", memoryEmbedModel: "bge-m3" }),
    { memoryEmbed: true, memoryEmbedUrl: "http://localhost:1/e", memoryEmbedModel: "bge-m3" });
});

test("저장 검사: 주소는 localhost·127.0.0.1·[::1]만 받고, 켜려면 모델이 있어야 하며, 끄는 저장은 막지 않는다", () => {
  for (const url of ["http://127.0.0.1:11434/v1/embeddings", "http://localhost:8080/v1/embeddings", "http://[::1]:11434/x", "https://127.0.0.1/x"]) {
    assert.deepEqual(optionalPatch({ memoryEmbedUrl: ` ${url} ` }, {}), { patch: { memoryEmbedUrl: url } }, url);
  }
  for (const url of ["https://api.example.com/v1/embeddings", "http://192.168.0.5:11434/x", "http://127.0.0.1.evil.com/x", "http://user:pw@127.0.0.1/x", "ftp://127.0.0.1/x", "127.0.0.1:11434", "", "http://0.0.0.0:11434/x"]) {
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
  assert.deepEqual([...handlers.keys()], ["settings:embed-check"]);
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

function loadSection(state, embedCheck = async () => ({ ok: true, dims: 1024 })) {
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
    api: { embedCheck: async (input) => { calls.push(input); return embedCheck(input); } },
    loginAction: async (input, button, request) => { const response = await request(input); return response?.ok ? response : null; },
  };
  vm.createContext(context);
  vm.runInContext(`let state = ${JSON.stringify(state)};\n${readSource("src/settings-optional.js")}`, context);
  const run = (code) => vm.runInContext(code, context);
  run("renderOptionalFeatures()");
  return { root, calls, run, setState: (next) => run(`state = ${JSON.stringify(next)}`) };
}

const OFF = { memoryEmbed: false, memoryEmbedUrl: DEFAULT_URL, memoryEmbedModel: "" };

test("구역(꺼짐): 스위치 줄 하나만 있고 주소·모델 칸·연결 확인은 화면에 없다", () => {
  const ui = loadSection(OFF);
  const ids = ui.root.walk().map((element) => element.id).filter(Boolean);
  assert.deepEqual(ids, ["optional-features", "optional-memoryEmbed"]);
  assert.equal(ui.root.find("optional-memoryEmbed").checked, false);
  const row = ui.root.walk().find((element) => element.className === "switch-row");
  assert.deepEqual(row.children[0].children.map((child) => child.textContent), ["뜻으로 기억 찾기", "낱말이 달라도 뜻이 가까운 기억을 함께 고릅니다."]);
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
  assert.deepEqual(JSON.parse(JSON.stringify(ui.run("optionalSettings()"))), { memoryEmbed: true, memoryEmbedUrl: DEFAULT_URL, memoryEmbedModel: "bge-m3" });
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

test("배선: main.js는 얇은 호출만 하고, 설정 창·preload는 구역과 채널을 이어 준다", () => {
  const main = readSource("src/main.js");
  assert.match(main, /const \{ optionalState, optionalPatch, memoryEmbedConfig, registerOptionalChannels \} = require\("\.\/optional-features"\)/);
  assert.match(main, /memoryEmbedConfig: \(\) => memoryEmbedConfig\(readSettings\(\)\)/);
  assert.match(main, /const optional = optionalPatch\(next, readSettings\(\)\);\n\s+if \(optional\.error\) return \{ ok: false, error: optional\.error \};\n\s+Object\.assign\(patch, optional\.patch\);/);
  assert.match(main, /\.\.\.optionalState\(settings\),/);
  assert.match(main, /function registerIpcHandlers\(\) \{\n\s+registerOptionalChannels\(ipcMain\);/);
  assert.doesNotMatch(main, /agora\/memory\/embed/, "main.js는 embed.js를 직접 불러오지 않는다");
  const settings = readSource("src/settings.js");
  assert.match(settings, /\n\s+renderOptionalFeatures\(\);\n/);
  assert.match(settings, /\n\s+\.\.\.optionalSettings\(\),\n/);
  const preload = readSource("src/settings-preload.js");
  assert.match(preload, /EMBED_CHECK: "settings:embed-check"/);
  assert.match(preload, /embedCheck: \(value\) => ipcRenderer\.invoke\(CHANNELS\.EMBED_CHECK, value\)/);
  assert.match(readSource("src/chat/ipc/project-memory.js"), /require\("\.\.\/\.\.\/agora\/memory\/embed"\)/);
  assert.doesNotMatch(readSource("src/chat/ipc/project-memory.js").split("\n").slice(0, 15).join("\n"), /memory\/embed/, "파일 머리에서 불러오지 않고 켜졌을 때 지연 require한다");
});
