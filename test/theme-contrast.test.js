"use strict";

// 3-D: 어둡게·밝게·빠른 테마 다섯의 글자 대비(WCAG, 4.5:1)와, 어두운 토큰이 사용자 7색에 기대지 않는지를 본다.
// 쌍: 기본 글자(ink)·보조 글자(muted)가 화면 배경(page)·사이드바(sidebar)·카드(surface) 위에서, 그리고 강조색(accent)
// 면 위에 실제로 쓰는 글자(--on-color·--on-accent·--surface)가.
// 밝은 쪽에는 지금 4.5:1에 못 미치는 쌍이 있다. 5단계에서 사용자가 색을 정하기로 해서 이번에는 바꾸지 않고,
// KNOWN_LIGHT_SHORTFALLS에 지금 비율과 함께 적어 둔다. 목록 밖의 미달, 비율이 달라진 항목, 이제는 미달이 아닌 낡은 항목은 모두 실패다.
// 출처: CodePet test/theme-contrast.test.js (0954842), MIT. 대비 계산(luminance·ratio)만 가져왔고, 쌍과 알려진 미달 목록은 Agora 것이다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { DEFAULT_UI_THEME, THEME_PRESETS, UI_THEME_KEYS, windowBackground } = require("../src/appearance-settings");

const MIN_RATIO = 4.5;
const themeCss = fs.readFileSync(path.join(__dirname, "..", "src", "app-theme.css"), "utf8");
const lightRoot = /:root\s*\{([^}]*)\}/.exec(themeCss)[1];
const darkRoot = /@media \(prefers-color-scheme: dark\) \{\s*:root \{([^}]*)\}/.exec(themeCss)[1];

