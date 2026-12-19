"use strict";

// 내장 기억의 쓰기 입구(설계 3.4, 4절, 5.1~5.3, src/agora/memory/intake.js).
const test = require("node:test");
const assert = require("node:assert/strict");

const { REMEMBER_GUIDE, splitRememberFields, acceptRemembered } = require("../src/agora/memory/intake");
const { parseRememberLines } = require("../src/chat/control-output");

// intake가 부르는 store 메서드(find·add·replace)를 설계 3.1의 판정 그대로 흉내 낸다. intake.js가 store.js를 부르지 않는 이음매를
// 시험에서도 지키려는 것이다. 가리기·길이는 흉내 내지 않는다(store 시험이 본다). 레코드에 범위(scope)를 달아 어느 범위에 썼는지 본다.
const RANK = { agent: 1, grounded: 2, user: 3 };
const norm = (text) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

function fakeStore({ readOnly = [] } = {}) {
  const rows = [];
  const calls = [];
  const live = (scope) => rows.filter((row) => row.scope === scope && row.status === "active" && !rows.some((other) => other.supersedes === row.id));
  // 지운 글과 지운 기억의 옛 판(대체 조상)의 글도 지운 글이다(store.js의 deletedTexts).
  const isDeletedText = (scope, text) => rows.some((row) => {
    if (row.scope !== scope || row.status !== "deleted") return false;
    for (let at = row; at; at = rows.find((other) => other.id === at.supersedes)) if (norm(at.text) === norm(text)) return true;
    return false;
  });
  const store = {
    calls,
    seed: (scope, fields) => rows.push({ scope, type: "preference", trust: "user", status: "active", supersedes: null, ...fields }),
    find: (scope, prefix) => live(scope).filter((row) => row.id.startsWith(prefix)),
    add(scope, input) {
      calls.push(["add", scope]);
      if (readOnly.includes(scope)) return { action: "refused", code: "read_only" };
      const same = live(scope).find((row) => norm(row.text) === norm(input.text));
      if (same && RANK[input.trust] > RANK[same.trust]) {
        const result = store.replace(scope, same.id, input);
        return result.action === "refused" ? result : { action: "raised", record: result.record };
      }
      if (same) return { action: "deduped", record: same };
      if (input.trust !== "user" && isDeletedText(scope, input.text)) return { action: "refused", code: "deleted" };
      const record = { scope, id: `new-${rows.length}`, status: "active", supersedes: null, ...input };
      rows.push(record);
      return { action: "added", record };
    },
    replace(scope, id, input) {
      calls.push(["replace", scope, id]);
      if (readOnly.includes(scope)) return { action: "refused", code: "read_only" };
      const target = live(scope).find((row) => row.id === id);
      if (!target) return { action: "refused", code: rows.some((row) => row.id === id) ? "not_active" : "not_found" };
      if (RANK[input.trust] < RANK[target.trust]) return { action: "refused", code: "lower_trust" };
      if (input.trust !== "user" && isDeletedText(scope, input.text)) return { action: "refused", code: "deleted" };
      const record = { ...target, ...input, id: `new-${rows.length}`, supersedes: id };
      rows.push(record);
      return { action: "replaced", record };
    },
  };
  return store;
}

const SOURCE = { sessionId: "s1", messageId: "m9", author: "claude" };
const said = (...texts) => texts.map((text, index) => ({ id: `u${index}`, text }));

// 줄 하나를 받아들인 결과. type은 parseRememberLines가 내는 영어 이름이다.
function accept(store, type, content, { projectId = "p1", userMessages = [] } = {}) {
  return acceptRemembered(store, { projectId, items: [{ type, content }], userMessages, source: SOURCE })[0];
}

