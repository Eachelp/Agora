/* global appDialog, api, state:writable, $, showError, setButtonBusy, responseError */
/* exported renderGeminiKey, registerGeminiKeyControls */
// 설정 > 계정의 "Gemini API 키" 줄. settings.html이 settings.js보다 먼저 싣고, 함수 선언만 있어 싣는 순간 실행되는 코드는 없다.
// settings.js의 전역(api, state, $, showError, setButtonBusy, responseError)과 app-dialog.js의 appDialog를 함께 쓴다.
// 키 값은 입력칸에서 main으로 한 번 보내고 끝이다. main은 키 값을 돌려주지 않고 출처(state.geminiKey.source)만 알린다.

const GEMINI_KEY_SOURCE_TEXT = Object.freeze({
  agora: "Agora에 저장됨",
  atelier: "아틀리에 키 사용 중",
  none: "키 없음",
});

function renderGeminiKey() {
  const status = $("#gemini-key-status");
  if (!status) return;
  const source = state?.geminiKey?.source;
  status.textContent = GEMINI_KEY_SOURCE_TEXT[source] || "확인하지 못했습니다";
  // 지우기는 Agora에 저장한 키만 지운다. 아틀리에 키는 다른 앱 것이라 여기서 지울 수 없다.
  const clear = $("#gemini-key-clear");
  if (clear && !clear.dataset.label) {
    clear.disabled = source !== "agora";
    clear.title = source === "atelier"
      ? "아틀리에가 저장한 키는 아틀리에에서 지우세요"
      : source === "agora" ? "Agora에 저장한 키를 지웁니다" : "";
  }
}

async function runGeminiKeyAction(input, button, busyLabel) {
  setButtonBusy(button, true, busyLabel);
  try {
    const response = await api.geminiKey(input);
    if (!response?.ok) throw new Error(responseError(response, "Gemini API 키를 처리하지 못했습니다."));
    if (response.data) state = response.data;
    return true;
  } catch (error) {
    showError(error.message || String(error));
    return false;
  } finally {
    setButtonBusy(button, false);
    renderGeminiKey();
  }
}

function registerGeminiKeyControls() {
  const input = $("#gemini-key-input");
  const save = $("#gemini-key-save");
  const clear = $("#gemini-key-clear");
  if (!input || !save || !clear || typeof api?.geminiKey !== "function") return;
  save.addEventListener("click", async () => {
    const key = input.value.trim();
    if (!key) {
      showError("API 키를 입력하세요.");
      input.focus();
      return;
    }
    // 저장 전에 main이 이 키로 모델 목록을 받아 확인한다. 실패하면 저장하지 않고 까닭을 알린다.
    const saved = await runGeminiKeyAction({ action: "save", key }, save, "확인 중…");
    if (saved) {
      input.value = "";
      showError("Gemini API 키를 저장했습니다.");
    }
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") save.click();
  });
  clear.addEventListener("click", async () => {
    if (!await appDialog.confirm("Agora에 저장한 Gemini API 키를 지웁니다. 아틀리에에 등록한 키가 있으면 그 키를 계속 씁니다.\n\n계속할까요?")) return;
    const cleared = await runGeminiKeyAction({ action: "clear" }, clear, "지우는 중…");
    if (cleared) showError("Agora에 저장한 Gemini API 키를 지웠습니다.");
  });
}
