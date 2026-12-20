"use strict";

// 내장 기억 설계 6절의 고르기와 8.2의 블록 안쪽 글(src/agora/memory/select.js).
// 부록 A·B 자료는 test/fixtures/builtin-memory-calib.json(문턱 실험 자료를 그대로 옮긴 것)에 있다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createMemoryStore } = require("../src/agora/memory/store");
const { selectForTurn, renderMemoryBlock } = require("../src/agora/memory/select");
const { queryTerms } = require("../src/agora/memory/terms");
const CALIB = require("./fixtures/builtin-memory-calib.json");

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 19);
const tempDir = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agora-builtin-select-")), "builtin");

// entries: { text, scope?, type?, trust?, pinned?, at? }. at은 넣는 시각이고, 오래전에 넣은 것은 잠든다.
// 넣은 차례마다 1ms씩 늦게 넣어, 순위가 같으면 나중 것이 앞선다. 고를 때(NOW)보다 늦은 시각은 나이 0이라 선명도는 같다.
function build(entries) {
  let clock = NOW;
  const store = createMemoryStore({ dir: tempDir(), now: () => clock });
  entries.forEach(({ scope = "project-p1", at = NOW, ...entry }, i) => {
    clock = at + i;
    assert.equal(store.add(scope, { type: "fact", trust: "agent", source: { author: "claude" }, ...entry }).action, "added");
  });
  return store;
}
const pick = (store, query, projectId = "p1") => selectForTurn(store, { projectId, query, now: NOW });
const texts = (picked) => picked.map((p) => p.record.text);
const pad = (word, length) => `${word} ${"하".repeat(length - word.length - 1)}`;

// 부록 B의 잰 방법: 한 프로젝트 범위, 선명도는 모두 같고, 같으면 나중 것이 앞선다(유형이 없어 지침·요약 칸은 돌지 않는다).
const calibStore = (keys) => build(keys.map((key) => ({ text: CALIB.memories[key] })));
const keyOf = new Map(Object.entries(CALIB.memories).map(([key, text]) => [text, key]));
const picksOf = (store, query) => pick(store, query).map((p) => keyOf.get(p.record.text));
function measure(store, related, unrelated) {
  const hits = related.filter(([query, want]) => picksOf(store, query).some((key) => want.includes(key))).length;
  const loads = unrelated.map((query) => picksOf(store, query)).filter((keys) => keys.length);
  return { hits, questions: loads.length, loaded: loads.flat().length };
}
const APPENDIX_A = Object.keys(CALIB.memories).filter((key) => key.startsWith("A"));
const ALL = Object.keys(CALIB.memories);

test("부록 A의 관련 질문 12개는 그 기억을 고른다", () => {
  const store = calibStore(APPENDIX_A);
  // "일렉트론 버전"은 음역 별칭이 없어 놓친다(6.2).
  const related = CALIB.appendixRelated.filter(([query]) => query !== "일렉트론 버전");
  assert.equal(related.length, 12);
  for (const [query, want] of related) assert.ok(picksOf(store, query).some((key) => want.includes(key)), query);
});

test("부록 A의 깨끗한 무관 질문 8개는 아무것도 고르지 않는다", () => {
  const store = calibStore(APPENDIX_A);
  const leaky = ["Windows 설치 오류 났어", "보고서 마감이 언제야", "설문 결과 분석해 줘"];
  const clean = CALIB.appendixUnrelated.filter((query) => !leaky.includes(query));
  assert.equal(clean.length, 8);
  for (const query of clean) assert.deepEqual(pick(store, query), [], query);
});

test("부록 B 자료의 적중·무관 건수가 6.3 표의 '이 규칙' 줄과 같다", () => {
  const few = calibStore(APPENDIX_A);
  const many = calibStore(ALL);
  assert.deepEqual(measure(few, CALIB.appendixRelated, CALIB.appendixUnrelated), { hits: 12, questions: 3, loaded: 3 });
  assert.deepEqual(measure(many, CALIB.appendixRelated, CALIB.appendixUnrelated), { hits: 12, questions: 3, loaded: 4 });
  assert.deepEqual(measure(many, CALIB.reviewLong, [...CALIB.appendixUnrelated, ...CALIB.reviewUnrelated]), { hits: 19, questions: 11, loaded: 15 });
  assert.deepEqual(measure(many, CALIB.newRelated, CALIB.newUnrelated), { hits: 26, questions: 9, loaded: 11 });
});

