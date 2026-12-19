"use strict";

// 디자인 토큰의 CSS 기본값(app-theme.css)과 JS 기본값(appearance-settings.js)이 한 쌍으로 맞는지,
// 두 창이 app-theme.css를 창 CSS보다 먼저 싣는지 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DEFAULT_UI_THEME, UI_THEME_KEYS } = require("../src/appearance-settings");

const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
const themeCss = read("src/app-theme.css");

test("CSS 기본 7색은 DEFAULT_UI_THEME과 같다", () => {
  const root = /:root\s*\{([^}]*)\}/.exec(themeCss)[1];
  for (const key of UI_THEME_KEYS) {
    const value = new RegExp(`--${key}:\\s*(#[0-9a-f]{6});`, "i").exec(root)?.[1];
    assert.equal(value?.toLowerCase(), DEFAULT_UI_THEME[key], `--${key}`);
  }
});

test("채팅·설정 창은 app-theme.css를 창 CSS보다 먼저 싣는다", () => {
  for (const [html, own] of [["src/chat.html", "chat.css"], ["src/settings.html", "settings.css"]]) {
    const links = [...read(html).matchAll(/<link rel="stylesheet" href="\.\/([^"]+)"/g)].map((match) => match[1]);
    assert.ok(links.includes("app-theme.css"), `${html}에 app-theme.css가 없다`);
    assert.ok(links.indexOf("app-theme.css") < links.indexOf(own), `${html}: app-theme.css가 ${own}보다 앞이어야 한다`);
  }
});

test("글자 크기 토큰은 이름의 px를 --font-scale에 곱한 값이고, 창 CSS가 쓰는 것은 모두 정의돼 있다", () => {
  assert.match(themeCss, /--font-scale:\s*1;/);
  const defined = new Map([...themeCss.matchAll(/--(fs-[\w-]+):\s*([^;]+);/g)].map((match) => [match[1], match[2]]));
  for (const [name, value] of defined) {
    if (name === "fs-preview-title") continue;
    const px = name.slice(3).replace("-", ".");
    assert.equal(value, `calc(${px}px * var(--font-scale))`, name);
  }
  for (const file of ["src/chat.css", "src/settings.css"]) {
    for (const [, name] of read(file).matchAll(/var\(--(fs-[\w-]+)\)/g)) assert.ok(defined.has(name), `${file}: --${name}`);
  }
});

test("창 CSS의 transition은 길이·곡선 리터럴 없이 정의된 전환 토큰만 쓴다", () => {
  const defined = new Set([...themeCss.matchAll(/--((?:dur|ease)[\w-]*):/g)].map((match) => match[1]));
  for (const file of ["src/chat.css", "src/settings.css"]) {
    for (const [, value] of read(file).matchAll(/^\s*transition:([^;]*);/gm)) {
      assert.doesNotMatch(value.replace(/var\(--[\w-]+\)/g, ""), /\d+(?:\.\d+)?m?s\b|\bease/, `${file}: ${value.trim()}`);
      for (const [, name] of value.matchAll(/var\(--((?:dur|ease)[\w-]*)\)/g)) assert.ok(defined.has(name), `${file}: --${name}`);
    }
  }
});
