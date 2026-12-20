// 프로젝트·대화 사이드바: 프로젝트 트리와 대화 목록 그리기, 고르기, 이름 바꾸기, 옮기기, 지우기 메뉴.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function formatRelativeTime(ts) {
  if (!ts) return "";
  const diff = Date.now() - ts;
  if (diff < 60_000) return "방금";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}분 전`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}시간 전`;
  return new Date(ts).toLocaleDateString();
}

function baseName(dirPath) {
  const parts = String(dirPath || "").split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || dirPath || "";
}

function activeProjectEntry() {
  return projects.find((project) => project.id === activeProjectId) || null;
}

function readClosedProjects() {
  try {
    const saved = JSON.parse(localStorage.getItem(PROJECT_TREE_CLOSED_KEY) || "[]");
    return new Set(Array.isArray(saved) ? saved : []);
  } catch {
    return new Set();
  }
}

function persistClosedProjects() {
  localStorage.setItem(PROJECT_TREE_CLOSED_KEY, JSON.stringify([...closedProjects]));
}

function setProjectOpen(projectId, open) {
  if (open) closedProjects.delete(projectId);
  else closedProjects.add(projectId);
  persistClosedProjects();
}

function revealActiveSession() {
  if (!activeSessionId || activeSessionId === revealedSessionId) return;
  for (const [projectId, entries] of Object.entries(sessionsByProject)) {
    const active = entries.find((entry) => entry.id === activeSessionId);
    if (active) {
      // 소속 프로젝트를 실제로 찾았을 때만 처리 완료로 표시합니다. 세션 목록이
      // 아직 도착하지 않은 첫 렌더에서 표시해 버리면 이후 렌더가 모두 건너뜁니다.
      revealedSessionId = activeSessionId;
      setProjectOpen(projectId, true);
      // 보관한 방을 열었으면(검색 결과 등) 보관함도 펼쳐 방 행이 보이게 한다.
      if (active.archived) setArchiveOpen(projectId, true);
      return;
    }
  }
}

