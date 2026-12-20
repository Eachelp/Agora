"use strict";

// 디자인 토큰 규칙(3단계): 색·글자 크기는 src/app-theme.css 한 곳에서만 정하고, 창 CSS는 토큰만 쓴다.
// 이 시험은 CSS를 선언 단위로 풀어 보고, 위반이면 파일:줄과 값을 보인다.
// 틀 출처: CodePet test/ui-design-system.test.js (0954842, MIT)의 declarations()·색 리터럴 검사. 변수 허용 목록은 Agora 것이다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { UI_THEME_KEYS } = require("../src/appearance-settings.js");

const SRC = path.join(__dirname, "..", "src");
const walk = (ext) => fs.readdirSync(SRC, { recursive: true })
  .map((file) => file.split(path.sep).join("/"))
  .filter((file) => file.endsWith(ext) && !file.startsWith("vendor/"));
const read = (file) => fs.readFileSync(path.join(SRC, file), "utf8");

// 주석을 공백으로 바꿔 줄 번호를 지킨 채 선언을 {선택자, 속성, 값, 줄}로 푼다. 따옴표·괄호 안의 ; { } 는 구분자가 아니다.
function declarations(css) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, (comment) => comment.replace(/[^\n]/g, " "));
  const out = [];
  const stack = [];
  let buffer = "";
  let line = 1;
  let start = 1;
  let quote = "";
  let depth = 0;
  const flush = () => {
    const colon = buffer.indexOf(":");
    if (colon > 0 && stack.length) {
      out.push({
        selector: stack.filter((head) => !head.startsWith("@")).join(" "),
        prop: buffer.slice(0, colon).trim(),
        value: buffer.slice(colon + 1).trim(),
        line: start,
      });
    }
    buffer = "";
  };
  for (const ch of text) {
    if (quote) { if (ch === quote) quote = ""; }
    else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (depth === 0 && ch === "{") { stack.push(buffer.trim()); buffer = ""; continue; }
    else if (depth === 0 && (ch === ";" || ch === "}")) { flush(); if (ch === "}") stack.pop(); continue; }
    if (!buffer.trim() && /\S/.test(ch)) start = line;
    buffer += ch;
    if (ch === "\n") line += 1;
  }
  return out;
}

const FILES = walk(".css");
const DECLS = Object.fromEntries(FILES.map((file) => [file, declarations(read(file))]));
const OUTSIDE_THEME = FILES.filter((file) => file !== "app-theme.css");

// bad(선언)이 문자열(까닭)을 돌려주면 위반이다. 메시지에 파일:줄과 값이 들어간다.
const scan = (files, bad) => files.flatMap((file) => DECLS[file].flatMap((decl) => {
  const why = bad(decl);
  return why ? [`${file}:${decl.line} ${decl.selector} { ${decl.prop}: ${decl.value} } ${why}`] : [];
}));

// 이름 색은 흔한 것만 본다. 토큰 이름 안의 낱말(--x-blue)은 색이 아니라서 하이픈도 경계로 친다.
const NAMED = "white|black|red|green|blue|yellow|orange|purple|pink|gray|grey|silver|gold|brown|navy|teal|cyan|magenta|lime|maroon|olive|aqua|fuchsia|crimson|coral|salmon|indigo|violet|tomato";
const COLOR = new RegExp(`#[0-9a-f]{3,8}\\b|\\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\\(|(?<![\\w-])(?:${NAMED})(?![\\w-])`, "i");
const withoutQuoted = (value) => value.replace(/"[^"]*"|'[^']*'|url\([^)]*\)/g, "");

// 렌더러가 style.setProperty로 채워서 CSS에는 정의가 없는 변수. 이 밖의 var(--x)는 어떤 CSS가 --x:로 정의해야 한다.
// (--fill·--bar·--sidebar-width는 chat.css가 기본값을 정의하므로 여기에 두지 않는다.)
const SET_BY_JS = ["--user-font", "--agent-color", "--agent-bg"];
// 사용자 7색은 applyUiTheme가 --ui-<이름>으로 채우고, app-theme.css의 밝은 :root가 var(--ui-<이름>, 기본값)으로 받는다.
const UI_VARS = UI_THEME_KEYS.map((key) => `--ui-${key}`);

