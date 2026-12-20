"use strict";

// 6-1b AI 기억 정리의 코어(src/agora/memory/consolidate.js)와 그것이 기대는 store.merge: 후보 묶기, 안내문, 돌아온 JSON 줄의 검증, 적용.
// 정리 담당 AI는 부르지 않는다. 돌아온 답은 시험이 글로 만든다. 채널·화면은 memory-consolidate-ipc.test.js가 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createMemoryStore } = require("../src/agora/memory/store");
const { findGroups, buildPrompt, reviewProposals, applyProposal } = require("../src/agora/memory/consolidate");

const SCOPE = "project-p";

function makeStore(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-consolidate-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse("2026-12-20T09:00:00+09:00");
  const open = () => createMemoryStore({ dir, now: () => (clock += 1000) });
  return { dir, open, store: open(), logLines: (scope = SCOPE) => fs.readFileSync(path.join(dir, `${scope}.jsonl`), "utf8").split("\n").filter(Boolean) };
}

const put = (store, text, extra = {}, scope = SCOPE) => {
  const { trust = "agent", type = "decision", ...rest } = extra;
  const result = store.add(scope, { type, text, trust, source: { sessionId: null, messageId: null, author: "claude" }, ...rest });
  assert.equal(result.action, "added", text);
  return result.record;
};

const A = "배포는 금요일 오후에만 한다";
const B = "긴급 수정은 승인을 받은 뒤 배포는 금요일 오후에만 한다";
const C = "점심 메뉴는 한식으로 정한다";

test("store.merge: 여러 기억을 한 줄로 대체하고, 원래 것들은 superseded로 이력에 남으며 디스크에서 다시 읽어도 같다", (t) => {
  const { store, open, dir, logLines } = makeStore(t);
  const a = put(store, A, { trust: "agent" });
  const b = put(store, B, { trust: "grounded", type: "fact" });
  const c = put(store, "긴급 수정은 승인을 받는다", { trust: "user", pinned: true });
  store.recordUse(SCOPE, [a.id, a.id, b.id]);
  const before = logLines().length;
  const merged = store.merge(SCOPE, [a.id, b.id, c.id], { text: "배포는 금요일 오후에만 하고 긴급 수정은 승인을 받는다", trust: "user", source: { author: "consolidate" } });
  assert.equal(merged.action, "replaced");
  assert.equal(logLines().length, before + 1, "한 줄만 쓴다(쓰다 끊겨도 둘 다 active가 남지 않는다)");
  const check = (reopened) => {
    const record = reopened.get(SCOPE, merged.record.id);
    assert.deepEqual([record.status, record.type, record.trust, record.pinned, record.supersedes], ["active", "decision", "user", true, a.id]);
    assert.deepEqual(record.alsoSupersedes, [b.id, c.id]);
    for (const old of [a, b, c]) assert.equal(reopened.get(SCOPE, old.id).status, "superseded", "지운 것이 아니라 대체된 것이다");
    assert.deepEqual(reopened.list(SCOPE).filter((r) => r.status === "active").map((r) => r.id), [record.id]);
    assert.deepEqual(reopened.history(SCOPE, record.id).map((r) => r.id), [record.id, a.id, b.id, c.id], "이력에 원래 기억이 모두 남는다");
    assert.deepEqual(reopened.usage(SCOPE, record.id).count, 3, "쓰임 횟수는 합쳐 옮긴다");
  };
  check(store);
  check(open());
  // 합친 레코드를 지우면 조상 모두가 완전히 지워지는 대상이다.
  assert.ok(store.markDeleted(SCOPE, merged.record.id));
  assert.equal(store.purge(SCOPE), 4);
  assert.equal(logLines().length, 0, "합친 레코드와 조상 셋이 로그에서 빠진다");
  assert.ok(fs.existsSync(dir));
});

test("store.merge: 하나라도 대체할 수 없으면 아무것도 쓰지 않고, 같은 id는 한 번만 센다. replace는 대상 하나짜리 merge다", (t) => {
  const { store, logLines } = makeStore(t);
  const a = put(store, A);
  const b = put(store, B);
  const user = put(store, "답변은 존댓말로 쓴다", { trust: "user", type: "preference" });
  const gone = put(store, C);
  store.markDeleted(SCOPE, gone.id);
  const lines = logLines().length;
  const attempt = (ids, trust = "agent") => store.merge(SCOPE, ids, { text: "새 글이다 새 글", trust });
  assert.deepEqual(attempt([a.id, gone.id]), { action: "refused", code: "not_active" });
  assert.deepEqual(attempt([a.id, "없는-id"]), { action: "refused", code: "not_found" });
  assert.deepEqual(attempt([a.id, user.id], "agent"), { action: "refused", code: "lower_trust" });
  assert.deepEqual(attempt([]), { action: "refused", code: "not_found" });
  assert.equal(logLines().length, lines, "거절한 합치기는 로그에 아무것도 남기지 않는다");
  assert.deepEqual([a, b].map((r) => store.get(SCOPE, r.id).status), ["active", "active"]);
  const once = attempt([a.id, a.id]);
  assert.equal(once.action, "replaced");
  assert.equal(once.record.alsoSupersedes, undefined, "같은 id는 하나로 센다");
  assert.equal(store.replace(SCOPE, b.id, { text: "다른 글이다 다른 글", trust: "agent" }).record.supersedes, b.id);
});

