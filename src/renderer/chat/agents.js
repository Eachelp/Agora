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
  const availableAgents = agents.filter((agent) => agent.available && agent.enabled !== false);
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
    if (provider.status === "cli") {
      status.textContent = `CLI 확인됨 · ${provider.version || ""}`;
    } else if (provider.status === "api") {
      status.textContent = "API 키 확인됨 · 읽기 전용(파일 수정은 Claude·Codex)";
    } else {
      status.classList.add("is-warning");
      status.textContent = provider.reason || "CLI를 사용할 수 없습니다.";
    }
    root.append(status);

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
    // API 참여자(gemini-api)는 읽기 도구만 있어 승인할 것이 없다.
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

    if (provider.status === "gui-only" || provider.status === "absent" || provider.status === "paused") {
      const hint = document.createElement("p");
      hint.className = "popover-hint";
      hint.textContent =
        provider.status === "gui-only"
          ? "GUI 앱은 감지되었지만 CLI가 없어 채팅에는 참여할 수 없습니다."
          : provider.status === "paused"
            ? provider.reason || "이용 정책 때문에 일시 중지했습니다."
            // API 키로 부르는 참여자는 설치할 CLI가 없다. 키가 없거나 모델 목록을 못 받은 까닭은 위 상태 줄이 보인다.
            : provider.connection === "api-key"
              ? "API 키가 확인되면 참여할 수 있습니다. 키 발급 안내는 환경 진단에 있습니다."
              : "CLI가 설치되어 있지 않습니다.";
      root.append(hint);
    }
  });
}

async function configureAgent(agentId, patch) {
  return requestSessionMeta((sessionId) => window.chatApi.agentConfigure(sessionId, agentId, patch));
}
