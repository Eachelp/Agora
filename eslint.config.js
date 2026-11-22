"use strict";

// 0-3(docs/design/AGORA_PLAN_2026-11-22_STRUCTURE.md): 없는 이름 참조, 안 쓰는 변수, 중복 키, 빈 블록만 먼저 잡는다.
// 빈 catch도 오류로 본다. 일부러 비운 곳은 왜 비웠는지 주석을 단다(주석이 있으면 빈 블록으로 보지 않는다).
const globals = require("globals");

// 채팅·설정 창에서 <script>로 싣는 화면 파일. 브라우저 전역을 쓰고, 파일끼리 최상위 선언을 함께 쓴다.
const RENDERER_FILES = [
  "src/chat.js",
  "src/settings.js",
  "src/chat-markdown.js",
  "src/usage-view.js",
  "src/awaiting-view.js",
  "src/question-card.js",
  "src/renderer/**/*.js",
];

const rules = {
  "no-undef": "error",
  "no-unused-vars": ["error", { args: "none", caughtErrors: "none", ignoreRestSiblings: true }],
  "no-dupe-keys": "error",
  "no-empty": ["error", { allowEmptyCatch: false }],
};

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
    // 화면 보조 파일은 시험에서 require할 수 있게 module이 있을 때만 module.exports에도 내보낸다.
    files: ["src/chat-markdown.js", "src/usage-view.js", "src/awaiting-view.js", "src/question-card.js"],
    languageOptions: { globals: { module: "readonly" } },
  },
  {
    files: ["test/**/*.js", "test/**/*.cjs"],
    languageOptions: { ecmaVersion: "latest", sourceType: "commonjs", globals: { ...globals.node } },
    rules,
  },
];

