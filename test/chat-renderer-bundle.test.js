"use strict";

// 채팅 화면 묶음(chat.html이 차례로 싣는 chat.js, src/renderer/chat/, src/shared/)의 규칙.
// 묶음 파일은 최상위 이름을 함께 쓰는 일반 스크립트라, 파일을 하나씩 보는 ESLint는 파일 사이의 문제를 보지 못한다
// (eslint.config.js의 3-0 설명). 그 빈자리를 이 시험이 막는다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { chatRendererScripts, parseScript } = require("./source-helpers.cjs");

const scripts = chatRendererScripts().map((script) => ({ ...script, ast: parseScript(script.text, { loc: true, tokens: true }) }));

// 최상위에서 선언한 이름(함수·클래스·변수, 구조 분해 포함).
function topLevelNames(ast) {
  const names = [];
  const collect = (node) => {
    if (!node) return;
    if (node.type === "Identifier") names.push(node.name);
    else if (node.type === "ObjectPattern") node.properties.forEach((p) => collect(p.type === "RestElement" ? p.argument : p.value));
    else if (node.type === "ArrayPattern") node.elements.forEach(collect);
    else if (node.type === "AssignmentPattern") collect(node.left);
    else if (node.type === "RestElement") collect(node.argument);
  };
  for (const st of ast.body) {
    if ((st.type === "FunctionDeclaration" || st.type === "ClassDeclaration") && st.id) collect(st.id);
    if (st.type === "VariableDeclaration") st.declarations.forEach((d) => collect(d.id));
  }
  return names;
}

test("src/renderer/chat/ 파일은 함수 선언만 둔다", () => {
  // 싣는 순간 실행되는 문장이 있으면 chat.js가 상태를 만들기 전에 돌아, 나누기 전과 실행 순서가 달라진다.
  const files = scripts.filter((script) => script.file.startsWith("src/renderer/chat/"));
  assert.ok(files.length > 0, "화면 파일을 찾지 못했습니다");
  const others = files.flatMap(({ file, ast }) =>
    ast.body.filter((st) => st.type !== "FunctionDeclaration").map((st) => `${file}:${st.loc.start.line} ${st.type}`));
  assert.deepEqual(others, []);
});

test("묶음의 최상위 이름은 한 곳에서만 선언한다", () => {
  // 같은 이름의 함수 둘은 나중에 실린 쪽이 조용히 이기고, 함수와 const가 겹치면 chat.js 전체가 뜨지 않는다.
  const seen = new Map();
  const duplicates = [];
  for (const { file, ast } of scripts) {
    for (const name of topLevelNames(ast)) {
      if (seen.has(name)) duplicates.push(`${name} (${seen.get(name)}, ${file})`);
      else seen.set(name, file);
    }
  }
  assert.equal(seen.get("applyFullState"), "src/chat.js", "chat.js의 선언을 읽지 못했습니다");
  assert.deepEqual(duplicates, []);
});

test("묶음의 최상위 선언은 묶음 어딘가에서 쓴다", () => {
  // 묶음 파일은 다른 파일이 쓰는 선언을 "안 쓰는 변수"로 잡지 않게 no-unused-vars를 vars: "local"로 본다.
  // 그래서 아무도 쓰지 않는 최상위 함수·상수는 ESLint가 알리지 않는다. 이름이 묶음 전체에서 한 번(선언)만 나오면 안 쓰는 것이다.
  const counts = new Map();
  for (const { ast } of scripts) {
    for (const token of ast.tokens) if (token.type === "Identifier") counts.set(token.value, (counts.get(token.value) || 0) + 1);
  }
  const unused = scripts.flatMap(({ file, ast }) => topLevelNames(ast).filter((name) => (counts.get(name) || 0) < 2).map((name) => `${file}: ${name}`));
  assert.deepEqual(unused, []);
});
