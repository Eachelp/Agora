// 입력창: 작성 중 첨부, 멘션 자동완성, 입력창 높이, 메시지 보내기.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function renderPendingAttachments() {
  attachmentRow.textContent = "";
  attachmentRow.hidden = pendingAttachments.length === 0;
  for (const attachment of pendingAttachments) {
    attachmentRow.append(makeAttachmentPill(attachment, { removable: true }));
  }
}

// 입력창에 붙여 넣은 것 가운데 첨부로 받을 파일: 탐색기에서 복사한 파일(경로가 있음)과 캡처 같은 그림.
// 글자가 함께 오면(엑셀·워드에서 복사하면 그림도 같이 실린다) 첨부하지 않고 글자 붙여넣기로 둔다.
function pastedAttachmentFiles(clipboardData) {
  const files = [...(clipboardData?.files || [])];
  if (files.length === 0 || clipboardData.getData("text/plain")) return [];
  return files.filter((file) => window.chatApi.pathForFile(file) || String(file.type || "").startsWith("image/"));
}

// 붙여 넣은 파일을 첨부한다. 경로가 있는 파일은 끌어다 놓기와 같은 길로, 경로가 없는 그림은 내용을 보내 파일로 저장한다.
async function pasteAttachments(files) {
  const sessionId = activeSessionId;
  const paths = [];
  const images = [];
  for (const file of files) {
    const filePath = window.chatApi.pathForFile(file);
    if (filePath) paths.push(filePath);
    else images.push({ name: file.name, type: file.type, data: new Uint8Array(await file.arrayBuffer()) });
  }
  const results = [];
  if (paths.length > 0) results.push(await call(window.chatApi.attachmentsAddDropped(sessionId, paths)));
  if (images.length > 0) results.push(await call(window.chatApi.attachmentsAddPasted(sessionId, images)));
  if (sessionId !== activeSessionId) return;
  for (const result of results) {
    if (!result) continue;
    pendingAttachments = result.pendingAttachments || pendingAttachments;
    for (const failure of result.errors || []) {
      flashNotice(`${failure.name}: ${failure.error}`);
    }
  }
  renderPendingAttachments();
}

// 참가자를 부를 수 없는 이유. "사용 불가"만 적으면 무엇을 고쳐야 하는지 알 수 없다.
function agentUnavailableReason(agent) {
  if (!agent) return "담당자를 찾을 수 없음";
  if (agent.enabled === false) return `${agent.name}이(가) 이 세션에서 꺼져 있음`;
  if (!agent.available) return agent.reason || `${agent.name} CLI 없음`;
  return "";
}

// 한 줄 목록에 들어갈 만큼 짧은 사유. 전체 문장(설치 명령·주소 포함)은 툴팁이 맡는다.
function agentUnavailableShort(agent) {
  if (!agent) return "담당자 없음";
  if (agent.enabled === false) return "세션에서 꺼짐";
  if (!agent.available) return "CLI 없음";
  return "";
}

function mentionTargets() {
  return [
    ...agents.map((agent) => ({
      alias: agent.aliases[0],
      label: agent.name,
      color: agent.color,
      available: agent.available && agent.enabled,
      reason: agentUnavailableReason(agent),
      reasonShort: agentUnavailableShort(agent),
    })),
    {
      alias: "모두",
      label: "모든 에이전트",
      color: "#52525b",
      available: agents.some((agent) => agent.available && agent.enabled),
      reason: "쓸 수 있는 참가자가 없음",
      reasonShort: "참가자 없음",
    },
  ];
}

function closeMentionPopup() {
  mentionState = null;
  mentionPopup.hidden = true;
  mentionPopup.textContent = "";
}