// 사이드바는 프로젝트를 토글로 삼는 트리 하나입니다. 각 프로젝트 아래에 그 프로젝트의
// 채팅이 들어가고, 행 우측의 +(새 채팅)·⋯(설정)으로 프로젝트 단위 동작을 수행합니다.
function renderProjects() {
  // 이름을 고치는 중에는 다시 그리지 않습니다. 다른 창에서 온 갱신 때문에
  // 입력창이 통째로 사라져 편집이 날아가는 사고를 막습니다. (commit이 끝나면 직접 호출합니다)
  if (renamingSessionId) {
    renderSessionsPending = true;
    return;
  }
  renderSessionsPending = false;
  revealActiveSession();
  projectListEl.textContent = "";

  for (const project of projects) {
    const item = document.createElement("li");
    item.className = "project-item";
    const isActive = project.id === activeProjectId;
    if (isActive) item.classList.add("is-active");
    const open = !closedProjects.has(project.id);

    const row = document.createElement("div");
    row.className = "project-row";

    const caret = document.createElement("button");
    caret.type = "button";
    caret.className = "project-caret";
    caret.textContent = "›";
    caret.title = open ? "채팅 목록 접기" : "채팅 목록 펼치기";
    caret.setAttribute("aria-expanded", String(open));
    caret.setAttribute("aria-label", `${project.name} 채팅 목록 ${open ? "접기" : "펼치기"}`);
    if (open) caret.classList.add("is-open");
    caret.addEventListener("click", (event) => {
      event.stopPropagation();
      setProjectOpen(project.id, !open);
      renderProjects();
    });

    const select = document.createElement("button");
    select.type = "button";
    select.className = "project-select";
    const name = document.createElement("span");
    name.className = "project-name";
    name.textContent = project.name;
    // 접힌 프로젝트는 안의 방이 보이지 않으니, 끝남·실패·대기·실행 중인 방이 있으면 점 하나로 알린다.
    // 점은 이름 글자 앞에 둔다: 줄 끝에 두면 긴 이름 뒤에서 둘째 줄로 밀려 가려지고, 이름 안에 두면 이름이 말줄임으로 줄어도 점은 남는다.
    const activity = open ? null : projectActivity(sessionsByProject[project.id] || []);
    if (activity) {
      const dot = document.createElement("i");
      dot.className = `session-status project-activity ${rowDotClass(activity)}`;
      dot.title = `이 프로젝트의 채팅: ${attentionLabel(activity) || "실행 중"}`;
      name.insertBefore(dot, name.firstChild);
    }
    select.append(name);
    // 연결된 폴더는 이름 옆의 흐린 접미사로만 붙입니다(VS Code/Slack식 한 줄 행).
    // 폴더명이 프로젝트 이름과 같으면 같은 단어를 두 번 보여줄 뿐이라 생략합니다.
    if (project.workspace) {
      const folder = baseName(project.workspace);
      select.title = project.workspace;
      if (folder !== project.name) {
        const workspace = document.createElement("span");
        workspace.className = "project-meta";
        workspace.textContent = folder;
        select.append(workspace);
      }
    }
    // 행 클릭 = 프로젝트 선택 + 펼침. 접기는 화살표로만 합니다.
    select.addEventListener("click", () => {
      setProjectOpen(project.id, true);
      if (project.id === activeProjectId) renderProjects();
      else void selectProject(project.id);
    });

    const actions = document.createElement("span");
    actions.className = "project-actions";
    const addChat = document.createElement("button");
    addChat.type = "button";
    addChat.className = "project-action";
    addChat.title = `${project.name}에 새 채팅 (Ctrl/⌘+N)`;
    addChat.setAttribute("aria-label", `${project.name}에 새 채팅`);
    addChat.textContent = "+";
    addChat.addEventListener("click", (event) => {
      event.stopPropagation();
      void createChatIn(project.id);
    });
    const settings = document.createElement("button");
    settings.type = "button";
    settings.className = "project-action";
    settings.dataset.projectSettings = project.id;
    settings.title = "프로젝트 설정";
    settings.textContent = "⋯";
    settings.addEventListener("click", (event) => {
      event.stopPropagation();
      openProjectSettings(settings, project);
    });
    actions.append(addChat, settings);

    row.append(caret, select, actions);
    item.append(row);

    if (open) {
      const list = document.createElement("ul");
      list.className = "session-list project-sessions";
      // 새 채팅은 프로젝트 행 우측의 +가 맡는다. 예전에는 목록 맨 위에도 같은
      // 동작의 '＋ 새 채팅' 줄을 뒀는데, 채팅 행과 자리·들여쓰기가 같아 목록의
      // 한 줄로 읽혔다. 입구를 하나로 줄이고 그 +를 눈에 띄게 만든다.
      const entries = sessionsByProject[project.id] || [];
      appendRoomRows(list, project.id, entries);
      item.append(list);
    }

    projectListEl.append(item);
  }
}

async function createChatIn(projectId) {
  if (!projectId || creatingChat) return;
  creatingChat = true;
  try {
    setProjectOpen(projectId, true);
    const result = await call(window.chatApi.sessionsCreate(projectId));
    if (result) {
      applyFullState(result);
      // 만들고 나서 다시 입력창을 클릭하게 하지 않는다.
      composerInput.focus();
    }
  } finally {
    creatingChat = false;
  }
}

async function selectProject(projectId) {
  if (projectId === activeProjectId) return;
  const result = await call(window.chatApi.projectsSelect(projectId));
  if (result) applyFullState(result);
}

// 대화가 실제로 속한 프로젝트. 트리에는 모든 프로젝트의 대화가 보이므로 활성 프로젝트와 같다고 볼 수 없다.
function sessionOwnerProjectId(session) {
  for (const [projectId, entries] of Object.entries(sessionsByProject)) {
    if (entries.some((entry) => entry.id === session.id)) return projectId;
  }
  return session.projectId || null;
}