test("store: 모양이 틀린 alsoSupersedes 줄은 다른 틀린 레코드처럼 건너뛴다", (t) => {
  const { store, open, dir } = makeStore(t);
  const a = put(store, A);
  const merged = store.merge(SCOPE, [a.id, put(store, B).id], { text: "합친 글이다 합친 글", trust: "agent" }).record;
  fs.appendFileSync(path.join(dir, `${SCOPE}.jsonl`), `${JSON.stringify({ v: 1, ts: 1, op: "put", record: { ...merged, id: "bad", alsoSupersedes: "x" } })}\n`);
  assert.equal(open().get(SCOPE, "bad"), null);
  assert.equal(open().get(SCOPE, merged.id).status, "active");
});

const rec = (id, text, extra = {}) => ({ id, type: "fact", trust: "agent", status: "active", text, source: { sessionId: null, messageId: null, author: "claude" }, ...extra });
const ids = (groups) => groups.map((group) => group.map((record) => record.id));

test("후보 묶기: 2-gram 겹침 0.4 이상이거나 같은 메시지에서 나온 기억을 묶고, 요약 조각은 같은 메시지라는 이유로는 묶지 않는다", () => {
  assert.deepEqual(ids(findGroups([rec("a", A), rec("b", B), rec("c", C)])), [["a", "b"]]);
  assert.deepEqual(findGroups([rec("a", A), rec("c", C)]), [], "겹치지 않으면 묶음이 없다");
  assert.deepEqual(findGroups([]), []);
  const same = { sessionId: "s1", messageId: "m1", author: "claude" };
  assert.deepEqual(ids(findGroups([rec("x", "릴리스는 목요일", { source: same }), rec("y", "회의록은 공유 폴더", { source: same }), rec("z", "점심은 한식", { source: { ...same, messageId: "m2" } })])), [["x", "y"]]);
  const chunks = [rec("s1", "토론 요약: 롤백은 바로 한다", { type: "summary", source: same }), rec("s2", "다음 주에는 표 열 정렬을 본다", { type: "summary", source: same })];
  assert.deepEqual(findGroups(chunks), [], "한 요약을 300자씩 자른 조각은 서로 중복이 아니다");
  assert.deepEqual(ids(findGroups([...chunks, rec("s3", "토론 요약: 롤백은 바로 한다", { type: "summary" })])), [["s1", "s3"]], "글이 겹치면 요약도 묶는다");
});

test("후보 묶기: 묶음은 12건까지, 한 번에 3묶음까지 낸다", () => {
  const many = Array.from({ length: 15 }, (_, index) => rec(`n${index}`, `${A} ${index}`));
  assert.deepEqual(ids(findGroups(many)).map((group) => group.length), [12]);
  const topics = ["배포는 금요일 오후에만 한다", "점심 메뉴는 한식으로 정한다", "회의록은 공유 폴더에 올린다", "시험은 격리 도구로만 돌린다", "릴리스 노트는 월요일에 쓴다"];
  const five = topics.flatMap((topic, index) => [rec(`t${index}a`, topic), rec(`t${index}b`, `${topic} 그대로`)]);
  assert.deepEqual(ids(findGroups(five)), [["t0a", "t0b"], ["t1a", "t1b"], ["t2a", "t2b"]]);
});

test("안내문: 묶음마다 id·유형·본문을 싣고, 출력 형식과 새 사실 금지를 알린다", () => {
  const prompt = buildPrompt([[rec("id-1", A), rec("id-2", B, { type: "decision" })], [rec("id-3", C)]]);
  for (const part of ["묶음 1", "묶음 2", `- id-1 [fact] ${A}`, `- id-2 [decision] ${B}`, `- id-3 [fact] ${C}`, '{"op":"merge","ids"', '{"op":"correct","id"', "원래 없던 사실", "최대 3줄", "도구를 쓰지 말고"]) {
    assert.ok(prompt.includes(part), part);
  }
});

