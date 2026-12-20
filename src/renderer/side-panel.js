// 오른쪽 패널의 틀(6-2a의 패널을 6-3a에서 기능이 여럿 들어오는 모양으로 뺐다): 방 머리줄의 단추 하나, 채팅 오른쪽의 패널(너비 끌어 조절, 닫기), 기능 탭 줄.
// 선택 기능이라 chat.html이 싣지 않는다. 켜진 패널 기능(git-panel.js, command-panel.js, browser-panel.js)이 하나라도 있으면 shell.js가 이 파일을 먼저 싣고,
// 각 기능 파일은 addTab으로 자기 탭을 더하고 removeTab으로 걷는다. 탭이 하나도 없으면 단추도 패널도 없고, 탭이 하나면 탭 줄을 숨긴다.
// 탭 하나: { id, label, pane, show(), hide(), sync() }. pane은 기능이 만든 칸이고 머리줄은 head()로 만든다(닫기 단추가 따라온다).
// show·hide는 그 탭이 보이기 시작·그치는 때(패널을 열고 닫을 때, 탭을 바꿀 때), sync는 방을 옮길 때 열려 있든 아니든 불린다. 셋 다 없어도 된다.
// 새 기능을 더할 때는 TAB_ORDER에 id를 더한다(탭 순서는 싣는 순서가 아니라 이 목록이 정한다).

