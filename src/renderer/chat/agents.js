/* global awaitingView */
// 참가자: 참가자 칩과 툴팁, 답변 대기 줄, 참가자 설정 팝오버, 넘기기·결론 종합 팝오버.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function renderAgents() {
  agentChips.textContent = "";
  for (const agent of agents) {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.className = "agent-chip";
    chip.dataset.agentId = agent.id;
    chip.style.setProperty("--agent-color", agent.color);
    if (!agent.available || !agent.enabled) chip.classList.add("is-unavailable");
    if (typingAgents.has(agent.id)) chip.classList.add("is-typing");
    // 되질문으로 끝나 답을 기다리는 에이전트는 칩에도 표시해, 참여자 줄만 봐도
    // 누가 대기 중인지 알 수 있게 한다(상세 질문은 아래 답변 대기 바에서).
    const awaiting = showAwaiting && Boolean(agent.awaitingUser);
    if (awaiting) chip.classList.add("is-awaiting");
    chip.title = awaiting
      ? agent.awaitingQuestion
        ? `답변 대기 — ${agent.awaitingQuestion}`
        : "이 에이전트가 당신의 답을 기다립니다"
      : agentChipHint(agent);
    chip.setAttribute("aria-label", chip.title);

    const avatar = makeAgentAvatar(agent, "agent-avatar");
    chip.append(avatar, document.createTextNode(`@${agent.id}`));
    if (awaiting) {
      const dot = document.createElement("span");
      dot.className = "agent-chip-await-dot";
      dot.setAttribute("aria-hidden", "true");
      chip.append(dot);
    }
    chip.addEventListener("click", () => openAgentPopover(chip, agent.id));
    agentChips.append(chip);
  }
  renderAwaitingRow();
}

// 참가자 칩 툴팁. 칩 본문은 @id라 이름이 드러나지 않으므로, 세로 레일이 들고
// 있던 "이름 + 못 쓰는 이유"를 이 자리로 옮긴다. 레일을 지우면서 그 정보가
// 사라지지 않게 하는 유일한 자리다.
function agentChipHint(agent) {
  const name = agent?.name || `@${agent?.id ?? ""}`;
  const unavailable = agentUnavailableReason(agent);
  return unavailable ? `${name} · ${unavailable}` : `${name} 담당 모델·추론 설정`;
}

// 되질문으로 턴을 끝낸 에이전트를 composer 위에 모아 보여준다(awaiting-view.js).
function renderAwaitingRow() {
  awaitingView.renderAwaitingRow({
    container: awaitingRow,
    agents: showAwaiting ? agents : [],
    document,
    makeAgentAvatar,
    onAnswer: answerAwaitingAgent,
    onDismiss: dismissAwaitingAgent,
  });
}

// ×: 답하지 않고 그 에이전트의 대기만 지운다. 상태는 방(main)이 갖고 있으므로
// IPC로 지우고, 갱신된 에이전트 목록(chat:agents)이 돌아오면 바가 다시 그려진다.
async function dismissAwaitingAgent(agentId) {
  try {
    await window.chatApi.awaitingDismiss(activeSessionId, agentId);
  } catch (error) {
    console.error("답변 대기를 지우지 못했습니다.", error);
  }
}

// 대기 중인 에이전트에게 곧장 답하도록 입력창에 @id를 채우고 포커스를 준다.
// 보기(option)를 주면 "@id <보기>"까지 채운다. 전송은 하지 않아 사용자가
// 문구를 다듬거나 다른 답으로 바꿀 수 있다.
function answerAwaitingAgent(agentId, option = "") {
  if (!composerInput) return;
  let current = composerInput.value || "";
  // @id가 앞에 없으면 붙인다(이미 그 에이전트를 겨냥해 쓰던 중이면 유지).
  if (!current.trimStart().startsWith(`@${agentId}`)) {
    current = `@${agentId} ${current.trimStart()}`;
  }
  if (option) {
    current = `${current.replace(/\s+$/, "")} ${option}`;
  }
  composerInput.value = current;
  composerInput.focus();
  const caret = composerInput.value.length;
  try {
    composerInput.setSelectionRange(caret, caret);
  } catch {
    // 입력창이 선택 범위를 받지 못하는 상태여도 커서 위치만 못 옮길 뿐이다.
  }
  autoresize();
}

