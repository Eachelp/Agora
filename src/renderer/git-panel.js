/* global activeSessionId */
// 변경 파일 패널(6-2a)의 "변경" 탭: 변경 파일 목록과 파일 하나의 diff(읽기 전용).
// 선택 기능이라 chat.html이 싣지 않는다. shell.js가 설정이 켜진 동안에만 side-panel.js(패널 틀) 다음에 이 파일을 싣고,
// 싣고 나면 setEnabled로 탭을 더하고 걷는다(파일은 창을 다시 열 때까지 남는다). 방을 옮기면 틀이 탭의 sync를 부른다.
// chat.js의 전역은 activeSessionId만 읽는다. git은 main이 읽고(chat:git:*) 이 파일은 그리기만 한다.

(() => {
  const { make, head, addTab, removeTab, isShown } = window.sidePanel;
  const NOTES = {
    "no-workspace": "이 프로젝트에는 작업 폴더가 없습니다. 프로젝트 설정에서 폴더를 고르면 변경 파일을 볼 수 있습니다.",
    "no-git": "git을 실행하지 못했습니다. git이 설치돼 있어야 변경 파일을 볼 수 있습니다.",
    "not-repo": "작업 폴더가 git 저장소가 아닙니다.",
    "no-commit": "아직 커밋이 없습니다. 첫 커밋 뒤부터 변경 파일을 볼 수 있습니다.",
    empty: "변경된 파일이 없습니다.",
  };
  const STATUS_TITLES = { M: "수정", A: "추가", D: "삭제", R: "이름 바꿈", "?": "추적하지 않는 새 파일", U: "충돌" };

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

  const state = { sessionId: null, selected: null, busy: false, token: 0 };
  let view = null; // 켜진 동안만 있다: { back, title, body, unsubscribe }

  function showNote(text, isError = false) {
    const note = make("p", `side-panel-note${isError ? " is-error" : ""}`, text);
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
    if (result.truncated) view.body.append(make("p", "side-panel-note", "목록이 너무 길어 앞부분만 보입니다."));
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
    if (result.truncated) view.body.append(make("p", "side-panel-note", "너무 커서 앞부분만 보입니다."));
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

  // 방을 옮기면 보던 파일을 버리고, 이 탭이 보이는 중이면 새 방의 목록을 읽는다. 실행 중에 들어왔는지 알 수 없어 바쁜 것으로 두고(켤 때도 같다),
  // 한가하다는 알림이 처음 오면 한 번 더 조용히 읽는다.
  function sync() {
    if (state.sessionId === activeSessionId) return;
    state.sessionId = activeSessionId;
    state.busy = true;
    state.selected = null;
    if (isShown("git")) void refresh();
  }

  function build() {
    const back = make("button", "button-small", "← 목록");
    back.type = "button";
    back.hidden = true;
    const title = make("strong", "side-panel-title", "변경 파일");
    const reload = make("button", "button-small", "새로 고침");
    reload.type = "button";
    const body = make("div", "side-panel-body");
    const pane = make("div", "side-panel-pane");
    pane.append(head(back, title, reload), body);
    reload.addEventListener("click", () => void refresh());
    back.addEventListener("click", backToList);
    // 이 방의 실행이 끝나면(바쁨에서 한가함으로) 보이는 중인 목록을 새로 고친다.
    const unsubscribe = window.chatApi.onTurnState(({ sessionId, current, running }) => {
      if (sessionId !== activeSessionId) return;
      const busy = Boolean(current) || (running?.length || 0) > 0;
      const ended = state.busy && !busy;
      state.busy = busy;
      if (ended && isShown("git")) void refresh(true);
    });
    view = { back, title, body, unsubscribe };
    // 보이기 시작할 때마다 처음 목록부터 새로 읽고, 그치면(닫기·다른 탭) 아직 오지 않은 답을 버린다.
    addTab({
      id: "git",
      label: "변경",
      pane,
      show: () => {
        state.selected = null;
        void refresh();
      },
      hide: () => { state.token += 1; },
      sync,
    });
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
    view.unsubscribe();
    removeTab("git");
    view = null;
  }

  window.gitPanel = { setEnabled, diffRows };
})();
