// 프로젝트 설정과 새 프로젝트 팝오버, 작업 폴더 변경을 화면에 반영하기.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function openProjectSettings(anchor, project) {
  openPopover(anchor, (target) => {
    target.classList.add("is-project-settings");
    const title = document.createElement("strong");
    title.className = "project-popover-title";
    title.textContent = "프로젝트 설정";

    const name = document.createElement("input");
    name.type = "text";
    name.maxLength = 80;
    name.value = project.name || "";

    const context = document.createElement("textarea");
    context.className = "project-context-input";
    context.rows = 5;
    context.maxLength = 12000;
    context.placeholder = "이 프로젝트의 목적, 규칙, 배경을 적어 두세요.";
    context.value = project.context || "";

    const permission = document.createElement("select");
    for (const [value, label] of [
      ["chat", "대화만"],
      ["workspace-read", "워크스페이스 읽기"],
      ["workspace-write", "워크스페이스 쓰기"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      option.disabled = value !== "chat" && !project.workspace;
      permission.append(option);
    }
    permission.value = project.defaultPermissionMode || "chat";

    const workspaceField = document.createElement("div");
    workspaceField.className = "project-workspace-field";
    const workspace = document.createElement("span");
    workspace.className = "project-workspace-value";
    workspace.textContent = project.workspace ? baseName(project.workspace) : "연결된 폴더 없음";
    workspace.title = project.workspace || "";
    const choose = document.createElement("button");
    choose.type = "button";
    choose.className = "button button-small";
    choose.textContent = "폴더 선택";
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "text-button";
    clear.textContent = "해제";
    clear.hidden = !project.workspace;
    const syncWorkspaceField = (next) => {
      const hasWorkspace = Boolean(next?.workspace);
      workspace.textContent = hasWorkspace ? baseName(next.workspace) : "폴더 없음";
      workspace.title = next?.workspace || "";
      clear.hidden = !hasWorkspace;
      for (const option of permission.options) {
        option.disabled = option.value !== "chat" && !hasWorkspace;
      }
      if (!hasWorkspace && permission.value !== "chat") permission.value = "chat";
    };
    choose.addEventListener("click", async () => {
      const result = await call(window.chatApi.projectsWorkspaceChoose(project.id));
      if (result && !result.canceled) {
        syncWorkspaceField(result.project);
        applyWorkspaceChange(result);
      }
    });
    clear.addEventListener("click", async () => {
      const result = await call(window.chatApi.projectsWorkspaceClear(project.id));
      if (result) {
        syncWorkspaceField(result.project);
        applyWorkspaceChange(result);
      }
    });
    workspaceField.append(workspace, choose, clear);

    const defaultAgentControls = new Map();
    const defaultAgentSection = document.createElement("section");
    defaultAgentSection.className = "project-default-section";
    const defaultAgentTitle = document.createElement("strong");
    defaultAgentTitle.textContent = "새 채팅 기본 에이전트";
    const defaultAgentHint = document.createElement("p");
    defaultAgentHint.className = "popover-hint";
    defaultAgentHint.textContent = "기존 채팅에는 영향을 주지 않습니다.";
    defaultAgentSection.append(defaultAgentTitle, defaultAgentHint);
    for (const agent of agents) {
      const provider = providerById(agent.id);
      if (!provider) continue;
      const saved = project.defaultAgents?.[agent.id] || {};
      const row = document.createElement("div");
      row.className = "project-agent-default";
      const head = document.createElement("div");
      head.className = "project-agent-default-head";
      const label = document.createElement("strong");
      label.textContent = `@${agent.id}`;
      const enabled = document.createElement("input");
      enabled.type = "checkbox";
      enabled.checked = typeof saved.enabled === "boolean" ? saved.enabled : agent.enabled;
      head.append(label, enabled);

      const model = document.createElement("select");
      const modelOptions = modelOptionsForProvider(provider, true);
      const savedFold = foldSavedModel(modelOptions, saved.model || agent.model || "default", saved.effort || agent.effort || "default");
      const currentModel = savedFold.model;
      if (!modelOptions.some((option) => option.id === currentModel)) {
        modelOptions.push({ id: currentModel, label: strayModelLabel(currentModel), efforts: [] });
      }
      for (const option of modelOptions) {
        const item = document.createElement("option");
        item.value = option.id;
        item.textContent = option.label || option.id;
        model.append(item);
      }
      model.value = currentModel;
      model.disabled = !agent.available;

      const effort = document.createElement("select");
      const populateDefaultEfforts = (selected) => {
        effort.textContent = "";
        const options = effortOptionsForModel(provider, model.value);
        if (options.length === 0) {
          const item = document.createElement("option");
          item.value = "default";
          item.textContent = "모델 고정";
          effort.append(item);
          effort.disabled = true;
          return;
        }
        for (const value of options) {
          const item = document.createElement("option");
          item.value = value;
          item.textContent = effortLabel(value);
          effort.append(item);
        }
        effort.value = options.includes(selected) ? selected : options[0];
        effort.disabled = !agent.available || options.length <= 1;
      };
      populateDefaultEfforts(savedFold.effort || "default");
      model.addEventListener("change", () => populateDefaultEfforts("default"));
      row.append(head, makeField("모델", model), makeField("추론", effort));
      defaultAgentSection.append(row);
      defaultAgentControls.set(agent.id, { enabled, model, effort });
    }

    // 토론 자동 기록: 실제 적용값(저장한 recordAgent, 없으면 옛 recorder→review 역할)을 보여 준다.
    const record = document.createElement("select");
    const recordOff = document.createElement("option");
    recordOff.value = "";
    recordOff.textContent = "기록 안 함";
    record.append(recordOff);
    for (const agent of agents) {
      if (!agent.available || chatOnlyBlock(agent.id) || (project.defaultAgents?.[agent.id]?.enabled ?? agent.enabled) === false) continue;
      const option = document.createElement("option");
      option.value = agent.id;
      option.textContent = `${agent.name} (@${agent.id})`;
      record.append(option);
    }
    const recordCurrent = typeof project.recordAgent === "string" ? project.recordAgent : project.legacyRecorder?.agentId || "";
    // 저장된 담당이 목록에 없어도(꺼짐·설치 안 됨·옛 역할) 숨기지 않는다. 숨기면 "기록 안 함"으로
    // 보이는데 실제로는 계속 기록하고, 저장해도 바뀌지 않는다.
    if (recordCurrent && ![...record.children].some((option) => option.value === recordCurrent)) {
      const stale = document.createElement("option");
      stale.value = recordCurrent;
      stale.textContent = `(지금 사용할 수 없음) ${agentById(recordCurrent)?.name || recordCurrent}`;
      record.append(stale);
    }
    record.value = recordCurrent;
    const recordInitial = record.value;

    // 기억 방식: 내장 / AnchorMind / 끔(설계 11.4). AnchorMind는 앱 전체 스위치를 켰거나 이 프로젝트가 이미 쓰고 있을 때만 두고,
    // 미분류에는 두지 않는다(서로 관계없는 대화가 섞인다. main도 막는다). 내장을 골라 두었는데 실효 방식이 끔이면 설정 창의 내장 기억이 꺼진 것이다.
    const memoryInitial = project.memoryOff === true ? "off" : project.anchorMindEnabled === true ? "anchormind" : "builtin";
    const anchorMindOn = anchorMindStatus?.enabled === true;
    const memoryMode = document.createElement("select");
    for (const [value, label] of [
      ["builtin", memoryInitial === "builtin" && project.memoryMode === "off" ? "내장(설정에서 꺼짐)" : "내장"],
      ...(project.id !== "uncategorized" && (anchorMindOn || memoryInitial === "anchormind") ? [["anchormind", anchorMindOn ? "AnchorMind" : "AnchorMind(애드온 꺼짐)"]] : []),
      ["off", "끔"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      memoryMode.append(option);
    }
    memoryMode.value = memoryInitial;

    const actions = document.createElement("div");
    actions.className = "project-popover-actions";
    const save = document.createElement("button");
    save.type = "button";
    save.className = "button button-primary";
    save.textContent = "저장";
    save.addEventListener("click", async () => {
      const defaultAgents = {};
      for (const [agentId, controls] of defaultAgentControls) {
        defaultAgents[agentId] = {
          enabled: controls.enabled.checked,
          model: controls.model.value,
          effort: controls.effort.value,
        };
      }
      const result = await call(window.chatApi.projectsUpdate(project.id, {
        name: name.value,
        context: context.value,
        defaultPermissionMode: permission.value,
        defaultAgents,
        // 건드리지 않았으면 보내지 않아 옛 역할 폴백을 그대로 둔다.
        ...(record.value !== recordInitial ? { recordAgent: record.value } : {}),
        // 기억 방식은 바꿨을 때, 달라진 칸만 보낸다(끔과 AnchorMind를 함께 켜지 않는 것은 main이 맞춘다).
        ...(memoryMode.value === memoryInitial ? {} : Object.fromEntries([["memoryOff", memoryMode.value === "off"], ["anchorMindEnabled", memoryMode.value === "anchormind"]]
          .filter(([key, on]) => on !== (project[key] === true)))),
      }));
      if (result) {
        closePopover();
        applyFullState(result);
      }
    });
    actions.append(save);
    if (project.id !== "uncategorized") {
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "button button-danger";
      remove.textContent = "프로젝트 삭제";
      remove.addEventListener("click", async () => {
        const yes = await confirmInApp(
          `"${project.name}" 프로젝트를 삭제할까요?\n포함된 대화는 분류되지 않음으로 이동합니다. 이 프로젝트의 내장 기억도 함께 지워집니다.`
        );
        if (!yes) return;
        const result = await call(window.chatApi.projectsDelete(project.id));
        if (result) {
          closePopover();
          applyFullState(result);
        }
      });
      actions.append(remove);
    }

    target.append(
      title,
      makeField("프로젝트 이름", name),
      makeField("공통 맥락", context),
      makeField("새 대화 기본 권한", permission),
      makeField("프로젝트 폴더", workspaceField),
      defaultAgentSection,
      makeField("토론 자동 기록", record),
      makeField("기억 방식", memoryMode),
      actions
    );
  });
}

function openNewProjectPopover(anchor) {
  openPopover(anchor, (target) => {
    target.classList.add("is-new-project");
    const title = document.createElement("strong");
    title.className = "project-popover-title";
    title.textContent = "새 프로젝트";

    const name = document.createElement("input");
    name.type = "text";
    name.maxLength = 80;
    name.placeholder = "프로젝트 이름";

    // 폴더 선택 영역
    let selectedWorkspace = null;
    const workspaceField = document.createElement("div");
    workspaceField.className = "project-workspace-field";
    const workspaceLabel = document.createElement("span");
    workspaceLabel.className = "project-workspace-label";
    workspaceLabel.textContent = "폴더 없음";
    const chooseBtn = document.createElement("button");
    chooseBtn.type = "button";
    chooseBtn.className = "button button-small";
    chooseBtn.textContent = "폴더 선택";
    chooseBtn.addEventListener("click", async () => {
      const result = await call(window.chatApi.workspacePick());
      if (result?.workspace) {
        selectedWorkspace = result.workspace;
        workspaceLabel.textContent = baseName(selectedWorkspace);
        workspaceLabel.title = selectedWorkspace;
        clearBtn.hidden = false;
      }
    });
    const clearBtn = document.createElement("button");
    clearBtn.type = "button";
    clearBtn.className = "button button-small";
    clearBtn.textContent = "제거";
    clearBtn.hidden = true;
    clearBtn.addEventListener("click", () => {
      selectedWorkspace = null;
      workspaceLabel.textContent = "폴더 없음";
      workspaceLabel.title = "";
      clearBtn.hidden = true;
    });
    workspaceField.append(workspaceLabel, chooseBtn, clearBtn);

    const actions = document.createElement("div");
    actions.className = "project-popover-actions";
    const create = document.createElement("button");
    create.type = "button";
    create.className = "button button-primary";
    create.textContent = "만들기";
    create.addEventListener("click", async () => {
      if (!name.value.trim()) {
        name.focus();
        return;
      }
      const result = await call(window.chatApi.projectsCreate(name.value, selectedWorkspace));
      if (result) {
        closePopover();
        applyFullState(result);
      }
    });
    actions.append(create);
    target.append(title, makeField("이름", name), makeField("프로젝트 폴더", workspaceField), actions);
    name.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) create.click();
    });
    requestAnimationFrame(() => name.focus());
  });
}

// 폴더를 고르거나 해제하면 백엔드가 이 프로젝트 대화의 권한도 함께 바꾼다(해제하면 chat으로 내린다).
// 사이드바뿐 아니라 헤더와 보고 있는 대화의 meta도 같이 맞춰야 워크스페이스·권한 표시가 실제와 같다.
function applyWorkspaceChange(result) {
  if (result.projects) projects = result.projects;
  if (result.activeMeta && result.activeMeta.id === activeSessionId) sessionMeta = result.activeMeta;
  renderProjects();
  renderHeader();
}