(() => {
  const WIDTH_KEY = "agora.chat.sidePanelWidth";
  const LEGACY_WIDTH_KEY = "agora.chat.gitPanelWidth"; // v1.12.0의 변경 파일 패널이 쓰던 키: 새 키가 없으면 그 너비를 이어받는다.
  const MIN_WIDTH = 280;
  const MAX_WIDTH = 640;
  const DEFAULT_WIDTH = 360;
  // 패널을 놓고도 대화 쪽에 이만큼은 남아야 패널이 자리를 차지한다. 모자라면 패널이 대화 위에 겹쳐 뜬다.
  const CHAT_MIN = 400;
  const TAB_ORDER = ["git", "command", "browser"];

  // 대화 쪽에 CHAT_MIN을 남길 수 있으면 패널이 자리를 차지하고(dock), 아니면 대화 위에 겹쳐 뜨되 대화 쪽 너비까지만 넓어진다(overlay).
  function layoutFor(shellWidth, sidebarWidth, wanted) {
    const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Number(wanted) || DEFAULT_WIDTH));
    const chat = shellWidth - sidebarWidth;
    return chat - width >= CHAT_MIN ? { mode: "dock", width } : { mode: "overlay", width: Math.min(width, chat) };
  }

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const state = { open: false, active: null, wanted: Number(localStorage.getItem(WIDTH_KEY) || localStorage.getItem(LEGACY_WIDTH_KEY)) || DEFAULT_WIDTH };
  const tabs = [];
  const buttons = new Map(); // 탭 id → 탭 단추. 탭을 바꿀 때 단추를 새로 만들지 않아, 키보드로 누른 단추의 초점이 남는다.
  let view = null; // 탭이 있는 동안만 있다: { button, panel, resizer, tabbar, body, observer }
  const activeTab = () => tabs.find((tab) => tab.id === state.active);

  function layout() {
    const { mode, width } = layoutFor(document.getElementById("workspace-shell").clientWidth, document.getElementById("sidebar").offsetWidth, state.wanted);
    view.panel.style.setProperty("--side-panel-width", `${width}px`);
    view.panel.classList.toggle("is-overlay", mode === "overlay");
    view.resizer.setAttribute("aria-valuemin", String(MIN_WIDTH));
    view.resizer.setAttribute("aria-valuemax", String(MAX_WIDTH));
    view.resizer.setAttribute("aria-valuenow", String(width));
  }

  function setWidth(value, persist) {
    state.wanted = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Math.round(value)));
    if (persist) localStorage.setItem(WIDTH_KEY, String(state.wanted));
    layout();
  }

  function setOpen(open) {
    state.open = open;
    view.panel.hidden = !open;
    view.button.setAttribute("aria-expanded", String(open));
    if (!open) return activeTab().hide?.();
    layout();
    // 열면 초점을 패널로 옮겨, 키보드로는 채팅 전체를 지나지 않고 바로 패널 안으로 Tab이 간다. 탭이 입력 칸 같은 제자리를 가지면 show에서 가져간다.
    view.panel.focus();
    activeTab().show?.();
  }

  // 탭 단추가 둘 이상일 때만 보인다. 마지막에 본 탭(state.active)이 패널을 다시 열 때의 탭이다.
  function renderTabs() {
    view.tabbar.hidden = tabs.length < 2;
    for (const tab of tabs) {
      buttons.get(tab.id).setAttribute("aria-pressed", String(tab.id === state.active));
      tab.pane.hidden = tab.id !== state.active;
    }
  }

  // 탭이 더해지거나 걷힐 때만 단추를 새로 줄 세운다.
  function layoutTabs() {
    view.tabbar.replaceChildren(...tabs.map((tab) => buttons.get(tab.id)));
  }

  function activate(id) {
    if (id === state.active) return;
    if (state.open) activeTab().hide?.();
    state.active = id;
    renderTabs();
    if (state.open) activeTab().show?.();
  }

  // 기능 파일이 만드는 머리줄: 넘긴 칸들 뒤에 닫기 단추가 붙는다.
  function head(...nodes) {
    const close = make("button", "room-menu-button", "×");
    close.type = "button";
    close.setAttribute("aria-label", "패널 닫기");
    close.title = "패널 닫기 (Esc)";
    close.addEventListener("click", () => closeToButton());
    const row = make("div", "side-panel-head");
    row.append(...nodes, close);
    return row;
  }

  function closeToButton() {
    setOpen(false);
    view.button.focus();
  }

  function build() {
    const button = make("button", "room-menu-button side-panel-button", "▤");
    button.type = "button";
    button.id = "btn-side-panel";
    button.title = "패널 (변경 파일, 명령, 브라우저)";
    button.setAttribute("aria-label", "패널");
    button.setAttribute("aria-controls", "side-panel");
    button.setAttribute("aria-expanded", "false");
    document.getElementById("btn-room-menu").before(button);

    const panel = make("aside", "side-panel");
    panel.id = "side-panel";
    panel.hidden = true;
    panel.tabIndex = -1;
    panel.setAttribute("aria-label", "패널");
    const resizer = make("div", "side-panel-resizer");
    resizer.tabIndex = 0;
    resizer.setAttribute("role", "separator");
    resizer.setAttribute("aria-orientation", "vertical");
    resizer.setAttribute("aria-label", "패널 너비 조절");
    const tabbar = make("div", "side-panel-tabs");
    tabbar.setAttribute("role", "group");
    tabbar.setAttribute("aria-label", "패널 기능");
    const body = make("div", "side-panel-body");
    panel.append(resizer, tabbar, body);
    document.getElementById("workspace-shell").append(panel);

    button.addEventListener("click", () => setOpen(!state.open));
    panel.addEventListener("keydown", (event) => {
      if (event.key === "Escape") closeToButton();
    });
    resizer.addEventListener("pointerdown", (event) => {
      event.preventDefault();
      resizer.setPointerCapture(event.pointerId);
    });
    resizer.addEventListener("pointermove", (event) => {
      if (resizer.hasPointerCapture(event.pointerId)) setWidth(document.getElementById("workspace-shell").getBoundingClientRect().right - event.clientX, false);
    });
    const finish = (event) => {
      if (!resizer.hasPointerCapture(event.pointerId)) return;
      resizer.releasePointerCapture(event.pointerId);
      setWidth(state.wanted, true);
    };
    resizer.addEventListener("pointerup", finish);
    resizer.addEventListener("pointercancel", finish);
    resizer.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      setWidth(state.wanted + (event.key === "ArrowLeft" ? 16 : -16), true);
    });

    // 창이나 사이드바 너비가 바뀌면 패널이 자리를 차지할지 겹칠지 다시 정한다.
    const observer = new ResizeObserver(() => layout());
    observer.observe(document.getElementById("workspace-shell"));
    observer.observe(document.getElementById("sidebar"));
    view = { button, panel, resizer, tabbar, body, observer };
  }

  function addTab(tab) {
    if (tabs.some((entry) => entry.id === tab.id)) return;
    if (!view) build();
    tabs.push(tab);
    tabs.sort((a, b) => TAB_ORDER.indexOf(a.id) - TAB_ORDER.indexOf(b.id));
    const button = make("button", "side-panel-tab", tab.label);
    button.type = "button";
    button.addEventListener("click", () => activate(tab.id));
    buttons.set(tab.id, button);
    view.body.append(tab.pane);
    state.active ||= tab.id;
    layoutTabs();
    renderTabs();
  }

  function removeTab(id) {
    const index = tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return;
    const [tab] = tabs.splice(index, 1);
    buttons.delete(id);
    if (state.open && state.active === id) tab.hide?.();
    tab.pane.remove();
    if (!tabs.length) {
      view.observer.disconnect();
      view.button.remove();
      view.panel.remove();
      view = null;
      Object.assign(state, { open: false, active: null });
      return;
    }
    if (state.active === id) {
      state.active = tabs[0].id;
      if (state.open) tabs[0].show?.();
    }
    layoutTabs();
    renderTabs();
  }

  // 방을 옮길 때 탭마다 알린다(패널이 닫혀 있어도 불린다).
  function sync() {
    for (const tab of tabs) tab.sync?.();
  }

  const isShown = (id) => state.open && state.active === id;

  window.sidePanel = { addTab, removeTab, head, make, sync, isShown, layoutFor };
})();
