"use strict";

// 출처: CodePet src/chat/chat-memory-store.js:55-60,97-107 (0954842), MIT. 조사 목록과 채움말 앞 20개를 가져와 다듬었다.
// 내장 기억의 낱말 규칙(설계 6.2·6.3). 질문과 기억 글이 같은 함수로 낱말을 만들어야 서로 맞는다.
// 고르기(select.js)와 근거 확인(intake.js)이 함께 쓰므로 어느 쪽에도 속하지 않는 이 파일에 둔다.

const SPLIT = /[^\p{L}\p{N}_.-]+/u;
const EDGE = /^[._-]+|[._-]+$/g;
const HANGUL = /\p{Script=Hangul}/u;
const NUMBER_ONLY = /^\p{N}+$/u;
const KOREAN_PARTICLE = /(으로|에서|에게|까지|부터|은|는|이|가|을|를|에|의|도|로|와|과|랑)$/;
const KOREAN_ENDING = /(해줘|해요|했어|했다|했지|하자|할까|하는|하고|하면|하기|한다|합니다|해|하|이었지|였지|이야|이다|입니다)$/;

// 앞 줄은 CodePet 것이고, 뒷줄은 질문 말투와 승인말이다. 승인말은 주제가 아니라서, 근거 확인이
// "네 그렇게 해 주세요" 같은 인용을 내용과 겹치는 낱말로 세지 않게 하려고 넣었다.
const FILLERS = new Set((
  "어떻게 뭐 뭐야 뭐였지 뭐였더라 해 해요 하죠 그거 그건 그걸 그때 아까 방금 이어서 계속 하자 해줘 쓰는 거 " +
  "언제 어디 어디서 누가 누구 무엇 무슨 왜 몇 어느 어떤 어때 알려줘 말해줘 줘 좀 해야 하는 있는 없는 되는 이거 저거 그리고 그런데 근데 그럼 " +
  "그렇게 그래 주세요 해주세요 해줘요 좋아 좋아요 좋습니다 맞아 맞아요 부탁해 부탁해요 부탁드려요 부탁드립니다 알겠어요 알겠습니다"
).split(" "));

// 질문에 흔히 붙는 작업 명사·동사·부사라 주제가 아닌 낱말. 일치 점수는 이 낱말을 반으로 세고(6.3),
// 근거 확인은 겹침으로 치지 않는다(5.1).
const COMMON_TERMS = new Set((
  "정리 확인 결과 파일 폴더 프로젝트 내용 방법 작업 문서 기능 코드 사용 오늘 이번 다음 다시 초안 형식 기준 만든다 쓴다 " +
  "설명 사용자 함께 같이 보고 목록 저장 시작 오류 문제 시간 방식 관련 필요"
).split(" "));

// 글의 낱말을 앞에서부터 limit개까지 낸다. 질문은 32개(성능, 6.6), 기억 쪽 특징과 근거 확인은 Infinity다.
function queryTerms(text, limit = 32) {
  const out = [];
  const seen = new Set();
  const folded = typeof text === "string" ? text.normalize("NFKC").toLowerCase() : "";
  for (const raw of folded.split(SPLIT)) {
    if (out.length >= limit) break;
    let term = raw.replace(EDGE, "");
    if (!term || FILLERS.has(term)) continue;
    if (term.length >= 3 && HANGUL.test(term)) {
      // 조사를 뗀 뒤 어미를 뗀다. 떼고 남은 것이 한 글자면 떼지 않는다.
      const noParticle = term.replace(KOREAN_PARTICLE, "");
      if (noParticle.length >= 2) term = noParticle;
      const noEnding = term.replace(KOREAN_ENDING, "");
      if (noEnding.length >= 2) term = noEnding;
    }
    if (FILLERS.has(term)) continue;
    // 한 글자 한글은 거의 모든 기억에 들어 있어 낱말로 치지 않는다. 숫자는 한 글자도 남긴다.
    if (term.length < 2 && !NUMBER_ONLY.test(term)) continue;
    if (seen.has(term)) continue;
    seen.add(term);
    out.push(term);
  }
  return out;
}

// 두 글이 주제 낱말(COMMON_TERMS 밖)을 하나라도 함께 가지면 참이다.
function sharesTopicTerm(a, b) {
  const topic = new Set(queryTerms(a, Infinity).filter((term) => !COMMON_TERMS.has(term)));
  return queryTerms(b, Infinity).some((term) => topic.has(term));
}

module.exports = { queryTerms, COMMON_TERMS, sharesTopicTerm };