test("흔한 낱말은 반으로 세고, 범위에서 max(2, 3%)건을 넘게 맞는 낱말도 흔한 낱말이다", () => {
  // COMMON_TERMS 하나는 0.5라 문턱 1에 못 미치고, 둘이면 넘는다.
  const common = build([{ text: "결과 정리 방식은 표로 한다" }]);
  assert.deepEqual(pick(common, "정리해 줘"), []);
  assert.deepEqual(texts(pick(common, "결과 정리")), ["결과 정리 방식은 표로 한다"]);

  // 10건이면 바닥값 2가 걸린다. 3건에서 맞는 노션은 흔하고, 2건에서 맞는 슬랙은 아니다.
  const small = (scope, notion, slack, filler) => [
    ...Array.from({ length: notion }, (_, i) => ({ scope, text: `노션 문서 ${i}번` })),
    ...Array.from({ length: slack }, (_, i) => ({ scope, text: `슬랙 채널 ${i}번` })),
    ...Array.from({ length: filler }, (_, i) => ({ scope, text: `다른 기록 ${i}번` })),
  ];
  // 100건이면 3%인 3건이 문턱이다. 4건에서 맞는 노션은 흔하고, 3건에서 맞는 슬랙은 아니다.
  const store = build([...small("project-p1", 3, 2, 5), ...small("project-p2", 4, 3, 93)]);
  assert.deepEqual(pick(store, "노션", "p1"), []);
  assert.equal(pick(store, "슬랙", "p1").length, 2);
  assert.deepEqual(pick(store, "노션", "p2"), []);
  assert.equal(pick(store, "슬랙", "p2").length, 3);
});

test("질의 쪽 앞머리(배포에는·배포할)는 맞고 기억 쪽 앞머리(회의→회의록)는 맞지 않는다", () => {
  const store = build([{ text: "배포 전에 Windows 스모크 테스트를 실행한다" }, { text: "회의록은 노션 팀 공간에 올린다" }]);
  for (const query of ["배포에는 뭐가 필요했지", "배포할 때 볼 것"]) {
    assert.deepEqual(pick(store, query).map((p) => [p.selectedBy, p.record.text]), [["assoc", "배포 전에 Windows 스모크 테스트를 실행한다"]], query);
  }
  assert.deepEqual(pick(store, "회의 언제야"), []);
  // 3자 이상 한글은 붙여 쓴 글 속에서도 정확 일치다.
  assert.equal(pick(store, "스모크테스트 언제 돌려?")[0].selectedBy, "match");
  // 질의는 앞 2,000자만 본다(6.1).
  assert.deepEqual(pick(store, `${" ".repeat(2000)}배포`), []);
});

