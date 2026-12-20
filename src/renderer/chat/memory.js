/* global memoryConsolidateTools, memorySyncTools */
// 내장 기억 화면(설계 11): 프로젝트 기록의 "기억" 탭, 메시지의 [기억하기] 표시와 내장 팝오버.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

// 등급 이름은 프롬프트의 기억 블록(설계 8.2)과 같다.
function memoryTrustLabel(trust) {
  return { user: "사용자", grounded: "사용자 발언", agent: "AI 추정" }[trust];
}

// 이 폴더의 파일은 함수 선언만 둔다(chat-renderer-bundle 시험). 그래서 고정 글도 함수다.
function memoryPinHint() {
  return "고정한 기억만 질문과 상관없이 늘 실립니다";
}

// [기억하기]는 이 프로젝트의 기억 방식이 끔이 아닐 때만 보인다. 메시지는 다시 그리지 않으므로 목록에 표시를 달아 CSS가 켜고 끈다.
function renderMemoryButtons() {
  const mode = activeProjectEntry()?.memoryMode;
  messageList.classList.toggle("is-memory", Boolean(mode) && mode !== "off");
}

function memoryEl(tag, className, text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function memoryButton(label, className, onClick) {
  const node = memoryEl("button", className, label);
  node.type = "button";
  node.addEventListener("click", onClick);
  return node;
}

function memoryBadge(label, pinned = false) {
  return memoryEl("span", pinned ? "workflow-delivery-badge is-always" : "workflow-delivery-badge", label);
}

// 카드의 [자세히]: 출처와 근거, 그 대화의 이름(세션 목록에 있으면), 이전 판을 줄마다 적는다.
function memoryDetailText(item) {
  const { author, quote, sessionId } = item.source || {}; // store는 source의 모양을 보지 않는다
  const by = { user: "직접 작성", recorder: "기록 담당", import: "Memory Bank에서 들여옴", consolidate: "AI 정리" }[author] || (author ? `@${author}` : "알 수 없음");
  const room = Object.values(sessionsByProject).flat().find((session) => session.id === sessionId);
  return [
    `출처 · ${by} · ${new Date(item.createdAt).toLocaleString()}`,
    ...(quote ? [`근거 · "${quote}"`] : []),
    ...(room ? [`대화 · ${room.title}`] : []),
    ...item.history.map((old) => `이전 판 · ${new Date(old.createdAt).toLocaleDateString()} · ${memoryTrustLabel(old.trust)} · ${old.text}`),
  ].join("\n");
}

function memoryCard(item, { project, scope, writable, refresh }) {
  const card = memoryEl("article", "workflow-card");
  const send = async (request) => { if (await call(request)) refresh(); };

  function show() {
    const title = memoryEl("div", "workflow-card-title");
    // 요약은 기록 담당이 남기는 유형이라 AnchorMind 쪽 이름(episode)의 "요약"을 같이 쓴다.
    title.append(document.createTextNode(`${ANCHORMIND_TYPE_LABELS[item.type === "summary" ? "episode" : item.type]} `),
      memoryBadge(memoryTrustLabel(item.trust)), ...(item.pinned ? [memoryBadge("고정", true)] : []));
    const detail = memoryEl("div", "workflow-card-meta memory-detail", memoryDetailText(item));
    detail.hidden = true;
    const more = memoryButton("자세히", "button button-small", () => {
      detail.hidden = !detail.hidden;
      more.setAttribute("aria-expanded", String(!detail.hidden));
    });
    more.setAttribute("aria-expanded", "false");
    const actions = memoryEl("div", "workflow-card-actions");
    if (writable) {
      actions.append(
        memoryButton("고치기", "button button-small", edit),
        memoryButton(item.pinned ? "풀기" : "고정", "button button-small", () => send(window.chatApi.memoriesUpdate(project.id, scope, item.id, { pinned: !item.pinned }))),
        memoryButton("지우기", "button button-danger button-small", () => send(window.chatApi.memoriesDelete(project.id, scope, item.id)))
      );
    }
    actions.append(more);
    card.textContent = "";
    card.append(title, memoryEl("div", "workflow-card-text", item.text),
      memoryEl("div", "workflow-card-meta", `${new Date(item.createdAt).toLocaleDateString()} · 쓰임 ${item.uses}회`),
      ...(item.workChanged ? [memoryEl("div", "workflow-card-meta", "(관련 파일이 그 뒤 바뀜)")] : []), detail, actions);
  }

  // 고치면 사용자 등급의 새 판이 된다(대체). 바꾼 것이 없으면 보내지 않는다: 등급이 괜히 올라가면 안 된다.
  function edit() {
    const { select, content } = anchorMindFields(item.type, item.text, 3);
    const typed = item.type !== "summary"; // 요약은 유형을 바꾸지 못한다
    const save = memoryButton("저장", "button button-primary button-small", async () => {
      if (content.value.trim() === item.text && (!typed || select.value === item.type)) {
        show();
        return;
      }
      save.disabled = true;
      const patch = { ...(typed ? { type: select.value } : {}), text: content.value };
      if (await call(window.chatApi.memoriesUpdate(project.id, scope, item.id, patch))) refresh();
      else save.disabled = false;
    });
    const actions = memoryEl("div", "workflow-card-actions");
    actions.append(save, memoryButton("취소", "button button-small", show));
    card.textContent = "";
    card.append(...(typed ? [makeField("유형", select)] : []), content, actions);
    content.focus();
  }

  show();
  return card;
}

// 선택 기능(AI 기억 정리, 기억 동기화 폴더)의 화면 코드. 켜져 있을 때만 한 번 싣고, 꺼져 있으면 그 스크립트도 싣지 않는다.
// name은 src/renderer/optional/<name>.js, loaded()는 그 스크립트가 이미 실렸는지, failure는 못 불러왔을 때의 안내다.
function loadMemoryOptional(name, loaded, failure) {
  if (loaded()) return Promise.resolve();
  window.memoryOptionalLoading ||= {};
  window.memoryOptionalLoading[name] ||= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = `./renderer/optional/${name}.js`;
    script.addEventListener("load", resolve);
    script.addEventListener("error", () => { window.memoryOptionalLoading[name] = null; reject(new Error(failure)); });
    document.head.append(script);
  });
  return window.memoryOptionalLoading[name];
}

