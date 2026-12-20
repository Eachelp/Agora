// 설정 창의 앱 안 확인 창. 네이티브 confirm()은 앱 테마·글꼴을 따르지 않아 이것으로 바꿨다.
// 출처: CodePet src/app-dialog.js (0954842, MIT)의 Promise<boolean> 확인 창 모양. 만드는 방식은 달라서,
// 네이티브 <dialog>의 showModal()이 포커스 가두기·Esc 닫기·닫은 뒤 포커스 되돌리기를 한다.
(function attachAppDialog(global) {
  // 세 호출이 모두 지우기·로그아웃이라 확인 단추는 경고색이고, 처음 포커스는 먼저 오는 "취소"에 간다(Enter가 바로 지우지 않는다).
  // 확인 단추만 "ok"로 닫는다. 취소 단추·Esc는 닫힌 값이 비어 false다.
  function ask(message) {
    const doc = global.document;
    return new Promise((resolve) => {
      const dialog = doc.createElement("dialog");
      dialog.className = "app-dialog";
      dialog.setAttribute("role", "alertdialog");
      dialog.setAttribute("aria-labelledby", "app-dialog-message");
      const text = doc.createElement("p");
      text.id = "app-dialog-message";
      text.textContent = message;
      const cancel = doc.createElement("button");
      cancel.type = "button";
      cancel.className = "button";
      cancel.textContent = "취소";
      cancel.addEventListener("click", () => dialog.close());
      const accept = doc.createElement("button");
      accept.type = "button";
      accept.className = "button danger-button";
      accept.textContent = "확인";
      accept.addEventListener("click", () => dialog.close("ok"));
      const actions = doc.createElement("div");
      actions.className = "app-dialog-actions";
      actions.append(cancel, accept);
      dialog.append(text, actions);
      dialog.addEventListener("close", () => {
        dialog.remove();
        resolve(dialog.returnValue === "ok");
      });
      doc.body.append(dialog);
      dialog.showModal();
    });
  }

  const api = { confirm: ask };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    global.appDialog = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