test("확장 칸을 오른쪽부터 떼고 순서는 자유이며, 받지 않는 범위·대체 값은 떼고 버린다", () => {
  assert.deepEqual(splitRememberFields("보고서는 표로 정리한다"), { text: "보고서는 표로 정리한다", quote: "", personal: false, replaces: null });
  assert.deepEqual(splitRememberFields("보고서는 표로 정리한다 | 근거: 표로 정리해 줘 | 범위: 개인 | 대체: #1B9D6BCD"),
    { text: "보고서는 표로 정리한다", quote: "표로 정리해 줘", personal: true, replaces: "1b9d6bcd" });
  assert.deepEqual(splitRememberFields("글이다 | 대체:1b9d6bcd-77aa |범위 : 개인| 근거 :  인용한 말  "),
    { text: "글이다", quote: "인용한 말", personal: true, replaces: "1b9d6bcd" });
  // 범위는 개인일 때만, 대체는 # 뒤 앞 8자가 16진수일 때만 받는다. 받지 않는 값도 칸은 떼어 글에 남기지 않는다.
  assert.deepEqual(splitRememberFields("글이다 | 범위: 프로젝트 | 대체: #1b9d6b"), { text: "글이다", quote: "", personal: false, replaces: null });
  assert.deepEqual(splitRememberFields("글이다 | 대체: 기억 #1b9d6bcd"), { text: "글이다", quote: "", personal: false, replaces: null });
  // 이름마다 한 번만 떼고, 맞지 않는 칸을 만나면 멈춘다. 근거 안의 |에서 칸이 끊겨 인용이 되지 않는다.
  assert.deepEqual(splitRememberFields("글 | 근거: 앞 | 근거: 뒤"), { text: "글 | 근거: 앞", quote: "뒤", personal: false, replaces: null });
  assert.deepEqual(splitRememberFields("글 | 범위: 개인 | 다른 말"), { text: "글 | 범위: 개인 | 다른 말", quote: "", personal: false, replaces: null });
  assert.deepEqual(splitRememberFields("글 | 근거: 배포는 | 금요일에"), { text: "글 | 근거: 배포는 | 금요일에", quote: "", personal: false, replaces: null });
  // 공백 덩어리는 먼저 한 칸으로 접는다. 접지 않으면 칸 정규식이 공백 길이의 제곱만큼 되짚는다(6만 칸에 약 1초).
  assert.equal(splitRememberFields(`보고서는${" ".repeat(20000)}표로 정리한다`).text, "보고서는 표로 정리한다");
});

test("근거 인용이 최근 사용자 메시지에 있고 공백 빼고 6자 이상이면 grounded, 아니면 agent", () => {
  const userMessages = said("앞으로 배포는   금요일 오후에만 하자. ＰＤＦ는 A4로", "네 그렇게 해 주세요", "존댓말로 해 줘", "그렇게 하자");
  const trustOf = (quote) => {
    const result = accept(fakeStore(), "decision", `배포 규칙을 정했다 | 근거: ${quote}`, { userMessages });
    return result.record.trust;
  };
  // NFKC·소문자·공백 접기를 양쪽에 똑같이 하고, 인용 앞뒤의 따옴표를 뗀다
  assert.equal(trustOf("배포는 금요일 오후에만 하자"), "grounded");
  assert.equal(trustOf("“배포는 금요일 오후에만 하자.”"), "grounded");
  assert.equal(trustOf("pdf는 a4로"), "grounded");
  assert.equal(trustOf("존댓말로 해 줘"), "grounded");
  // 공백을 빼고 비교하지 않는다(근거를 넓히지 않는다)
  assert.equal(trustOf("배포는금요일오후에만"), "agent");
  assert.equal(trustOf("배포는 목요일 오후에만 하자"), "agent");
  // 공백을 빼고 4~5자인 흔한 끝말은 사용자 메시지에 있어도 근거가 아니다
  assert.equal(trustOf("해 주세요"), "agent");
  assert.equal(trustOf("그렇게 해"), "agent");
  assert.equal(trustOf("그렇게 하자"), "agent");
  const result = accept(fakeStore(), "fact", "인용 없이 낸 사실이다", { userMessages });
  assert.equal(result.record.trust, "agent");
  assert.deepEqual(result.record.source, SOURCE);
  // 맞지 않은 인용은 지어낸 말일 수 있어 출처에 남기지 않는다(5.1의 6). 기억 탭이 근거처럼 보이면 안 된다.
  for (const quote of ["배포는 목요일 오후에만 하자", "그렇게 하자"]) {
    assert.deepEqual(accept(fakeStore(), "decision", `배포 규칙을 정했다 | 근거: ${quote}`, { userMessages }).record.source, SOURCE, quote);
  }
  // 등급은 grounded·agent뿐이고 고정·시각은 넘기지 않는다.
  const store = fakeStore();
  const grounded = accept(store, "decision", "배포는 금요일 오후에만 한다 | 근거: 배포는 금요일 오후에만 하자", { userMessages });
  assert.deepEqual(grounded, { ok: true, action: "added", record: grounded.record });
  const { scope, id, status, supersedes, ...input } = grounded.record;
  assert.deepEqual([scope, id, status, supersedes], ["project-p1", "new-0", "active", null]);
  assert.deepEqual(input, { type: "decision", text: "배포는 금요일 오후에만 한다", trust: "grounded", source: { ...SOURCE, quote: "배포는 금요일 오후에만 하자" } });
});

