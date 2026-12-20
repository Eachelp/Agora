// 방 머리줄: 제목·작업 폴더·권한 표시, 오케스트레이터 칩과 팝오버, 진행 상태 줄.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function activeSessionEntry() {
  return sessions.find((entry) => entry.id === activeSessionId) || null;
}

function renderHeader() {
  const entry = activeSessionEntry();
  sessionTitleEl.textContent = sessionMeta?.title || entry?.title || "세션";

  const workspace = activeProjectEntry()?.workspace || null;
  workspaceLabel.textContent = workspace ? baseName(workspace) : "워크스페이스 없음";
  workspaceButton.title = workspace
    ? `${workspace}\n프로젝트 설정(⋯)에서 변경합니다`
    : "프로젝트 설정(⋯)에서 사용할 폴더를 선택합니다";

  const mode = sessionMeta?.permissionMode || "chat";
  permissionSelect.value = mode;
  for (const option of permissionSelect.options) {
    if (option.value !== "chat") {
      option.disabled = !workspace;
      option.title = workspace ? "" : "먼저 워크스페이스를 선택하세요";
    }
  }

  const hints = [];
  const enforcementKinds = new Set();
  for (const provider of providers) {
    if (!provider.available) continue;
    const info = provider.permissions?.[mode];
    if (!info) continue;
    const label = ENFORCEMENT_LABEL[info.enforcement] || info.enforcement;
    hints.push(`${provider.name}: ${label}`);
    enforcementKinds.add(label);
  }
  // 좁은 상단 바에서 "적용 방식 — AGY: 샌드박스"가 "적…"으로 잘려 정보가 0이 되던 자리입니다.
  // 화면에는 적용 방식 종류만 짧게 남기고, 공급자별 상세는 툴팁으로 넘깁니다.
  const enforcementDetail = hints.length > 0 ? `적용 방식 — ${hints.join(" · ")}` : "";
  enforcementHint.textContent = [...enforcementKinds].join(" · ");
  enforcementHint.title = enforcementDetail;
  permissionSelect.title = enforcementDetail || "이 채팅에서 도구에 허용할 범위입니다";

  renderProviderHealth();
  renderAnchorMindStatus();
  renderMemoryButtons();

  const discussable = agents.filter((agent) => agent.available && agent.enabled).length >= 2;
  discussionButton.disabled = !discussable;
  discussionButton.title = discussable
    ? "활성 에이전트들이 정해진 라운드만큼 토론합니다"
    : "토론에는 사용 가능한 에이전트가 두 명 이상 필요합니다";
  // discussable = 사용 가능하고 참여 중인 에이전트가 둘 이상.
  responseModeBar.hidden = !discussable;

  const orchestrator = sessionMeta?.orchestrator || { enabled: false, leadId: null };
  orchestratorChip.classList.toggle("is-active", Boolean(orchestrator.enabled));
  orchestratorChip.textContent = orchestrator.enabled
    ? `오케스트레이터 · @${orchestrator.leadId}${orchestrator.leadModel ? `(${orchestrator.leadModel})` : ""}`
    : "오케스트레이터";
  composerInput.placeholder = orchestrator.enabled
    ? `메시지는 지휘 AI(@${orchestrator.leadId})에게 갑니다 · @로 부르면 그 AI에게 바로 갑니다 · 이름만 쓰면 지휘 AI가 맡깁니다(예: "codex에게 시켜")`
    : DEFAULT_COMPOSER_PLACEHOLDER;
  if (chkKeepCalling) chkKeepCalling.checked = Boolean(sessionMeta?.keepCalling);
}

function orchestratorLeadCandidates() {
  return agents.filter((agent) => agent.available && agent.enabled !== false);
}

