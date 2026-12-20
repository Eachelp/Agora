/* global activeSessionId */
// 변경 파일 패널(6-2a): 방 머리줄의 단추와 채팅 오른쪽의 읽기 전용 패널(변경 파일 목록, 파일 하나의 diff).
// 선택 기능이라 chat.html이 싣지 않는다. shell.js의 syncGitPanel이 설정이 켜진 동안에만 이 파일을 싣고,
// 싣고 나면 setEnabled로 단추와 패널을 만들고 걷는다(파일은 창을 다시 열 때까지 남는다). 방을 옮기면 shell.js가 sync를 부른다.
// chat.js의 전역은 activeSessionId만 읽는다. git은 main이 읽고(chat:git:*) 이 파일은 그리기만 한다.

(() => {
  const WIDTH_KEY = "agora.chat.gitPanelWidth";
  const MIN_WIDTH = 280;
  const MAX_WIDTH = 640;
  const DEFAULT_WIDTH = 360;
  // 패널을 놓고도 대화 쪽에 이만큼은 남아야 패널이 자리를 차지한다. 모자라면 패널이 대화 위에 겹쳐 뜬다.
  const CHAT_MIN = 400;
  const NOTES = {
    "no-workspace": "이 프로젝트에는 작업 폴더가 없습니다. 프로젝트 설정에서 폴더를 고르면 변경 파일을 볼 수 있습니다.",
    "no-git": "git을 실행하지 못했습니다. git이 설치돼 있어야 변경 파일을 볼 수 있습니다.",
    "not-repo": "작업 폴더가 git 저장소가 아닙니다.",
    "no-commit": "아직 커밋이 없습니다. 첫 커밋 뒤부터 변경 파일을 볼 수 있습니다.",
    empty: "변경된 파일이 없습니다.",
  };
  const STATUS_TITLES = { M: "수정", A: "추가", D: "삭제", R: "이름 바꿈", "?": "추적하지 않는 새 파일", U: "충돌" };

  // 대화 쪽에 CHAT_MIN을 남길 수 있으면 패널이 자리를 차지하고(dock), 아니면 대화 위에 겹쳐 뜨되 대화 쪽 너비까지만 넓어진다(overlay).
  function layoutFor(shellWidth, sidebarWidth, wanted) {
    const width = Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, Number(wanted) || DEFAULT_WIDTH));
    const chat = shellWidth - sidebarWidth;
    return chat - width >= CHAT_MIN ? { mode: "dock", width } : { mode: "overlay", width: Math.min(width, chat) };
  }

  // diff 글을 줄 종류별로 나눈다. 첫 @@ 앞의 머리(diff --git, index, ---, +++)는 경로가 이미 머리줄에 있어 버리고, @@가 없으면(권한만 바뀐 파일 등) 그대로 보인다.
  function diffRows(text) {
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    let hunk = false;
    const rows = lines.map((line) => {
      hunk ||= line.startsWith("@@");
      const kind = !hunk || line.startsWith("\\") ? "meta" : { "@": "hunk", "+": "add", "-": "del" }[line[0]] || "ctx";
      return { kind, text: line };
    });
    const first = rows.findIndex((row) => row.kind === "hunk");
    return first < 0 ? rows : rows.slice(first);
  }

  function make(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  const state = { open: false, sessionId: null, selected: null, busy: false, token: 0, wanted: Number(localStorage.getItem(WIDTH_KEY)) || DEFAULT_WIDTH };
  let view = null; // 켜진 동안만 있다: { button, panel, resizer, back, title, body, observer, unsubscribe }

  function layout() {
    const { mode, width } = layoutFor(document.getElementById("workspace-shell").clientWidth, document.getElementById("sidebar").offsetWidth, state.wanted);
    view.panel.style.setProperty("--git-panel-width", `${width}px`);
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

  function showNote(text, isError = false) {
    const note = make("p", `git-panel-note${isError ? " is-error" : ""}`, text);
    note.setAttribute("role", "status");
    view.body.replaceChildren(note);
  }

  // 머리줄: 목록이면 "변경 파일"과 개수, diff면 [← 목록]과 그 파일 경로(좁으면 폴더 부분이 먼저 줄고 파일 이름이 남는다).
  function setHead(title, inDiff) {
    const slash = title.lastIndexOf("/") + 1;
    if (inDiff) view.title.replaceChildren(make("span", "git-file-dir", title.slice(0, slash)), make("span", "git-file-name", title.slice(slash)));
    else view.title.textContent = title;
    view.title.title = inDiff ? title : "";
    view.back.hidden = !inDiff;
  }

  function fileRow(file) {
    const slash = file.path.lastIndexOf("/") + 1;
    const button = make("button", "git-file");
    button.type = "button";
    button.title = `${STATUS_TITLES[file.status] || ""} · ${file.path}`;
    const status = make("span", "git-status", file.status);
    status.dataset.status = file.status;
    const path = make("span", "git-file-path");
    path.append(make("span", "git-file-dir", file.path.slice(0, slash)), make("span", "git-file-name", file.path.slice(slash)));
    button.append(status, path);
    if (file.added !== null) button.append(make("span", "git-count is-added", `+${file.added}`));
    if (file.removed !== null) button.append(make("span", "git-count is-removed", `−${file.removed}`));
    button.addEventListener("click", async () => {
      await openDiff(file.path);
      view?.back.focus();
    });
    const item = make("li");
    item.append(button);
    return item;
  }

  function renderList(result) {
    state.selected = null;
    setHead(`변경 파일 ${result.files.length}개`, false);
    if (!result.files.length) return showNote(NOTES.empty);
    const list = make("ul", "git-file-list");
    for (const file of result.files) list.append(fileRow(file));
    view.body.replaceChildren(list);
    if (result.truncated) view.body.append(make("p", "git-panel-note", "목록이 너무 길어 앞부분만 보입니다."));
  }

  function renderDiff(path, result) {
    setHead(path, true);
    if (result.kind === "binary") return showNote("바이너리 파일이라 내용을 보이지 않습니다.");
    const rows = diffRows(result.diff || "");
    if (!rows.length) return showNote("보일 내용이 없습니다. 빈 파일이거나 내용이 바뀌지 않았습니다.");
    const diff = make("div", "git-diff");
    diff.tabIndex = 0;
    diff.setAttribute("role", "region");
    diff.setAttribute("aria-label", `${path}의 변경 내용`);
    for (const row of rows) diff.append(make("div", `git-diff-line is-${row.kind}`, row.text));
    view.body.replaceChildren(diff);
    if (result.truncated) view.body.append(make("p", "git-panel-note", "너무 커서 앞부분만 보입니다."));
  }

  // 요청마다 번호를 매겨, 그사이 방을 옮기거나 패널을 닫아 낡은 답이 된 것은 버린다. quiet이면 보던 화면을 "불러오는 중"으로 바꾸지 않고 새 답이 오면 바꾼다.
  async function refresh(quiet = false) {
    const sessionId = activeSessionId;
    const token = ++state.token;
    const keep = state.selected;
    if (!quiet) showNote("불러오는 중…");
    const result = await window.chatApi.gitStatus(sessionId);
    if (token !== state.token || !view) return;
    if (!result?.ok || result.kind !== "ok") {
      setHead("변경 파일", false);
      return showNote(result?.ok ? NOTES[result.kind] : result?.error || "변경 파일을 읽지 못했습니다.", !result?.ok);
    }
    // 보던 파일이 아직 목록에 있으면 그 diff를 새로 읽는다(실행이 끝나 내용이 바뀌었을 수 있다).
    if (keep && result.files.some((file) => file.path === keep)) await openDiff(keep, token, quiet);
    else renderList(result);
  }

  async function openDiff(path, token = ++state.token, quiet = false) {
    const sessionId = activeSessionId;
    state.selected = path;
    if (!quiet) {
      setHead(path, true);
      showNote("불러오는 중…");
    }
    const result = await window.chatApi.gitDiff(sessionId, path);
    if (token !== state.token || !view) return;
    if (result?.ok) renderDiff(path, result);
    else showNote(result?.error || "diff를 읽지 못했습니다.", true);
  }

  // [← 목록]: 보는 사이 바뀌었을 수 있어 목록을 다시 읽는다.
  async function backToList() {
    state.selected = null;
    await refresh();
    view?.body.querySelector(".git-file")?.focus();
  }

  function setOpen(open) {
    state.open = open;
    view.panel.hidden = !open;
    view.button.setAttribute("aria-expanded", String(open));
    if (!open) {
      state.token += 1;
      return;
    }
    layout();
    state.selected = null;
    void refresh();
  }

  function build() {
    const button = make("button", "room-menu-button git-panel-button", "±");
    button.type = "button";
    button.id = "btn-git-panel";
    button.title = "변경 파일 패널 (git 변경 파일과 diff)";
    button.setAttribute("aria-label", "변경 파일 패널");
    button.setAttribute("aria-controls", "git-panel");
    button.setAttribute("aria-expanded", "false");
    document.getElementById("btn-room-menu").before(button);

    const panel = make("aside", "git-panel");
    panel.id = "git-panel";
    panel.hidden = true;
    // 열면 초점을 패널로 옮겨, 키보드로는 채팅 전체를 지나지 않고 바로 패널 안으로 Tab이 간다.
    panel.tabIndex = -1;
    panel.setAttribute("aria-label", "변경 파일");
    const resizer = make("div", "git-panel-resizer");
    resizer.tabIndex = 0;
    resizer.setAttribute("role", "separator");
    resizer.setAttribute("aria-orientation", "vertical");
    resizer.setAttribute("aria-label", "변경 파일 패널 너비 조절");
    const back = make("button", "button-small", "← 목록");
    back.type = "button";
    back.hidden = true;
    const title = make("strong", "git-panel-title", "변경 파일");
    const reload = make("button", "button-small", "새로 고침");
    reload.type = "button";
    const close = make("button", "room-menu-button", "×");
    close.type = "button";
    close.setAttribute("aria-label", "패널 닫기");
    close.title = "패널 닫기 (Esc)";
    const head = make("div", "git-panel-head");
    head.append(back, title, reload, close);
    const body = make("div", "git-panel-body");
    panel.append(resizer, head, body);
    document.getElementById("workspace-shell").append(panel);

    button.addEventListener("click", () => {
      setOpen(!state.open);
      if (state.open) panel.focus();
    });
    close.addEventListener("click", () => { setOpen(false); button.focus(); });
    reload.addEventListener("click", () => void refresh());
    back.addEventListener("click", backToList);
    panel.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      button.focus();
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
    // 이 방의 실행이 끝나면(바쁨에서 한가함으로) 열려 있는 패널을 새로 고친다.
    const unsubscribe = window.chatApi.onTurnState(({ sessionId, current, running }) => {
      if (sessionId !== activeSessionId) return;
      const busy = Boolean(current) || (running?.length || 0) > 0;
      const ended = state.busy && !busy;
      state.busy = busy;
      if (ended && state.open) void refresh(true);
    });
    view = { button, panel, resizer, back, title, body, observer, unsubscribe };
  }

  function setEnabled(on) {
    if (on === Boolean(view)) return;
    if (on) {
      state.sessionId = activeSessionId;
      state.busy = true;
      build();
      return;
    }
    state.token += 1;
    state.open = false;
    view.observer.disconnect();
    view.unsubscribe();
    view.button.remove();
    view.panel.remove();
    view = null;
  }

  // 방을 옮기면 보던 파일을 버리고, 열려 있으면 새 방의 목록을 읽는다. 실행 중에 들어왔는지 알 수 없어 바쁜 것으로 두고(켤 때도 같다),
  // 한가하다는 알림이 처음 오면 한 번 더 조용히 읽는다.
  function sync() {
    if (!view || state.sessionId === activeSessionId) return;
    state.sessionId = activeSessionId;
    state.busy = true;
    state.selected = null;
    if (state.open) void refresh();
  }

  window.gitPanel = { setEnabled, sync, layoutFor, diffRows };
})();
