"use strict";

// 출처: CodePet src/chat/chat-memory-weight.js:10-29,80-94 (0954842), MIT. 유형별 중요도·반감기, 바닥값, 잠듦 문턱과
// 반감기 늘이기만 가져왔다. 강화 항·일화 시계·반올림은 들이지 않는다(설계 7절).
// 내장 기억의 선명도. 저장하지 않고 읽을 때마다 계산한다.

const DAY = 86_400_000;

// summary는 CodePet에 없는 유형이라 그쪽 DEFAULT_WEIGHT를 쓴다.
const TYPE_WEIGHT = Object.freeze({
  preference: { importance: 1, halfLifeDays: 180 },
  decision: { importance: 0.9, halfLifeDays: 120 },
  procedure: { importance: 0.8, halfLifeDays: 90 },
  fact: { importance: 0.65, halfLifeDays: 60 },
  error: { importance: 0.55, halfLifeDays: 30 },
  summary: { importance: 0.6, halfLifeDays: 60 },
});
const TRUST_WEIGHT = Object.freeze({ user: 1, grounded: 0.85, agent: 0.6 });
const DORMANT_BELOW = 0.12;
// 사람이 직접 쓰거나 고친 기억(user 등급)은 몇 달 뒤에도 잠들지 않게 이 바닥값을 둔다.
const LASTING_FLOOR = 0.35;

// usage는 store.usage()의 { count, lastUsedAt }이다.
function clarity(record, usage, now) {
  if (record.pinned) return 1;
  const { importance, halfLifeDays } = TYPE_WEIGHT[record.type];
  const halfLife = halfLifeDays * (1 + Math.log2(1 + usage.count));
  const age = Math.max(0, now - Math.max(record.createdAt, record.updatedAt, usage.lastUsedAt)) / DAY;
  const floor = record.trust === "user" ? LASTING_FLOOR : 0;
  return importance * TRUST_WEIGHT[record.trust] * (floor + (1 - floor) * 0.5 ** (age / halfLife));
}

function isDormant(record, usage, now) {
  return record.status === "active" && !record.pinned && clarity(record, usage, now) < DORMANT_BELOW;
}

module.exports = { TYPE_WEIGHT, TRUST_WEIGHT, DORMANT_BELOW, LASTING_FLOOR, clarity, isDormant };