// 프로젝트 기록의 "기억" 탭. 범위(이 프로젝트·내 기억)와 검색어가 바뀔 때마다 목록을 새로 읽는다.
// 방식이 끔이어도 남은 기억을 보고 고치고 지울 수 있어야 해서, 탭은 방식과 상관없이 보인다.
function loadMemoryPanel(panel, project) {
  const uncategorized = project.id === "uncategorized";
  let scope = uncategorized ? "user" : "project";
  let latest = 0;
  let deletedCount = 0;
  let tools = null; // [지금 정리] 줄(AI 기억 정리가 켜져 있을 때만 만든다)
  let syncTools = null; // [지금 동기화] 줄(기억 동기화 폴더가 켜져 있을 때만 만든다)
  const note = (text) => memoryEl("p", "workflow-empty", text);

  const scopeButtons = [["project", "이 프로젝트"], ["user", "내 기억"]].filter(([key]) => !uncategorized || key === "user").map(([key, label]) => {
    const node = memoryButton(label, "button button-small", () => { scope = key; refresh(); });
    node.dataset.scope = key;
    return node;
  });
  const toolbar = memoryEl("div", "memory-scope");
  toolbar.append(...scopeButtons);
  const modeLine = memoryEl("p", "popover-status");
  const pinLine = memoryEl("p", "popover-hint");
  const search = document.createElement("input");
  search.type = "text";
  search.placeholder = "기억 검색";
  search.setAttribute("aria-label", "기억 검색");
  search.addEventListener("input", refresh);
  const list = memoryEl("div", "memory-list");
  list.append(note("불러오는 중…"));
  const sleeping = memoryEl("details", "memory-dormant");
  const sleepingTitle = document.createElement("summary");
  const sleepingList = memoryEl("div", "memory-dormant-list");
  sleeping.append(sleepingTitle, sleepingList);
  const purge = memoryButton("", "button button-danger button-small", async () => {
    if (!(await confirmInApp(`지운 기억 ${deletedCount}건을 파일에서 완전히 지울까요?\n되돌릴 수 없습니다.`))) return;
    if (await call(window.chatApi.memoriesPurge(project.id, scope))) refresh();
  });
  const frame = memoryEl("section", "workflow-section");
  frame.append(toolbar, modeLine, pinLine, search, list, sleeping, purge);
  panel.textContent = "";
  panel.append(frame);

  // 정리 기능이 켜져 있고 쓸 수 있으면 [지금 정리] 줄을 목록 위에 두고(범위마다 새로), 아니면 없앤다.
  async function syncConsolidate(on, mine) {
    if (!on) {
      tools?.remove();
      tools = null;
      return;
    }
    if (tools?.dataset.scope === scope) return;
    try {
      await loadMemoryOptional("memory-consolidate", () => typeof memoryConsolidateTools === "function", "정리 화면을 불러오지 못했습니다.");
    } catch (error) {
      flashNotice(error.message);
      return;
    }
    if (mine !== latest) return;
    if (tools) call(window.chatApi.memoriesConsolidateStop()); // 이전 범위의 줄이 사라지므로 그 줄에서 도는 정리를 끊는다([중지]를 더는 누를 수 없다)
    tools?.remove();
    tools = memoryConsolidateTools({ project, scope, refresh });
    tools.dataset.scope = scope;
    frame.insertBefore(tools, list);
    liftPopoverIntoView();
  }

  // 동기화가 켜져 있으면 [지금 동기화]와 상태 줄을 검색 칸 위에 두고(한 번만 만든다), 꺼져 있으면 없앤다. sync는 목록 응답의 { status } 또는 null이다.
  async function syncMemoryLine(sync, mine) {
    if (!sync) {
      syncTools?.root.remove();
      syncTools = null;
      return;
    }
    const status = sync.status || "아직 동기화하지 않았습니다.";
    if (syncTools) return syncTools.show(status);
    try {
      await loadMemoryOptional("memory-sync", () => typeof memorySyncTools === "function", "동기화 화면을 불러오지 못했습니다.");
    } catch (error) {
      flashNotice(error.message);
      return;
    }
    if (mine !== latest || syncTools) return;
    syncTools = memorySyncTools({ status, refresh });
    frame.insertBefore(syncTools.root, search);
    liftPopoverIntoView();
  }

  async function refresh() {
    const mine = ++latest;
    const result = await call(window.chatApi.memoriesList(project.id, scope, search.value));
    if (mine !== latest) return; // 더 나중에 보낸 요청이 있으면 이 응답은 버린다
    for (const node of scopeButtons) {
      node.classList.toggle("button-primary", node.dataset.scope === scope);
      node.setAttribute("aria-pressed", String(node.dataset.scope === scope));
    }
    list.textContent = "";
    sleepingList.textContent = "";
    if (!result) {
      list.append(note("기억을 불러오지 못했습니다."));
      sleeping.hidden = purge.hidden = true;
      return;
    }
    deletedCount = result.deletedCount;
    modeLine.textContent = result.mode === "builtin" ? "내장 기억 · 대화에 실림"
      : result.mode === "anchormind" ? "AnchorMind 방식이라 내장 기억은 대화에 싣지 않음"
        : "지금은 대화에 실리지 않음 · 프로젝트 설정의 기억 방식과 설정의 내장 기억을 확인하세요";
    modeLine.classList.toggle("is-warning", result.mode === "off");
    // 한 번에 싣는 한도(6.4): 미분류의 개인 범위만 프로젝트 범위와 같다. 예산을 바꾸면 select.js의 selectForTurn과 함께 고친다.
    pinLine.textContent = `${memoryPinHint()} · 고정 ${result.pinnedCount}건 / 한 번에 ${scope === "user" && !uncategorized ? "4건·900자" : "6건·1,500자"}까지`;
    const card = (item) => memoryCard(item, { project, scope, writable: !result.readOnly, refresh });
    const asleep = result.records.filter((item) => item.dormant);
    const awake = result.records.filter((item) => !item.dormant);
    list.append(...(awake.length
      ? awake.map(card)
      : [note(asleep.length ? "깨어 있는 기억이 없습니다. 아래 잠든 기억을 확인하세요." : search.value ? "찾은 기억이 없습니다." : "아직 저장한 기억이 없습니다.")]));
    sleepingList.append(...asleep.map(card));
    sleepingTitle.textContent = `잠든 기억 ${asleep.length}건`;
    sleeping.hidden = asleep.length === 0;
    purge.textContent = `지운 기억 완전히 지우기(${deletedCount}건)`;
    purge.hidden = result.readOnly || deletedCount === 0;
    syncConsolidate(Boolean(result.consolidate) && !result.readOnly, mine);
    syncMemoryLine(result.sync, mine);
    liftPopoverIntoView(); // 목록이 길면 팝오버가 열 때보다 자란다
  }
  refresh();
}