// 방 머리줄의 [오케스트레이터] 칩. 켜기/끄기와 지휘 AI 선택을 한 팝오버에서 한다.
function openOrchestratorPopover(anchor) {
  const candidates = orchestratorLeadCandidates();
  const current = sessionMeta?.orchestrator || { enabled: false, leadId: null };

  openPopover(anchor, (root) => {
    root.classList.add("is-orchestrator");
    const head = document.createElement("div");
    head.className = "popover-head";
    const title = document.createElement("strong");
    title.textContent = "오케스트레이터";
    head.append(title);
    root.append(head);

    const desc = document.createElement("p");
    desc.className = "popover-status";
    desc.textContent = "AI 한 명(지휘 AI)이 다른 AI에게 일을 나눠 맡기고 결과를 모아 답합니다.";
    root.append(desc);

    if (candidates.length === 0) {
      const warn = document.createElement("p");
      warn.className = "popover-status is-warning";
      warn.textContent = "지휘 AI로 쓸 수 있는 에이전트가 없습니다(사용 가능하고 참여 중인 에이전트가 필요합니다).";
      root.append(warn);
      return;
    }

    const leadSelect = document.createElement("select");
    for (const agent of candidates) {
      const option = document.createElement("option");
      option.value = agent.id;
      option.textContent = `${agent.name} (@${agent.id})`;
      leadSelect.append(option);
    }
    const initialLead = candidates.some((agent) => agent.id === current.leadId)
      ? current.leadId
      : candidates[0].id;
    leadSelect.value = initialLead;
    root.append(makeField("지휘 AI", leadSelect));

    const enableToggle = document.createElement("input");
    enableToggle.type = "checkbox";
    enableToggle.checked = Boolean(current.enabled);
    root.append(makeField("오케스트레이터 사용", enableToggle));

    // 지휘 차례에만 쓰는 모델·노력·읽기 전용. 비워 두면 그 참가자의 설정 그대로다(지휘 모델을 정하면 지휘 AI가 자기 자신도
    // 작업자로 맡길 수 있다). 지휘 AI를 바꾸면 서버가 모델·노력을 비우므로 여기서도 같이 비운다.
    const leadModelSelect = document.createElement("select");
    const leadEffortSelect = document.createElement("select");
    const leadReadOnlyToggle = document.createElement("input");
    leadReadOnlyToggle.type = "checkbox";
    const savedLead = () => {
      const saved = sessionMeta?.orchestrator || {};
      return saved.enabled && saved.leadId === leadSelect.value ? saved : {};
    };
    // 접히기 전에 저장한 변형 id(gemini-4-neon-xhigh)는 지금 목록의 접힌 모델 + 노력으로 옮겨 읽는다.
    // 그대로 두면 목록에 없어 "참가자 설정 그대로"로 보이고, 다음 저장 때 지휘 모델 선택이 조용히 지워진다.
    const savedLeadFold = () => {
      const saved = savedLead();
      if (!saved.leadModel) return { model: "", effort: saved.leadEffort || "" };
      const provider = providerById(leadSelect.value);
      const fold = foldSavedModel(provider ? modelOptionsForProvider(provider) : [], saved.leadModel, saved.leadEffort || "default");
      return { model: fold.model, effort: fold.effort === "default" ? "" : fold.effort };
    };
    const addKeepOption = (select) => {
      const option = document.createElement("option");
      option.value = "";
      option.textContent = "참가자 설정 그대로";
      select.append(option);
    };
    function populateLeadModels() {
      leadModelSelect.textContent = "";
      addKeepOption(leadModelSelect);
      const provider = providerById(leadSelect.value);
      for (const model of provider ? modelOptionsForProvider(provider) : []) {
        const option = document.createElement("option");
        option.value = model.id;
        option.textContent = model.label || model.id;
        leadModelSelect.append(option);
      }
      const saved = savedLeadFold().model;
      leadModelSelect.value = Array.from(leadModelSelect.children).some((option) => option.value === saved) ? saved : "";
    }
    function populateLeadEfforts(selected) {
      leadEffortSelect.textContent = "";
      addKeepOption(leadEffortSelect);
      const provider = providerById(leadSelect.value);
      const modelId = leadModelSelect.value || agentById(leadSelect.value)?.model || "default";
      for (const effort of provider ? effortOptionsForModel(provider, modelId) : []) {
        const option = document.createElement("option");
        option.value = effort;
        option.textContent = effortLabel(effort);
        leadEffortSelect.append(option);
      }
      leadEffortSelect.value = Array.from(leadEffortSelect.children).some((option) => option.value === selected) ? selected : "";
    }
    function syncLeadControls() {
      populateLeadModels();
      populateLeadEfforts(savedLeadFold().effort);
      leadReadOnlyToggle.checked = Boolean(sessionMeta?.orchestrator?.leadReadOnly);
    }
    syncLeadControls();
    leadReadOnlyToggle.disabled = sessionMeta?.permissionMode !== "workspace-write";
    leadReadOnlyToggle.title = leadReadOnlyToggle.disabled
      ? "워크스페이스 쓰기 권한에서만 뜻이 있습니다(그 밖의 권한에서는 이미 파일을 고치지 못합니다)"
      : "지휘 AI가 파일을 읽기만 하게 합니다. 고치는 일은 작업자에게 맡깁니다";
    root.append(
      makeField("지휘 모델", leadModelSelect),
      makeField("지휘 노력", leadEffortSelect),
      makeField("지휘 AI는 읽기만", leadReadOnlyToggle)
    );

    async function apply() {
      const result = await requestSessionMeta((sessionId) =>
        window.chatApi.orchestratorSet(sessionId, enableToggle.checked, leadSelect.value, {
          leadModel: leadModelSelect.value || null,
          leadEffort: leadEffortSelect.value || null,
          leadReadOnly: leadReadOnlyToggle.checked,
        }));
      // 거절된 경우(예: 쓸 수 없는 지휘 AI) 되돌린다 — requestSessionMeta가 실패를 알려 주지 않으므로
      // 저장된 설정과 다시 맞춰 본다.
      if (!result) {
        enableToggle.checked = Boolean(sessionMeta?.orchestrator?.enabled);
        syncLeadControls();
      }
    }
    enableToggle.addEventListener("change", apply);
    leadSelect.addEventListener("change", () => {
      populateLeadModels();
      populateLeadEfforts("");
      if (enableToggle.checked) apply();
    });
    leadModelSelect.addEventListener("change", () => {
      populateLeadEfforts(leadEffortSelect.value);
      if (enableToggle.checked) apply();
    });
    for (const control of [leadEffortSelect, leadReadOnlyToggle]) {
      control.addEventListener("change", () => {
        if (enableToggle.checked) apply();
      });
    }
  });
}

