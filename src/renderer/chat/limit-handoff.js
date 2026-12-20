// 4단계 H6 한도 넘기기 제안: 시스템 메시지의 limitHandoff 칸(room/limit-handoff.js)에 다는 [넘기기] 단추.
// chat.html이 messages.js 앞에 싣는다. 화면이 보내는 것은 제안 메시지 id뿐이고, 원 요청·대상·첨부는 main이 방의 기록으로 다시 찾는다.
// 결론 종합 단추와 같은 클래스를 쓴다: 알림 합치기("×2")와 접기가 그 클래스가 든 알림을 남겨 두므로 제안이 합쳐지거나 접히지 않는다.

function makeLimitHandoffActions(message) {
  const actions = document.createElement("div");
  actions.className = "discussion-summary-actions";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "discussion-summary-button";
  button.textContent = "넘기기";
  button.title = "같은 요청을 그 참가자에게 보냅니다. 누르기 전에는 아무에게도 가지 않습니다";
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    button.disabled = true;
    const sent = await call(window.chatApi.limitHandoff(sessionMeta?.id, message.id));
    if (sent) button.textContent = "넘겼습니다";
    else button.disabled = false;
  });
  actions.append(button);
  return actions;
}
