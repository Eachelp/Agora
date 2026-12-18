// 작업 기록 팝오버(프로젝트 기록): 개요·규칙, 기억, 결정, 작업 카드 탭과 기록 담당 설정.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function workflowAgentLabel(agentId) {
  if (!agentId) return "담당자 미지정";
  const agent = agentById(agentId);
  return agent ? `@${agent.id}` : `@${agentId}`;
}

function workflowTextarea(placeholder, rows = 3) {
  const input = document.createElement("textarea");
  input.className = "workflow-textarea";
  input.rows = rows;
  input.maxLength = 20000;
  input.placeholder = placeholder;
  return input;
}

function makeDeliveryBadge(kind) {
  const badge = document.createElement("span");
  badge.className = "workflow-delivery-badge";
  if (kind === "always") {
    badge.classList.add("is-always");
    badge.textContent = "항상 전달";
  } else if (kind === "partial") {
    badge.classList.add("is-partial");
    badge.textContent = "최근 것만 전달";
  } else {
    badge.classList.add("is-none");
    badge.textContent = "전달 안 함";
  }
  return badge;
}

function refreshWorkflowPopover(anchor) {
  if (!workflowView || popover.hidden || !popover.classList.contains("is-workflow")) return;
  workflowResume = workflowView.capture();
  openWorkflowPopover(anchor);
}