function openSessionMovePopover(anchor, session) {
  const ownerProjectId = sessionOwnerProjectId(session);
  openPopover(anchor, (target) => {
    const title = document.createElement("strong");
    title.className = "project-popover-title";
    title.textContent = "대화를 프로젝트로 이동";
    target.append(title);

    for (const project of projects) {
      const row = document.createElement("div");
      row.className = "project-move-row";

      const option = document.createElement("button");
      option.type = "button";
      option.className = "project-move-option";
      option.textContent = project.id === ownerProjectId
        ? `${project.name} (현재)`
        : project.name;
      option.disabled = project.id === ownerProjectId;
      row.append(option);

      option.addEventListener("click", async () => {
        const result = await call(
          window.chatApi.sessionsMove(session.id, project.id)
        );
        if (result) {
          closePopover();
          applyFullState(result);
        }
      });
      target.append(row);
    }
  });
}

// 채팅 목록은 프로젝트 트리 안에 그려지므로, 세션 렌더 = 트리 전체 렌더입니다.
// (이름 편집 가드는 renderProjects가 담당합니다)
function renderSessions() {
  renderProjects();
}

function buildSessionItem(entry) {
  {
    const item = document.createElement("li");
    item.className = "session-item";
    item.dataset.sessionId = entry.id;
    if (entry.id === activeSessionId) item.classList.add("is-active");
    if (entry.archived) item.classList.add("is-archived");

    const main = document.createElement("button");
    main.type = "button";
    main.className = "session-select";

    const titleLine = document.createElement("span");
    titleLine.className = "session-title-line";
    const attention = attentionOf(entry);
    if (attention === "question") {
      // 사용자의 답을 기다리는 질문 카드가 있다. 다른 방을 보고 있어도 알 수 있게 '실행 중'과 다르게 보인다.
      const dot = document.createElement("i");
      dot.className = "session-status is-waiting";
      dot.title = "질문에 답을 기다리는 중";
      titleLine.append(dot);
      main.title = "이 대화에서 질문에 답을 기다리고 있습니다. 대화를 열어 답해 주세요.";
    } else if (attention) {
      // 끝남·실패·승인 대기. 움직이지 않는 점이라 '실행 중'과 구분된다.
      const dot = document.createElement("i");
      dot.className = `session-status ${rowDotClass(attention)}`;
      dot.title = attentionLabel(attention);
      titleLine.append(dot);
    } else if (entry.status === "running") {
      const dot = document.createElement("i");
      dot.className = "session-status is-running";
      dot.title = "실행 중";
      titleLine.append(dot);
    } else if (entry.status === "interrupted") {
      const dot = document.createElement("i");
      dot.className = "session-status is-interrupted";
      dot.title = "이전 실행이 중단되었습니다";
      titleLine.append(dot);
    }
    const titleText = document.createElement("span");
    titleText.className = "session-name";
    titleText.dataset.sessionName = entry.id;
    titleText.textContent = entry.title;
    titleLine.append(titleText);
    if (entry.pinned) {
      const pin = document.createElement("span");
      pin.className = "session-pin";
      pin.title = "이 목록의 맨 위에 고정됨";
      pin.textContent = "고정";
      titleLine.append(pin);
    }
    if (attention) {
      const badge = document.createElement("span");
      badge.className = `session-wait is-${attention}`;
      badge.textContent = attentionLabel(attention);
      titleLine.append(badge);
    }

    // 시각도 제목과 같은 줄에 흐리게 붙입니다. 부모(프로젝트)가 한 줄인데
    // 자식이 두 줄이면 위계가 뒤집혀 보입니다.
    // 워크스페이스는 프로젝트 단위 설정이라 채팅마다 다시 알리지 않습니다.
    // 다만 표시(질문 대기·끝남·실패·승인 대기)가 붙은 방과 고정한 방('고정' 표시가 대신한다)은 시각을 뺍니다.
    // 점·표시·시각·⋯이 한 줄에 다 있으면 제목이 대여섯 글자만 남습니다.
    if (!attention && !entry.pinned) {
      const time = document.createElement("span");
      time.className = "session-meta";
      time.textContent = formatRelativeTime(entry.updatedAt);
      titleLine.append(time);
    }
    main.append(titleLine);
    main.addEventListener("click", () => selectSession(entry.id));
    main.addEventListener("dblclick", () => startSessionRename(entry.id));

    // 아이콘 3개를 제목 위에 겹쳐 두는 대신 ⋯ 하나로 모았습니다.
    // 항상 자리를 차지하므로 제목을 가리지 않고, hover 전에도 조준할 수 있습니다.
    const moreBtn = document.createElement("button");
    moreBtn.type = "button";
    moreBtn.className = "session-action";
    moreBtn.dataset.sessionMore = entry.id;
    moreBtn.title = "이름 바꾸기 · 고정 · 이동 · 보관 · 삭제";
    moreBtn.setAttribute("aria-label", `${entry.title} 메뉴 열기`);
    moreBtn.setAttribute("aria-haspopup", "true");
    moreBtn.textContent = "⋯";
    moreBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      // 이름 편집 중이었다면 blur → commit → 재렌더로 이 버튼이 교체됐을 수 있습니다.
      // 그때는 새로 그려진 같은 세션의 버튼을 기준점으로 씁니다.
      const anchor = sessionMoreAnchor(entry.id) || moreBtn;
      openSessionMenu(anchor.getBoundingClientRect(), entry);
    });

    // 목록 어디를 우클릭해도 같은 메뉴가 커서 위치에 열립니다.
    item.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      openSessionMenu(pointRect(event), entry);
    });

    item.append(main, moreBtn);
    return item;
  }
}

