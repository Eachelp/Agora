// 입력창: 작성 중 첨부와 접어 둔 긴 붙여넣기 글, 멘션 자동완성, 입력창 높이, 메시지 보내기.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

// 입력창 위 줄: 작성 중 첨부 칩 뒤에 지금 방에 접어 둔 긴 글의 칩을 그린다.
function renderPendingAttachments() {
  attachmentRow.textContent = "";
  for (const attachment of pendingAttachments) {
    attachmentRow.append(makeAttachmentPill(attachment, { removable: true }));
  }
  renderComposerPastes();
}

// 접어 둔 글의 칩만 지금 방 것으로 다시 그린다. 첨부 칩은 그대로 두어 그림 미리보기를 다시 받지 않는다.
function renderComposerPastes() {
  const pastes = composerPastes.get(activeSessionId) || [];
  for (const chip of [...attachmentRow.children].filter((child) => child.classList.contains("is-paste"))) chip.remove();
  pastes.forEach((paste, index) => attachmentRow.append(makePastePill(paste, index)));
  attachmentRow.hidden = pendingAttachments.length === 0 && pastes.length === 0;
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

// Ctrl+V: 파일·그림이면 첨부하고, 긴 글이면 입력창에 풀지 않고 칩으로 접는다. 둘 다 아니면 글자 붙여넣기를 그대로 둔다.
function onComposerPaste(event) {
  const files = pastedAttachmentFiles(event.clipboardData);
  if (files.length > 0) {
    event.preventDefault();
    void pasteAttachments(files);
    return;
  }
  const text = foldedPasteText(event.clipboardData);
  if (!text) return;
  event.preventDefault();
  composerPastes.set(activeSessionId, [...(composerPastes.get(activeSessionId) || []), { text }]);
  renderComposerPastes();
}

// 접을 만큼 긴 글(1,000자 이상이거나 20줄 이상)이면 줄바꿈을 \n으로 맞추고 끝 공백을 뗀 글을, 아니면 ""를 돌려준다.
function foldedPasteText(clipboardData) {
  const text = String(clipboardData?.getData("text/plain") || "").replace(/\r\n?/g, "\n").trimEnd();
  return text.length >= 1000 || text.split("\n").length >= 20 ? text : "";
}

// 접어 둔 글의 칩: 글 부분을 누르면 입력창에 펼치고, ×를 누르면 뺀다. 칩은 그린 때의 방에 묶는다.
// 번호는 보낼 때 붙는 머리([붙여넣은 글 N])와 같다.
function makePastePill(paste, index) {
  const sessionId = activeSessionId;
  const pill = document.createElement("span");
  pill.className = "attachment-pill is-paste";
  const open = makePasteOpenButton(paste.text, index, "누르면 입력창에 펼칩니다");
  open.addEventListener("click", () => expandComposerPaste(sessionId, paste));
  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "attachment-remove";
  remove.textContent = "×";
  remove.title = "붙여넣은 글 빼기";
  remove.addEventListener("click", () => removeComposerPaste(sessionId, paste));
  pill.append(open, remove);
  return pill;
}

// 칩의 글 부분(번호·글자 수·첫머리). 입력창 위 칩과 보낸 메시지의 칩(messages.js)이 같이 쓴다.
function makePasteOpenButton(text, index, hint) {
  const open = document.createElement("button");
  open.type = "button";
  open.className = "paste-open";
  const lines = text.split("\n");
  open.title = `${lines.length.toLocaleString("ko-KR")}줄 · ${hint}`;
  const icon = document.createElement("span");
  icon.className = "attachment-icon";
  icon.textContent = "글";
  icon.setAttribute("aria-hidden", "true");
  const first = (lines.find((line) => line.trim()) || "").trim();
  // 글자 단위로 자른다(UTF-16 단위로 자르면 이모지가 반쪽이 된다).
  const chars = Array.from(first);
  const head = chars.length > 20 ? `${chars.slice(0, 20).join("")}…` : first;
  const name = document.createElement("span");
  name.className = "attachment-name";
  name.textContent = `붙여넣은 글 ${index + 1} · ${text.length.toLocaleString("ko-KR")}자 · "${head}"`;
  open.append(icon, name);
  return open;
}

// 칩을 뺀다. 그 방이 지금 방이면 다시 그리고, 누른 단추가 사라져 초점이 떨어지지 않게 입력창으로 돌린다.
function removeComposerPaste(sessionId, paste) {
  const left = (composerPastes.get(sessionId) || []).filter((item) => item !== paste);
  if (left.length > 0) composerPastes.set(sessionId, left);
  else composerPastes.delete(sessionId);
  if (sessionId !== activeSessionId) return;
  renderComposerPastes();
  composerInput.focus();
}

// 접어 둔 글을 입력창의 캐럿 자리에 풀고 칩을 뺀다. 고른 글자가 있으면 지우지 않고 그 뒤에 넣는다.
function expandComposerPaste(sessionId, paste) {
  if (sessionId !== activeSessionId) return;
  const at = composerInput.selectionEnd;
  composerInput.value = composerInput.value.slice(0, at) + paste.text + composerInput.value.slice(at);
  composerInput.setSelectionRange(at + paste.text.length, at + paste.text.length);
  removeComposerPaste(sessionId, paste);
  autoresize();
}

// 보낼 글: 쓴 본문 뒤에 접어 둔 글을 붙인 차례대로 [붙여넣은 글 N] 머리와 함께 잇는다. AI는 이 글 전체를 받는다.
function withPastedTexts(body, pastes) {
  return [body, ...pastes.map((paste, index) => `[붙여넣은 글 ${index + 1}]\n${paste.text}`)].filter(Boolean).join("\n\n");
}

// 전송이 실패하면 접어 둔 글을 보낸 방의 칩으로 되돌린다. 그사이 그 방에 새로 접은 글은 뒤에 둔다(붙인 차례를 지킨다).
function restoreFailedPastes(sessionId, pastes) {
  if (pastes.length === 0) return;
  composerPastes.set(sessionId, [...pastes, ...(composerPastes.get(sessionId) || [])]);
  if (sessionId === activeSessionId) renderComposerPastes();
}

// 참가자를 부를 수 없는 이유. "사용 불가"만 적으면 무엇을 고쳐야 하는지 알 수 없다.
function agentUnavailableReason(agent) {
  if (!agent) return "담당자를 찾을 수 없음";
  if (agent.enabled === false) return `${agent.name}이(가) 이 세션에서 꺼져 있음`;
  if (!agent.available) return agent.reason || `${agent.name} ${agent.connection === "api-key" ? "API 키 없음" : "CLI 없음"}`;
  return "";
}

// 한 줄 목록에 들어갈 만큼 짧은 사유. 전체 문장(설치 명령·주소 포함)은 툴팁이 맡는다.
function agentUnavailableShort(agent) {
  if (!agent) return "담당자 없음";
  if (agent.enabled === false) return "세션에서 꺼짐";
  // API 모드 참여자(gemini-api.js)는 설치할 CLI가 없다. 방이 막은 참가자는 설치돼 있으니 방 때문이라고 말한다.
  if (!agent.available) {
    const block = roomPermissionBlock(agent.id);
    if (block) return block.reasonShort;
    return agent.connection === "api-key" ? "키 없음" : "CLI 없음";
  }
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
  // $100·$5 같은 값은 스킬 이름이 아니므로 $ 바로 뒤가 글자(또는 아직 아무것도 없음)일 때만 연다.
  const skillMatch = value.match(/(^|[\s([{])\$((?:[\p{L}_][\p{L}\p{N}_:.-]*)?)$/u);
  if (skillMatch) {
    updateSkillPopup(caret, skillMatch[2]);
    return;
  }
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

// Enter가 열린 목록의 항목을 고르는가. $ 목록은 방향키로 고른 뒤에만이다: 글 속 셸 변수($f·$USER) 뒤의 Enter는 전송이어야 한다. Tab은 늘 고른다.
function mentionEnterPicks() {
  return mentionState.kind !== "skill" || mentionState.picked;
}

function moveMentionSelection(delta) {
  if (!mentionState) return;
  mentionState.picked = true;
  const count = mentionState.options.length;
  mentionState.index = (mentionState.index + delta + count) % count;
  [...mentionPopup.children].forEach((child, index) => {
    child.classList.toggle("is-active", index === mentionState.index);
  });
  mentionPopup.children[mentionState.index]?.scrollIntoView?.({ block: "nearest" });
}

// --- $ 목록(스킬 공유) ---
// 입력창에서 $이름까지 쓰면 Claude·Codex·AGY의 스킬 가운데 이름이 맞는 것을 보인다. 고르면 $이름이 글에 들어가고,
// 보낼 때 main이 그 스킬의 내용을 메시지에 붙인다(스킬 파일은 읽기만 한다).
// 목록은 방마다 다르다(프로젝트 작업 폴더의 스킬이 더해진다). 새로 만든 스킬이 곧 보이도록 10초가 지나면 다시 읽는다.
// 같은 방이면 읽는 동안 낡은 목록을 그대로 쓴다(비우면 열려 있던 목록이 닫혀 방향키로 고른 것이 사라진다). 도착하면 입력창에 아직 있을 때만 다시 맞춘다.
function loadSkillCatalog(sessionId) {
  const catalog = { sessionId, at: Date.now(), skills: skillCatalog?.sessionId === sessionId ? skillCatalog.skills : [] };
  skillCatalog = catalog;
  window.chatApi.listSkills(sessionId)
    .then((result) => (result?.ok && Array.isArray(result.skills) ? result.skills : []), () => [])
    .then((skills) => {
      if (skillCatalog !== catalog) return;
      catalog.skills = skills;
      if (document.activeElement === composerInput) updateMentionPopup();
    });
}

// 메시지에 붙은 스킬 칩: 어떤 스킬이 찾아져 붙었는지 보인다(오타·없는 스킬은 붙지 않으니 칩도 없다).
function makeSkillChips(skills) {
  const wrap = document.createElement("div");
  wrap.className = "message-skills";
  for (const skill of skills) {
    const agent = agentById(skill.provider);
    const chip = document.createElement("span");
    chip.className = "message-skill";
    chip.style.setProperty("--agent-color", agent?.color || "var(--muted)");
    chip.textContent = "$" + skill.name + " · " + (agent?.name || skill.provider);
    chip.title = skill.description || skill.name;
    wrap.append(chip);
  }
  return wrap;
}

// 이름만 본다. 설명까지 찾으면 $PATH 같은 글자에도 목록이 괜히 뜬다. 앞부분이 맞는 것이 먼저, 60개까지(스크롤).
function updateSkillPopup(caret, query) {
  if (skillCatalog?.sessionId !== activeSessionId || Date.now() - skillCatalog.at > 10_000) loadSkillCatalog(activeSessionId);
  const needle = query.toLowerCase();
  const ranked = [];
  for (const skill of skillCatalog.skills) {
    const at = skill.name.toLowerCase().indexOf(needle);
    if (at >= 0) ranked.push({ skill, rank: at === 0 ? 0 : 1 });
  }
  ranked.sort((a, b) => a.rank - b.rank || a.skill.name.localeCompare(b.skill.name));
  const options = ranked.slice(0, 60).map(({ skill }) => ({
    alias: skill.name,
    description: skill.description,
    label: agentById(skill.provider)?.name || skill.provider,
    color: agentById(skill.provider)?.color,
  }));
  if (options.length === 0) {
    closeMentionPopup();
    return;
  }
  const previous = mentionState?.kind === "skill" ? mentionState : null;
  const keptIndex = options.findIndex((option) => option.alias === previous?.options[previous.index]?.alias);
  // 방향키로 고른 것은 같은 글을 다시 맞출 때(Enter 앞의 갱신, 낡은 목록 도착)만 남는다. 글자를 치면 다시 고르지 않은 상태.
  mentionState = { kind: "skill", start: caret - query.length, query, options, index: keptIndex >= 0 ? keptIndex : 0, picked: Boolean(previous?.picked && previous.query === query && keptIndex >= 0) };

  mentionPopup.textContent = "";
  options.forEach((option, index) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "mention-option skill-option";
    button.setAttribute("role", "option");
    if (index === mentionState.index) button.classList.add("is-active");
    if (option.color) button.style.setProperty("--agent-color", option.color);
    button.title = option.description || option.alias;
    const dot = document.createElement("i");
    dot.className = "dot";
    const text = document.createElement("span");
    text.className = "skill-text";
    const alias = document.createElement("span");
    alias.className = "alias";
    alias.textContent = `$${option.alias}`;
    const summary = document.createElement("span");
    summary.className = "skill-summary";
    summary.textContent = option.description || "";
    text.append(alias, summary);
    const desc = document.createElement("span");
    desc.className = "desc";
    desc.textContent = option.label;
    button.append(dot, text, desc);
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      acceptMention(index);
    });
    mentionPopup.append(button);
  });
  mentionPopup.hidden = false;
  mentionPopup.children[mentionState.index]?.scrollIntoView?.({ block: "nearest" });
}

function autoresize() {
  composerInput.style.height = "auto";
  composerInput.style.height = `${Math.min(composerInput.scrollHeight, 132)}px`;
}

async function sendCurrentMessage() {
  // 응답은 보낸 방에만 적용한다. 기다리는 사이 다른 방으로 옮기면 그 방의 입력칸·
  // 첨부를 건드리지 않는다.
  const sessionId = activeSessionId;
  const pastes = composerPastes.get(sessionId) || [];
  const text = withPastedTexts(composerInput.value.trim(), pastes);
  if (!text && pendingAttachments.length === 0) return;
  const attachmentIds = pendingAttachments.map((attachment) => attachment.id);
  // 전송 실패 시 작성 중이던 내용을 복원하기 위해 보관해 둔다.
  const draftText = composerInput.value;
  composerInput.value = "";
  // 접어 둔 글도 쓴 글처럼 바로 비운다(다시 눌러 같은 글이 두 번 가지 않게). 실패하면 되돌린다.
  if (composerPastes.delete(sessionId)) renderComposerPastes();
  closeMentionPopup();
  autoresize();
  const independent = isIndependentResponseMode;
  const result = await call(
    window.chatApi.send(sessionId, text, attachmentIds, independent)
  );
  if (!result) {
    // 첨부는 전송 전까지 목록에서 빼지 않았으므로 쓴 글과 접어 둔 글만 되돌린다.
    restoreFailedDraft(sessionId, draftText);
    restoreFailedPastes(sessionId, pastes);
  } else if (sessionId === activeSessionId) {
    // 보낸 첨부만 뺀다. 기다리는 사이 새로 붙인 첨부는 남긴다.
    pendingAttachments = pendingAttachments.filter((attachment) => !attachmentIds.includes(attachment.id));
    renderPendingAttachments();
  }
  if (sessionId === activeSessionId) composerInput.focus();
}
