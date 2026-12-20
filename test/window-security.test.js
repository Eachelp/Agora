"use strict";

// 5-2(docs/design/AGORA_PLAN_2026-11-22_STRUCTURE.md): 채팅 창과 설정 창은 샌드박스에서 돌고 CSP로 인라인 스크립트·eval과
// 외부 주소를 막는다('self'는 file: 문서라 앱 폴더가 아니라 로컬 파일 전체와 맞는다).
// 샌드박스 preload는 electron 모듈과 Node 기본 모듈 몇 개만 require할 수 있어, 다른 모듈을 더하면 시험은 통과해도 창이 뜨지 않는다.
// CSP는 인라인 스크립트와 이벤트 속성을 조용히 막으므로 HTML에 그런 코드가 들어오지 않게 함께 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { readSource, parseScript } = require("./source-helpers.cjs");
const { createChatWindow } = require("../src/chat/chat-window");

const SAFE_PREFERENCES = { contextIsolation: true, nodeIntegration: false, sandbox: true };
// 샌드박스 preload의 require가 받는 모듈(Electron 문서의 Process Sandboxing).
const SANDBOX_PRELOAD_MODULES = ["electron", "events", "timers", "url"];

test("채팅 창은 샌드박스·격리된 preload로 뜬다", () => {
  let options = null;
  class FakeWindow {
    constructor(value) {
      options = value;
      this.webContents = { send() {}, setWindowOpenHandler() {} };
    }
    on() {}
    once() {}
    setMenuBarVisibility() {}
    loadFile() {}
  }
  createChatWindow({ BrowserWindow: FakeWindow });
  for (const [key, value] of Object.entries(SAFE_PREFERENCES)) assert.equal(options.webPreferences[key], value, key);
  assert.match(options.webPreferences.preload, /chat-preload\.js$/);
});

test("채팅 창은 문서 밖으로의 이동(링크·끌어다 놓은 파일)과 새 창을 막는다", () => {
  const events = {};
  let openHandler = null;
  class FakeWindow {
    constructor() {
      this.webContents = {
        send() {},
        setWindowOpenHandler: (fn) => { openHandler = fn; },
        on: (name, fn) => { events[name] = fn; },
      };
    }
    on() {}
    once() {}
    setMenuBarVisibility() {}
    loadFile() {}
  }
  createChatWindow({ BrowserWindow: FakeWindow });
  assert.equal(typeof events["will-navigate"], "function", "will-navigate 가드가 없습니다");
  for (const url of ["https://example.com/", "file:///C:/Users/me/dropped.pdf", "javascript:alert(1)"]) {
    let prevented = false;
    events["will-navigate"]({ preventDefault: () => { prevented = true; } }, url);
    assert.equal(prevented, true, url);
  }
  assert.deepEqual(openHandler({ url: "https://example.com/" }), { action: "deny" });
});

test("설정 창은 샌드박스·격리된 preload로 뜬다", () => {
  const block = /settingsWindow = new BrowserWindow\(\{[\s\S]*?\n {2}\}\);/.exec(readSource("src/main.js"))?.[0];
  assert.ok(block, "main.js에서 설정 창을 만드는 곳을 찾지 못했습니다");
  assert.match(block, /preload: path\.join\(__dirname, "settings-preload\.js"\)/);
  for (const [key, value] of Object.entries(SAFE_PREFERENCES)) assert.match(block, new RegExp(`\\b${key}: ${value}\\b`), key);
});

test("preload는 샌드박스에서 쓸 수 있는 모듈만 require한다", () => {
  for (const file of ["src/chat-preload.js", "src/settings-preload.js"]) {
    const ast = parseScript(readSource(file));
    const required = [];
    const visit = (node) => {
      if (!node || typeof node.type !== "string") return;
      if (node.type === "CallExpression" && node.callee.type === "Identifier" && node.callee.name === "require") {
        required.push(node.arguments[0]?.type === "Literal" ? node.arguments[0].value : "(동적 require)");
      }
      for (const value of Object.values(node)) {
        if (Array.isArray(value)) value.forEach(visit);
        else if (value && typeof value === "object") visit(value);
      }
    };
    visit(ast);
    assert.ok(required.includes("electron"), file + ": electron을 require하지 않습니다");
    assert.deepEqual(required.filter((name) => !SANDBOX_PRELOAD_MODULES.includes(name)), [], file);
  }
});

function cspOf(html) {
  const metas = [...html.matchAll(/<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]*)"/g)];
  assert.equal(metas.length, 1, "CSP meta는 하나여야 합니다");
  return Object.fromEntries(metas[0][1].split(";").map((part) => part.trim()).filter(Boolean).map((part) => {
    const [name, ...values] = part.split(/\s+/);
    return [name, values];
  }));
}

test("두 창의 CSP는 인라인 스크립트·eval과 외부 주소를 막는다", () => {
  for (const file of ["src/chat.html", "src/settings.html"]) {
    const html = readSource(file);
    const csp = cspOf(html);
    assert.deepEqual(csp["default-src"], ["'none'"], file);
    assert.deepEqual(csp["script-src"], ["'self'"], file);
    assert.deepEqual(csp["object-src"], ["'none'"], file);
    assert.deepEqual(csp["base-uri"], ["'none'"], file);
    // 첨부 미리보기(data: 이미지)와 KaTeX 글꼴이 막히지 않아야 한다.
    assert.ok(csp["img-src"]?.includes("data:"), file + ": img-src에 data:가 있어야 합니다");
    assert.ok(csp["font-src"]?.includes("'self'"), file + ": font-src에 'self'가 있어야 합니다");
    // CSP가 조용히 막는 코드가 HTML에 없어야 한다.
    const body = html.replace(/<!--[\s\S]*?-->/g, "");
    const scripts = [...body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.length > 0, file + ": 스크립트를 찾지 못했습니다");
    for (const [, attributes, inline] of scripts) {
      assert.match(attributes, /\bsrc="\.\/[^"]+\.js"/, file + ": 앱 폴더의 파일을 src로 싣는 스크립트만 둡니다");
      assert.equal(inline.trim(), "", file + ": 인라인 스크립트는 CSP가 막습니다");
    }
    assert.doesNotMatch(body, /<[^>]+\son[a-z]+\s*=/i, file + ": 이벤트 속성(onclick 등)은 CSP가 막습니다");
  }
});