// 방 행의 표시. 질문 대기는 방이 들고 있는 값(waitingQuestion)이, 나머지는 방 메타의 attention이 정한다(chat/ipc/attention.js).
// 이 폴더의 파일은 함수 선언만 둘 수 있어(chat-renderer-bundle 시험) 표는 switch로 쓴다.
function attentionLabel(kind) {
  switch (kind) {
    case "done": return "끝남";
    case "failed": return "실패";
    case "approval": return "승인 대기";
    case "question": return "질문 대기";
    default: return null;
  }
}

// 승인·질문 대기는 같은 호박색 점(is-waiting)이고, 표지 글이 둘을 가른다.
function rowDotClass(kind) {
  switch (kind) {
    case "done": return "is-done";
    case "failed": return "is-failed";
    case "running": return "is-running";
    default: return "is-waiting";
  }
}

function attentionOf(entry) {
  if (entry.waitingQuestion) return "question";
  return attentionLabel(entry.attention) ? entry.attention : null;
}

// 승인·질문을 기다리는 방이 있으면 그 종류(승인 > 질문), 없으면 null. 일이 막힌 것이라 보관한 방도 알려야 해서 따로 뗐다.
function blockedKind(entries) {
  const kinds = new Set(entries.map(attentionOf));
  return ["approval", "question"].find((kind) => kinds.has(kind)) || null;
}

// 접힌 프로젝트 행의 점: 안의 방 가운데 가장 급한 표시(승인·질문 대기 > 실패 > 끝남), 없으면 실행 중, 그것도 없으면 점이 없다.
function projectActivity(all) {
  // 보관한 방은 목록에서 치운 방이라 끝남·실패·실행 중은 알리지 않는다. 승인·질문 대기는 보관했어도 알린다.
  const entries = all.filter((entry) => !entry.archived || blockedKind([entry]));
  const kinds = new Set(entries.map(attentionOf));
  const urgent = ["approval", "question", "failed", "done"].find((kind) => kinds.has(kind));
  return urgent || (entries.some((entry) => entry.status === "running") ? "running" : null);
}

function sessionMoreAnchor(sessionId) {
  return projectListEl.querySelector(`[data-session-more="${CSS.escape(sessionId)}"]`);
}

// 사이드바 목록에서 해당 대화의 제목을 인라인 편집으로 바꿉니다.
function startSessionRename(sessionId) {
  const titleEl = projectListEl.querySelector(`[data-session-name="${CSS.escape(sessionId)}"]`);
  if (!titleEl) return;
  titleEl.scrollIntoView({ block: "nearest" });
  startInlineRename(titleEl, sessionId);
}