test("개인 범위는 인용과 주제 낱말이 겹치는 grounded 선호만이고, 못 갖춘 개인 줄은 프로젝트 범위로 내려가며 미분류에서는 not_personal이다", () => {
  const userMessages = said("보고서는 표로 정리해 줘", "결론부터 말해 줘");
  const scopeOf = (type, content, projectId = "p1") => {
    const result = accept(fakeStore(), type, content, { projectId, userMessages });
    return result.ok ? result.record.scope : result.code;
  };
  assert.equal(scopeOf("preference", "보고서는 표로 정리한다 | 근거: 표로 정리해 줘 | 범위: 개인"), "user");
  // 선호가 아니면, 근거가 없거나 맞지 않으면(인용과 낱말이 겹쳐도), 인용과 주제 낱말이 겹치지 않으면 프로젝트 범위로 내려간다
  assert.equal(scopeOf("decision", "보고서는 표로 정리한다 | 근거: 표로 정리해 줘 | 범위: 개인"), "project-p1");
  assert.equal(scopeOf("preference", "보고서는 표로 정리한다 | 범위: 개인"), "project-p1");
  assert.equal(scopeOf("preference", "보고서는 표로 정리한다 | 근거: 보고서는 표로 정리하자 | 범위: 개인"), "project-p1");
  assert.equal(scopeOf("preference", "보고서는 표로 정리한다 | 근거: 결론부터 말해 줘 | 범위: 개인"), "project-p1");
  // 미분류 방(projectId null)에는 프로젝트 범위가 없다
  assert.equal(scopeOf("preference", "보고서는 표로 정리한다 | 근거: 표로 정리해 줘 | 범위: 개인", null), "user");
  assert.equal(scopeOf("preference", "보고서는 표로 정리한다 | 근거: 결론부터 말해 줘 | 범위: 개인", null), "not_personal");
  assert.equal(scopeOf("preference", "보고서는 표로 정리한다 | 근거: 보고서는 표로 정리하자 | 범위: 개인", null), "not_personal");
  assert.equal(scopeOf("preference", "보고서는 표로 정리한다 | 근거: 표로 정리해 줘", null), "no_project");
});

test("내용과 무관한 흔한 인용(승인말로만 된 인용에 내용 끝 승인말을 붙인 것 포함)은 개인 범위에 들어가지 않는다", () => {
  const userMessages = said("네 그렇게 해 주세요", "네 부탁드립니다");
  for (const content of [
    "답은 늘 존댓말로 쓴다 | 근거: 네 그렇게 해 주세요 | 범위: 개인",
    "답은 늘 존댓말로 쓴다. 그렇게 해 주세요 | 근거: 네 그렇게 해 주세요 | 범위: 개인",
    "답은 늘 존댓말로 쓴다 네 부탁드립니다 | 근거: 네 부탁드립니다 | 범위: 개인",
  ]) {
    const result = accept(fakeStore(), "preference", content, { userMessages });
    assert.deepEqual([result.record.trust, result.record.scope], ["grounded", "project-p1"], content);
    assert.deepEqual(accept(fakeStore(), "preference", content, { projectId: null, userMessages }), { ok: false, code: "not_personal" }, content);
  }
});