// 메시지를 내장 기억으로 저장한다. 방식이 AnchorMind인 프로젝트는 anchormind.js의 팝오버를 쓴다(가르는 곳은 메시지의 클릭 처리 한 곳).
function openBuiltinRememberPopover(anchor, message) {
  openPopover(anchor, (root) => {
    root.classList.add("is-remember");
    const head = memoryEl("div", "popover-head");
    head.append(memoryEl("strong", "", "기억하기"));
    const { select, content } = anchorMindFields("fact", stripMarkdown(message.text).slice(0, ANCHORMIND_MAX_CHARS), 5);
    const scope = document.createElement("select");
    for (const [value, label] of [["project", "이 프로젝트"], ["user", "개인(모든 프로젝트)"]]) {
      if (value === "project" && activeProjectId === "uncategorized") continue;
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      scope.append(option);
    }
    const actions = memoryEl("div", "popover-actions");
    const save = memoryButton("저장", "button-primary", async () => {
      save.disabled = true;
      const result = await call(window.chatApi.memoriesAdd(activeProjectId, scope.value, select.value, content.value, activeSessionId, message.id));
      if (!result) {
        save.disabled = false;
        return;
      }
      if (save.isConnected) closePopover();
      flashNotice(result.action === "deduped" ? "이미 있는 기억입니다." : "기억했습니다.", false);
    });
    actions.append(memoryButton("취소", "", closePopover), save);
    root.append(head, makeField("유형", select), makeField("범위", scope),
      memoryEl("p", "popover-hint", "몇 달 뒤 다른 대화에서 봐도 알 수 있게 한두 문장으로 다듬어 주세요."), content,
      memoryEl("p", "popover-hint", `${memoryPinHint()}. 개인 선호는 고정으로 들어갑니다.`), actions);
    requestAnimationFrame(() => content.focus());
  });
}