// 라운드·실행 횟수 한 줄. room.orchestrationSnapshot()이 null이면 아무 오케스트레이션도
// 돌고 있지 않다는 뜻이라 줄을 숨긴다. 승인·질문 대기는 기존 스냅숏에서 그대로 읽는다(§9).
function renderOrchestrationStatus() {
  if (!orchestrationStatusRow) return;
  if (!orchestration) {
    orchestrationStatusRow.hidden = true;
    orchestrationStatusRow.textContent = "";
    orchestrationStatusRow.classList.remove("is-paused");
    return;
  }
  const lead = agentById(orchestration.leadId);
  const leadLabel = lead ? `@${lead.id}` : `@${orchestration.leadId}`;
  // 일시 정지는 이 오케스트레이션의 지휘 AI·작업자(§(9))에 걸린 승인·질문만 본다 — 무관한 곁가지
  // 대화(예: 직접 @other)의 승인·질문은 세지 않는다(orchestration.agentIds가 없는 옛 스냅숏은
  // 지휘 AI 하나로 좁혀 둔다).
  const participantIds = new Set(orchestration.agentIds || [orchestration.leadId]);
  const waitingApproval = approvalQueue.some(
    (approval) => approval.sessionId === activeSessionId && participantIds.has(approval.agentId)
  ) || Boolean(
    activeApproval && activeApproval.sessionId === activeSessionId && participantIds.has(activeApproval.agentId)
  );
  const waitingQuestion = !waitingApproval
    && [...participantIds].some((id) => questionCards.isWaiting(id));
  const pause = waitingApproval ? " · 일시 정지(승인 대기)" : waitingQuestion ? " · 일시 정지(질문 대기)" : "";
  const stage = orchestration.stage ? ` · ${orchestration.stage.index}/${orchestration.stage.total}단계` : "";
  orchestrationStatusRow.textContent =
    `오케스트레이터 · ${leadLabel} · 라운드 ${orchestration.round} · 실행 ${orchestration.executions}회${stage}${pause}`;
  orchestrationStatusRow.classList.toggle("is-paused", Boolean(pause));
  orchestrationStatusRow.hidden = false;
}

// 방 머리의 ⋯ 메뉴. 지금은 지금 방을 Markdown으로 저장하는 것 하나다(저장 창과 파일 쓰기는 main: chat-export.js).
function bindRoomMenu() {
  const button = document.getElementById("btn-room-menu");
  button.addEventListener("click", () => {
    openPopover(button, (target) => {
      buildPopoverMenu(target, [{
        label: "Markdown으로 저장",
        run: () => {
          closePopover();
          return exportActiveRoom();
        },
      }]);
    });
  });
}

async function exportActiveRoom() {
  if (!activeSessionId) return;
  const result = await call(window.chatApi.sessionsExport(activeSessionId));
  // 저장 창을 취소하면 saved가 거짓이고 알릴 것이 없다.
  if (result?.saved) flashNotice(`저장했습니다: ${result.name}`, false);
}