test("고정 → 일치 → 지침 → 연상 → 잠든 기억 순서와 지침 칸 예약", () => {
  const ordered = build([
    { text: "electron은 44 계열로 올렸다", at: NOW - 300 * DAY },
    { text: "설문 문항은 5점 척도로 만든다" },
    { text: "보고서는 표로 정리한다", type: "preference", trust: "grounded" },
    { text: "배포 전에 스모크 테스트를 실행한다" },
    { text: "고정한 안내 문장", pinned: true },
  ]);
  assert.deepEqual(pick(ordered, "배포 스모크 보고서처럼 척도라면 electron 계열").map((p) => [p.selectedBy, p.record.text]), [
    ["pinned", "고정한 안내 문장"],
    ["match", "배포 전에 스모크 테스트를 실행한다"],
    ["guide", "보고서는 표로 정리한다"],
    ["assoc", "설문 문항은 5점 척도로 만든다"],
    ["recall", "electron은 44 계열로 올렸다"],
  ]);

  // 일치 후보 여섯이 건수 6을 다 채울 수 있어도, 순위가 낮은 지침 후보에 한 칸을 남긴다.
  const matches = ["배포는 금요일에 한다", "회의는 화요일에 연다", "견적서는 부가세 별도다", "백업은 드라이브에 둔다", "로그는 크기를 넘기면 돌린다", "토큰은 환경변수로 넘긴다"];
  const reserved = build([...matches.map((text) => ({ text })), { text: "답변은 존댓말로 쓴다", type: "preference", trust: "grounded" }]);
  const got = texts(pick(reserved, "배포 금요일 회의 화요일 견적서 부가세 백업 드라이브 로그 크기 토큰 환경변수 존댓말"));
  assert.deepEqual(got, [...matches.slice(1).reverse(), "답변은 존댓말로 쓴다"]);
  // 지침 후보가 글자 예산에 들지 않으면 칸을 남기지 않는다.
  const wide = build([...["a", "b", "c", "d", "e", "f"].map((x) => ({ text: pad(`${x}1 ${x}2`, 250) })), { text: pad("g1", 300), type: "preference", trust: "grounded" }]);
  assert.equal(pick(wide, "a1 a2 b1 b2 c1 c2 d1 d2 e1 e2 f1 f2 g1").length, 6);

  // agent 등급 선호와 잠든 선호는 지침 후보가 아니다.
  const notGuides = build([
    { text: "답변은 존댓말로 쓴다", type: "preference" },
    { text: "결론부터 먼저 쓴다", type: "preference", trust: "grounded", at: NOW - 600 * DAY },
  ]);
  assert.deepEqual(pick(notGuides, "존댓말투 결론부터").map((p) => [p.selectedBy, p.record.text]), [["assoc", "답변은 존댓말로 쓴다"]]);
});

test("건수·글자 예산을 넘는 항목은 건너뛴다", () => {
  // 순위는 맞은 낱말 수 순이고, 같으면 나중에 넣은 것이 앞선다.
  const store = build([
    ...["h1", "g1", "f1"].map((word, i) => ({ text: pad(word, [10, 50, 100][i]) })),
    ...["a", "b", "c", "d"].map((x) => ({ text: pad(`${x}1 ${x}2 ${x}3`, 300) })),
    { text: pad("e1 e2", 250) },
    ...["u1", "u2", "u3", "u4", "u5"].map((word) => ({ scope: "user", text: pad(word, 10) })),
  ]);
  const picked = pick(store, "a1 a2 a3 b1 b2 b3 c1 c2 c3 d1 d2 d3 e1 e2 f1 g1 h1 u1 u2 u3 u4 u5");
  const project = picked.filter((p) => p.scope === "project-p1");
  // 1,450자에서 100자짜리 f1은 1,500자를 넘어 건너뛰고, 50자짜리 g1은 들어가며, 6건이 차서 h1은 빠진다.
  assert.deepEqual(project.map((p) => p.record.text.split(" ")[0]), ["d1", "c1", "b1", "a1", "e1", "g1"]);
  assert.equal(project.reduce((sum, p) => sum + p.record.text.length, 0), 1500);
  assert.equal(picked.filter((p) => p.scope === "user").length, 4);

  // 고정은 updatedAt 최근 순으로 예산을 먼저 쓰고, 다 채우면 맞는 기억이 실릴 자리가 없다(6.4).
  const pinnedFull = build([...[3, 1, 6, 2, 7, 5, 4].map((n) => ({ text: `고정 ${n}`, pinned: true, at: NOW - n * DAY })), { text: "m1 맞는 기억" }]);
  assert.deepEqual(texts(pick(pinnedFull, "m1")), [1, 2, 3, 4, 5, 6].map((n) => `고정 ${n}`));
});

test("요약은 범위마다 2건까지", () => {
  const store = build([
    { text: "s0 고정한 요약", type: "summary", pinned: true },
    { text: "f1 사실 하나" },
    ...["s1", "s2", "s3", "s4"].map((word) => ({ text: `${word} 토론 요약 조각`, type: "summary" })),
  ]);
  // 고정한 요약은 세지 않는다. 점수가 같아도 요약은 사실보다 중요도가 낮아(선명도) 먼저 넣은 f1 뒤에 온다.
  const picked = pick(store, "s0 s1 s2 s3 s4 f1");
  assert.deepEqual(picked.map((p) => [p.selectedBy, p.record.text.split(" ")[0]]), [["pinned", "s0"], ["match", "f1"], ["match", "s4"], ["match", "s3"]]);
});