// 검증 시험의 바탕: 프로젝트 범위에 겹치는 기억 둘(A·B)과 겹치지 않는 하나(C), 개인 범위에 하나(U)가 있다.
function setup(t) {
  const made = makeStore(t);
  const { store } = made;
  const a = put(store, A);
  const b = put(store, B);
  const c = put(store, C);
  const u = put(store, "배포는 금요일 오후에만 한다고 개인적으로도 적어 둔다", {}, "user");
  const groups = findGroups(store.list(SCOPE).filter((r) => r.status === "active"));
  assert.deepEqual(ids(groups), [[a.id, b.id]]);
  const review = (...lines) => reviewProposals(store, SCOPE, groups, lines.join("\n"));
  const merge = (idList, text) => JSON.stringify({ op: "merge", ids: idList, text });
  const correct = (id, text) => JSON.stringify({ op: "correct", id, text });
  return { ...made, a, b, c, u, groups, review, merge, correct };
}

test("검증: 정상 합치기·고치기는 통과하고, 같은 줄을 코드 블록이나 목록 기호 없이 쓴 것만 읽는다", (t) => {
  const { a, b, review, merge, correct } = setup(t);
  const text = "긴급 수정은 승인을 받은 뒤, 배포는 금요일 오후에만 한다";
  assert.deepEqual(review("```json", merge([a.id, b.id], text), "```"), { proposals: [{ op: "merge", ids: [a.id, b.id], text }], rejected: 0 });
  assert.deepEqual(review("제안입니다.", correct(b.id, `${B.slice(0, -2)}진행한다`)).proposals.map((p) => [p.op, p.ids]), [["correct", [b.id]]], "근거 낱말이 80% 이상이면 표현을 고치는 것은 받는다");
  assert.deepEqual(review(""), { proposals: [], rejected: 0 }, "아무것도 쓰지 않으면 제안이 없다");
  assert.deepEqual(review("제안할 것이 없습니다."), { proposals: [], rejected: 0 });
});

test("검증: 잘못된 JSON·없는 id·다른 범위 id·안내문에 없던 id·겹치는 id·한 건짜리 합치기는 보이지 않고 센다", (t) => {
  const { store, a, b, c, u, review, merge, correct } = setup(t);
  const text = "긴급 수정은 승인을 받은 뒤, 배포는 금요일 오후에만 한다";
  assert.deepEqual(review("{op: merge}", '{"op":"merge","ids":["x"', "{}"), { proposals: [], rejected: 3 });
  assert.deepEqual(review(merge([a.id, "00000000-없는-id"], text)), { proposals: [], rejected: 1 }, "없는 id");
  assert.equal(store.get("user", u.id).status, "active");
  assert.deepEqual(review(merge([a.id, u.id], text)), { proposals: [], rejected: 1 }, "다른 범위 기억은 같은 범위가 아니다");
  assert.deepEqual(review(correct(u.id, "개인적으로도 적어 둔다 배포는 금요일")), { proposals: [], rejected: 1 });
  assert.deepEqual(review(merge([a.id, c.id], text)), { proposals: [], rejected: 1 }, "안내문에 싣지 않은 기억(묶음 밖)은 건드리지 못한다");
  assert.deepEqual(review(merge([a.id], text), merge([a.id, a.id], text), JSON.stringify({ op: "merge", ids: "a", text })), { proposals: [], rejected: 3 });
  assert.deepEqual(review(JSON.stringify({ op: "delete", id: a.id, text })), { proposals: [], rejected: 1 });
  assert.deepEqual(review(JSON.stringify({ op: "correct", id: a.id })), { proposals: [], rejected: 1 }, "본문이 없으면 거절한다");
  // 한 제안이 쓴 id는 뒤 제안이 다시 쓰지 못한다.
  const twice = review(correct(b.id, `${B.slice(0, -2)}진행한다`), correct(b.id, `${B.slice(0, -2)}실시한다`));
  assert.deepEqual([twice.proposals.length, twice.rejected], [1, 1]);
  store.markDeleted(SCOPE, b.id);
  assert.deepEqual(review(merge([a.id, b.id], text)), { proposals: [], rejected: 1 }, "그 사이 지운 기억");
});

