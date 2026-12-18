"use strict";

// 내장 기억 설계 7절의 선명도(src/agora/memory/weight.js).
const test = require("node:test");
const assert = require("node:assert/strict");

const { clarity, isDormant, DORMANT_BELOW } = require("../src/agora/memory/weight");

const DAY = 86_400_000;
const record = (type, trust, extra = {}) => ({ type, trust, status: "active", pinned: false, createdAt: 0, updatedAt: 0, ...extra });
const NO_USE = { count: 0, lastUsedAt: 0 };

test("유형·등급별 잠드는 날이 7절 표와 같다", () => {
  const table = {
    preference: { grounded: 509, agent: 418 },
    decision: { grounded: 321, agent: 261 },
    procedure: { grounded: 226, agent: 181 },
    fact: { grounded: 133, agent: 103 },
    error: { grounded: 59, agent: 44 },
    summary: { grounded: 126, agent: 96 },
  };
  for (const [type, days] of Object.entries(table)) {
    for (const [trust, day] of Object.entries(days)) {
      const r = record(type, trust);
      // procedure/agent는 180일에 정확히 0.12라 계산 순서에 따라 갈리므로 179일을 본다.
      const awakeDay = type === "procedure" && trust === "agent" ? 179 : day - 1;
      assert.equal(isDormant(r, NO_USE, awakeDay * DAY), false, `${type}/${trust} ${awakeDay}일`);
      assert.equal(isDormant(r, NO_USE, day * DAY), true, `${type}/${trust} ${day}일`);
    }
    assert.equal(isDormant(record(type, "user"), NO_USE, 100_000 * DAY), false, `${type}/user`);
  }
});

test("쓰일수록 반감기가 늘고, 쓰이면 깨어난다", () => {
  const r = record("fact", "agent");
  // 쓰임 3회면 반감기가 1 + log2(4) = 3배라 잠드는 날도 3배(102.03 → 306.08)다.
  const used = { count: 3, lastUsedAt: 0 };
  assert.equal(isDormant(r, used, 306 * DAY), false);
  assert.equal(isDormant(r, used, 307 * DAY), true);
  assert.ok(clarity(r, used, 200 * DAY) > clarity(r, NO_USE, 200 * DAY));
  // 마지막으로 만진 때는 만든 때·고친 때·쓰인 때 중 가장 늦은 것이다.
  assert.equal(isDormant(r, NO_USE, 400 * DAY), true);
  assert.equal(isDormant(r, { count: 1, lastUsedAt: 400 * DAY }, 400 * DAY), false);
  assert.equal(isDormant(record("fact", "agent", { updatedAt: 400 * DAY }), NO_USE, 400 * DAY), false);
  assert.equal(clarity(r, NO_USE, 0), 0.65 * 0.6);
});

test("고정은 1, 사용자 등급은 잠들지 않는다", () => {
  const pinned = record("error", "agent", { pinned: true });
  assert.equal(clarity(pinned, NO_USE, 10_000 * DAY), 1);
  assert.equal(isDormant(pinned, NO_USE, 10_000 * DAY), false);
  // 사용자 등급은 바닥값 0.35 × 중요도라 가장 낮은 error도 0.1925 아래로 내려가지 않는다.
  const user = record("error", "user");
  assert.ok(clarity(user, NO_USE, 100_000 * DAY) >= 0.35 * 0.55 - 1e-12);
  assert.ok(clarity(user, NO_USE, 100_000 * DAY) > DORMANT_BELOW);
  // 지운 기억과 대체된 기억은 잠든 것으로 세지 않는다.
  assert.equal(isDormant(record("error", "agent", { status: "deleted" }), NO_USE, 1000 * DAY), false);
  // 시계가 거꾸로 가도 1을 넘지 않는다.
  assert.ok(clarity(record("preference", "user"), NO_USE, -1000 * DAY) <= 1);
});