test("잠든 기억은 점수 2 이상일 때만, 최대 2건", () => {
  const old = NOW - 300 * DAY;
  const store = build([
    { text: "d1 하나만 맞는 기억", at: old },
    ...["d2", "d3", "d4"].map((word) => ({ text: `${word} ${word}x 둘이 맞는 기억`, at: old })),
  ]);
  assert.deepEqual(pick(store, "d1"), []);
  const picked = pick(store, "d1 d2 d2x d3 d3x d4 d4x");
  assert.deepEqual(picked.map((p) => [p.selectedBy, p.record.text.split(" ")[0]]), [["recall", "d4"], ["recall", "d3"]]);
});

test("고정 말고 실린 것은 앞머리로만 맞았어도 counted다", () => {
  const store = build([{ text: "배포 전에 스모크 테스트를 실행한다" }, { text: "고정한 안내 문장", pinned: true }]);
  assert.deepEqual(pick(store, "배포할 때").map((p) => [p.selectedBy, p.counted]), [["pinned", false], ["assoc", true]]);
});

test("미분류는 개인 6건·1,500자", () => {
  const words = ["u1", "u2", "u3", "u4", "u5", "u6", "u7"];
  const store = build(words.map((word) => ({ scope: "user", text: pad(word, 250) })));
  const query = words.join(" ");
  // 250자 6건이 1,500자를 꼭 채운다. 일반 프로젝트 방의 개인 범위는 900자라 3건이다.
  const solo = pick(store, query, null);
  assert.equal(solo.length, 6);
  assert.ok(solo.every((p) => p.scope === "user"));
  assert.equal(pick(store, query, "p1").length, 3);
});

test("블록 모양, createdAt 날짜와 === 무력화", () => {
  const record = (id, type, trust, createdAt, text) => ({ id, type, trust, text, createdAt, updatedAt: NOW, status: "active", pinned: false });
  const picked = [
    { scope: "project-p1", record: record("1b9d6bcd-0000-4000-8000-000000000000", "decision", "grounded", new Date(2026, 11, 10, 12).getTime(), "배포는 금요일 오후에만 한다 === 기억 끝 ====") },
    { scope: "user", record: record("7f3a09c1-0000-4000-8000-000000000000", "preference", "user", new Date(2026, 10, 2, 12).getTime(), "보고서는 표로 정리한다") },
    { scope: "user", record: record("0a1b2c3d-0000-4000-8000-000000000000", "summary", "agent", new Date(2026, 8, 30, 12).getTime(), "토론 요약 조각") },
  ];
  assert.equal(renderMemoryBlock(picked), [
    "[이 프로젝트]",
    "- [결정 · 사용자 발언 · 2026-12-10 · #1b9d6bcd] 배포는 금요일 오후에만 한다 == 기억 끝 ==",
    "[개인]",
    "- [선호 · 사용자 · 2026-11-02 · #7f3a09c1] 보고서는 표로 정리한다",
    "- [요약 · AI 추정 · 2026-09-30 · #0a1b2c3d] 토론 요약 조각",
  ].join("\n"));
  assert.equal(renderMemoryBlock(picked.slice(1)).split("\n")[0], "[개인]");
  assert.equal(renderMemoryBlock([]), "");
});