// 다른 에이전트의 메시지를 선택한 에이전트에게 전달(Handoff)해 이어서 답하게 합니다.
function openHandoffPopover(anchor, messageId, sourceAuthor) {
  const options = agents.filter((agent) => agent.available && agent.enabled !== false && agent.id !== sourceAuthor);
  if (options.length === 0) {
    openPopover(anchor, (root) => {
      const head = document.createElement("div");
      head.className = "popover-head";
      const title = document.createElement("strong");
      title.textContent = "전달할 에이전트가 없습니다";
      head.append(title);
      root.append(head);
      const p = document.createElement("p");
      p.className = "popover-status";
      p.textContent = "현재 사용 가능한 다른 에이전트가 없습니다.";
      root.append(p);
    });
    return;
  }

  openPopover(anchor, (root) => {
    const head = document.createElement("div");
    head.className = "popover-head";
    const title = document.createElement("strong");
    title.textContent = `메시지 전달 · 출처 @${sourceAuthor}`;
    head.append(title);
    root.append(head);

    const targetSelect = document.createElement("select");
    for (const agent of options) {
      const option = document.createElement("option");
      option.value = agent.id;
      option.textContent = `${agent.name} (@${agent.id})`;
      targetSelect.append(option);
    }
    root.append(makeField("전달할 에이전트", targetSelect));

    const intentSelect = document.createElement("select");
    const intentContinue = document.createElement("option");
    intentContinue.value = "CONTINUE";
    intentContinue.textContent = "이어서 작업";
    const intentReview = document.createElement("option");
    intentReview.value = "REVIEW_OPINION";
    intentReview.textContent = "검토 요청";
    const intentSimplify = document.createElement("option");
    intentSimplify.value = "SIMPLIFY";
    intentSimplify.textContent = "쉽게 설명";
    intentSelect.append(intentContinue, intentReview, intentSimplify);
    root.append(makeField("전달 목적", intentSelect));
    // 쉽게 설명만 방 권한과 상관없이 대화만으로 돈다. 그 차례를 맡을 수 없는 대상이면 고를 수 없게 한다.
    const syncSimplify = () => {
      const block = roomPermissionBlock(targetSelect.value, "chat");
      intentSimplify.disabled = Boolean(block);
      intentSimplify.textContent = block ? "쉽게 설명 (API 모드에서만)" : "쉽게 설명";
      if (block && intentSelect.value === "SIMPLIFY") intentSelect.value = "CONTINUE";
    };
    targetSelect.addEventListener("change", syncSimplify);
    syncSimplify();

    const actions = document.createElement("div");
    actions.className = "popover-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "취소";
    cancel.addEventListener("click", closePopover);
    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "button-primary";
    confirm.textContent = "전달";
    confirm.addEventListener("click", async () => {
      const intent = intentSelect.value;
      const target = targetSelect.value;
      if (!target) {
        closePopover();
        flashNotice("전달 대상 에이전트를 찾을 수 없습니다.");
        return;
      }
      closePopover();
      await call(
        window.chatApi.handoffMessage(sessionMeta?.id, target, messageId, intent)
      );
    });
    actions.append(cancel, confirm);
    root.append(actions);
  });
}