function openWorkflowPopover(anchor) {
  const resume = workflowResume;
  workflowResume = null;
  const project = activeProjectEntry();
  if (!project) return;

  openPopover(anchor, (root) => {
    root.classList.add("is-workflow");
    const title = document.createElement("strong");
    title.className = "project-popover-title";
    title.textContent = `${project.name} · 프로젝트 맥락`;
    root.append(title);

    const tabBar = document.createElement("div");
    tabBar.className = "workflow-tabs";
    const tabButtons = {};
    const tabPanels = {};
    const tabDefs = [
      ["memory", "개요·규칙"],
      ["memories", "기억"],
      ["decisions", "결정"],
      ["tasks", "작업"],
      // AnchorMind 기억은 이 프로젝트와 앱 전체 스위치를 모두 켰을 때만 맨 뒤에 둔다.
      ...(project.anchorMindEnabled === true && anchorMindStatus?.enabled === true ? [["anchormind", "AnchorMind"]] : []),
    ];
    for (const [id, label] of tabDefs) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "workflow-tab-button";
      button.textContent = label;
      button.addEventListener("click", () => selectTab(id));
      tabBar.append(button);
      tabButtons[id] = button;
      const panel = document.createElement("div");
      panel.className = "workflow-tab-panel";
      tabPanels[id] = panel;
    }
    let currentTab = "memory";
    function selectTab(id) {
      currentTab = id;
      for (const key of Object.keys(tabButtons)) {
        tabButtons[key].classList.toggle("is-active", key === id);
        tabPanels[key].classList.toggle("is-active", key === id);
      }
      if (id === "memories") loadMemoryPanel(tabPanels.memories, project);
      if (id === "anchormind") loadAnchorMindPanel(tabPanels.anchormind, project.id);
      liftPopoverIntoView(); // 내장·끔 프로젝트는 첫 탭이 짧아 자리가 단추 아래에 잡히므로, 긴 탭으로 옮기면 창 밖으로 자란다
    }
    root.append(tabBar, ...Object.values(tabPanels));

    // === 개요·규칙 탭: 개요 · 현재 규칙 · 누적 요약 ===
    const overviewSection = document.createElement("section");
    overviewSection.className = "workflow-section";
    const overviewTitle = document.createElement("strong");
    overviewTitle.append(
      document.createTextNode("프로젝트 개요 "),
      makeDeliveryBadge("always")
    );
    const overviewHint = document.createElement("p");
    overviewHint.className = "popover-hint";
    overviewHint.textContent = project.context
      ? project.context
      : "아직 개요가 없습니다. 프로젝트 설정에서 공통 맥락을 작성해 주세요.";
    overviewSection.append(overviewTitle, overviewHint);

    const rulesSection = document.createElement("section");
    rulesSection.className = "workflow-section";
    const rulesTitle = document.createElement("strong");
    rulesTitle.append(
      document.createTextNode("현재 규칙 "),
      makeDeliveryBadge("always")
    );
    const rulesHint = document.createElement("p");
    rulesHint.className = "popover-hint";
    rulesHint.textContent = "여기에 적은 내용은 모든 에이전트의 대화에 항상 함께 전달됩니다.";
    const rulesInput = workflowTextarea("예: 공개 API를 바꾸지 않는다.", 5);
    rulesInput.maxLength = 4000;
    const rulesCount = document.createElement("p");
    rulesCount.className = "workflow-count";
    const updateRulesCount = () => {
      rulesCount.textContent = `${rulesInput.value.length} / 4000`;
    };
    rulesInput.addEventListener("input", updateRulesCount);
    const rulesActions = document.createElement("div");
    rulesActions.className = "project-popover-actions";
    const rulesSave = document.createElement("button");
    rulesSave.type = "button";
    rulesSave.className = "button button-primary button-small";
    rulesSave.textContent = "규칙 저장";
    rulesSave.addEventListener("click", async () => {
      const result = await call(window.chatApi.rulesSave(project.id, rulesInput.value));
      if (result) {
        rulesInput.value = result.rules || "";
        updateRulesCount();
        flashNotice("규칙을 저장했습니다.", false);
      }
    });
    const historyToggle = document.createElement("button");
    historyToggle.type = "button";
    historyToggle.className = "button button-small";
    historyToggle.textContent = "이전 규칙 기록 보기";
    const historyBox = document.createElement("pre");
    historyBox.className = "workflow-card-text";
    historyBox.hidden = true;
    historyToggle.addEventListener("click", async () => {
      historyBox.hidden = !historyBox.hidden;
      if (!historyBox.hidden) {
        const result = await call(window.chatApi.rulesRead(project.id));
        historyBox.textContent = result?.history?.trim() || "기록된 변경 이력이 없습니다.";
      }
    });
    rulesActions.append(rulesSave, historyToggle);
    rulesSection.append(rulesTitle, rulesHint, rulesInput, rulesCount, rulesActions, historyBox);
    call(window.chatApi.rulesRead(project.id)).then((result) => {
      // 불러오는 사이 이미 고쳐 쓴 글은 덮지 않는다.
      if (result && !rulesInput.dataset.dirty) {
        rulesInput.value = result.rules || "";
        updateRulesCount();
      }
    });

    const memorySection = document.createElement("section");
    memorySection.className = "workflow-section";
    memorySection.hidden = project.memoryMode !== "anchormind"; // 누적 요약(Memory Bank)은 AnchorMind 프로젝트에만 있다(설계 11.1)
    const memoryTitle = document.createElement("strong");
    memoryTitle.append(
      document.createTextNode("누적 요약 "),
      makeDeliveryBadge("partial")
    );
    const memoryHint = document.createElement("p");
    memoryHint.className = "popover-hint";
    memoryHint.textContent = "사람이 직접 추가한 기록과 기록관이 만든 초안이 이 프로젝트에 누적됩니다. 길어지면 오래된 순으로 일부만 전달됩니다.";
    const memoryPreviewLabel = document.createElement("p");
    memoryPreviewLabel.className = "workflow-field-label";
    memoryPreviewLabel.textContent = "\uD604\uC7AC \uAE30\uB85D (\uC77D\uAE30 \uC804\uC6A9)";
    const memoryPreview = document.createElement("textarea");
    memoryPreview.className = "project-context-input memory-preview";
    memoryPreview.rows = 6;
    memoryPreview.readOnly = true;
    memoryPreview.placeholder = "아직 기록이 없습니다.";
    const memoryInputLabel = document.createElement("p");
    memoryInputLabel.className = "workflow-field-label";
    memoryInputLabel.textContent = "\uC0C8 \uAE30\uB85D \uCD94\uAC00";
    const memoryInput = document.createElement("textarea");
    memoryInput.className = "project-context-input";
    memoryInput.rows = 3;
    memoryInput.maxLength = 24000;
    memoryInput.placeholder = "사람이 직접 남길 중요한 맥락";
    const memoryActions = document.createElement("div");
    memoryActions.className = "project-popover-actions";
    const memoryAdd = document.createElement("button");
    memoryAdd.type = "button";
    memoryAdd.className = "button button-small";
    memoryAdd.textContent = "기억 추가";
    memoryAdd.addEventListener("click", async () => {
      const content = memoryInput.value.trim();
      if (!content) {
        memoryInput.focus();
        return;
      }
      const result = await call(window.chatApi.memoryAppend(project.id, content, "사람이 추가한 기록"));
      if (result) {
        memoryPreview.value = result.memory || "";
        clearDraft(memoryInput);
        flashNotice("누적 요약에 기록했습니다.", false);
      }
    });
    memoryActions.append(memoryAdd);
    memorySection.append(
      memoryTitle,
      memoryHint,
      memoryPreviewLabel,
      memoryPreview,
      memoryInputLabel,
      memoryInput,
      memoryActions
    );
    if (!memorySection.hidden) call(window.chatApi.memoryRead(project.id)).then((result) => {
      if (result) memoryPreview.value = result.content || "";
    });

    tabPanels.memory.append(overviewSection, rulesSection, memorySection);

    // === 결정 탭 ===
    let editingDecisionId = null;
    const decisionTitle = document.createElement("input");
    decisionTitle.type = "text";
    decisionTitle.maxLength = 120;
    decisionTitle.placeholder = "결정 제목 (선택)";
    const decisionContent = workflowTextarea("예: 이번 프로젝트는 Agora의 기존 채팅 코어를 유지한다.", 4);
    const decisionActions = document.createElement("div");
    decisionActions.className = "project-popover-actions";
    const decisionSave = document.createElement("button");
    decisionSave.type = "button";
    decisionSave.className = "button button-primary";
    decisionSave.textContent = "결정 기록";
    const decisionCancel = document.createElement("button");
    decisionCancel.type = "button";
    decisionCancel.className = "button button-small";
    decisionCancel.textContent = "취소";
    decisionCancel.hidden = true;
    decisionActions.append(decisionSave, decisionCancel);
    const decisionForm = document.createElement("section");
    decisionForm.className = "workflow-section is-collapsed";
    decisionForm.hidden = true;
    const decisionFormToggle = document.createElement("button");
    decisionFormToggle.type = "button";
    decisionFormToggle.className = "button button-small";
    decisionFormToggle.textContent = "직접 결정 추가";
    decisionFormToggle.addEventListener("click", () => {
      decisionForm.hidden = !decisionForm.hidden;
    });
    const decisionFormTitle = document.createElement("strong");
    decisionFormTitle.textContent = "새 결정";
    const decisionLinkHint = document.createElement("p");
    decisionLinkHint.className = "popover-hint";
    const linkedMessageCount = Math.min(5, chatMessages.length);
    decisionLinkHint.textContent = linkedMessageCount > 0
      ? `현재 채팅과 최근 메시지 ${linkedMessageCount}개를 함께 기록합니다.`
      : "현재 채팅을 결정의 출처로 기록합니다.";
    decisionForm.append(
      decisionFormTitle,
      makeField("제목", decisionTitle),
      makeField("내용", decisionContent),
      decisionLinkHint,
      decisionActions
    );
    decisionCancel.addEventListener("click", () => {
      editingDecisionId = null;
      clearDraft(decisionTitle, decisionContent);
      decisionSave.textContent = "결정 기록";
      decisionCancel.hidden = true;
      decisionFormTitle.textContent = "새 결정";
    });
    decisionSave.addEventListener("click", async () => {
      const content = decisionContent.value.trim();
      if (!content) {
        flashNotice("결정 내용을 입력해 주세요.");
        decisionContent.focus();
        return;
      }
      const messageIds = chatMessages.slice(-5).map((message) => message.id).filter(Boolean);
      const result = editingDecisionId
        ? await call(window.chatApi.decisionsUpdate(project.id, editingDecisionId, {
            title: decisionTitle.value,
            content,
            chatId: activeSessionId,
            messageIds,
          }))
        : await call(window.chatApi.decisionsCreate({
            projectId: project.id,
            title: decisionTitle.value,
            content,
            chatId: activeSessionId,
            messageIds,
          }));
      if (!result) return;
      clearDraft(decisionTitle, decisionContent);
      applyFullState(result);
      refreshWorkflowPopover(anchor);
    });

    const allDecisions = workflow.decisions || [];
    const proposedDecisions = allDecisions.filter((d) => d.status === "proposed");
    const confirmedDecisions = allDecisions.filter((d) => !d.status || d.status === "confirmed");
    const excludedDecisions = allDecisions.filter((d) => d.status === "rejected");

    const decisionProposalsSection = document.createElement("section");
    decisionProposalsSection.className = "workflow-section";
    if (proposedDecisions.length > 0) {
      const proposalsTitle = document.createElement("strong");
      proposalsTitle.textContent = `확인 대기 중인 결정 후보 (${proposedDecisions.length})`;
      decisionProposalsSection.append(proposalsTitle);
      for (const decision of proposedDecisions) {
        decisionProposalsSection.append(renderDecisionProposalCard(decision));
      }
    }

    function renderDecisionProposalCard(decision) {
      const card = document.createElement("article");
      card.className = "workflow-card";
      const cardTitle = document.createElement("div");
      cardTitle.className = "workflow-card-title";
      cardTitle.textContent = decision.title || "제목 없는 결정";
      const cardText = document.createElement("div");
      cardText.className = "workflow-card-text";
      cardText.textContent = decision.content;
      const actions = document.createElement("div");
      actions.className = "workflow-proposal-actions";
      const approve = document.createElement("button");
      approve.type = "button";
      approve.className = "button button-primary button-small";
      approve.textContent = "승인";
      approve.addEventListener("click", async () => {
        const result = await call(window.chatApi.decisionsResolve(project.id, [decision.id], "approve"));
        if (result) { applyFullState(result); refreshWorkflowPopover(anchor); }
      });
      const reject = document.createElement("button");
      reject.type = "button";
      reject.className = "button button-small";
      reject.textContent = "제외";
      reject.addEventListener("click", async () => {
        const result = await call(window.chatApi.decisionsResolve(project.id, [decision.id], "reject"));
        if (result) { applyFullState(result); refreshWorkflowPopover(anchor); }
      });
      actions.append(approve, reject);
      card.append(cardTitle, cardText, actions);
      return card;
    }

    const decisionsSection = document.createElement("section");
    decisionsSection.className = "workflow-section";
    const decisionsTitle = document.createElement("strong");
    decisionsTitle.textContent = "확정된 결정";
    decisionsSection.append(decisionsTitle);
    if (confirmedDecisions.length === 0) {
      const empty = document.createElement("p");
      empty.className = "workflow-empty";
      empty.textContent = "아직 확정된 결정이 없습니다.";
      decisionsSection.append(empty);
    }
    for (const decision of confirmedDecisions) {
      const card = document.createElement("article");
      card.className = "workflow-card";
      const cardTitle = document.createElement("div");
      cardTitle.className = "workflow-card-title";
      cardTitle.textContent = decision.title || "제목 없는 결정";
      const cardText = document.createElement("div");
      cardText.className = "workflow-card-text";
      cardText.textContent = decision.content;
      const meta = document.createElement("div");
      meta.className = "workflow-card-meta";
      const links = [decision.chatId ? "현재 채팅 연결" : "채팅 없음"];
      if (decision.messageIds?.length) links.push(`메시지 ${decision.messageIds.length}개`);
      meta.textContent = `${new Date(decision.updatedAt).toLocaleString()} · ${links.join(" · ")}`;
      const cardActions = document.createElement("div");
      cardActions.className = "workflow-card-actions";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "button button-small";
      edit.textContent = "수정";
      edit.addEventListener("click", () => {
        decisionForm.hidden = false;
        editingDecisionId = decision.id;
        decisionTitle.value = decision.title || "";
        decisionContent.value = decision.content;
        decisionSave.textContent = "결정 수정";
        decisionCancel.hidden = false;
        decisionFormTitle.textContent = "결정 수정";
        decisionContent.focus();
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "button button-danger button-small";
      remove.textContent = "삭제";
      remove.addEventListener("click", async () => {
        if (!(await confirmInApp("이 결정을 삭제할까요?"))) return;
        const result = await call(window.chatApi.decisionsDelete(project.id, decision.id));
        if (!result) return;
        applyFullState(result);
        refreshWorkflowPopover(anchor);
      });
      cardActions.append(edit, remove);
      card.append(cardTitle, cardText, meta, cardActions);
      decisionsSection.append(card);
    }

    const excludedSection = document.createElement("section");
    excludedSection.className = "workflow-section";
    const excludedTitle = document.createElement("strong");
    excludedTitle.textContent = `제외된 결정 (${excludedDecisions.length})`;
    excludedSection.append(excludedTitle);
    if (excludedDecisions.length === 0) {
      const empty = document.createElement("p");
      empty.className = "workflow-empty";
      empty.textContent = "제외된 결정이 없습니다.";
      excludedSection.append(empty);
    }
    for (const decision of excludedDecisions) {
      const card = document.createElement("article");
      card.className = "workflow-card is-excluded";
      const cardTitle = document.createElement("div");
      cardTitle.className = "workflow-card-title";
      cardTitle.textContent = decision.title || "제목 없는 결정";
      const cardText = document.createElement("div");
      cardText.className = "workflow-card-text";
      cardText.textContent = decision.content;
      const meta = document.createElement("div");
      meta.className = "workflow-card-meta";
      meta.textContent = new Date(decision.updatedAt).toLocaleString();
      const cardActions = document.createElement("div");
      cardActions.className = "workflow-card-actions";
      const restore = document.createElement("button");
      restore.type = "button";
      restore.className = "button button-small";
      restore.textContent = "복원";
      restore.addEventListener("click", async () => {
        const result = await call(window.chatApi.decisionsResolve(project.id, [decision.id], "restore"));
        if (!result) return;
        applyFullState(result);
        refreshWorkflowPopover(anchor);
      });
      cardActions.append(restore);
      card.append(cardTitle, cardText, meta, cardActions);
      excludedSection.append(card);
    }

    tabPanels.decisions.append(decisionProposalsSection, decisionFormToggle, decisionForm, decisionsSection, excludedSection);

    // === 작업 탭 ===
    const taskTitle = document.createElement("input");
    taskTitle.type = "text";
    taskTitle.maxLength = 160;
    taskTitle.placeholder = "작업 제목";
    const taskDescription = workflowTextarea("작업 설명 (선택)", 3);
    const taskDecision = document.createElement("select");
    const noDecision = document.createElement("option");
    noDecision.value = "";
    noDecision.textContent = "연결할 결정 없음";
    taskDecision.append(noDecision);
    for (const decision of confirmedDecisions) {
      const option = document.createElement("option");
      option.value = decision.id;
      option.textContent = decision.title || decision.content.slice(0, 35);
      taskDecision.append(option);
    }
    const taskAgent = document.createElement("select");
    const defaultAgentOption = document.createElement("option");
    defaultAgentOption.value = "";
    defaultAgentOption.textContent = "담당자 미지정";
    taskAgent.append(defaultAgentOption);
    for (const agent of agents) {
      const option = document.createElement("option");
      option.value = agent.id;
      option.textContent = `@${agent.id} · ${agent.name}`;
      taskAgent.append(option);
    }
    let editingTaskId = null;
    const taskCreate = document.createElement("button");
    taskCreate.type = "button";
    taskCreate.className = "button button-primary";
    taskCreate.textContent = "작업 만들기";
    const taskCancel = document.createElement("button");
    taskCancel.type = "button";
    taskCancel.className = "button button-small";
    taskCancel.textContent = "취소";
    taskCancel.hidden = true;
    const resetTaskForm = () => {
      editingTaskId = null;
      clearDraft(taskTitle, taskDescription);
      taskDecision.value = "";
      taskAgent.value = "";
      taskCreate.textContent = "작업 만들기";
      taskCancel.hidden = true;
      taskFormTitle.textContent = "새 작업";
    };
    taskCancel.addEventListener("click", resetTaskForm);
    taskCreate.addEventListener("click", async () => {
      if (!taskTitle.value.trim()) {
        flashNotice("작업 제목을 입력해 주세요.");
        taskTitle.focus();
        return;
      }
      const result = editingTaskId
        ? await call(window.chatApi.tasksUpdate(project.id, editingTaskId, {
            title: taskTitle.value,
            description: taskDescription.value,
            agentId: taskAgent.value,
            decisionId: taskDecision.value,
            chatId: activeSessionId,
          }))
        : await call(window.chatApi.tasksCreate({
            projectId: project.id,
            title: taskTitle.value,
            description: taskDescription.value,
            agentId: taskAgent.value,
            decisionId: taskDecision.value,
            chatId: activeSessionId,
          }));
      if (!result) return;
      clearDraft(taskTitle, taskDescription);
      applyFullState(result);
      refreshWorkflowPopover(anchor);
    });
    const taskForm = document.createElement("section");
    taskForm.className = "workflow-section is-collapsed";
    taskForm.hidden = true;
    const taskFormToggle = document.createElement("button");
    taskFormToggle.type = "button";
    taskFormToggle.className = "button button-small";
    taskFormToggle.textContent = "직접 작업 추가";
    taskFormToggle.addEventListener("click", () => {
      taskForm.hidden = !taskForm.hidden;
    });
    const taskFormTitle = document.createElement("strong");
    taskFormTitle.textContent = "새 작업";
    taskForm.append(
      taskFormTitle,
      makeField("제목", taskTitle),
      makeField("설명", taskDescription),
      makeField("연결 결정", taskDecision),
      makeField("담당 에이전트", taskAgent),
      taskCreate,
      taskCancel
    );

    const allTasks = workflow.tasks || [];
    const proposedTasks = allTasks.filter((t) => t.status === "proposed");
    const activeTasks = allTasks.filter((t) => ["todo", "in_progress", "review", "blocked"].includes(t.status));
    const doneTasks = allTasks.filter((t) => ["done", "rejected", "archived"].includes(t.status));

    const taskProposalsSection = document.createElement("section");
    taskProposalsSection.className = "workflow-section";
    if (proposedTasks.length > 0) {
      const proposalsTitle = document.createElement("strong");
      proposalsTitle.textContent = `확인 대기 중인 작업 후보 (${proposedTasks.length})`;
      taskProposalsSection.append(proposalsTitle);
      for (const task of proposedTasks) {
        const card = document.createElement("article");
        card.className = "workflow-card";
        const cardTitle = document.createElement("div");
        cardTitle.className = "workflow-card-title";
        cardTitle.textContent = task.title;
        const cardText = document.createElement("div");
        cardText.className = "workflow-card-text";
        cardText.textContent = task.description || "설명 없음";
        const actions = document.createElement("div");
        actions.className = "workflow-proposal-actions";
        const approve = document.createElement("button");
        approve.type = "button";
        approve.className = "button button-primary button-small";
        approve.textContent = "승인";
        approve.addEventListener("click", async () => {
          const result = await call(window.chatApi.tasksResolve(project.id, [task.id], "approve"));
          if (result) { applyFullState(result); refreshWorkflowPopover(anchor); }
        });
        const reject = document.createElement("button");
        reject.type = "button";
        reject.className = "button button-small";
        reject.textContent = "제외";
        reject.addEventListener("click", async () => {
          const result = await call(window.chatApi.tasksResolve(project.id, [task.id], "reject"));
          if (result) { applyFullState(result); refreshWorkflowPopover(anchor); }
        });
        actions.append(approve, reject);
        card.append(cardTitle, cardText, actions);
        taskProposalsSection.append(card);
      }
    }

    const tasksSection = document.createElement("section");
    tasksSection.className = "workflow-section";
    const tasksTitle = document.createElement("strong");
    tasksTitle.textContent = "작업 목록";
    tasksSection.append(tasksTitle);
    if (activeTasks.length === 0) {
      const empty = document.createElement("p");
      empty.className = "workflow-empty";
      empty.textContent = "아직 진행 중인 작업이 없습니다.";
      tasksSection.append(empty);
    }
    for (const task of activeTasks) {
      tasksSection.append(renderTaskCard(task));
    }

    let showDone = false;
    const doneToggle = document.createElement("button");
    doneToggle.type = "button";
    doneToggle.className = "button button-small";
    doneToggle.textContent = `완료 · 제외된 작업 보기 (${doneTasks.length})`;
    const doneSection = document.createElement("section");
    doneSection.className = "workflow-section";
    doneSection.hidden = true;
    doneToggle.addEventListener("click", () => {
      showDone = !showDone;
      doneSection.hidden = !showDone;
      if (showDone && doneSection.childElementCount === 0) {
        for (const task of doneTasks) doneSection.append(renderTaskCard(task));
      }
    });

    // 파일 기반 작업 카드(contentSource "file")는 본문이 프로젝트 폴더의 TASK 파일에만 있다.
    // 읽기 전용으로 펼쳐 보여 준다(textContent만 사용).
    function taskFileView(task) {
      if (task.contentSource !== "file" || !task.taskPath) return null;
      const box = document.createElement("div");
      box.className = "workflow-card-file";
      const label = document.createElement("span");
      label.className = "workflow-card-meta";
      label.textContent = `TASK 파일: ${String(task.taskPath).split(/[\\/]/).pop()} (프로젝트 폴더)`;
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "button button-small";
      toggle.textContent = "내용 보기";
      const body = document.createElement("pre");
      body.className = "workflow-card-file-body";
      body.hidden = true;
      let loaded = false;
      toggle.addEventListener("click", async () => {
        if (!body.hidden) {
          body.hidden = true;
          toggle.textContent = "내용 보기";
          return;
        }
        if (!loaded) {
          const result = await call(window.chatApi.tasksReadFile(project.id, task.taskPath));
          if (!result) return;
          body.textContent = result.content;
          loaded = true;
        }
        body.hidden = false;
        toggle.textContent = "내용 닫기";
      });
      box.append(label, toggle, body);
      return box;
    }

    function renderTaskCard(task) {
      const card = document.createElement("article");
      card.className = "workflow-card";
      const cardTitle = document.createElement("div");
      cardTitle.className = "workflow-card-title";
      cardTitle.textContent = task.title;
      const cardText = document.createElement("div");
      cardText.className = "workflow-card-text";
      cardText.textContent = task.description || (task.contentSource === "file" ? "본문은 TASK 파일에 있습니다." : "설명 없음");
      const meta = document.createElement("div");
      meta.className = "workflow-card-meta";
      const decisionLabel = task.decisionId
        ? workflow.decisions?.find((decision) => decision.id === task.decisionId)?.title || "연결 결정"
        : "결정 미연결";
      meta.textContent = `${workflowAgentLabel(task.agentId)} · ${decisionLabel}`;
      const controls = document.createElement("div");
      controls.className = "workflow-card-actions";
      const status = document.createElement("select");
      for (const value of workflow.statuses || Object.keys(WORKFLOW_STATUS_LABELS)) {
        const option = document.createElement("option");
        option.value = value;
        option.textContent = WORKFLOW_STATUS_LABELS[value] || value;
        status.append(option);
      }
      status.value = task.status;
      const owner = document.createElement("select");
      const projectDefault = document.createElement("option");
      projectDefault.value = "";
      projectDefault.textContent = "담당자 미지정";
      owner.append(projectDefault);
      for (const agent of agents) {
        const option = document.createElement("option");
        option.value = agent.id;
        option.textContent = `@${agent.id}`;
        owner.append(option);
      }
      owner.value = task.agentId || "";
      const edit = document.createElement("button");
      edit.type = "button";
      edit.className = "button button-small";
      edit.textContent = "수정";
      edit.addEventListener("click", () => {
        taskForm.hidden = false;
        editingTaskId = task.id;
        taskTitle.value = task.title;
        taskDescription.value = task.description || "";
        taskDecision.value = task.decisionId || "";
        taskAgent.value = task.agentId || "";
        taskCreate.textContent = "작업 수정";
        taskCancel.hidden = false;
        taskFormTitle.textContent = "작업 수정";
        taskTitle.focus();
      });
      const save = document.createElement("button");
      save.type = "button";
      save.className = "button button-small";
      save.textContent = "저장";
      save.addEventListener("click", async () => {
        const result = await call(window.chatApi.tasksUpdate(project.id, task.id, {
          status: status.value,
          agentId: owner.value,
        }));
        if (!result) return;
        applyFullState(result);
        refreshWorkflowPopover(anchor);
      });
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "button button-danger button-small";
      remove.textContent = "삭제";
      remove.addEventListener("click", async () => {
        if (!(await confirmInApp("이 작업을 삭제할까요?"))) return;
        const result = await call(window.chatApi.tasksDelete(project.id, task.id));
        if (!result) return;
        applyFullState(result);
        refreshWorkflowPopover(anchor);
      });
      controls.append(status, owner, edit, save, remove);
      const fileView = taskFileView(task);
      card.append(cardTitle, cardText, ...(fileView ? [fileView] : []), meta, controls);
      return card;
    }

    tabPanels.tasks.append(taskProposalsSection, taskFormToggle, taskForm, tasksSection, doneToggle, doneSection);

    // 저장하지 않은 입력을 기억해 두었다가 다시 만들 때 되돌린다. 저장·취소·초기화로 폼을 비울 때는 반드시 clearDraft로
    // 비운다. 값만 비우고 표시(dirty)를 남기면 빈 글이 초안으로 잡혀, 빈 '새 결정·새 작업' 폼이 다시 열린다.
    const draftFields = { rules: rulesInput, memory: memoryInput, decisionTitle, decisionContent, taskTitle, taskDescription };
    const clearDraft = (...fields) => {
      for (const field of fields) {
        field.value = "";
        delete field.dataset.dirty;
      }
    };
    for (const field of Object.values(draftFields)) {
      field.addEventListener("input", () => { field.dataset.dirty = "1"; });
    }
    for (const [key, value] of Object.entries(resume?.drafts || {})) {
      draftFields[key].value = value;
      draftFields[key].dataset.dirty = "1";
    }
    updateRulesCount();
    if (resume?.drafts.decisionTitle !== undefined || resume?.drafts.decisionContent !== undefined) decisionForm.hidden = false;
    if (resume?.drafts.taskTitle !== undefined || resume?.drafts.taskDescription !== undefined) taskForm.hidden = false;
    workflowView = {
      capture: () => ({
        tab: currentTab,
        drafts: Object.fromEntries(
          Object.entries(draftFields)
            // 기존 항목을 고치는 중이면 그 내용은 저장된 값에서 다시 불러오므로 새 입력 초안으로 옮기지 않는다.
            .filter(([key, field]) => field.dataset.dirty
              && !(editingDecisionId && key.startsWith("decision"))
              && !(editingTaskId && key.startsWith("task")))
            .map(([key, field]) => [key, field.value])
        ),
      }),
    };
    selectTab(tabPanels[resume?.tab] ? resume.tab : "memory");
  });
}