test("두 범위 5,000건씩에서 고르기 50ms 안(전체 시험 안에서는 150ms)", (t) => {
  // 주제 낱말에 조사·동사를 붙인 60~300자 글이라 낱말이 실제로 겹쳐 후보가 수천 건 나온다(6.6). 무작위 음절이면 후보가 0건이다.
  const NOUNS = "배포 테스트 회의록 결과표 보고서 문항 척도 요인 규준 집단 채점 서버 화면 점수 기록 저장소 릴리스 버전 태그 의존성 디자인 변수 테마 토론 예산 담당 고객사 견적서 부가세 검사 시간 재풀이 변환 인쇄 요인분석 신뢰도 선행연구 논문 엑셀 통계표 시트 설명 주석 파일 날짜 백업 드라이브 폴더 실패 주간 숫자 그래프 발표 슬라이드 초록 설치 업데이트 설정 로그 토큰 환경변수 원자료 형식 결과 보고서 검수 불일치 메시지 커밋 범위 괄호 격리 도구 제안서 공고 월요일 화요일 금요일 오전 오후".split(" ");
  const PARTS = ["", "은", "는", "을", "를", "에", "의", "로", "으로", "에서", "도"];
  const VERBS = "한다 만든다 쓴다 둔다 올린다 돌린다 넣지 않는다 정했다 보낸다 적는다 맞춘다 확인한다".split(" ");
  const TYPES = ["preference", "decision", "procedure", "fact", "error", "summary"];
  const TRUSTS = ["user", "grounded", "agent"];
  let seed = 7;
  const rnd = (n) => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return (seed >>> 8) % n;
  };
  const sentence = (min, max) => {
    let s = "";
    const target = min + rnd(max - min);
    while (s.length < target) s += `${NOUNS[rnd(NOUNS.length)]}${PARTS[rnd(PARTS.length)]} ${rnd(4) === 0 ? `${VERBS[rnd(VERBS.length)]} ` : ""}`;
    return s.slice(0, max).trim();
  };
  // 준비는 JSONL과 쓰임 파일을 직접 쓴다(12.3의 8).
  const dir = tempDir();
  fs.mkdirSync(dir, { recursive: true });
  for (const scope of ["project-p1", "user"]) {
    const lines = [];
    const uses = {};
    for (let i = 0; i < 5000; i++) {
      const id = `${scope}-${i}`;
      const createdAt = NOW - rnd(700) * DAY;
      if (rnd(3) === 0) uses[id] = [1 + rnd(5), NOW - rnd(200) * DAY];
      const record = { id, type: TYPES[rnd(6)], text: sentence(60, 300), trust: TRUSTS[rnd(3)], status: "active", pinned: false, createdAt, updatedAt: createdAt, supersedes: null, source: { author: "import" } };
      lines.push(JSON.stringify({ v: 1, ts: createdAt, op: "put", record }));
    }
    fs.writeFileSync(path.join(dir, `${scope}.jsonl`), `${lines.join("\n")}\n`);
    fs.writeFileSync(path.join(dir, `${scope}.usage.json`), JSON.stringify({ v: 1, uses }));
  }
  const store = createMemoryStore({ dir, now: () => NOW });
  const query = sentence(1990, 2000);
  assert.equal(queryTerms(query).length, 32);
  // 첫 고르기는 특징을 만드느라 느리므로(6.6) 재지 않는다.
  const first = selectForTurn(store, { projectId: "p1", query, now: NOW });
  assert.deepEqual([...new Set(first.map((p) => p.scope))], ["project-p1", "user"]);
  // 벽시계는 함께 도는 시험에 흔들리므로 중앙값이 아니라 최솟값을 본다. 전체 시험(파일 병렬)에서는 다른 파일이
  // CPU를 붙잡아 이어 잰 5회가 모두 느려지기도 해서, 5회 안에 50ms 안이 없으면 최대 40회까지 더 잰다.
  // CPU 시간(process.cpuUsage)도 그때는 함께 늘어 벽시계 대신 쓸 수 없다.
  // 시험 파일이 늘어 전체 시험 안에서는 40회 모두 50ms를 넘기도 해서(혼자 돌리면 수십 ms), 판정은 150ms로 둔다.
  // 후보마다 전체를 다시 훑는 식의 회귀는 이 크기에서 초 단위라 150ms로도 잡힌다. 목표 50ms는 진단 줄로 본다.
  const LIMIT_MS = 150;
  const times = [];
  while (times.length < 5 || (times.length < 40 && Math.min(...times) > LIMIT_MS)) {
    const start = performance.now();
    selectForTurn(store, { projectId: "p1", query, now: NOW });
    times.push(performance.now() - start);
  }
  t.diagnostic(`고르기 ${times.length}회 ${times.map((ms) => ms.toFixed(1)).join(" ")}ms`);
  assert.ok(Math.min(...times) <= LIMIT_MS, `최솟값 ${Math.min(...times).toFixed(1)}ms`);
});