// 토론 결론 종합 팝오버: 사용자가 요약할 에이전트를 선택합니다.
function openDiscussionSummaryPopover(anchor, discussionMeta) {
  // 결론 종합은 방 권한과 상관없이 대화만으로 돈다.
  const availableAgents = agents.filter((agent) => agent.available && agent.enabled !== false && !roomPermissionBlock(agent.id, "chat"));
  if (availableAgents.length === 0) {
    flashNotice("사용 가능한 에이전트가 없습니다.");
    return;
  }
  openPopover(anchor, (root) => {
    const head = document.createElement("div");
    head.className = "popover-head";
    const title = document.createElement("strong");
    title.textContent = "토론 결론 종합";
    head.append(title);
    root.append(head);

    const p = document.createElement("p");
    p.className = "popover-status";
    p.textContent = discussionMeta.incomplete
      ? "토론이 미완성 상태로 종료되었습니다. 요약할 모델을 선택하세요."
      : "토론 내용을 분석하고 결론을 정리할 모델을 선택하세요.";
    root.append(p);

    const select = document.createElement("select");
    for (const agent of availableAgents) {
      const opt = document.createElement("option");
      opt.value = agent.id;
      opt.textContent = `${agent.name} (@${agent.id})`;
      select.append(opt);
    }
    root.append(makeField("요약자 선택", select));

    const actions = document.createElement("div");
    actions.className = "popover-actions";
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.textContent = "취소";
    cancel.addEventListener("click", closePopover);

    const confirm = document.createElement("button");
    confirm.type = "button";
    confirm.className = "button-primary";
    confirm.textContent = "요약 시작";
    confirm.addEventListener("click", async () => {
      const agentId = select.value;
      closePopover();
      anchor.disabled = true;
      const originalLabel = anchor.textContent;
      anchor.textContent = "요약 중...";
      try {
        await call(window.chatApi.discussionSummarize(sessionMeta?.id, discussionMeta.discussionId, agentId));
      } finally {
        anchor.disabled = false;
        anchor.textContent = originalLabel;
      }
    });
    actions.append(cancel, confirm);
    root.append(actions);
  });
}

