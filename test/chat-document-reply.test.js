"use strict";

// 5-A 문서형 답변: 에이전트 답은 말풍선 상자 없이 목록 폭에 놓고, 내 말·실패·토론 종합·작업 단계만 상자를 가진다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const css = fs.readFileSync(path.join(__dirname, "..", "src", "chat.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

// 선택자가 정확히 일치하는 규칙들의 본문을 이어 붙인다(한 줄에 하나씩 묶은 선택자 목록도 찾는다).
function rule(selector) {
  const bodies = [];
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^}]*)\}/g)) {
    if (selectors.split(/,\s*\n/).some((one) => one.trim() === selector)) bodies.push(body);
  }
  assert.ok(bodies.length > 0, `${selector} 규칙이 없다`);
  return bodies.join("\n");
}

test("에이전트 답의 .bubble에는 배경·테두리·여백이 없다", () => {
  const body = rule(".message .bubble");
  assert.match(body, /padding:\s*0;/);
  assert.match(body, /border:\s*0;/);
  assert.match(body, /background:\s*none;/);
  assert.doesNotMatch(body, /--fill-subtle|border-radius/);
});

test("에이전트 답의 폭은 목록(820px)을 따르고, 82% 제한은 내 메시지에만 남는다", () => {
  assert.doesNotMatch(rule(".message .body"), /max-width/);
  assert.match(rule(".message .body"), /flex:\s*1;/);
  assert.match(rule(".message.is-user .body"), /max-width:\s*82%/);
});

test("내 메시지·실패·토론 종합은 상자로 남는다", () => {
  for (const selector of [".message.is-user .bubble", ".message.is-error .bubble", ".message:has(.role-discussion-summary) .bubble"]) {
    assert.match(rule(selector), /background:\s*var\(--(accent-soft|danger-soft|fill-subtle)\)/, selector);
  }
  const box = rule(".message.is-user .bubble");
  assert.match(box, /padding:\s*10px 14px/);
  assert.match(box, /border-radius:/);
});

test("이어지는 에이전트 답 사이에는 --line 구분선이 있고, 내 메시지·알림에는 붙지 않는다", () => {
  const body = rule(".message:not(.is-user, .is-system) + .message:not(.is-user, .is-system)");
  assert.match(body, /border-top:\s*1px solid var\(--line\)/);
});

test("실행 중인 초안은 점선 상자 대신 글자색만 옅게 하고, 작업 단계 목록이 자기 상자를 가진다", () => {
  const live = rule(".bubble.is-live-bubble");
  assert.doesNotMatch(live, /border|dashed/);
  const steps = rule(".run-steps-live");
  assert.match(steps, /border:\s*1px solid var\(--line\)/);
  assert.match(steps, /border-radius:/);
});
