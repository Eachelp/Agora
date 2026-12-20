"use strict";

// 출처: CodePet src/chat/chat-memory-store.js:969,1001,1044-1058 (0954842), MIT. 3자 이상 한글 부분 일치,
// 순위식 s × (0.5 + 선명도), 지침 칸 예약의 생각을 가져왔다.
// 내장 기억 고르기(설계 6절)와 프롬프트 블록 안쪽 글(8.2). 쓰임은 여기서 기록하지 않는다(배선이 한다, 6.7).
const { queryTerms, COMMON_TERMS } = require("./terms");
const { clarity, isDormant } = require("./weight");
const { scopeOf, textKey } = require("./store");

// 주제 낱말 하나만 맞아도 싣는다. 문턱과 흔한 낱말 무게는 실제로 써 본 뒤 맞춘다.
const MATCH_THRESHOLD = 1;
const COMMON_WEIGHT = 0.5;
// 질의 길이는 CodePet chat-ipc.js:498과 같다.
const QUERY_CHARS = 2000;
// 잠든 기억은 일치가 강할 때(주제 낱말 둘)만, 최대 2건(CodePet store.js:39 RECALL_LIMIT) 꺼낸다.
const RECALL_SCORE = 2;
const RECALL_LIMIT = 2;
// 순위에 길이 보정이 없어 긴 요약 조각이 짧은 결정·선호를 밀어내지 않게 범위마다 2건까지만 싣는다.
const SUMMARY_LIMIT = 2;
const GUIDE_TYPES = new Set(["preference", "decision"]);
const HANGUL_ONLY_3 = /^[가-힣]{3,}$/u;
const HANGUL_START = /^[가-힣]/u;

const TYPE_LABEL = { fact: "사실", decision: "결정", procedure: "절차", error: "에러", preference: "선호", summary: "요약" };
const TRUST_LABEL = { user: "사용자", grounded: "사용자 발언", agent: "AI 추정" };

function bigrams(text) {
  const out = [];
  for (let i = 1; i < text.length; i++) out.push(text.slice(i - 1, i + 1));
  return out;
}

// 레코드는 바뀌면 새 객체가 되므로(store.js) 객체를 키로 한 캐시가 저절로 맞는다. 역색인은 두지 않는다(6.6).
const features = new WeakMap();
function featuresOf(record) {
  let f = features.get(record);
  if (!f) {
    const squashed = textKey(record.text);
    f = { words: new Set(queryTerms(record.text, Infinity)), squashed, grams: new Set(bigrams(squashed)) };
    features.set(record, f);
  }
  return f;
}

// 일치 점수(6.3). 질의 낱말은 32개까지라 낱말마다 비트 하나로 맞은 것을 적는다.
// 흔한 낱말 판정에 낱말마다 맞은 레코드 수가 필요해서 두 번 돈다(6.6).
function score(records, query) {
  const counts = new Array(query.length).fill(0);
  const hits = [];
  for (const record of records) {
    const f = featuresOf(record);
    let exact = 0;
    let prefix = 0;
    let common = 0;
    for (let i = 0; i < query.length; i++) {
      const q = query[i];
      const bit = 1 << i;
      // 부분 문자열이면 2-gram이 모두 들어 있으므로, 2-gram으로 먼저 걸러 includes를 덜 부른다.
      if (f.words.has(q.term) || (q.hangulOnly && hasAll(f.grams, q.grams) && f.squashed.includes(q.term))) {
        exact |= bit;
        if (q.common) common |= bit;
      } else {
        // 질의 쪽에 조사·어미 목록이 못 뗀 꼴(배포에는→배포에, 배포할)을 잡는다. 기억 쪽 앞머리는 보지 않는다.
        for (const head of q.heads) {
          if (!f.words.has(head)) continue;
          prefix |= bit;
          if (COMMON_TERMS.has(head)) common |= bit;
          break;
        }
      }
      if ((exact | prefix) & bit) counts[i] += 1;
    }
    if (exact | prefix) hits.push({ record, exact, matched: exact | prefix, common, s: 0 });
  }
  // 범위의 active N건 가운데 max(2, 3%)건보다 많은 레코드에서 맞는 낱말도 흔한 낱말이다.
  const crowd = Math.max(2, 0.03 * records.length);
  const scored = [];
  for (const hit of hits) {
    for (let i = 0; i < query.length; i++) {
      const bit = 1 << i;
      if (hit.matched & bit) hit.s += ((hit.common & bit) || counts[i] > crowd) ? COMMON_WEIGHT : 1;
    }
    if (hit.s >= MATCH_THRESHOLD) scored.push(hit);
  }
  return scored;
}

function hasAll(set, items) {
  for (const item of items) if (!set.has(item)) return false;
  return true;
}