function openAgentPopover(anchor, agentId) {
  const agent = agentById(agentId);
  const provider = providerById(agentId);
  if (!agent || !provider) return;
  const config = sessionMeta?.agents?.[agentId] || {};

  openPopover(anchor, (root) => {
    root.classList.add("is-agent");
    popoverBackdrop.classList.add("is-pass-through");
    const head = document.createElement("div");
    head.className = "popover-head";
    const dot = makeAgentAvatar(agent, "popover-avatar");
    const name = document.createElement("strong");
    name.textContent = `${agent.name} (@${agent.id})`;
    head.append(dot, name);
    root.append(head);

    const status = document.createElement("p");
    status.className = "popover-status";
    // 설치는 됐지만 이 방에서는 부르지 않는 경우(CLI 모드 Gemini의 대화만 방)는 그 까닭이 먼저다.
    const roomBlock = roomPermissionBlock(agentId);
    if (roomBlock) {
      status.classList.add("is-warning");
      status.textContent = roomBlock.reason;
    } else if (provider.status === "cli") {
      status.textContent = `CLI 확인됨 · ${provider.version || ""}`;
    } else if (provider.status === "api") {
      status.textContent = "API 키 확인됨 · 읽기 전용(파일 수정은 Claude·Codex)";
    } else {
      status.classList.add("is-warning");
      status.textContent = provider.reason || (provider.connection === "api-key" ? "API 키를 확인할 수 없습니다." : "CLI를 사용할 수 없습니다.");
    }
    root.append(status);

    // Gemini의 "API 모드"(gemini-api.js). agy를 쓸 수 없는 상태(설치 안 됨·정책 스위치로 멈춤)나 키 없음 상태에서도 보인다.
    // 그 상태에서 빠져나오는 길이기 때문이다.
    if (provider.apiMode) root.append(makeApiModeField(agentId, provider));

    // 참가 토글
    const enableToggle = document.createElement("input");
    enableToggle.type = "checkbox";
    enableToggle.checked = agent.enabled;
    enableToggle.disabled = !provider.available;
    enableToggle.addEventListener("change", () => {
      configureAgent(agentId, { enabled: enableToggle.checked });
    });
    root.append(makeField("이 세션에 참여", enableToggle));

    // 모델 선택
    const modelSelect = document.createElement("select");
    const modelOptions = modelOptionsForProvider(provider);
    // 저장된 노력 변형(gemini-3.8-flash-high)은 접힌 베이스로 옮겨 선택한다.
    const savedFold = foldSavedModel(modelOptions, agent.model, agent.effort);
    for (const model of modelOptions) {
      const option = document.createElement("option");
      option.value = model.id;
      option.textContent = model.label || model.id;
      modelSelect.append(option);
    }
    const currentModel = savedFold.model;
    if (!modelOptions.some((option) => option.id === currentModel)) {
      const legacyOption = document.createElement("option");
      legacyOption.value = currentModel;
      legacyOption.textContent = strayModelLabel(currentModel, "현재 설정 · 목록에 없음");
      modelSelect.append(legacyOption);
    }
    modelSelect.value = currentModel;
    modelSelect.disabled = !provider.available;
    modelSelect.addEventListener("change", () => {
      const availableEfforts = effortOptionsForModel(provider, modelSelect.value);
      // 모델을 바꿔도 쓰던 노력 단계를 유지합니다. 그 모델에 없는 단계면 중간 → 첫 번째 순.
      const currentEffort = effortSelect.value;
      const nextEffort = availableEfforts.includes(currentEffort)
        ? currentEffort
        : availableEfforts.includes("medium") ? "medium" : availableEfforts[0] || "default";
      populateEfforts(modelSelect.value, nextEffort);
      configureAgent(agentId, { model: modelSelect.value, effort: nextEffort });
    });
    root.append(makeField("모델", modelSelect));

    // 속도/노력 선택
    const effortSelect = document.createElement("select");
    function populateEfforts(modelId, selected) {
      effortSelect.textContent = "";
      const efforts = effortOptionsForModel(provider, modelId);
      if (efforts.length === 0) {
        const option = document.createElement("option");
        option.value = "default";
        option.textContent = "모델 고정";
        effortSelect.append(option);
        effortSelect.value = "default";
        effortSelect.disabled = true;
        return;
      }
      for (const effort of efforts) {
        const option = document.createElement("option");
        option.value = effort;
        option.textContent = effortLabel(effort);
        effortSelect.append(option);
      }
      effortSelect.value = efforts.includes(selected) ? selected : efforts[0] || "";
      effortSelect.disabled = !provider.available || efforts.length <= 1;
    }
    populateEfforts(currentModel, savedFold.effort || agent.effort);
    if (effortSelect.disabled && !provider.available) {
      effortSelect.title = provider.connection === "api-key" ? "API 키를 확인한 뒤 사용할 수 있습니다" : "CLI 설치 후 사용할 수 있습니다";
    } else if (effortOptionsForModel(provider, currentModel).length === 0) {
      effortSelect.title = "이 모델은 추론 강도가 고정되어 있습니다";
    } else if (effortOptionsForModel(provider, currentModel).length <= 1) {
      effortSelect.title = "이 모델에서 사용할 수 있는 추론 강도가 하나입니다";
    }
    effortSelect.addEventListener("change", () => {
      configureAgent(agentId, { effort: effortSelect.value });
    });
    root.append(makeField("속도/노력", effortSelect));

    const autoApproveToggle = document.createElement("input");
    autoApproveToggle.type = "checkbox";
    const isWriteMode = sessionMeta?.permissionMode === "workspace-write";
    // 저장된 autoApprove 값은 쓰기 모드에서만 실제로 적용됩니다.
    // 읽기 모드에서는 체크표시를 시각적으로 해제해 "자동 승인이 켜져 있다"는 오해를 막습니다.
    // API 모드 참여자는 읽기 도구만 있어 승인할 것이 없다.
    const readOnlyApi = provider.status === "api";
    autoApproveToggle.checked = isWriteMode && !readOnlyApi && Boolean(config.autoApprove);
    autoApproveToggle.disabled = !provider.available || !isWriteMode || readOnlyApi;
    autoApproveToggle.title = readOnlyApi
      ? "이 참여자는 파일을 수정하지 않아 승인할 도구가 없습니다"
      : autoApproveToggle.disabled
      ? "워크스페이스 쓰기 권한에서만 사용할 수 있습니다"
      : "이 에이전트가 요청하는 도구 권한을 개별 확인 없이 승인합니다";
    root.append(makeField("도구 자동 승인", autoApproveToggle));
    // Windows의 동기 confirm 창에서 돌아오면 DOM focus와 키보드 focus가
    // 어긋날 수 있다. 같은 패널 안에서 명시적으로 확인받는다.
    const autoApproveConfirmation = document.createElement("div");
    autoApproveConfirmation.hidden = true;
    const warning = document.createElement("p");
    warning.className = "popover-hint";
    warning.textContent = `${agent.name}의 명령 실행과 파일 변경이 개별 확인 없이 진행됩니다. 신뢰하는 워크스페이스에서만 자동 승인을 켜세요.`;
    const confirmationActions = document.createElement("div");
    confirmationActions.className = "popover-actions";
    const cancelAutoApprove = document.createElement("button");
    cancelAutoApprove.type = "button";
    cancelAutoApprove.textContent = "취소";
    const confirmAutoApprove = document.createElement("button");
    confirmAutoApprove.type = "button";
    confirmAutoApprove.textContent = "자동 승인 켜기";
    confirmationActions.append(cancelAutoApprove, confirmAutoApprove);
    autoApproveConfirmation.append(warning, confirmationActions);
    root.append(autoApproveConfirmation);
    const configuredSessionId = activeSessionId;
    async function saveAutoApprove(enabled) {
      autoApproveConfirmation.hidden = true;
      if (configuredSessionId !== activeSessionId) return;
      autoApproveToggle.disabled = true;
      try {
        const result = await configureAgent(agentId, { autoApprove: enabled });
        if (result?.meta) autoApproveToggle.checked = enabled;
      } finally {
        autoApproveToggle.disabled = !provider.available || sessionMeta?.permissionMode !== "workspace-write";
      }
    }
    autoApproveToggle.addEventListener("change", () => {
      const enable = autoApproveToggle.checked;
      // 저장 성공 전까지 체크는 현재 설정을 나타낸다.
      autoApproveToggle.checked = !enable;
      if (enable) autoApproveConfirmation.hidden = false;
      else return saveAutoApprove(false);
    });
    cancelAutoApprove.addEventListener("click", () => {
      autoApproveConfirmation.hidden = true;
      autoApproveToggle.focus();
    });
    confirmAutoApprove.addEventListener("click", () => saveAutoApprove(true));

    // 일시 중지의 까닭은 위 상태 줄이 이미 보인다(정책 스위치, agy-policy.js. 같은 문장을 두 번 적지 않는다).
    if (provider.connection === "api-key" && !provider.available) {
      // API 키로 부르는 모드인데 키가 없거나 모델 목록을 못 받았다. 까닭은 위 상태 줄에 있고, 여기서는 키를 넣는 곳으로 보낸다.
      root.append(makeApiKeyActions());
    } else if (provider.status === "gui-only" || provider.status === "absent") {
      const hint = document.createElement("p");
      hint.className = "popover-hint";
      hint.textContent = provider.status === "gui-only"
        ? "GUI 앱은 감지되었지만 CLI가 없어 채팅에는 참여할 수 없습니다."
        : "CLI가 설치되어 있지 않습니다.";
      root.append(hint);
    }
  });
}

