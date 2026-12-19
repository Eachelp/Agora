"use strict";

// scripts/smoke-layout.js(스모크의 넘침·겹침 판정)와 scripts/smoke-fixtures.js의 사용자 지정 7색 고정 자료를 지킨다.
// 렌더러 안에서 재는 measureLayout은 실제 화면이 있어야 해서 스모크 실행(npm run smoke)이 시험한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { ALLOWED, KNOWN, judge, staleRules } = require("../scripts/smoke-layout");
const { CUSTOM_UI_THEME } = require("../scripts/smoke-fixtures");
const { DEFAULT_UI_THEME, UI_THEME_KEYS, normalizeUiTheme } = require("../src/appearance-settings");

const known = [{ scene: /^settings-/, kind: "scroll", key: /^html$/, reason: "알려진 것" }];
const allowed = [{ scene: /^chat-/, kind: "overlap", key: /^a \| b$/, reason: "허용" }];

test("찾은 것은 알려진 것·허용·실패로 갈리고, 알려진 것은 장면과 종류가 모두 맞아야 빠진다", () => {
  const used = new Set();
  const found = [{ kind: "scroll", key: "html" }, { kind: "overlap", key: "a | b" }, { kind: "outside", key: "div.x" }];
  const settings = judge("settings-general-620", found, used, known, allowed);
  assert.deepEqual(settings.known.map((item) => item.kind), ["scroll"]);
  assert.equal(settings.known[0].reason, "알려진 것");
  assert.deepEqual(settings.allowed, []);
  assert.deepEqual(settings.failures.map((item) => item.kind), ["overlap", "outside"]);

  const chat = judge("chat-live-560", found, used, known, allowed);
  assert.deepEqual(chat.allowed.map((item) => item.key), ["a | b"]);
  assert.deepEqual(chat.failures.map((item) => item.kind), ["scroll", "outside"]);
});

test("장면이 같아도 종류나 키가 다르면 알려진 것·허용에서 빠지지 않는다", () => {
  const settings = judge("settings-general-620", [{ kind: "outside", key: "html" }, { kind: "scroll", key: "body" }], new Set(), known, allowed);
  assert.deepEqual(settings.known, []);
  assert.deepEqual(settings.failures.map((item) => item.key), ["html", "body"]);
  const chat = judge("chat-live-560", [{ kind: "overlap", key: "c | d" }, { kind: "cut", key: "a | b" }], new Set(), known, allowed);
  assert.deepEqual(chat.allowed, []);
  assert.deepEqual(chat.failures.map((item) => item.key), ["c | d", "a | b"]);
});

test("행의 +·⋯ 단추 겹침은 단추 하나의 폭(24px)까지만 허용하고, 더 커지면 실패다", () => {
  const key = "button.project-select | button.project-action";
  const found = (width) => judge("chat-messages-1000", [{ kind: "overlap", key, rect: [width, 24] }]);
  assert.equal(found(24).allowed.length, 1);
  assert.equal(found(25).failures.length, 1);
});

test("맞아떨어진 적 없는 알려진 줄은 낡은 줄로 알린다", () => {
  const used = new Set();
  judge("chat-live-560", [{ kind: "scroll", key: "html" }], used, known, allowed);
  assert.deepEqual(staleRules(used, known), known);
  judge("settings-usage-620", [{ kind: "scroll", key: "html" }], used, known, allowed);
  assert.deepEqual(staleRules(used, known), []);
});

test("낡은 줄 검사는 알려진 것과 허용 목록 모두에 건다(측정기가 눈멀어 아무것도 못 잡으면 실패해야 한다)", () => {
  assert.deepEqual(staleRules(new Set()), [...KNOWN, ...ALLOWED]);
});

test("알려진 것과 허용 목록의 모든 줄에 이유가 있다", () => {
  for (const rule of [...KNOWN, ...ALLOWED]) assert.ok(rule.reason.length > 10, String(rule.key));
});

test("사용자 지정 7색은 일곱 칸 모두 기본과 다르고, 저장해도 그대로 읽힌다", () => {
  assert.deepEqual(Object.keys(CUSTOM_UI_THEME), UI_THEME_KEYS);
  for (const key of UI_THEME_KEYS) assert.notEqual(CUSTOM_UI_THEME[key], DEFAULT_UI_THEME[key], key);
  assert.deepEqual(normalizeUiTheme(CUSTOM_UI_THEME), CUSTOM_UI_THEME);
});