function updateMentionPopup() {
  const caret = composerInput.selectionStart;
  const value = composerInput.value.slice(0, caret);
  const match = value.match(/(^|[\s([{])@([\p{L}\p{N}_-]*)$/u);
  if (!match) {
    closeMentionPopup();
    return;
  }
  const query = match[2].toLowerCase();
  const options = mentionTargets().filter((target) =>
    target.alias.toLowerCase().startsWith(query)
  );
  if (options.length === 0) {
    closeMentionPopup();
    return;
  }
  const start = caret - query.length;
  const previousAlias =
    mentionState && mentionState.options[mentionState.index]
      ? mentionState.options[mentionState.index].alias
      : null;
  const keptIndex = options.findIndex((option) => option.alias === previousAlias);
  mentionState = { start, query, options, index: keptIndex >= 0 ? keptIndex : 0 };

  mentionPopup.textContent = "";
  options.forEach((option, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "mention-option";
    button.setAttribute("role", "option");
    if (index === mentionState.index) button.classList.add("is-active");
    if (!option.available) button.classList.add("is-unavailable");
    button.style.setProperty("--agent-color", option.color);

    const dot = document.createElement("i");
    dot.className = "dot";
    const alias = document.createElement("span");
    alias.className = "alias";
    alias.textContent = `@${option.alias}`;
    const desc = document.createElement("span");
    desc.className = "desc";
    // 회색 항목에는 "사용 불가"가 아니라 **왜** 못 쓰는지를 적는다. 목록에는
    // 한 줄에 들어가는 짧은 형태를, 툴팁에는 설치 명령·주소까지 있는 전체 사유를.
    desc.textContent = option.available
      ? option.label
      : `${option.label} · ${option.reasonShort || option.reason || "사용 불가"}`;
    const detail = option.hint || option.label;
    button.title = option.available || !option.reason ? detail : `${detail} · ${option.reason}`;
    button.append(dot, alias, desc);
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      acceptMention(index);
    });
    mentionPopup.append(button);
  });
  mentionPopup.hidden = false;
}

function acceptMention(index) {
  if (!mentionState) return;
  const option = mentionState.options[index];
  if (!option) return;
  const caret = composerInput.selectionStart;
  // 팝업을 연 뒤 캐럿만 옮겼다면(방향키·Home/End) 낡은 위치로 글을 바꾸지 않는다.
  if (caret !== mentionState.start + mentionState.query.length) {
    closeMentionPopup();
    return;
  }
  const before = composerInput.value.slice(0, mentionState.start);
  const after = composerInput.value.slice(caret);
  const inserted = `${option.alias} `;
  composerInput.value = `${before}${inserted}${after}`;
  const nextCaret = mentionState.start + inserted.length;
  composerInput.setSelectionRange(nextCaret, nextCaret);
  closeMentionPopup();
  autoresize();
  composerInput.focus();
}

function moveMentionSelection(delta) {
  if (!mentionState) return;
  const count = mentionState.options.length;
  mentionState.index = (mentionState.index + delta + count) % count;
  [...mentionPopup.children].forEach((child, index) => {
    child.classList.toggle("is-active", index === mentionState.index);
  });
}

function autoresize() {
  composerInput.style.height = "auto";
  composerInput.style.height = `${Math.min(composerInput.scrollHeight, 132)}px`;
}

async function sendCurrentMessage() {
  // 응답은 보낸 방에만 적용한다. 기다리는 사이 다른 방으로 옮기면 그 방의 입력칸·
  // 첨부를 건드리지 않는다.
  const sessionId = activeSessionId;
  const text = composerInput.value.trim();
  if (!text && pendingAttachments.length === 0) return;
  const attachmentIds = pendingAttachments.map((attachment) => attachment.id);
  // 전송 실패 시 작성 중이던 내용을 복원하기 위해 보관해 둔다.
  const draftText = composerInput.value;
  composerInput.value = "";
  closeMentionPopup();
  autoresize();
  const independent = isIndependentResponseMode;
  const result = await call(
    window.chatApi.send(sessionId, text, attachmentIds, independent)
  );
  if (!result) {
    // 첨부는 전송 전까지 목록에서 빼지 않았으므로 글만 되돌린다.
    restoreFailedDraft(sessionId, draftText);
  } else if (sessionId === activeSessionId) {
    // 보낸 첨부만 뺀다. 기다리는 사이 새로 붙인 첨부는 남긴다.
    pendingAttachments = pendingAttachments.filter((attachment) => !attachmentIds.includes(attachment.id));
    renderPendingAttachments();
  }
  if (sessionId === activeSessionId) composerInput.focus();
}
