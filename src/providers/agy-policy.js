"use strict";

// Antigravity(agy) 이용 정책 스위치(2026-11-30).
//
// Antigravity 추가 약관 6조는 "third party software, tools, or services"로 서비스에 접근하는 것을 위반으로 보고
// 계정 정지 사유로 든다. FAQ는 개인 요금제에서 "Wrapping `agy` inside third-party coding agents or applications"를
// 지원하지 않는다고 적고, 외부 도구에는 Google AI Studio·Gemini Enterprise API 키를 쓰라고 권한다. 포럼의 Google 측
// 답변(2026-11-09, 11-17)은 외부 도구가 `agy -p`를 부르는 것, Antigravity OAuth 토큰으로 서비스에 접근하는 것,
// 계정 전환 자동화를 자동 정지 사유로 든다.
//   https://antigravity.google/terms  https://antigravity.google/docs/faq
//
// Agora는 개인 로그인으로 agy를 실행하고(채팅), agy의 OAuth 토큰으로 한도 서버를 직접 불렀다(사용량 조회). API 키
// 방식(settings.json "modelProvider": "gemini" + GEMINI_API_KEY)으로 옮길 때까지 AGY 호출을 모두 멈춘다.
// 멈추는 동안 Agora는 agy의 `--version`만 확인한다(로컬 실행, 서버 접속 없음).
const AGY_ACCESS_PAUSED = true;

const AGY_PAUSED_STATUS = "paused";
const AGY_PAUSED_REASON =
  "Antigravity 약관(외부 앱에서 개인 로그인으로 agy를 쓰는 것 금지) 때문에 Agora에서 AGY 호출을 일시 중지했습니다. API 키 방식으로 바꾼 뒤 다시 켭니다.";

function agyAccessPaused() {
  return AGY_ACCESS_PAUSED;
}

module.exports = { agyAccessPaused, AGY_PAUSED_STATUS, AGY_PAUSED_REASON };
