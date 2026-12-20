// 내장 브라우저(6-3b)의 "브라우저" 탭: 주소 칸과 뒤로·앞으로·새로 고침, 그 아래 웹 영역.
// 선택 기능이라 chat.html이 싣지 않는다. shell.js가 설정이 켜진 동안에만 side-panel.js(패널 틀) 다음에 이 파일을 싣고, 싣고 나면 setEnabled로 탭을 더하고 걷는다.
// 웹 페이지는 main이 채팅 창에 따로 얹는 웹 뷰가 그린다. 이 파일은 웹 영역의 자리를 main에 알리고(chat:browser:place), 주소·뒤로·앞으로·오류를 main이 보내는 상태 그대로 그린다.
// 웹 뷰는 DOM 위에 얹히므로 겹치는 화면(팝오버·메뉴, 환경 진단, 도구 권한 요청, 앱 안 확인 창)이 열려 있는 동안, 탭이 보이지 않는 동안에는 자리를 비워 숨긴다.
// 방을 옮겨도 페이지는 그대로다(작업 폴더와 상관없는 기능이라 sync가 없다).

(() => {
  const { make, head, addTab, removeTab } = window.sidePanel;
  const OVERLAY_IDS = ["popover", "doctor-backdrop", "approval-backdrop", "confirm-backdrop"];
  const HINT = "주소를 입력하고 Enter를 누르세요. 로그인·쿠키는 앱을 끄면 지워지고, 다운로드·알림·카메라 같은 권한과 새 창은 막습니다.";
  const state = { shown: false, page: null, problem: "", placed: "null" }; // placed: main에 마지막으로 보낸 자리(처음에는 숨김)
  let view = null; // 켜진 동안만 있다: { input, back, forward, reload, note, area, unsubscribe, observers }

  const overlayOpen = () => OVERLAY_IDS.some((id) => document.getElementById(id)?.hidden === false);

  // 웹 뷰가 있을 자리: 탭이 보이고 겹치는 화면이 없을 때만 웹 영역의 자리이고 아니면 null(숨김)이다. 바뀐 것만 main에 보낸다.
  function place() {
    const box = view.area.getBoundingClientRect();
    const bounds = state.shown && !overlayOpen() ? { x: Math.round(box.left), y: Math.round(box.top), width: Math.round(box.width), height: Math.round(box.height) } : null;
    const key = JSON.stringify(bounds);
    if (key === state.placed) return;
    state.placed = key;
    void window.chatApi.browserPlace(bounds);
  }

  function render() {
    const { page } = state;
    view.back.disabled = !page?.canGoBack;
    view.forward.disabled = !page?.canGoForward;
    view.reload.disabled = !page?.url;
    const problem = state.problem || (page?.error ? `페이지를 열지 못했습니다: ${page.error}` : "");
    view.note.textContent = problem || (page?.url ? "" : HINT);
    view.note.hidden = !view.note.textContent;
    view.note.classList.toggle("is-error", Boolean(problem));
  }

  async function go() {
    const address = view.input.value.trim();
    if (!address) return;
    const result = await window.chatApi.browserGo(address);
    if (!view) return;
    state.problem = result?.ok ? "" : result?.error || "주소를 열지 못했습니다.";
    render();
  }

  function navButton(label, name, action) {
    const button = make("button", "room-menu-button browser-nav", label);
    button.type = "button";
    button.title = name;
    button.setAttribute("aria-label", name);
    button.addEventListener("click", () => void window.chatApi.browserNav(action));
    return button;
  }

  function build() {
    Object.assign(state, { shown: false, page: null, problem: "", placed: "null" });
    const [back, forward, reload] = [navButton("←", "뒤로", "back"), navButton("→", "앞으로", "forward"), navButton("⟳", "새로 고침", "reload")];
    const input = make("input", "browser-address");
    input.type = "text";
    input.placeholder = "주소 (예: localhost:3000)";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.setAttribute("aria-label", "열 주소");
    const form = make("form", "browser-bar");
    form.append(back, forward, reload, input);
    const note = make("p", "side-panel-note");
    note.setAttribute("role", "status");
    const area = make("div", "browser-area");
    const pane = make("div", "side-panel-pane");
    pane.append(head(make("strong", "side-panel-title", "브라우저")), form, note, area);

    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void go();
    });
    const unsubscribe = window.chatApi.onBrowserUpdate((page) => {
      // 주소 칸은 이동한 주소로 바뀐다(적는 중에 로딩 알림이 와도 덮어쓰지 않는다).
      if (page.url && page.url !== state.page?.url) input.value = page.url;
      Object.assign(state, { page, problem: "" });
      render();
    });
    // 웹 영역의 크기가 바뀌거나(패널 너비, 창 높이), 창 너비만 바뀌어 오른쪽에 붙은 패널이 옮겨 가거나, 겹치는 화면이 열리고 닫히면 자리를 다시 알린다.
    const resize = new ResizeObserver(place);
    resize.observe(area);
    const overlays = new MutationObserver(place);
    for (const id of OVERLAY_IDS) overlays.observe(document.getElementById(id), { attributes: true, attributeFilter: ["hidden"] });
    window.addEventListener("resize", place);
    view = { input, back, forward, reload, note, area, unsubscribe, observers: [resize, overlays] };
    render();
    addTab({
      id: "browser",
      label: "브라우저",
      pane,
      show: () => {
        state.shown = true;
        place();
        if (!state.page?.url) input.focus();
      },
      hide: () => {
        state.shown = false;
        place();
      },
    });
  }

  function setEnabled(on) {
    if (on === Boolean(view)) return;
    if (on) return build();
    // 기능을 끄면 웹 뷰도 닫는다. 탭을 걷기 전에 자리를 비워 보이는 뷰가 남지 않게 한다.
    window.removeEventListener("resize", place);
    for (const observer of view.observers) observer.disconnect();
    view.unsubscribe();
    removeTab("browser");
    view = null;
    void window.chatApi.browserClose();
  }

  window.browserPanel = { setEnabled };
})();
