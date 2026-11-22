"use strict";

// 시험이 소스를 글자로 읽거나 채팅 화면 스크립트를 vm에서 돌릴 때 쓰는 도우미.
// chat.js와 chat-ipc.js는 여러 파일로 나눌 예정이라(docs/design/AGORA_PLAN_2026-11-22_STRUCTURE.md)
// 시험은 파일 하나 대신 묶음을 읽는다. 코드를 묶음 안의 다른 파일로 옮겨도 시험이 깨지지 않는다.
// 구간을 잘라 볼 때는 rendererSection·ipcSection을 쓴다. 이어 붙인 글자에서 indexOf로 자르면
// 시작과 끝 표지가 다른 파일로 갈렸을 때 엉뚱한 코드가 섞이거나 빈 구간이 된다.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

function readSource(file) {
  return fs.readFileSync(path.join(ROOT, file), "utf8");
}

// dir 아래(하위 폴더 포함)의 .js 파일을 저장소 기준 경로로, 이름순으로 돌려준다.
function jsFilesUnder(dir) {
  const abs = path.join(ROOT, dir);
  if (!fs.existsSync(abs)) return [];
  return fs
    .readdirSync(abs, { recursive: true })
    .map((name) => String(name).replace(/\\/g, "/"))
    .filter((name) => name.endsWith(".js"))
    .sort()
    .map((name) => dir + "/" + name);
}

// 채팅 화면 묶음: chat.html이 싣는 스크립트 중 chat.js, src/renderer/chat/ 아래 파일, 메인과 함께 쓰는
// src/shared/ 아래 파일을 싣는 순서대로 돌려준다.
// chat-markdown.js·usage-view.js처럼 설정 창과 함께 쓰는 보조 파일은 넣지 않는다(시험이 따로 읽는다).
// 묶음은 전역을 함께 쓰는 일반 스크립트라고 보고 읽는다. 그래서 주석 처리한 줄은 빼고, 모듈 스크립트나
// chat.html이 싣지 않는 src/renderer/chat/ 파일이 있으면 시험이 헛되이 통과하지 않게 던진다.
function chatRendererScripts() {
  const html = readSource("src/chat.html").replace(/<!--[\s\S]*?-->/g, "");
  const files = [];
  for (const match of html.matchAll(/<script\b([^>]*)>/g)) {
    const src = /\bsrc\s*=\s*(["'])(?:\.\/)?([^"']+)\1/.exec(match[1])?.[2];
    if (src !== "chat.js" && !src?.startsWith("renderer/chat/") && !src?.startsWith("shared/")) continue;
    if (/\btype\s*=\s*["']?module\b/.test(match[1])) throw new Error(src + ": 화면 묶음은 일반 스크립트만 읽습니다(type=\"module\" 안 됨).");
    files.push("src/" + src);
  }
  // 묶음이 비면 "들어 있지 않다"를 보는 시험이 아무것도 읽지 않고 통과하므로 막는다.
  if (!files.includes("src/chat.js")) throw new Error("chat.html에서 chat.js를 찾지 못했습니다.");
  const unlisted = jsFilesUnder("src/renderer/chat").filter((file) => !files.includes(file));
  if (unlisted.length) throw new Error("chat.html이 싣지 않는 화면 파일: " + unlisted.join(", "));
  return files.map((file) => ({ file, text: readSource(file) }));
}

function chatRendererSource() {
  return chatRendererScripts().map((script) => script.text).join("\n");
}

// IPC 묶음: chat-ipc.js와 src/chat/ipc/ 아래 파일(하위 폴더 포함, 이름순).
// chat-ipc.js에서 나눈 코드는 이 폴더 아래에 둔다. 밖에 두면 IPC 코드를 읽는 시험이 보지 못한다.
function chatIpcFiles() {
  return ["src/chat/chat-ipc.js", ...jsFilesUnder("src/chat/ipc")];
}

function chatIpcSource() {
  return chatIpcFiles().map(readSource).join("\n");
}

// 묶음에서 start가 처음 나오는 파일을 찾아, 같은 파일 안에서 그 뒤에 처음 나오는 end 앞까지 자른다
// (includeEnd면 end까지 넣는다). 표지를 못 찾거나 end가 그 파일에 없으면 던진다. 끝 표지는 꼭 준다: 파일 끝까지 자르면
// 나중에 그 파일 끝에 붙는 코드까지 시험이 싣는다. 선언 몇 개만 필요하면 rendererDeclarations로 이름을 고른다.
function sectionOf(scripts, start, end, { includeEnd = false } = {}) {
  if (typeof end !== "string") throw new Error("끝 표지가 없습니다: " + start);
  for (const { file, text } of scripts) {
    const from = text.indexOf(start);
    if (from < 0) continue;
    const to = text.indexOf(end, from + start.length);
    if (to < 0) throw new Error(file + ": \"" + start + "\" 뒤에서 끝 표지 \"" + end + "\"를 찾지 못했습니다.");
    return text.slice(from, includeEnd ? to + end.length : to);
  }
  throw new Error("시작 표지를 찾지 못했습니다: " + start);
}

function rendererSection(start, end, options) {
  return sectionOf(chatRendererScripts(), start, end, options);
}

function ipcSection(start, end, options) {
  return sectionOf(chatIpcFiles().map((file) => ({ file, text: readSource(file) })), start, end, options);
}

// 화면 스크립트를 ESLint와 같은 파서로 읽는다. espree는 ESLint 위치에서 찾는다(eslint.config.js와 같다).
function parseScript(text, options = {}) {
  const espree = require(require.resolve("espree", { paths: [path.dirname(require.resolve("eslint/package.json"))] }));
  return espree.parse(text, { ecmaVersion: "latest", sourceType: "script", ...options });
}

// 화면 묶음에서 이름으로 최상위 선언(함수·const·let)을 찾아 준 순서대로 이어 붙인다. 시험이 구역 표지 대신 이름으로
// 필요한 코드를 고르게 해, 선언을 다른 화면 파일로 옮겨도 같은 코드를 싣는다. 못 찾은 이름이 있으면 던진다.
function rendererDeclarations(...names) {
  const found = new Map();
  for (const { text } of chatRendererScripts()) {
    for (const st of parseScript(text, { range: true }).body) {
      const declared = st.type === "FunctionDeclaration"
        ? [st.id.name]
        : st.type === "VariableDeclaration" ? st.declarations.filter((d) => d.id.type === "Identifier").map((d) => d.id.name) : [];
      for (const name of declared) found.set(name, text.slice(st.range[0], st.range[1]));
    }
  }
  const missing = names.filter((name) => !found.has(name));
  if (missing.length) throw new Error("화면 묶음에서 최상위 선언을 찾지 못했습니다: " + missing.join(", "));
  return [...new Set(names.map((name) => found.get(name)))].join("\n");
}

module.exports = {
  ROOT,
  readSource,
  jsFilesUnder,
  chatRendererScripts,
  chatRendererSource,
  chatIpcFiles,
  chatIpcSource,
  rendererSection,
  ipcSection,
  rendererDeclarations,
  parseScript,
};