// 한 범위를 6.4의 순서로 채운다. 건수·글자(text 길이) 예산을 넘는 항목은 건너뛰고 다음 항목을 본다.
function pickScope(store, scope, query, now, maxCount, maxChars, semantic) {
  const active = store.list(scope).filter((r) => r.status === "active");
  const picked = [];
  let chars = 0;
  let summaries = 0;
  const has = (record) => picked.some((p) => p.record === record);
  const add = (record, selectedBy) => {
    if (has(record) || picked.length >= maxCount || chars + record.text.length > maxChars) return false;
    if (selectedBy !== "pinned" && record.type === "summary") {
      if (summaries >= SUMMARY_LIMIT) return false;
      summaries += 1;
    }
    chars += record.text.length;
    // 고정만 빼고 쓰임으로 센다. 고정까지 세면 실리기만 하는 기억이 계속 선명해진다(6.5).
    picked.push({ scope, record, selectedBy, counted: selectedBy !== "pinned" });
    return true;
  };

  for (const record of active.filter((r) => r.pinned).sort((a, b) => b.updatedAt - a.updatedAt)) add(record, "pinned");
  const candidates = [];
  for (const hit of score(active, query)) {
    if (hit.record.pinned) continue;
    const usage = store.usage(scope, hit.record.id);
    hit.dormant = isDormant(hit.record, usage, now);
    hit.rank = hit.s * (0.5 + clarity(hit.record, usage, now));
    candidates.push(hit);
  }
  candidates.sort((a, b) => b.rank - a.rank || b.record.createdAt - a.record.createdAt);
  const awake = candidates.filter((c) => !c.dormant);
  // 지침 후보는 문턱을 넘은 깨어 있는 선호·결정 중 사용자가 쓰거나 근거가 있는 것 가운데 순위가 가장 높은 하나다.
  // 그것이 아직 안 들어갔고 글자 예산에도 들면 일치 칸이 건수 한 칸을 남겨 둔다.
  const guide = awake.find((c) => GUIDE_TYPES.has(c.record.type) && c.record.trust !== "agent");
  for (const c of awake) {
    if (!c.exact) continue;
    if (guide && c !== guide && !has(guide.record) && picked.length === maxCount - 1 && chars + guide.record.text.length <= maxChars) continue;
    add(c.record, "match");
  }
  if (guide) add(guide.record, "guide");
  for (const c of awake) if (!c.exact) add(c.record, "assoc");
  // 뜻으로 기억 찾기(embed.js)가 고른 기억은 낱말이 겹치지 않아도 연상 칸에 더한다.
  if (semantic) for (const record of active) if (semantic.has(record.id)) add(record, "assoc");
  let recalled = 0;
  for (const c of candidates) {
    if (recalled < RECALL_LIMIT && c.dormant && c.s >= RECALL_SCORE && add(c.record, "recall")) recalled += 1;
  }
  return picked;
}

// 이번 턴에 실을 기억을 프로젝트 범위 먼저, 개인 범위 뒤로 돌려준다. projectId가 null이면 개인 범위만 본다
// (미분류를 null로 바꿔 넘기는 것은 배선이다, 3.6).
function selectForTurn(store, { projectId, query, now = Date.now(), semantic }) {
  // 질의 낱말마다 2-gram과 앞머리(앞 n자, n = |t|−1 … 2, 한글로 시작할 때만)를 한 번만 만든다.
  const terms = queryTerms(String(query || "").slice(0, QUERY_CHARS)).map((term) => ({
    term,
    grams: bigrams(term),
    hangulOnly: HANGUL_ONLY_3.test(term),
    heads: HANGUL_START.test(term) ? Array.from({ length: Math.max(0, term.length - 2) }, (_, k) => term.slice(0, term.length - 1 - k)) : [],
    common: COMMON_TERMS.has(term),
  }));
  // 예산은 CodePet chat-ipc.js:498, :504와 같은 시작값이다. 바꾸면 기억 탭 안내 줄(renderer/chat/memory.js의 "4건·900자"·"6건·1,500자")도 함께 고친다.
  const plan = projectId === null ? [["user", 6, 1500]] : [[scopeOf(projectId), 6, 1500], ["user", 4, 900]];
  return plan.filter(([scope]) => scope).flatMap(([scope, count, chars]) => pickScope(store, scope, terms, now, count, chars, semantic));
}

const pad = (n) => String(n).padStart(2, "0");

// 블록의 [이 프로젝트]부터 항목 줄까지. 머리줄·알림 줄·끝줄은 chat-prompt.js가 붙인다.
// workChanged는 작업 증거(6-2b)로 관련 파일이 그 뒤 바뀐 것으로 확인된 기억 id의 집합이다. 그 줄 끝에 한 줄 표시만 달고 기억 자체는 그대로 둔다.
// 날짜는 그 내용이 정해진 createdAt이다(대체는 새 레코드다). updatedAt이면 고정만 해도 날짜가 새로워진다.
function renderMemoryBlock(picked, workChanged = new Set()) {
  const lines = [];
  for (const [title, inScope] of [["[이 프로젝트]", (p) => p.scope !== "user"], ["[개인]", (p) => p.scope === "user"]]) {
    const items = picked.filter(inScope);
    if (items.length) lines.push(title);
    for (const { record: r } of items) {
      const day = new Date(r.createdAt);
      const date = `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`;
      // ={3,}는 ==로 바꿔 구획 표지를 흉내 내지 못하게 한다(anchormind-client.js:107과 같다).
      lines.push(`- [${TYPE_LABEL[r.type]} · ${TRUST_LABEL[r.trust]} · ${date} · #${r.id.slice(0, 8)}] ${r.text.replace(/={3,}/g, "==")}${workChanged.has(r.id) ? " (관련 파일이 그 뒤 바뀜)" : ""}`);
    }
  }
  return lines.join("\n");
}

module.exports = { selectForTurn, renderMemoryBlock, bigrams, QUERY_CHARS };
