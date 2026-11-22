// AnchorMind 기억 애드온 화면: 머리줄 상태 표시, 기억하기 팝오버, 작업 기록 팝오버의 AnchorMind 탭.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function renderAnchorMindStatus() {
  const enabled = activeProjectEntry()?.anchorMindEnabled === true && anchorMindStatus?.enabled === true;
  messageList.classList.toggle("is-anchormind", enabled);
  anchorMindStatusEl.textContent = ANCHORMIND_STATE_LABELS[anchorMindStatus?.state || "off"];
  anchorMindStatusEl.hidden = !enabled;
}

function anchorMindFields(type, text, rows) {
  const select = document.createElement("select");
  for (const [value, label] of Object.entries(ANCHORMIND_TYPE_LABELS)) {
    if (value === "episode") continue;
    const option = document.createElement("option");
    option.value = value;
    option.textContent = label;
    select.append(option);
  }
  select.value = type;
  const content = workflowTextarea("", rows);
  content.maxLength = ANCHORMIND_MAX_CHARS;
  content.setAttribute("aria-label", "기억 내용");
  content.value = text;
  return { select, content };
}

// 메시지를 AnchorMind 기억으로 저장한다. 원문을 그대로 넣으면 앞 300자만 남으므로, 유형을 고른 뒤 몇 달 뒤 다른 대화에서
// 봐도 알 수 있게 다듬게 한다. 저장은 다시 시도하지 않으므로 보내는 동안 막고, 실패하면 고친 글을 그대로 두어 다시 누르게 한다.
function openRememberPopover(anchor, message) {
  openPopover(anchor, (root) => {
    root.classList.add("is-remember");
    const head = document.createElement("div");
    head.className = "popover-head";
    const title = document.createElement("strong");
    title.textContent = "AnchorMind에 기억하기";
    head.append(title);

    // 내용 칸은 makeField로 감싸지 않는다(.popover-field textarea는 폭이 150px로 묶인다).
    const { select, content } = anchorMindFields("fact", stripMarkdown(message.text).slice(0, ANCHORMIND_MAX_CHARS), 5);
    const hint = document.createElement("p");
    hint.className = "popover-hint";
    hint.textContent = "몇 달 뒤 다른 대화에서 봐도 알 수 있게 한두 문장으로 다듬어 주세요.";
    const count = document.createElement("p");
    count.className = "workflow-count";
    const updateCount = () => {
      count.textContent = `${content.value.length} / ${ANCHORMIND_MAX_CHARS}`;
    };
    content.addEventListener("input", updateCount);
    updateCount();

    const actions = document.createElement("div");
    actions.className = "popover-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "취소";
    cancel.addEventListener("click", closePopover);
    const save = document.createElement("button");
    save.type = "button";
    save.className = "button-primary";
    save.textContent = "저장";
    save.addEventListener("click", async () => {
      save.disabled = true;
      const result = await call(window.chatApi.anchorMindRemember(activeSessionId, message.id, select.value, content.value));
      if (!result) {
        save.disabled = false;
        return;
      }
      // 기다리는 사이 사용자가 닫고 다른 팝오버를 열었으면 그것은 닫지 않는다.
      if (save.isConnected) closePopover();
      flashNotice("AnchorMind에 기억했습니다.", false);
    });
    actions.append(cancel, save);
    root.append(head, makeField("유형", select), hint, content, count, actions);
    requestAnimationFrame(() => content.focus());
  });
}

// 프로젝트 기록의 AnchorMind 탭. 탭을 고를 때마다 이 프로젝트 공간의 기억을 새로 읽는다(목록 조회는 임베딩을 쓰지 않는다).
function loadAnchorMindPanel(panel, projectId) {
  const reload = () => loadAnchorMindPanel(panel, projectId);
  const show = (...nodes) => {
    const section = document.createElement("section");
    section.className = "workflow-section";
    section.append(...nodes);
    panel.textContent = "";
    panel.append(section);
  };
  const note = (text) => {
    const line = document.createElement("p");
    line.className = "workflow-empty";
    line.textContent = text;
    return line;
  };
  const makeButton = (label, className, onClick) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = className;
    button.textContent = label;
    button.addEventListener("click", onClick);
    return button;
  };

  function showItem(card, item) {
    const title = document.createElement("div");
    title.className = "workflow-card-title";
    title.textContent = ANCHORMIND_TYPE_LABELS[item.type] || item.type;
    const text = document.createElement("div");
    text.className = "workflow-card-text";
    text.textContent = item.content;
    const meta = document.createElement("div");
    meta.className = "workflow-card-meta";
    meta.textContent = new Date(item.createdAt).toLocaleDateString();
    const actions = document.createElement("div");
    actions.className = "workflow-card-actions";
    // 기록관 요약(episode)은 고칠 수 있는 유형에 없어 지우기만 둔다.
    if (item.type !== "episode") actions.append(makeButton("고치기", "button button-small", () => editItem(card, item)));
    actions.append(makeButton("지우기", "button button-danger button-small", async () => {
      if (!(await confirmInApp("이 기억을 지울까요?\nAnchorMind에서 지우며 되돌릴 수 없습니다."))) return;
      if (await call(window.chatApi.anchorMindForget(projectId, item.id))) reload();
    }));
    card.textContent = "";
    card.append(title, text, meta, actions);
  }

  function editItem(card, item) {
    const { select, content } = anchorMindFields(item.type, item.content, 3);
    const save = makeButton("저장", "button button-primary button-small", async () => {
      save.disabled = true;
      if (await call(window.chatApi.anchorMindAmend(projectId, item.id, select.value, content.value))) reload();
      else save.disabled = false;
    });
    const actions = document.createElement("div");
    actions.className = "workflow-card-actions";
    actions.append(save, makeButton("취소", "button button-small", () => showItem(card, item)));
    card.textContent = "";
    card.append(makeField("유형", select), content, actions);
    content.focus();
  }

  show(note("불러오는 중…"));
  call(window.chatApi.anchorMindList(projectId)).then((result) => {
    if (!result) return show(note("기억을 불러오지 못했습니다. AnchorMind가 켜지면 탭을 다시 눌러 주세요."));
    if (result.items.length === 0) return show(note("아직 저장한 기억이 없습니다."));
    show(...result.items.map((item) => {
      const card = document.createElement("article");
      card.className = "workflow-card";
      showItem(card, item);
      return card;
    }));
  });
}