// 상단 제목에서 바로 편집합니다. (사이드바가 접혀 있을 때의 F2 경로이기도 합니다)
// 버튼 안에 input을 넣으면 포커스가 먹지 않으므로 버튼 자체를 input으로 갈아 끼웁니다.
// startInlineRename이 commit에서 원래 요소를 되돌려 놓습니다.
function startHeaderRename() {
  const entry = activeSessionEntry();
  if (!entry || renamingSessionId) return;
  startInlineRename(sessionTitleEl, entry.id);
}

async function deleteSession(entry) {
  const yes = await confirmInApp(
    `"${entry.title}" 세션을 휴지통으로 옮길까요?\n첨부 사본도 함께 이동하며 30일 후 정리됩니다.`
  );
  if (!yes) return;
  const result = await call(window.chatApi.sessionsDelete(entry.id));
  if (!result) return;
  applyFullState(result);
  // 방을 옮기며 보관한 초안까지 지우도록 상태를 적용한 뒤에 정리한다.
  forgetRoom(entry.id);
}

function openSessionMenu(rect, entry) {
  openPopoverAt(rect, (target) => {
    buildPopoverMenu(target, [
      {
        label: "이름 바꾸기",
        hint: "F2",
        run: () => {
          closePopover();
          startSessionRename(entry.id);
        },
      },
      ...(entry.archived ? [] : [{
        label: entry.pinned ? "고정 해제" : "맨 위에 고정",
        run: () => {
          closePopover();
          toggleSessionPinned(entry);
        },
      }]),
      ...roomMoveItems(entry),
      {
        label: "다른 프로젝트로 이동",
        run: () => {
          closePopover();
          // 팝오버 요소는 하나뿐이라, 닫고 다음 프레임에 이동 팝오버를 다시 엽니다.
          requestAnimationFrame(() => {
            const anchor = sessionMoreAnchor(entry.id);
            if (anchor) openSessionMovePopover(anchor, entry);
          });
        },
      },
      {
        label: entry.archived ? "보관 해제" : "보관",
        run: () => {
          closePopover();
          toggleSessionArchived(entry);
        },
      },
      {
        label: "휴지통으로 이동",
        danger: true,
        run: () => {
          closePopover();
          void deleteSession(entry);
        },
      },
    ]);
  });
}

function startInlineRename(titleTextEl, sessionId) {
  if (renamingSessionId) return;
  renamingSessionId = sessionId;
  const current = titleTextEl.textContent;
  const input = document.createElement("input");
  input.type = "text";
  input.className = "session-rename-input";
  input.setAttribute("aria-label", "대화 이름");
  input.value = current;
  input.maxLength = 80;
  titleTextEl.replaceWith(input);
  input.focus();
  input.select();

  let done = false;
  const commit = async (save) => {
    if (done) return;
    done = true;
    renamingSessionId = null;
    const next = input.value.trim();
    input.replaceWith(titleTextEl);
    const changed = Boolean(save && next && next !== current);
    if (changed) {
      const result = await call(window.chatApi.sessionsRename(sessionId, next));
      if (result) {
        sessions = result.sessions || sessions;
        sessionsByProject = result.sessionsByProject || sessionsByProject;
        if (sessionMeta && sessionMeta.id === sessionId) {
          sessionMeta = { ...sessionMeta, title: next };
        }
      }
    }
    // 바뀐 게 없으면 목록을 건드리지 않습니다. blur 직후 목록을 통째로 새로 그리면
    // 그 blur를 일으킨 클릭(다른 항목의 ⋯ 등)이 사라진 요소 위에서 삼켜집니다.
    if (changed || renderSessionsPending) renderSessions();
    renderHeader();
  };
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !event.isComposing) commit(true);
    if (event.key === "Escape") commit(false);
  });
  input.addEventListener("blur", () => commit(true));
}

async function selectSession(sessionId) {
  if (sessionId === activeSessionId) return;
  const result = await call(window.chatApi.sessionsSelect(sessionId));
  if (result) applyFullState(result);
}