test("대체는 grounded이고 낱말이 겹치는 줄이 하나만 찾혔을 때만 하고, agent 줄의 대체 칸은 버린다", () => {
  const userMessages = said("배포는 목요일 오전에 하자", "그 방식으로 바꿔 주세요", "보고서는 목록으로 정리해 줘");
  const seeded = () => {
    const store = fakeStore();
    store.seed("project-p1", { id: "1b9d6bcd-0001", type: "decision", trust: "grounded", text: "배포는 금요일 오후에만 한다" });
    store.seed("user", { id: "7f3a09c1-0001", trust: "grounded", text: "보고서는 표로 정리한다" });
    store.seed("project-p1", { id: "abcdef12-0001", trust: "agent", text: "배포는 프로젝트 쪽 기억이다" });
    store.seed("user", { id: "abcdef12-0002", trust: "agent", text: "보고서는 개인 쪽 기억이다" });
    return store;
  };
  const replaceCalls = (store) => store.calls.filter((call) => call[0] === "replace");

  let store = seeded();
  let result = accept(store, "decision", "배포는 목요일 오전에만 한다 | 근거: 배포는 목요일 오전에 하자 | 대체: #1b9d6bcd", { userMessages });
  assert.deepEqual([result.action, result.record.scope, result.record.supersedes, result.record.trust], ["replaced", "project-p1", "1b9d6bcd-0001", "grounded"]);
  // agent 줄(근거가 맞지 않으면 낱말이 겹쳐도), 인용과 낱말이 겹치지 않는 grounded 줄, 대상의 글과 낱말이 겹치지 않는 grounded 줄,
  // 없는 id, 두 범위에서 둘 이상 찾힌 id는 replace를 부르지 않고 새로 남긴다. 대상은 프롬프트에 보이는 id만 맞히면 되므로
  // 새 글과 상관없는 기억을 대체로 지울 수 없게 한다.
  for (const content of [
    "배포는 목요일 오전에만 한다 | 대체: 1b9d6bcd",
    "배포는 목요일 오전에만 한다 | 근거: 배포는 수요일에 하자 | 대체: 1b9d6bcd",
    "배포는 목요일 오전에만 한다 | 근거: 그 방식으로 바꿔 주세요 | 대체: 1b9d6bcd",
    "보고서는 목록으로 정리한다 | 근거: 보고서는 목록으로 정리해 줘 | 대체: 1b9d6bcd",
    "배포는 목요일 오전에만 한다 | 근거: 배포는 목요일 오전에 하자 | 대체: 0000aaaa",
    "배포는 목요일 오전에만 한다 | 근거: 배포는 목요일 오전에 하자 | 대체: abcdef12",
  ]) {
    store = seeded();
    result = accept(store, "decision", content, { userMessages });
    assert.deepEqual([result.action, result.record.supersedes, result.conflict, replaceCalls(store).length], ["added", null, undefined, 0], content);
    assert.equal(store.find("project-p1", "1b9d6bcd").length, 1, content);
  }
  // 개인 범위의 대상은 개인 범위 조건(선호)까지 갖춘 줄만 대체한다. 범위 칸이 없어도 대상의 범위에서 대체한다.
  store = seeded();
  result = accept(store, "decision", "보고서는 목록으로 정리한다 | 근거: 보고서는 목록으로 정리해 줘 | 대체: 7f3a09c1", { userMessages });
  assert.deepEqual([result.action, result.record.scope, replaceCalls(store).length], ["added", "project-p1", 0]);
  store = seeded();
  result = accept(store, "preference", "보고서는 목록으로 정리한다 | 근거: 보고서는 목록으로 정리해 줘 | 대체: 7f3a09c1", { userMessages });
  assert.deepEqual([result.action, result.record.scope, result.record.supersedes], ["replaced", "user", "7f3a09c1-0001"]);
  // 미분류 방은 개인 범위에서만 찾는다
  store = seeded();
  result = accept(store, "preference", "보고서는 목록으로 정리한다 | 근거: 보고서는 목록으로 정리해 줘 | 범위: 개인 | 대체: abcdef12", { projectId: null, userMessages });
  assert.deepEqual([result.action, result.record.scope, result.record.supersedes], ["replaced", "user", "abcdef12-0002"]);
});

