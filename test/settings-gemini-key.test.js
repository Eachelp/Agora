"use strict";
// 설정 > 계정의 "Gemini API 키" 줄(settings-gemini-key.js)과 main.js 배선. 화면 함수는 vm의 가짜 DOM에서 돌리고,
// main.js는 Electron 없이 띄울 수 없어 글자로 배선을 확인한다(키 저장·지우기의 동작은 gemini-api.test.js가 본다).
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readSource } = require("./source-helpers.cjs");

function element() {
  return {
    value: "", textContent: "", title: "", disabled: false, dataset: {},
    addEventListener(type, handler) { this[`on${type}`] = handler; },
    focus() {},
    click() { return this.onclick?.(); },
  };
}

function load({ source = "none", respond }) {
  const elements = new Map();
  const $ = (selector) => {
    if (!elements.has(selector)) elements.set(selector, element());
    return elements.get(selector);
  };
  const toasts = [];
  const requests = [];
  const context = {
    appDialog: { confirm: async () => true },
    $,
    api: { geminiKey: async (input) => { requests.push(input); return respond(input); } },
    showError: (message) => toasts.push(message),
    responseError: (response, fallback) => response?.error || fallback,
    setButtonBusy(button, busy) { if (busy) button.dataset.label = "x"; else delete button.dataset.label; },
  };
  vm.createContext(context);
  vm.runInContext(`let state = ${JSON.stringify({ geminiKey: { source } })};\n${readSource("src/settings-gemini-key.js")}`, context);
  vm.runInContext("registerGeminiKeyControls(); renderGeminiKey();", context);
  return { $, toasts, requests, state: () => vm.runInContext("state", context) };
}

test("키 줄은 출처만 보이고, 지우기는 Agora에 저장한 키일 때만 켠다", () => {
  for (const [source, text, clearDisabled] of [["agora", "Agora에 저장됨", false], ["atelier", "아틀리에 키 사용 중", true], ["none", "키 없음", true]]) {
    const ui = load({ source, respond: async () => ({ ok: true }) });
    assert.equal(ui.$("#gemini-key-status").textContent, text);
    assert.equal(ui.$("#gemini-key-clear").disabled, clearDisabled, source);
  }
});

test("저장은 입력한 키를 한 번 보내고, 성공하면 입력칸을 비우고 출처만 다시 그린다", async () => {
  const ui = load({ respond: async () => ({ ok: true, data: { geminiKey: { source: "agora" } } }) });
  ui.$("#gemini-key-input").value = "  AIzaTyped  ";
  await ui.$("#gemini-key-save").click();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.requests)), [{ action: "save", key: "AIzaTyped" }]);
  assert.equal(ui.$("#gemini-key-input").value, "", "저장 뒤 입력칸에 키를 남기지 않는다");
  assert.equal(ui.$("#gemini-key-status").textContent, "Agora에 저장됨");
  assert.ok(!JSON.stringify(ui.state()).includes("AIzaTyped"));
});

test("확인에 실패하면 까닭을 보이고 입력칸은 그대로 둔다", async () => {
  const ui = load({ respond: async () => ({ ok: false, error: "키를 확인하지 못해 저장하지 않았습니다: Gemini HTTP 400" }) });
  ui.$("#gemini-key-input").value = "AIzaWrong";
  await ui.$("#gemini-key-save").click();
  assert.match(ui.toasts.at(-1), /저장하지 않았습니다/);
  assert.equal(ui.$("#gemini-key-input").value, "AIzaWrong");
  assert.equal(ui.$("#gemini-key-status").textContent, "키 없음");
  const empty = load({ respond: async () => assert.fail("빈 키는 보내지 않는다") });
  await empty.$("#gemini-key-save").click();
  assert.match(empty.toasts.at(-1), /입력하세요/);
});

test("지우기는 clear만 보낸다", async () => {
  const ui = load({ source: "agora", respond: async () => ({ ok: true, data: { geminiKey: { source: "atelier" } } }) });
  await ui.$("#gemini-key-clear").click();
  assert.deepEqual(JSON.parse(JSON.stringify(ui.requests)), [{ action: "clear" }]);
  assert.equal(ui.$("#gemini-key-status").textContent, "아틀리에 키 사용 중");
});

test("main.js는 키 저장·지우기·상태와 전체 지우기를 Gemini 공급자에 맡기고, 키 값을 돌려주지 않는다", () => {
  const main = readSource("src/main.js");
  const html = readSource("src/settings.html");
  const preload = readSource("src/settings-preload.js");
  assert.match(main, /ipcMain\.handle\("settings:gemini-key"/);
  assert.match(main, /if \(input\?\.action === "save"\) await geminiApi\.saveKey\(input\.key\);/);
  assert.match(main, /else if \(input\?\.action === "clear"\) await geminiApi\.clearKey\(\);/);
  assert.match(main, /geminiKey: await geminiApi\.keyStatus\(\{ refresh: refreshGeminiKey \}\),/);
  assert.match(main, /data: await getSettingsData\(\{ refreshGeminiKey: true \}\),/, "설정 창을 열 때는 출처를 다시 읽는다");
  const wipe = main.slice(main.indexOf('ipcMain.handle("settings:wipe-all"'), main.indexOf('ipcMain.handle("settings:anchormind"'));
  assert.match(wipe, /await geminiApi\.clearKey\(\);/);
  assert.match(wipe, /await chatFeature\.refreshApiProvider\(\);/);
  assert.match(main, /credentials: \{ read: readCredential, write: writeCredential, delete: deleteCredential \}/);
  // 값 그대로 넘긴다. 없으면 켜짐(기본 API 모드)으로 읽는 것은 gemini-api.js다.
  assert.match(main, /getMode: \(\) => readSettings\(\)\.geminiApiMode,/);
  assert.match(preload, /GEMINI_KEY: "settings:gemini-key"/);
  assert.match(html, /<input id="gemini-key-input" type="password"/);
  assert.match(html, /<script src="\.\/settings-gemini-key\.js"><\/script>\s*<script src="\.\/settings\.js"><\/script>/);
  assert.match(html, /무료 키로 보낸 내용은 Google이 제품 개선에 쓰고 사람 검토자가 볼 수 있습니다/);
  assert.match(html, /아틀리에가 저장한 Gemini 키는 다른 앱의 것이라 그대로 남고/);
});
