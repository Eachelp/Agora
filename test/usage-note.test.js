"use strict";

// 고장이 아닌 상태 안내(usage 항목의 note, 지금은 AGY의 "API 모드")는 오류처럼 보이지 않는다.
// 채팅 사이드바 줄·사용량 팝오버·설정 창 사용량 카드 모두 문구만 흐린 글씨로 두고, 팝오버에서 환경 진단 단추를 달지 않는다.
// "조회 중지(약관)" 같은 error는 예전 그대로다.
const test = require("node:test");
const assert = require("node:assert/strict");
const usageView = require("../src/usage-view");
const { readSource } = require("./source-helpers.cjs");

test("summarizeWindows는 note를 오류가 아닌 안내로 넘기고, error가 있으면 error가 이긴다", () => {
  assert.deepEqual(usageView.summarizeWindows({ id: "agy", label: "AGY", note: "API 모드", gauges: [] }), {
    id: "agy", label: "AGY", windows: [], note: "API 모드",
  });
  assert.deepEqual(usageView.summarizeWindows({ id: "agy", label: "AGY", error: "조회 중지(약관)", gauges: [] }), {
    id: "agy", label: "AGY", windows: [], error: "조회 중지(약관)",
  });
});

// 소스에서 `start`로 시작하는 if 갈래 하나(다음 `} else` 앞까지)를 잘라 낸다.
function branch(source, start) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `갈래를 찾지 못했습니다: ${start}`);
  const to = source.indexOf("} else", from + start.length);
  return source.slice(from, to < 0 ? undefined : to);
}

test("채팅 사용량 팝오버는 note를 문구로만 보이고 환경 진단 단추를 달지 않는다. error 갈래는 단추를 그대로 단다", () => {
  const source = readSource("src/renderer/chat/usage.js");
  const noteBranch = branch(source, "} else if (item.note) {");
  assert.match(noteBranch, /textContent = item\.note/);
  assert.doesNotMatch(noteBranch, /diagnose|openDoctor|is-error/);
  assert.match(branch(source, "if (item.error) {"), /usage-diagnose/);
  // 사이드바 줄은 note를 error와 같은 흐린 칸(is-unknown)에 넣는다(오류 색이 아니다).
  assert.match(source, /if \(summary\.error \|\| summary\.note\) \{/);
  assert.match(source, /"usage-mini is-unknown is-note"/);
});

test("설정 창 사용량 카드는 note를 오류 문구가 아닌 usage-note로 보인다", () => {
  const source = readSource("src/settings.js");
  assert.match(branch(source, "} else if (item.note) {"), /createElement\("p", "usage-note", item\.note\)/);
  const css = readSource("src/settings.css");
  assert.match(css, /\.usage-error,\n\.usage-note \{\n  margin: 0;\n  color: var\(--muted\);/);
});