test("사용자 등급을 대체하려던 줄은 옆에 새로 남고 conflict를 단다", () => {
  const userMessages = said("배포는 목요일 오전에 하자");
  const store = fakeStore();
  store.seed("project-p1", { id: "1b9d6bcd-0001", type: "decision", trust: "user", text: "배포는 금요일 오후에만 한다" });
  const result = accept(store, "decision", "배포는 목요일 오전에만 한다 | 근거: 배포는 목요일 오전에 하자 | 대체: 1b9d6bcd", { userMessages });
  assert.deepEqual({ ...result, record: result.record.text }, { ok: true, action: "added", record: "배포는 목요일 오전에만 한다", conflict: "1b9d6bcd-0001" });
  // 사용자 등급 기억은 그대로 살아 있다
  assert.equal(store.find("project-p1", "1b9d6bcd")[0].text, "배포는 금요일 오후에만 한다");
  assert.deepEqual(store.calls, [["replace", "project-p1", "1b9d6bcd-0001"], ["add", "project-p1"]]);
  // 사용자 등급과 같은 글이면 쓰임만 늘고 conflict가 없다
  const same = accept(store, "decision", "배포는 금요일 오후에만 한다 | 근거: 배포는 목요일 오전에 하자 | 대체: 1b9d6bcd", { userMessages: said("배포는 목요일 오전에 하자") });
  assert.deepEqual(same, { ok: true, action: "deduped", record: store.find("project-p1", "1b9d6bcd")[0] });
  // 새 기억은 줄의 범위가 아니라 대상의 범위에 남는다
  const personal = accept(store, "preference", "배포는 목요일 오전 열 시에 한다 | 근거: 배포는 목요일 오전에 하자 | 범위: 개인 | 대체: 1b9d6bcd", { userMessages });
  assert.deepEqual([personal.action, personal.record.scope, personal.conflict], ["added", "project-p1", "1b9d6bcd-0001"]);
});

