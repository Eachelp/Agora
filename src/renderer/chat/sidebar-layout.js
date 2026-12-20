// 방 고정·보관·끌어서 순서 바꾸기의 사이드바 쪽(4단계 H4): 프로젝트 한 칸의 방 행 그리기(보관함 포함), 끌기, 고정·보관 동작.
// 순서는 main이 정해 보낸다(chat/chat-room-layout.js). 여기서는 보낸 순서대로 그리고, 바꾸는 일은 main에 부탁한다.
// chat.html이 sidebar.js 다음에 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js·sidebar.js의 상태와 함수를 함께 쓴다.

function archiveOpenKey() {
  return "agora.chat.archiveOpen";
}

// 보관함을 펼쳐 둔 프로젝트 id들. 접힌 프로젝트(closedProjects)처럼 이 PC 화면에만 남는다.
function archiveOpenProjects() {
  try {
    const saved = JSON.parse(localStorage.getItem(archiveOpenKey()) || "[]");
    return new Set(Array.isArray(saved) ? saved : []);
  } catch {
    return new Set();
  }
}

function setArchiveOpen(projectId, open) {
  const opened = archiveOpenProjects();
  if (open) opened.add(projectId);
  else opened.delete(projectId);
  localStorage.setItem(archiveOpenKey(), JSON.stringify([...opened]));
}

// 프로젝트 한 칸의 방 행. 보관한 방은 목록에서 빼고, 있을 때만 끝에 '보관함' 줄을 둬서 펼치면 그 밑에 보여 준다.
function appendRoomRows(list, projectId, entries) {
  const kept = entries.filter((entry) => entry.archived);
  for (const entry of entries) {
    if (entry.archived) continue;
    const item = buildSessionItem(entry);
    attachSessionDrag(item, entry, projectId);
    list.append(item);
  }
  if (!kept.length) return;
  const open = archiveOpenProjects().has(projectId);
  list.append(buildArchiveHead(projectId, kept, open));
  if (open) for (const entry of kept) list.append(buildSessionItem(entry));
}

function buildArchiveHead(projectId, kept, open) {
  const item = document.createElement("li");
  item.className = "session-archive";
  const head = document.createElement("button");
  head.type = "button";
  head.className = "session-archive-head";
  head.textContent = `보관함 ${kept.length}`;
  head.title = open ? "보관함 접기" : "보관함 펼치기";
  // 닫혀 있으면 안의 방이 보이지 않으니, 승인·질문을 기다리는 방이 있을 때만 점으로 알린다(열면 방 행이 자기 점을 보인다).
  const blocked = open ? null : blockedKind(kept);
  if (blocked) {
    const dot = document.createElement("i");
    dot.className = `session-status ${rowDotClass(blocked)}`;
    dot.title = `보관함: ${attentionLabel(blocked)}`;
    head.append(dot);
    head.setAttribute("aria-label", `보관함 ${kept.length}, ${attentionLabel(blocked)}`);
  }
  head.setAttribute("aria-expanded", String(open));
  head.addEventListener("click", () => {
    setArchiveOpen(projectId, !open);
    renderProjects();
  });
  item.append(head);
  return item;
}

// 같은 목록(같은 프로젝트·같은 고정 여부)의 행끼리만 끌어서 놓을 수 있다. 끌고 있는 행은 화면의 is-dragging 표지로 찾는다:
// 변수에 쥐고 있으면 끄는 도중 목록이 다시 그려졌을 때 낡은 값이 남는다. 같은 목록인지는 main이 한 번 더 가른다.
function attachSessionDrag(item, entry, projectId) {
  const group = `${projectId}:${entry.pinned ? "pinned" : "free"}`;
  item.draggable = true;
  item.dataset.sessionGroup = group;
  const dragged = () => projectListEl.querySelector(".session-item.is-dragging");
  const droppable = () => {
    const source = dragged();
    return source && source !== item && source.dataset.sessionGroup === group ? source : null;
  };
  const upperHalf = (event) => {
    const rect = item.getBoundingClientRect();
    return event.clientY < rect.top + rect.height / 2;
  };
  const clearMarks = () => item.classList.remove("is-drop-before", "is-drop-after");

  item.addEventListener("dragstart", (event) => {
    // 이름을 고치는 중이면 입력 칸의 글자 선택이 끌기가 되어 버린다.
    if (renamingSessionId) {
      event.preventDefault();
      return;
    }
    // text/plain으로 싣지 않는다: 목록 위의 검색 칸이나 입력창에 끌어 놓으면 방 id가 글로 들어간다.
    event.dataTransfer.setData("application/x-agora-room", entry.id);
    event.dataTransfer.effectAllowed = "move";
    item.classList.add("is-dragging");
  });
  item.addEventListener("dragover", (event) => {
    if (!droppable()) return;
    event.preventDefault();
    const before = upperHalf(event);
    item.classList.toggle("is-drop-before", before);
    item.classList.toggle("is-drop-after", !before);
  });
  item.addEventListener("dragleave", clearMarks);
  item.addEventListener("drop", (event) => {
    const source = droppable();
    clearMarks();
    if (!source) return;
    event.preventDefault();
    void call(window.chatApi.sessionsReorder(source.dataset.sessionId, entry.id, upperHalf(event)));
  });
  item.addEventListener("dragend", () => item.classList.remove("is-dragging"));
}

// 방 메뉴의 '위로·아래로 옮기기': 끌 수 없는 사용자(키보드·화면 낭독기)도 순서를 바꾸게 한다.
// 끌기와 같은 목록(같은 프로젝트·같은 고정 여부·보관 아님)에서 앞뒤 방을 기준으로 삼는다.
function roomMoveItems(entry) {
  const group = (sessionsByProject[sessionOwnerProjectId(entry)] || []).filter((item) => !item.archived && Boolean(item.pinned) === Boolean(entry.pinned));
  const index = group.findIndex((item) => item.id === entry.id);
  if (index < 0) return [];
  const move = (label, neighbor, before) => ({
    label,
    run: () => {
      closePopover();
      void call(window.chatApi.sessionsReorder(entry.id, neighbor.id, before));
    },
  });
  return [
    ...(index > 0 ? [move("위로 옮기기", group[index - 1], true)] : []),
    ...(index < group.length - 1 ? [move("아래로 옮기기", group[index + 1], false)] : []),
  ];
}

// 목록은 main이 바꾼 뒤 밀어 주는 chat:sessions-changed로 다시 그려진다.
function toggleSessionPinned(entry) {
  void call(window.chatApi.sessionsPin(entry.id, !entry.pinned));
}

function toggleSessionArchived(entry) {
  // 보관한 방이 간 곳이 보이게 그 프로젝트의 보관함을 펼쳐 둔다.
  if (!entry.archived) setArchiveOpen(sessionOwnerProjectId(entry), true);
  void call(window.chatApi.sessionsArchive(entry.id, !entry.archived));
}