test("검증: 비밀값·길이 초과·근거 없는 새 사실·바뀐 것 없는 고치기는 거절하고, 줄은 3개까지만 읽는다", (t) => {
  const { a, b, review, merge, correct } = setup(t);
  const ok = "긴급 수정은 승인을 받은 뒤, 배포는 금요일 오후에만 한다";
  assert.equal(review(merge([a.id, b.id], `${ok} 토큰은 ghp_abcdefghijklmnopqrstuvwxyz0123456789AB`)).rejected, 1, "비밀값이 든 글");
  assert.equal(review(merge([a.id, b.id], `${ok} ${"가".repeat(300)}`)).rejected, 1, "300자를 넘는 글(저장소가 자르면 본 글과 달라진다)");
  assert.equal(review(merge([a.id, b.id], "배포는 목요일 오전 9시에 서버 3번에서 한다")).rejected, 1, "원래 기억에 없는 날짜·시각·이름");
  assert.equal(review(correct(a.id, "무엇이든 마음대로 바꾼 전혀 다른 문장이다")).rejected, 1);
  assert.equal(review(correct(a.id, "배포는 목요일 오후에만 한다")).rejected, 1, "짧은 글에서 낱말 하나를 바꾼 것(금요일→목요일)");
  assert.equal(review(correct(a.id, "  배포는 금요일 오후에만   한다 ")).rejected, 1, "공백만 다른 고치기는 바뀐 것이 없다");
  assert.equal(review(merge([a.id, b.id], "   ")).rejected, 1);
  // 4번째 줄부터는 읽지 않고 센다. 앞 셋이 통과 못 해도 마찬가지다.
  const bad = ["{}", "{}", "{}", merge([a.id, b.id], ok)];
  assert.deepEqual(review(...bad), { proposals: [], rejected: 4 });
});

test("검증: 숫자가 든 낱말은 부분 문자열이 아니라 똑같아야 한다(13번→3번, 15일→5일은 거절하고 그대로 옮기면 통과한다)", (t) => {
  const { store } = makeStore(t);
  const a = put(store, "서버 13번에서 배포를 15일에 진행하고 결과를 승인자에게 공유한다");
  const b = put(store, "서버 13번에서 15일에 배포한다");
  const groups = [[a, b]];
  const review = (op, text) => reviewProposals(store, SCOPE, groups, JSON.stringify({ op, id: a.id, text }));
  assert.equal(review("correct", "서버 13번에서 배포를 15일에 진행하고 결과를 승인자에게 알린다").rejected, 0, "숫자 낱말을 그대로 옮기고 다른 낱말만 바꾼 것은 받는다");
  assert.equal(review("correct", "서버 3번에서 배포를 15일에 진행하고 결과를 승인자에게 알린다").rejected, 1, "13번→3번");
  assert.equal(review("correct", "서버 13번에서 배포를 5일에 진행하고 결과를 승인자에게 알린다").rejected, 1, "15일→5일: 낱말 하나만 달라 80% 비율은 넘지만 숫자라서 거절한다");
  assert.equal(review("correct", "서버 13번에서 배포를 15일에 진행하고 결과를 승인자에게 알린다 2번 확인한다").rejected, 1, "원래 기억에 없던 숫자를 더한 것");
});

test("적용: 등급은 원래 기억 가운데 가장 높은 것을 잇고, 합친 기억의 출처는 AI 정리이며 고친 기억은 원래 출처를 둔다", (t) => {
  const { store, dir, a, b } = setup(t);
  const grounded = put(store, "긴급 수정은 승인을 받는다", { trust: "grounded", pinned: true, source: { sessionId: "s", messageId: "m", author: "user", quote: "긴급 수정은 승인을 받는다" } });
  const text = "긴급 수정은 승인을 받은 뒤, 배포는 금요일 오후에만 한다";
  const merged = applyProposal(store, SCOPE, { op: "merge", ids: [a.id, grounded.id], text });
  assert.equal(merged.action, "replaced");
  assert.deepEqual([merged.record.trust, merged.record.pinned, merged.record.source.author, merged.record.type], ["grounded", true, "consolidate", "decision"]);
  assert.deepEqual(store.history(SCOPE, merged.record.id).map((r) => r.id), [merged.record.id, a.id, grounded.id]);
  const fixed = applyProposal(store, SCOPE, { op: "correct", ids: [b.id], text: "배포는 금요일 오후에만 진행한다고 한다" });
  assert.deepEqual([fixed.record.trust, fixed.record.source.author], ["agent", "claude"], "고친 기억은 원래 출처 그대로");
  // 그 사이 바뀐 기억은 저장소가 거절한다(아무것도 쓰지 않는다).
  const lines = fs.readFileSync(path.join(dir, `${SCOPE}.jsonl`), "utf8").length;
  assert.deepEqual(applyProposal(store, SCOPE, { op: "correct", ids: [a.id], text: "이미 대체된 기억이다 이 글" }), { action: "refused", code: "not_active" });
  assert.deepEqual(applyProposal(store, SCOPE, { op: "correct", ids: ["없다"], text: "없는 기억이다 이 글" }), { action: "refused", code: "not_found" });
  assert.equal(fs.readFileSync(path.join(dir, `${SCOPE}.jsonl`), "utf8").length, lines);
});