// Gemini 팝오버의 "API 모드" 토글. 바꾸면 main이 설정을 저장하고 다시 탐지해 모든 방의 참가자와 화면을 갱신한다.
// 답하는 중이면 main이 거절하고 까닭을 알린다(call이 알림을 띄운다). 끝나면 새 상태로 팝오버를 다시 연다.
// 끌 때(API → CLI)는 같은 패널 안에서 한 번 알리고 확인받는다(도구 자동 승인과 같은 방식, confirm 창은 쓰지 않는다).
function makeApiModeField(agentId, provider) {
  const toggle = document.createElement("input");
  toggle.type = "checkbox";
  toggle.checked = Boolean(provider.apiMode?.enabled);
  toggle.title = "켜면 API 키로 Gemini API를 부릅니다(대화와 읽기만). 끄면 AGY CLI 방식입니다(읽기·쓰기 방에서만).";
  const notice = document.createElement("div");
  notice.hidden = true;
  const noticeText = document.createElement("p");
  noticeText.className = "popover-hint";
  noticeText.textContent = "CLI 모드에서는 읽기·쓰기 방에서만 참여하고, 대화만 방에서는 부를 수 없습니다. Antigravity 약관에 어긋나게 쓰면 구글 계정이 정지될 수 있습니다.";
  const noticeActions = document.createElement("div");
  noticeActions.className = "popover-actions";
  const cancel = document.createElement("button");
  cancel.type = "button";
  cancel.textContent = "취소";
  const confirm = document.createElement("button");
  confirm.type = "button";
  confirm.textContent = "CLI 모드로 바꾸기";
  noticeActions.append(cancel, confirm);
  notice.append(noticeText, noticeActions);
  cancel.addEventListener("click", () => {
    notice.hidden = true;
    toggle.focus();
  });
  confirm.addEventListener("click", () => save(false));
  toggle.addEventListener("change", () => {
    const enabled = toggle.checked;
    // 저장이 끝나기 전까지 체크는 지금 설정을 나타낸다.
    toggle.checked = !enabled;
    if (enabled) return save(true);
    notice.hidden = false;
  });
  async function save(enabled) {
    notice.hidden = true;
    toggle.disabled = true;
    const result = await call(window.chatApi.setGeminiApiMode(enabled));
    toggle.disabled = false;
    if (!result) return;
    if (Array.isArray(result.providers)) providers = result.providers;
    if (Array.isArray(result.diagnostics)) diagnostics = result.diagnostics;
    renderHeader();
    if (!doctorBackdrop.hidden) renderDoctor();
    // 칩은 참가자 알림(onAgents)으로 다시 그려졌을 수 있다. 지금 있는 칩을 찾아 새 목록으로 다시 연다.
    const chip = agentChips.querySelector(`[data-agent-id="${agentId}"]`);
    if (chip && !popover.hidden) openAgentPopover(chip, agentId);
  }
  const box = document.createElement("div");
  box.append(makeField("API 모드", toggle), notice);
  return box;
}

// API 모드인데 키가 없을 때: 한 줄 안내와 [키 입력](설정 > 계정의 Gemini API 키 줄을 연다).
function makeApiKeyActions() {
  const box = document.createElement("div");
  const hint = document.createElement("p");
  hint.className = "popover-hint";
  hint.textContent = "API 키를 넣으면 바로 참여합니다.";
  const actions = document.createElement("div");
  actions.className = "popover-actions";
  const keyButton = document.createElement("button");
  keyButton.type = "button";
  keyButton.textContent = "키 입력";
  keyButton.addEventListener("click", () => {
    closePopover();
    window.chatApi.openSettings("accounts");
  });
  actions.append(keyButton);
  box.append(hint, actions);
  return box;
}

async function configureAgent(agentId, patch) {
  return requestSessionMeta((sessionId) => window.chatApi.agentConfigure(sessionId, agentId, patch));
}
