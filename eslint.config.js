"use strict";

// 0-3(docs/design/AGORA_PLAN_2026-11-22_STRUCTURE.md): 없는 이름 참조, 안 쓰는 변수, 중복 키, 빈 블록만 먼저 잡는다.
// 빈 catch도 오류로 본다. 일부러 비운 곳은 왜 비웠는지 주석을 단다(주석이 있으면 빈 블록으로 보지 않는다).
const fs = require("node:fs");
const path = require("node:path");
const globals = require("globals");

// 채팅·설정 창에서 <script>로 싣는 화면 파일. 브라우저 전역을 쓰고, 파일끼리 최상위 선언을 함께 쓴다.
const RENDERER_FILES = [
  "src/chat.js",
  "src/settings.js",
  "src/settings-gemini-key.js",
  "src/settings-optional.js",
  "src/app-dialog.js",
  "src/chat-markdown.js",
  "src/appearance-settings.js",
  "src/usage-view.js",
  "src/awaiting-view.js",
  "src/question-card.js",
  "src/renderer/**/*.js",
  "src/shared/**/*.js",
];

const rules = {
  "no-undef": "error",
  "no-unused-vars": ["error", { args: "none", caughtErrors: "none", ignoreRestSiblings: true }],
  "no-dupe-keys": "error",
  "no-empty": ["error", { allowEmptyCatch: false }],
};

// 3-0: 채팅 화면 묶음(chat.js와 src/renderer/chat/)은 chat.html이 차례로 싣는 일반 스크립트라 최상위 선언을
// 서로 함께 쓴다. ESLint는 파일을 하나씩 보므로 묶음 파일들의 최상위 이름을 모아 서로에게 전역으로 알려 준다.
// 정말 없는 이름(오타)은 여전히 no-undef가 잡는다. 다른 파일이 쓰는 최상위 선언을 "안 쓰는 변수"로 잡지 않게
// 묶음 파일은 no-unused-vars를 vars: "local"로 본다. 파서는 ESLint가 쓰는 espree를 ESLint 위치에서 찾는다.
const CHAT_BUNDLE_FILES = ["src/chat.js", "src/renderer/chat/**/*.js", "src/shared/**/*.js"];

function chatBundleGlobals() {
  const espree = require(require.resolve("espree", { paths: [path.dirname(require.resolve("eslint/package.json"))] }));
  const files = [path.join(__dirname, "src", "chat.js")];
  for (const dir of [path.join(__dirname, "src", "renderer", "chat"), path.join(__dirname, "src", "shared")]) {
    if (!fs.existsSync(dir)) continue;
    for (const name of fs.readdirSync(dir, { recursive: true })) if (String(name).endsWith(".js")) files.push(path.join(dir, String(name)));
  }
  const names = {};
  const collect = (node) => {
    if (!node) return;
    if (node.type === "Identifier") names[node.name] = "writable";
    else if (node.type === "ObjectPattern") node.properties.forEach((p) => collect(p.type === "RestElement" ? p.argument : p.value));
    else if (node.type === "ArrayPattern") node.elements.forEach(collect);
    else if (node.type === "AssignmentPattern") collect(node.left);
    else if (node.type === "RestElement") collect(node.argument);
  };
  for (const file of files) {
    let ast;
    try {
      ast = espree.parse(fs.readFileSync(file, "utf8"), { ecmaVersion: "latest", sourceType: "script" });
    } catch {
      // 문법 오류가 있는 파일은 건너뛴다. 여기서 던지면 lint 전체가 설정 오류로 멈추고, 건너뛰면 그 파일을 검사할 때
      // ESLint가 오류 위치를 알린다.
      continue;
    }
    for (const st of ast.body) {
      if ((st.type === "FunctionDeclaration" || st.type === "ClassDeclaration") && st.id) collect(st.id);
      if (st.type === "VariableDeclaration") st.declarations.forEach((d) => collect(d.id));
    }
  }
  return names;
}

module.exports = [
  { ignores: ["src/vendor/**", "node_modules/**", "artifacts/**", "build/**"] },
  {
    files: ["src/**/*.js", "bin/**/*.js", "scripts/**/*.js", "eslint.config.js"],
    ignores: RENDERER_FILES,
    languageOptions: { ecmaVersion: "latest", sourceType: "commonjs", globals: { ...globals.node } },
    rules,
  },
  {
    files: RENDERER_FILES,
    languageOptions: { ecmaVersion: "latest", sourceType: "script", globals: { ...globals.browser } },
    rules,
  },
  {
    files: CHAT_BUNDLE_FILES,
    languageOptions: { globals: chatBundleGlobals() },
    rules: { "no-unused-vars": ["error", { vars: "local", args: "none", caughtErrors: "none", ignoreRestSiblings: true }] },
  },
  {
    // 화면 보조 파일과 메인과 함께 쓰는 파일은 module이 있을 때만 module.exports에도 내보낸다.
    files: ["src/chat-markdown.js", "src/app-dialog.js", "src/appearance-settings.js", "src/usage-view.js", "src/awaiting-view.js", "src/question-card.js", "src/shared/**/*.js"],
    languageOptions: { globals: { module: "readonly" } },
  },
  {
    files: ["test/**/*.js", "test/**/*.cjs"],
    languageOptions: { ecmaVersion: "latest", sourceType: "commonjs", globals: { ...globals.node } },
    rules,
  },
];

