"use strict";

// src/chat/ipc/ 모듈이 쓰는 ctx.이름이 모두 chat-ipc.js의 조립 구역에서 주어지는지 본다(docs/design/AGORA_PLAN_2026-11-22_STRUCTURE.md 4절).
// ctx.오타는 lint가 잡지 못하고 그 경로를 지날 때에만 TypeError가 나므로, 글자로 모아 대조한다.
// 팩토리(create…(ctx))가 만들어지는 동안 ctx를 읽지 않는다는 규칙도 확인한다. 조립 구역은 ctx를 채우는 도중이라
// 그때 읽으면 아직 더해지지 않은 이름을 undefined로 붙잡는다.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { ROOT, readSource, jsFilesUnder } = require("./source-helpers.cjs");

const MODULES = jsFilesUnder("src/chat/ipc");

// chat-ipc.js의 "const ctx = { … };" 구역에서 이름을 읽는다(get·set 접근자 포함).
function hostProvidedNames() {
  const host = readSource("src/chat/chat-ipc.js");
  const start = host.indexOf("\n  const ctx = {\n");
  assert.ok(start >= 0, "chat-ipc.js에서 조립 구역(const ctx = {)을 찾지 못했다");
  const end = host.indexOf("\n  };\n", start);
  assert.ok(end > start, "조립 구역의 끝을 찾지 못했다");
  const names = new Set();
  for (const line of host.slice(start, end).split("\n")) {
    const match = /^ {4}(?:get |set )?([A-Za-z_$][\w$]*)(?:\(|,)/.exec(line);
    if (match) names.add(match[1]);
  }
  return names;
}

// 모듈이 내보내는 팩토리: 이름이 create…이고 인자가 ctx 하나인 함수.
function factories() {
  const list = [];
  for (const file of MODULES) {
    for (const [name, value] of Object.entries(require(path.join(ROOT, file)))) {
      if (/^create[A-Z]/.test(name) && typeof value === "function" && value.length === 1) list.push({ file, name, create: value });
    }
  }
  return list;
}

test("팩토리는 만들어지는 동안 ctx를 읽지 않는다", () => {
  const list = factories();
  assert.ok(list.length >= 5, "팩토리를 거의 못 찾았다: " + list.map((f) => f.name).join(", "));
  for (const { file, name, create } of list) {
    const reads = [];
    create(new Proxy({}, { get: (target, key) => { reads.push(String(key)); return undefined; } }));
    assert.deepEqual(reads, [], file + "의 " + name + "가 만들어지는 동안 ctx를 읽었다");
  }
});

test("모듈이 쓰는 ctx.이름은 모두 조립 구역이나 팩토리가 준다", () => {
  const provided = hostProvidedNames();
  assert.ok(provided.size > 20, "조립 구역에서 이름을 거의 못 읽었다(형식이 바뀌었는지 확인): " + provided.size);
  for (const { create } of factories()) for (const key of Object.keys(create({}))) provided.add(key);
  const missing = new Set();
  for (const file of MODULES) {
    for (const match of readSource(file).matchAll(/\bctx\.([A-Za-z_$][\w$]*)/g)) {
      if (!provided.has(match[1])) missing.add(file + ": ctx." + match[1]);
    }
  }
  assert.deepEqual([...missing], []);
});
