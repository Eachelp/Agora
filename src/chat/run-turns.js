"use strict";
// Claude가 백그라운드 작업(서브에이전트·셸·Monitor)을 기다리며 한 실행 안에서 턴을 여러 번 도는 경우의 러너 쪽 상태.
// 파서(providers/claude.js)가 대기 문구(status.backgroundWait)와 앞 턴 답(final.previousTexts)을 실어 보내면,
// 러너(chat-agent-runner.js)는 무음 경고 문구와 끝에 돌려줄 앞 턴 답을 여기서 얻는다.

// progressKinds: 러너가 진행으로 세는 이벤트 종류. subagent-activity는 살아 있다는 표시일 뿐 메인 에이전트의 진행이 아니다.
function createRunTurns(progressKinds) {
  let waitLabel = null;
  let previousTexts = [];
  return {
    observe(event) {
      // 대기 문구는 파서가 메인 턴이 끝날 때 낸다(작업이 다 끝나면 비운다). 메인 에이전트가 다시 움직이면 대기도 끝났다.
      // final(result)은 이미 끝난 턴의 보고라 대기를 끝내지 않는다. 백그라운드 명령(Bash·Monitor)만 남았을 때는
      // CLI가 첫 result를 붙들지 않고 기다리는 도중에 내보낸다(2.1.329 확인).
      if (event.kind === "status" && event.backgroundWait) {
        waitLabel = event.label || null;
      } else if (progressKinds.has(event.kind) && event.kind !== "subagent-activity" && event.kind !== "final") {
        waitLabel = null;
      }
      if (event.kind === "final") previousTexts = Array.isArray(event.previousTexts) ? event.previousTexts : [];
      if (event.kind === "error" && event.supersedesFinal) previousTexts = [];
    },
    // 백그라운드 작업을 기다리는 중이면 조용한 것이 정상이다(출력 없는 명령·Monitor). "응답 없음"으로 알리면
    // 방이 "한도로 멈췄을 수 있으니 중지하라"고 안내해 멀쩡한 실행을 멈추게 한다.
    silenceLabel(idleMinutes) {
      return waitLabel ? `${waitLabel} (${idleMinutes}분째)` : `${idleMinutes}분째 응답 없음`;
    },
    // 같은 실행의 앞 턴 답들. 방은 저장·표시할 때만 앞에 붙이고, 멘션·제어 줄은 마지막 답만 읽는다.
    previousTexts: () => [...previousTexts],
  };
}

module.exports = { createRunTurns };
