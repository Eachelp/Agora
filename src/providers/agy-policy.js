"use strict";

// Antigravity(agy) 이용 정책 스위치.
//
// 2026-11-30에 이 스위치를 켜서 AGY 호출을 모두 멈췄다. 그때 약관 6조는 "third party software, tools, or services"로
// 서비스에 접근하는 것을 위반으로 보았고, FAQ는 개인 요금제에서 agy를 외부 앱 안에 감싸 쓰는 것을 지원하지 않는다고 적었다.
//
// 2026-12-02에 다시 읽은 약관 6조(페이지에 날짜가 없다)는 금지와 허용을 나눈다.
//   금지: (a) "using entitlements or credentials (such as OAuth tokens) provided by the Antigravity service directly within
//   third-party software", (b) 런타임을 고치거나 우회하는 것, 하네스를 "raw model proxy"로 쓰는 것, (c) 이용권을 여러 사람이 나눠 쓰는 것.
//   허용: "running the unmodified Antigravity harness through its supported interfaces—such as wrapping it with a third-party
//   UI …, calling it as a tool or subagent from another harness, using the Antigravity CLI in headless mode".
// FAQ도 "running the unmodified Antigravity CLI in headless mode (`agy -p`) … is permitted under our Terms of Service"라고 적는다.
//   https://antigravity.google/terms  https://antigravity.google/docs/faq
//
// 그래서 스위치를 끈다.
//
// 2026-12-18 사용자 결정: Gemini는 API 모드와 CLI 모드를 둘 다 두되 기본은 API 모드다. 약관에 걸릴 만한 쓰임은 CLI 모드에서
// 막고 API 모드에서만 허용한다.
// - API 모드(gemini-api.js): agy를 거치지 않고 Gemini REST API를 API 키로 부른다. 설정에 값이 없으면 API 모드다. 켜져 있는
//   동안은 agy 실행 파일을 `--version`조차 띄우지 않는다(사용량 조회도 띄우지 않는다). 대화만 방도 여기서는 된다.
// - CLI 모드(설정에서 직접 끈 경우): 아래 규칙을 지킨다.
//   - 고치지 않은 agy 실행 파일을 문서에 있는 플래그로만 띄운다(채팅 `-p`, `agy models`, `--version`, agy 자신의 `/usage`).
//   - 도구를 쓰는 읽기·쓰기 방에서만 부른다. 도구를 다 막고 글만 받는 대화만 차례(대화만 방, 그리고 다른 방에서도 대화만으로 도는
//     결론 종합·쉽게 설명·토론 기록)는 하네스를 "raw model proxy"로 쓰는 것(6조 (b))에 가장 가까워 부르지 않는다.
//     막는 곳: providers/agy.js(권한 표의 chat), chat/chat-agents.js(방 참가자에서 뺌), chat/chat-argv.js(실행 인자 관문).
//   - agy의 로그인 토큰을 읽거나 쓰지 않는다(6조 (a)). 로그인·로그아웃도 사용자가 agy에서 직접 한다(antigravity-account-switcher.js).
//   - agy 대신 Google 서버를 직접 부르지 않는다. 사용량도 agy가 자기 로그인으로 읽어 온 것만 보인다(official-usage.js).
// 스위치는 약관이 다시 바뀔 때를 위해 남긴다. 켜면 탐지·실행 인자·사용량이 모두 예전처럼 agy를 부르지 않는다.
const AGY_ACCESS_PAUSED = false;

const AGY_PAUSED_STATUS = "paused";
const AGY_PAUSED_REASON =
  "Antigravity 약관 때문에 Agora에서 AGY 호출을 멈춰 두었습니다. API 모드를 켜면 Gemini API 키로 대화와 읽기를 할 수 있습니다.";

function agyAccessPaused() {
  return AGY_ACCESS_PAUSED;
}

module.exports = { agyAccessPaused, AGY_PAUSED_STATUS, AGY_PAUSED_REASON };
