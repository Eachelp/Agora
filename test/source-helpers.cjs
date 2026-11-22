"use strict";

// 시험이 소스를 글자로 읽거나 채팅 화면 스크립트를 vm에서 돌릴 때 쓰는 도우미.
// chat.js와 chat-ipc.js는 여러 파일로 나눌 예정이라(docs/design/AGORA_PLAN_2026-11-22_STRUCTURE.md)
// 시험은 파일 하나 대신 묶음을 읽는다. 코드를 묶음 안의 다른 파일로 옮겨도 시험이 깨지지 않는다.

const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

function readSource(file) {
  return fs.readFileSync(path.join(ROOT, file), "utf8");
}

// 채팅 화면 묶음: chat.html이 싣는 스크립트 중 chat.js와 src/renderer/chat/ 아래 파일을 싣는 순서대로 돌려준다.
// chat-markdown.js·usage-view.js처럼 설정 창과 함께 쓰는 보조 파일은 넣지 않는다(시험이 따로 읽는다).
function chatRendererScripts() {
  const html = readSource("src/chat.html");
  const files = [...html.matchAll(/<script\b[^>]*\bsrc="\.\/([^"]+)"/g)]
    .map((match) => match[1])
    .filter((src) => src === "chat.js" || src.startsWith("renderer/chat/"))
    .map((src) => "src/" + src);
  // 묶음이 비면 "들어 있지 않다"를 보는 시험이 아무것도 읽지 않고 통과하므로 막는다.
  if (!files.includes("src/chat.js")) throw new Error("chat.html에서 chat.js를 찾지 못했습니다.");
  return files.map((file) => ({ file, text: readSource(file) }));
}

function chatRendererSource() {
  return chatRendererScripts().map((script) => script.text).join("\n");
}

// IPC 묶음: chat-ipc.js와 src/chat/ipc/ 아래 파일(이름순).
function chatIpcFiles() {
  const dir = path.join(ROOT, "src", "chat", "ipc");
  const extra = fs.existsSync(dir)
    ? fs.readdirSync(dir).filter((name) => name.endsWith(".js")).sort().map((name) => "src/chat/ipc/" + name)
    : [];
  return ["src/chat/chat-ipc.js", ...extra];
}

function chatIpcSource() {
  return chatIpcFiles().map(readSource).join("\n");
}

module.exports = { ROOT, readSource, chatRendererScripts, chatRendererSource, chatIpcFiles, chatIpcSource };

