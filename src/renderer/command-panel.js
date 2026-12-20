/* global activeSessionId */
// 명령 실행기(6-3a)의 "명령" 탭: 한 줄 입력 칸과 [실행]·[중지], 그 아래 출력, 끝나면 종료 코드와 걸린 시간 한 줄.
// 선택 기능이라 chat.html이 싣지 않는다. shell.js가 설정이 켜진 동안에만 side-panel.js(패널 틀) 다음에 이 파일을 싣고,
// 싣고 나면 setEnabled로 탭을 더하고 걷는다. 대화형이 아니다(입력은 명령 한 줄뿐).
// 명령은 사용자가 이 입력 칸에서 [실행]하거나 Enter한 것만 main(chat:command:*)에 보낸다. 출력은 main이 보내는 상태 그대로 그리고, 어디에도 저장하지 않는다.
// 방을 옮기면 도는 명령을 끝내고 출력을 비운다(작업 폴더가 방마다 다르다). 패널을 닫았다 열면 마지막 출력은 그대로다.

(() => {
  const { make, head, addTab, removeTab } = window.sidePanel;
  const state = { sessionId: null, snapshot: null, error: "" };
  let view = null; // 켜진 동안만 있다: { input, run, stop, hint, omitted, output, exit, unsubscribe }

  const formatTime = (ms) => (ms < 1000 ? `${ms}ms` : `${(ms / 1000).toFixed(1)}초`);

  // 끝난 상태의 한 줄: 종료 코드와 걸린 시간(중지·띄우기 실패·신호는 그렇게 알린다).
  function exitLine(snap) {
    if (state.error) return { text: state.error, isError: true };
    if (!snap) return { text: "", isError: false };
    if (snap.running) return { text: "실행 중…", isError: false };
    const { code, signal, error, stopped, ms } = snap.exit;
    if (error) return { text: `실행하지 못했습니다: ${error}`, isError: true };
    if (stopped) return { text: `중지됨 · ${formatTime(ms)}`, isError: false };
    if (code === null) return { text: `신호 ${signal || "알 수 없음"}로 끝남 · ${formatTime(ms)}`, isError: true };
    return { text: `종료 코드 ${code} · ${formatTime(ms)}`, isError: code !== 0 };
  }

  function render() {
    const snap = state.snapshot;
    const running = Boolean(snap?.running);
    view.run.disabled = running;
    view.stop.disabled = !running;
    view.hint.hidden = Boolean(snap);
    view.omitted.hidden = !snap?.omitted;
    view.output.hidden = !snap;
    // 끝까지 내려 보던 중이면 새 출력을 따라 내려가고, 위로 올려 읽던 중이면 그 자리를 지킨다.
    const { output } = view;
    const atEnd = output.scrollHeight - output.scrollTop - output.clientHeight < 24;
    output.textContent = snap?.text || "";
    if (atEnd) output.scrollTop = output.scrollHeight;
    const line = exitLine(snap);
    view.exit.textContent = line.text;
    view.exit.classList.toggle("is-error", line.isError);
  }

  async function run() {
    const command = view.input.value.trim();
    if (!command || state.snapshot?.running) return;
    state.error = "";
    const result = await window.chatApi.commandRun(activeSessionId, command);
    if (!view || result?.ok) return;
    state.error = result?.error || "명령을 실행하지 못했습니다.";
    render();
  }

  // 방을 옮기면 도는 명령을 끝내고 출력을 비운다. 끝나는 알림은 이전 방 것이라 아래 구독이 버린다.
  function sync() {
    if (state.sessionId === activeSessionId) return;
    state.sessionId = activeSessionId;
    // 첫 갱신이 오기 전에 옮겨도 놓치지 않게 snapshot과 상관없이 보낸다(도는 명령이 없으면 main은 아무 일도 하지 않는다).
    void window.chatApi.commandStop();
    Object.assign(state, { snapshot: null, error: "" });
    render();
  }

  function build() {
    const input = make("input", "command-input");
    input.type = "text";
    input.placeholder = "명령 입력 (예: npm test)";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", "실행할 명령");
    const runButton = make("button", "button-small button-primary", "실행");
    runButton.type = "submit";
    const stop = make("button", "button-small", "중지");
    stop.type = "button";
    const form = make("form", "command-form");
    form.append(input, runButton, stop);
    const hint = make("p", "side-panel-note", "명령을 입력하고 [실행]을 누르세요. 출력과 명령은 이 화면에만 있고 어디에도 기록되지 않습니다.");
    const omitted = make("p", "side-panel-note", "앞부분은 생략했습니다. 최근 1MB만 보입니다.");
    const output = make("pre", "command-output");
    output.tabIndex = 0;
    output.setAttribute("role", "log");
    output.setAttribute("aria-label", "명령 출력");
    const exit = make("p", "command-exit");
    exit.setAttribute("role", "status");
    const pane = make("div", "side-panel-pane");
    pane.append(head(make("strong", "side-panel-title", "명령 실행")), form, hint, omitted, output, exit);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void run();
    });
    stop.addEventListener("click", () => void window.chatApi.commandStop());
    const unsubscribe = window.chatApi.onCommandUpdate((snap) => {
      if (snap.sessionId !== activeSessionId) return;
      Object.assign(state, { snapshot: snap, error: "" });
      render();
    });
    view = { input, run: runButton, stop, hint, omitted, output, exit, unsubscribe };
    render();
    addTab({ id: "command", label: "명령", pane, show: () => input.focus(), sync });
  }

  function setEnabled(on) {
    if (on === Boolean(view)) return;
    if (on) {
      state.sessionId = activeSessionId;
      build();
      return;
    }
    // 기능을 끄면 도는 명령도 끝낸다(출력을 받을 화면이 없다).
    if (state.snapshot?.running) void window.chatApi.commandStop();
    Object.assign(state, { snapshot: null, error: "" });
    view.unsubscribe();
    removeTab("command");
    view = null;
  }

  window.commandPanel = { setEnabled };
})();