test("store가 거절한 줄(지운 글·읽기 전용)은 ok: false로 돌아오고, 다른 범위나 다른 등급으로 다시 쓰지 않는다", () => {
  const userMessages = said("배포는 금요일 오후에만 하자", "배포는 목요일 오전에 하자");
  // 사용자가 지운 글은 근거가 있어도 에이전트 줄로 되살아나지 않는다(store add의 3)
  let store = fakeStore();
  store.seed("project-p1", { id: "1b9d6bcd-0001", status: "deleted", text: "배포는 금요일 오후에만 한다" });
  assert.deepEqual(accept(store, "decision", "배포는 금요일 오후에만 한다 | 근거: 배포는 금요일 오후에만 하자", { userMessages }), { ok: false, code: "deleted" });
  assert.deepEqual(store.calls, [["add", "project-p1"]]);
  // 지운 기억은 대체 대상으로 찾히지 않는다
  assert.equal(accept(store, "decision", "배포는 목요일 오전에만 한다 | 근거: 배포는 목요일 오전에 하자 | 대체: 1b9d6bcd", { userMessages }).action, "added");
  // 대체로도 지운 글을 되살리지 못한다. 거절은 새로 남기는 길로 넘어가지 않고 그대로 돌아온다.
  store = fakeStore();
  store.seed("project-p1", { id: "1b9d6bcd-0001", status: "deleted", text: "배포는 금요일 오후에만 한다" });
  store.seed("project-p1", { id: "1b9d6bcd-0002", type: "decision", trust: "agent", text: "배포는 목요일에 한다" });
  assert.deepEqual(accept(store, "decision", "배포는 금요일 오후에만 한다 | 근거: 배포는 금요일 오후에만 하자 | 대체: 1b9d6bcd-0002", { userMessages }), { ok: false, code: "deleted" });
  assert.deepEqual(store.calls, [["replace", "project-p1", "1b9d6bcd-0002"]]);
  // 지운 기억의 옛 판(조상)의 글도 지운 글이다
  store = fakeStore();
  store.seed("project-p1", { id: "a1", type: "decision", text: "배포는 금요일 오후에만 한다" });
  store.seed("project-p1", { id: "a2", type: "decision", status: "deleted", text: "배포는 금요일 오후 두 시에 한다", supersedes: "a1" });
  assert.deepEqual(accept(store, "decision", "배포는 금요일 오후에만 한다 | 근거: 배포는 금요일 오후에만 하자", { userMessages }), { ok: false, code: "deleted" });
  // 같은 글을 올리는 길(raised)도 거절을 그대로 돌려준다
  store = fakeStore();
  store.seed("project-p1", { id: "b1", type: "decision", trust: "agent", text: "배포는 금요일 오후에만 한다" });
  store.seed("project-p1", { id: "b2", type: "decision", status: "deleted", text: "배포는 금요일 오후에만 한다" });
  assert.deepEqual(accept(store, "decision", "배포는 금요일 오후에만 한다 | 근거: 배포는 금요일 오후에만 하자", { userMessages }), { ok: false, code: "deleted" });
  // 같은 글이 있으면 낮은 등급 줄은 쓰임만 늘린다(덮지 않는다)
  store = fakeStore();
  store.seed("project-p1", { id: "7f3a09c1-0001", type: "decision", trust: "user", text: "배포는 금요일 오후에만 한다" });
  const deduped = accept(store, "decision", "배포는 금요일 오후에만 한다.", { userMessages });
  assert.deepEqual([deduped.action, deduped.record.id, deduped.record.trust], ["deduped", "7f3a09c1-0001", "user"]);
  // 읽기 전용 범위: 대체가 거절되면 새로 남기지 않고, 개인 줄을 다른 범위로 돌려 쓰지 않는다
  store = fakeStore({ readOnly: ["project-p1", "user"] });
  store.seed("project-p1", { id: "1b9d6bcd-0002", type: "decision", trust: "agent", text: "배포는 금요일 오후에만 한다" });
  assert.deepEqual(accept(store, "decision", "배포는 목요일 오전에만 한다 | 근거: 배포는 목요일 오전에 하자 | 대체: 1b9d6bcd", { userMessages }), { ok: false, code: "read_only" });
  assert.deepEqual(store.calls, [["replace", "project-p1", "1b9d6bcd-0002"]]);
  store = fakeStore({ readOnly: ["user"] });
  assert.deepEqual(accept(store, "preference", "배포는 목요일 오전에만 한다 | 근거: 배포는 목요일 오전에 하자 | 범위: 개인", { userMessages }), { ok: false, code: "read_only" });
  assert.deepEqual(store.calls, [["add", "user"]]);
});

test("5자 미만은 거절", () => {
  const store = fakeStore();
  const userMessages = said("확인했습니다 그렇게 해 주세요");
  const results = acceptRemembered(store, {
    projectId: "p1",
    userMessages,
    source: SOURCE,
    items: [
      { type: "fact", content: "네 확인함" },
      { type: "fact", content: "확 인 | 근거: 확인했습니다 그렇게" },
      { type: "fact", content: "확인했습니다" },
      { type: "fact", content: "배포 금요일" },
    ],
  });
  assert.deepEqual(results.map((result) => result.ok ? result.action : result.code), ["too_short", "too_short", "added", "added"]);
  assert.deepEqual(store.calls, [["add", "project-p1"], ["add", "project-p1"]]);
});

test("안내문은 900자 안", () => {
  assert.ok(REMEMBER_GUIDE.join("\n").length <= 900);
  for (const field of ["| 근거: <사용자 말>", "| 범위: 개인", "| 대체: <# 뒤 8자>"]) assert.ok(REMEMBER_GUIDE.some((line) => line.includes(field)), field);
  // 안내문의 예는 control-output.js가 떼어 내고 splitRememberFields가 그대로 나누는 줄이다
  const example = REMEMBER_GUIDE.at(-1).match(/`(REMEMBER:[^`]+)`/)[1];
  const { items } = parseRememberLines(`정했습니다.\n${example}`, { control: false });
  assert.equal(items[0].type, "decision");
  assert.deepEqual(splitRememberFields(items[0].content), { text: "배포는 금요일 오후에만 한다", quote: "배포는 금요일 오후에만 하자", personal: false, replaces: null });
});
