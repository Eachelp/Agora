"use strict";

// 4-1(docs/design/AGORA_PLAN_2026-11-22_STRUCTURE.md): 노력 단계 규칙(변형 접미사, 순서, 한글 이름)은
// src/shared/effort-rules.js 한 곳에만 두고, 새 단계는 그 파일만 고쳐 더할 수 있어야 한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readSource, jsFilesUnder } = require("./source-helpers.cjs");
const effortRules = require("../src/shared/effort-rules");

const SHARED = "src/shared/effort-rules.js";

test("노력 단계 목록과 한글 이름은 src/shared/effort-rules.js에만 적는다", () => {
  const spread = [];
  for (const file of jsFilesUnder("src")) {
    if (file === SHARED || file.startsWith("src/vendor/")) continue;
    const text = readSource(file);
    if (/low\|medium\|high/.test(text) || /매우\s*높음/.test(text)) spread.push(file);
  }
  assert.deepEqual(spread, [], "단계 목록이나 이름은 effort-rules.js에서 가져다 쓴다");
});

test("단계 규칙: 변형 id는 대소문자를 가리고, 접미사 읽기와 라벨 표기 지우기는 가리지 않는다", () => {
  assert.deepEqual([...effortRules.VARIANT_EFFORTS], ["low", "medium", "high", "xhigh"]);
  assert.deepEqual("gemini-3.8-flash-xhigh".match(effortRules.VARIANT_ID).slice(1), ["gemini-3.8-flash", "xhigh"]);
  assert.equal(effortRules.VARIANT_ID.test("gemini-3.8-flash-HIGH"), false);
  assert.equal(effortRules.variantSuffix("gemini-3.8-flash-HIGH"), "high");
  assert.equal(effortRules.variantSuffix("gpt-5"), null);
  assert.equal(effortRules.stripLabelSuffix("Gemini 3.7 Flash (매우높음)"), "Gemini 3.7 Flash");
  assert.equal(effortRules.stripLabelSuffix("Gemini 3.7 Flash（높음）"), "Gemini 3.7 Flash");
  assert.equal(effortRules.stripLabelSuffix("GPT (XHigh)"), "GPT");
  assert.equal(effortRules.stripLabelSuffix("Claude (max)"), "Claude (max)", "변형 단계가 아닌 표기는 지우지 않는다");
  for (const effort of effortRules.VARIANT_EFFORTS) assert.ok(effortRules.LABELS[effort], effort + "의 이름");
});

test("새 단계는 effort-rules.js의 목록과 이름만 고치면 변형 id·접미사·라벨 표기에 함께 들어간다", () => {
  const original = readSource(SHARED);
  const source = original
    .replace('["low", "medium", "high", "xhigh"]', '["low", "medium", "high", "xhigh", "turbo"]')
    .replace('ultra: "극대",', 'ultra: "극대",\n    turbo: "터보 모드",');
  assert.ok(source.includes('"xhigh", "turbo"]') && source.includes('turbo: "터보 모드"'), "시험용 단계를 넣지 못했다");
  const context = { module: { exports: {} } };
  vm.createContext(context);
  vm.runInContext(source, context);
  const rules = context.module.exports;
  // vm 안에서 만든 배열은 프로토타입이 달라 이쪽 배열로 옮겨 비교한다.
  assert.deepEqual(Array.from("m-turbo".match(rules.VARIANT_ID).slice(1)), ["m", "turbo"]);
  assert.equal(rules.variantSuffix("m-TURBO"), "turbo");
  assert.equal(rules.stripLabelSuffix("Model (터보모드)"), "Model");
});
