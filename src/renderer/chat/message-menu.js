// 메시지 곁의 ⋯ 메뉴(4단계 H5). 지금은 "여기서 새 방으로" 하나다: 그 메시지까지를 복사한 새 방을 만들어 연다(main: chat-fork.js).
function makeMessageMenuButton(message) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "message-menu-button";
  button.textContent = "⋯";
  button.title = "메시지 메뉴";
  button.setAttribute("aria-label", "메시지 메뉴");
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    openPopover(button, (target) => {
      buildPopoverMenu(target, [{
        label: "여기서 새 방으로",
        run: () => {
          closePopover();
          return forkFromMessage(message.id);
        },
      }]);
    });
  });
  return button;
}

async function forkFromMessage(messageId) {
  const result = await call(window.chatApi.sessionsFork(activeSessionId, messageId));
  if (!result) return;
  applyFullState(result);
  flashNotice("새 방으로 나눴습니다. 원래 방은 그대로 있습니다.", false);
}