test("CSS를 읽었고 선언을 풀었다(규칙 시험이 빈 손으로 통과하지 않는다)", () => {
  for (const file of ["app-theme.css", "chat.css", "settings.css"]) assert.ok(DECLS[file]?.length > 50, `${file} 선언이 50개 미만이다`);
  assert.deepEqual(
    declarations("/* 주석 */\n.a, .b {\n  color: red; content: \"};\";\n  background: url(x;y) }\n@media (x) {\n .c { top: 0 }\n}"),
    [
      { selector: ".a, .b", prop: "color", value: "red", line: 3 },
      { selector: ".a, .b", prop: "content", value: "\"};\"", line: 3 },
      { selector: ".a, .b", prop: "background", value: "url(x;y)", line: 4 },
      { selector: ".c", prop: "top", value: "0", line: 6 },
    ],
  );
});

test("app-theme.css 밖의 CSS 선언 값에는 색 리터럴이 없다", () => {
  assert.deepEqual(scan(OUTSIDE_THEME, ({ value }) => COLOR.test(withoutQuoted(value)) && "색은 app-theme.css 토큰으로 쓴다"), []);
});

// font 줄임꼴(font: 600 13px …)도 글자 크기를 정하고, 단위는 대소문자를 가리지 않는다(13PX).
const pxFontSize = ({ prop, value }) => /^font(-size)?$/i.test(prop) && /[\d.]px\b/i.test(value) && "글자 크기는 --fs-* 토큰으로 쓴다";

test("app-theme.css 밖의 CSS는 font·font-size에 px 리터럴을 쓰지 않는다", () => {
  assert.ok(pxFontSize({ prop: "font", value: "600 13px/1.4 sans-serif" }) && pxFontSize({ prop: "font-size", value: "13PX" }));
  assert.ok(!pxFontSize({ prop: "font", value: "inherit" }) && !pxFontSize({ prop: "font-size", value: "var(--fs-13)" }));
  assert.deepEqual(scan(OUTSIDE_THEME, pxFontSize), []);
});

test("var(--x)는 CSS가 정의한 변수이거나 렌더러가 채우는 변수만 가리킨다", () => {
  const defined = new Set(FILES.flatMap((file) => DECLS[file].filter(({ prop }) => prop.startsWith("--")).map(({ prop }) => prop)));
  const undef = (value) => [...value.matchAll(/var\(\s*(--[\w-]+)/g)].map((match) => match[1]).filter((name) => !defined.has(name) && !SET_BY_JS.includes(name) && !UI_VARS.includes(name));
  assert.deepEqual(scan(FILES, ({ value }) => undef(value).length > 0 && `${undef(value).join(", ")}가 어느 CSS에도 정의되지 않았다`), []);
});

test("렌더러가 채우는 변수 목록의 항목은 실제로 JS가 채운다", () => {
  const scripts = walk(".js").map(read).join("\n");
  const stale = SET_BY_JS.filter((name) => !new RegExp(`setProperty\\(\\s*["'\`]${name}["'\`]`).test(scripts));
  assert.deepEqual(stale, [], "setProperty로 채우지 않는 항목은 목록에서 뺀다");
  assert.ok(scripts.includes("setProperty(`--ui-${key}`"), "applyUiTheme가 --ui-<이름>을 채운다");
});

// 창 스크립트 = 두 창 HTML이 싣는 <script src>와 src/renderer/**. 네이티브 confirm·alert는 테마·글꼴·포커스를 따르지 않아 앱 안 창(app-dialog.js)을 쓴다.
const WINDOW_SCRIPTS = [...new Set([
  ...["chat.html", "settings.html"].flatMap((html) => [...read(html).matchAll(/<script[^>]*\ssrc="\.\/([^"]+)"/g)].map((match) => match[1])),
  ...walk(".js").filter((file) => file.startsWith("renderer/")),
])].filter((file) => !file.startsWith("vendor/"));
const NATIVE_DIALOG = /(?<![\w$])(?:window|globalThis)\.(?:confirm|alert)\(|(?<![\w$.])(?:confirm|alert)\(/;

test("창 스크립트는 네이티브 confirm()·alert()를 쓰지 않는다", () => {
  for (const name of ["settings.js", "renderer/chat/popover.js"]) assert.ok(WINDOW_SCRIPTS.includes(name), `${name}을 창 스크립트로 읽지 못했다`);
  const found = WINDOW_SCRIPTS.flatMap((file) => read(file)
    .replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, (comment) => comment.replace(/[^\n]/g, " "))
    .split("\n")
    .flatMap((text, index) => (NATIVE_DIALOG.test(text) ? [`${file}:${index + 1} ${text.trim()}`] : [])));
  assert.deepEqual(found, [], "앱 안 확인 창(appDialog.confirm)을 쓴다");
});