const token = (block, name) => new RegExp(`--${name}:\\s*(#[0-9a-f]{6});`, "i").exec(block)?.[1].toLowerCase();

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function ratio(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

// color-mix(in srgb, a share, b). 불투명한 두 색의 가중 평균이다.
const mix = (a, share, b) => "#" + [1, 3, 5].map((i) => Math.round(parseInt(a.slice(i, i + 2), 16) * share + parseInt(b.slice(i, i + 2), 16) * (1 - share)).toString(16).padStart(2, "0")).join("");

// 측정 쌍은 [이름, 글자색, 바탕색]. 강조색 면 위 글자는 on-color·on-accent·surface(타이틀바·토론/오케스트레이터 칩·주 버튼)다.
const textPairs = (c) => ["ink", "muted"].flatMap((text) => ["page", "sidebar", "surface"].map((ground) => [`${text}/${ground}`, c[text], c[ground]]));
const accentPairs = (c, onColor, onAccent) => [["on-color/accent", onColor, c.accent], ["on-accent/accent", onAccent, c.accent], ["surface/accent", c.surface, c.accent]];

// 4.5:1 미달인 쌍만 { 이름: "비율" }로 모은다. 비어 있어야 통과인 검사는 실패 메시지가 곧 미달 목록이다.
function shortfalls(pairs, prefix = "") {
  const found = {};
  for (const [name, text, ground] of pairs) if (ratio(text, ground) < MIN_RATIO) found[prefix + name] = ratio(text, ground).toFixed(2);
  return found;
}

const dark = Object.fromEntries(UI_THEME_KEYS.map((key) => [key, token(darkRoot, key)]));
const darkPair = ([text, ground]) => [`${text}/${ground}`, token(darkRoot, text) ?? dark[text], token(darkRoot, ground) ?? dark[ground]];

// 지금 밝은 색의 미달(5단계에서 다시 정한다). 키는 "테마 쌍", 값은 지금 비율(소수 둘째 자리).
const KNOWN_LIGHT_SHORTFALLS = {
  "밝게(기본 7색) muted/page": "4.48",
  "밝게(기본 7색) muted/sidebar": "4.24",
  "빠른 테마 agora-blue muted/page": "3.98",
  "빠른 테마 agora-blue muted/sidebar": "3.78",
  "빠른 테마 agora-blue muted/surface": "4.27",
  "빠른 테마 deep-navy muted/page": "4.44",
  "빠른 테마 deep-navy muted/sidebar": "4.06",
  "빠른 테마 aubergine muted/sidebar": "4.15",
  "빠른 테마 emerald muted/page": "4.30",
  "빠른 테마 emerald muted/sidebar": "3.99",
  "빠른 테마 emerald on-color/accent": "3.77",
  "빠른 테마 emerald on-accent/accent": "3.61",
  "빠른 테마 emerald surface/accent": "3.77",
  "빠른 테마 charcoal muted/sidebar": "4.28",
};

const LIGHT_THEMES = { "밝게(기본 7색)": DEFAULT_UI_THEME, ...Object.fromEntries(Object.entries(THEME_PRESETS).map(([name, colors]) => [`빠른 테마 ${name}`, colors])) };

test("어둡게: 본문·보조 글자가 화면 배경·사이드바·카드 위에서 4.5:1 이상이다", () => {
  assert.deepEqual(shortfalls(textPairs(dark)), {});
});

test("어둡게: 강조색 면 위의 글자(--on-color·--on-accent·--surface)가 4.5:1 이상이다", () => {
  assert.deepEqual(shortfalls(accentPairs(dark, token(darkRoot, "on-color"), token(darkRoot, "on-accent"))), {});
});

test("어둡게: 상태색(위험·주의·정상)·배지·강조색 글자가 제 바탕 위에서 4.5:1 이상이다", () => {
  const pairs = [
    ["danger-ink", "danger-soft"], ["danger-ink", "danger-soft-strong"], ["danger-ink-strong", "danger-soft"], ["danger-ink", "danger-bar"],
    ["warn-ink", "warn-soft"], ["warn-ink", "warn-bar"], ["ok-ink", "ok-soft"],
    ["badge-warn-ink", "badge-warn-bg"], ["badge-none-ink", "badge-none-bg"], ["muted", "badge-bg"],
    ["on-color", "danger"], ["on-color", "titlebar-close"], ["on-color", "titlebar-close-win"],
    ["danger", "surface"], ["accent", "surface"], ["warn-ink-light", "surface"],
  ].map(darkPair);
  // 강조색 글자는 hover 바탕(--accent-soft) 위에도 놓인다(.button-small·.discussion-summary-button·.theme-preset). 그 식을 풀어 잰다.
  assert.match(lightRoot, /--accent-soft:\s*color-mix\(in srgb, var\(--accent\) 12%, var\(--surface\)\);/);
  pairs.push(["accent/accent-soft", dark.accent, mix(dark.accent, 0.12, dark.surface)]);
  assert.deepEqual(shortfalls(pairs), {});
});

test("밝게(기본 7색)와 빠른 테마 다섯: 4.5:1 미달은 알려진 목록과 같다", () => {
  const onColor = token(lightRoot, "on-color");
  const onAccent = token(lightRoot, "on-accent");
  const found = {};
  for (const [theme, colors] of Object.entries(LIGHT_THEMES)) Object.assign(found, shortfalls([...textPairs(colors), ...accentPairs(colors, onColor, onAccent)], `${theme} `));
  assert.deepEqual(found, KNOWN_LIGHT_SHORTFALLS);
});

test("어두운 토큰은 사용자 7색(--ui-<이름>)에 기대지 않고, 일곱 색을 모두 고정값으로 정한다", () => {
  assert.doesNotMatch(darkRoot, /--ui-/);
  for (const key of UI_THEME_KEYS) assert.ok(dark[key], `--${key}`);
  assert.match(darkRoot, /color-scheme:\s*dark;/);
});

test("창을 띄울 때의 어두운 바탕색은 어두운 --page와 같다", () => {
  assert.equal(windowBackground({ shouldUseDarkColors: true }), dark.page);
});

test("코드 강조 색(--syn-*)이 코드 바탕 위에서 4.5:1 이상이다(두 모드가 한 벌을 쓰고, 밝게는 바탕이 글자색에서 만들어져 테마마다·옅은 쪽 끝 글자색으로 잰다)", () => {
  assert.match(lightRoot, /--code-bg:\s*color-mix\(in srgb, var\(--ink\) 88%, #000000\);/);
  assert.doesNotMatch(darkRoot, /--syn-/);
  const pairs = (bg, prefix) => ["comment", "string", "number", "keyword"].map((kind) => [`${prefix}syn-${kind}`, token(lightRoot, `syn-${kind}`), bg]);
  const found = shortfalls(pairs(token(darkRoot, "code-bg"), "어둡게 "));
  // 사용자 글자색은 제한이 없다. 흰 바탕에서 7.56:1인 옅은 쪽 끝(#4b5563)에서 만든 바탕에서도 칠한 글이 읽혀야 한다.
  const grounds = { ...Object.fromEntries(Object.entries(LIGHT_THEMES).map(([theme, colors]) => [theme, colors.ink])), "밝게 옅은 쪽 끝 글자색": "#4b5563" };
  for (const [theme, ink] of Object.entries(grounds)) Object.assign(found, shortfalls(pairs(mix(ink, 0.88, "#000000"), `${theme} `)));
  assert.deepEqual(found, {});
});
