"use strict";

// 내장 기억 설계 6.2·6.3의 낱말 규칙(src/agora/memory/terms.js). 고르기와 근거 확인이 이 규칙으로 서로 맞는다.
const test = require("node:test");
const assert = require("node:assert/strict");

const { queryTerms, COMMON_TERMS, sharesTopicTerm } = require("../src/agora/memory/terms");

test("낱말은 NFKC·소문자로 접고 글자·숫자·_.-의 밖에서 나누며 앞뒤의 ._-를 뗀다", () => {
  assert.deepEqual(queryTerms("ＡＢＣ와 Electron44"), ["abc", "electron44"]);
  // /와 :에서도 나눠 경로 조각으로 찾게 한다
  assert.deepEqual(queryTerms("src/chat/chat-ipc.js C:foo"), ["src", "chat", "chat-ipc.js", "foo"]);
  assert.deepEqual(queryTerms("..배포.. --테스트-- _x_ 0.679"), ["배포", "테스트", "0.679"]);
});

test("한글이 든 3자 이상 낱말은 조사와 어미를 떼고, 떼고 남은 것이 2자 미만이면 떼지 않는다", () => {
  assert.deepEqual(queryTerms("계획을 정리하고 스모크테스트를"), ["계획", "정리", "스모크테스트"]);
  // 질의 쪽의 목록이 못 떼는 꼴은 그대로 남는다. 앞머리 일치(6.3)가 이 꼴을 잡는다.
  assert.deepEqual(queryTerms("배포에는 배포할 업데이트하려면 인쇄할"), ["배포에", "배포할", "업데이트하려면", "인쇄할"]);
  assert.deepEqual(queryTerms("폴더이다 배포하 하기 이다"), ["폴더", "배포", "하기", "이다"]);
  // 2자 이하 낱말은 조사·어미 목록에 걸려도 떼지 않는다
  assert.deepEqual(queryTerms("표로 전에"), ["표로", "전에"]);
  // 떼면 한 글자만 남는 낱말도 그대로 둔다(집에서→집, 말했다→말)
  assert.deepEqual(queryTerms("집에서 책으로 말했다"), ["집에서", "책으로", "말했다"]);
});

test("채움말과 한 글자 한글·영문은 빠지고, 숫자는 한 글자도 남는다", () => {
  assert.deepEqual(queryTerms("언제 뭐였지 그렇게 해"), []);
  // 조사를 떼고 나서 채움말이 되는 낱말도 뺀다
  assert.deepEqual(queryTerms("그렇게는 어떻게도"), []);
  assert.deepEqual(queryTerms("5점 척도 7 a ㄱ 가 나 서버"), ["5점", "척도", "7", "서버"]);
});

test("승인말로만 된 말은 낱말이 하나도 남지 않고, 승인말 밖의 낱말은 남는다", () => {
  for (const approval of ["네 그렇게 해 주세요", "그렇게 해주세요", "네 부탁드립니다", "알겠습니다 좋아요", "맞아요 부탁해요"]) {
    assert.deepEqual(queryTerms(approval), [], approval);
  }
  assert.deepEqual(queryTerms("좋습니다 진행해 주세요"), ["진행"]);
});

test("중복은 빼고 앞에서부터 limit개까지만 낸다. 기본은 32개이고 Infinity는 상한이 없다", () => {
  assert.deepEqual(queryTerms("릴리스 노트는 한국어로 쓴다 노트 노트는"), ["릴리스", "노트", "한국어", "쓴다"]);

  const text = Array.from({ length: 40 }, (_, index) => `word${index}`).join(" ");
  const first32 = queryTerms(text);
  assert.equal(first32.length, 32);
  assert.equal(first32[31], "word31");
  assert.equal(queryTerms(text, Infinity).length, 40);
  assert.deepEqual(queryTerms(text, 3), ["word0", "word1", "word2"]);
  assert.deepEqual(queryTerms(text, 0), []);
});

test("글이 문자열이 아니면 낱말이 없다", () => {
  for (const value of [undefined, null, 123, {}]) assert.deepEqual(queryTerms(value), []);
});

test("COMMON_TERMS는 6.3의 흔한 낱말 36개이고 주제 낱말은 들어 있지 않다", () => {
  const expected = ("정리 확인 결과 파일 폴더 프로젝트 내용 방법 작업 문서 기능 코드 사용 오늘 이번 다음 다시 초안 형식 기준 만든다 쓴다 " +
    "설명 사용자 함께 같이 보고 목록 저장 시작 오류 문제 시간 방식 관련 필요").split(" ");
  assert.equal(expected.length, 36);
  assert.deepEqual([...COMMON_TERMS].sort(), [...expected].sort());
  for (const topic of ["배포", "존댓말", "스모크", "electron", "pdf"]) assert.equal(COMMON_TERMS.has(topic), false, topic);
});

test("sharesTopicTerm은 흔한 낱말 밖의 낱말을 하나라도 함께 가질 때만 참이다", () => {
  assert.equal(sharesTopicTerm("사용자는 존댓말 답변을 선호한다", "존댓말로 해 줘"), true);
  assert.equal(sharesTopicTerm("보고서는 표로 정리한다", "표로 정리해 줘"), true);
  // 정리·사용자는 COMMON_TERMS라 겹침이 아니다
  assert.equal(sharesTopicTerm("보고서는 표로 정리한다", "정리해 줘"), false);
  assert.equal(sharesTopicTerm("사용자는 간결한 답을 선호한다", "사용자가 말했다"), false);
  assert.equal(sharesTopicTerm("전혀 다른 내용이다", "존댓말로 해 줘"), false);
});

test("sharesTopicTerm은 승인말로만 된 인용에는 내용에 같은 말을 붙여도 겹치지 않고, 승인말 밖의 낱말은 겹친다", () => {
  const content = "배포 전에 스모크 테스트를 한다. 그렇게 해 주세요";
  assert.equal(sharesTopicTerm(content, "네 그렇게 해 주세요"), false);
  assert.equal(sharesTopicTerm("배포 전에 스모크 테스트를 한다", "그렇게 해주세요"), false);
  // 설계 5.1이 남는 위험으로 적은 경우다. 승인말 밖의 낱말(진행)을 내용에도 넣으면 겹친다.
  assert.equal(sharesTopicTerm("배포를 진행한다", "좋습니다 진행해 주세요"), true);
});

test("sharesTopicTerm은 낱말 수의 상한 없이 비교하고, 글이 비었거나 문자열이 아니면 거짓이다", () => {
  const long = Array.from({ length: 40 }, (_, index) => `word${index}`).join(" ");
  // word39는 queryTerms의 기본 상한 32개 밖이다
  assert.equal(queryTerms(long).includes("word39"), false);
  assert.equal(sharesTopicTerm(long, "word39"), true);
  assert.equal(sharesTopicTerm("word39", long), true);
  assert.equal(sharesTopicTerm("", ""), false);
  assert.equal(sharesTopicTerm("배포", undefined), false);
  assert.equal(sharesTopicTerm(null, "배포"), false);
});
