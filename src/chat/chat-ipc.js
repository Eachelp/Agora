const fs = require("node:fs");
const { ChatStore } = require("./chat-store");
const {
  ProjectStore,
  UNCATEGORIZED_PROJECT_ID,
  sessionDefaultsFromProject,
  migrateSessionsToProjects,
} = require("../agora/project-store");
const {
  WorkflowStore,
  TASK_STATUSES,
  ROLE_DEFS,
} = require("../agora/workflow-store");
const { MemoryStore } = require("../agora/memory-store");
const {
  createCapabilityService,
  toPublicProviders,
} = require("../providers/provider-capabilities");
const { toDiagnostics } = require("../providers/provider-diagnostics");
const { concreteModelOptions } = require("./chat-agents");
const {
  DEFAULT_DISCUSSION_RUN_BUDGET,
} = require("./chat-room");
const { DISCUSSION_PRESETS, maxCycleBudget } = require("../agora/discussion-protocol");
const {
  PERMISSION_MODES,
} = require("./chat-argv");
const { useSynchronousTreeKill } = require("./chat-agent-runner");
const { ProcessHarnessAdapter } = require("../harness/process-harness-adapter");
const { createChatWindow } = require("./chat-window");
const { createUserQuestionBroker } = require("./user-question-broker");
const { questionBrokerHooks } = require("./user-question-run");
const { createClaudeModelRecords, hydrateClaudeResolvedModels } = require("./ipc/claude-models");
const {
  createAttachmentHelpers,
  publicAttachment,
  attachmentContextLines,
} = require("./ipc/attachments");
const { createWorkflowContext } = require("./ipc/workflow-context");
const {
  MAX_RUN_LOG_FILES,
  createRunLogWriter,
  persistInvocationMetrics,
} = require("./ipc/run-logs");
const { createRunAgent } = require("./ipc/run-agent");
const { createProjectMemory } = require("./ipc/project-memory");
const { createRooms, publicMeta } = require("./ipc/rooms");
const { registerAppChannels } = require("./ipc/channels-app");
const { registerProjectChannels } = require("./ipc/channels-projects");
const { registerWorkflowChannels } = require("./ipc/channels-workflow");
const { registerAnchorMindChannels } = require("./ipc/channels-anchormind");
const { registerAttachmentChannels } = require("./ipc/channels-attachments");
const { registerConversationChannels } = require("./ipc/channels-conversation");
const { registerRoomSettingsChannels } = require("./ipc/channels-room-settings");

// 채팅 기능 전체(저장소·세션·프로바이더 실행·IPC·창)를 묶는 조립 모듈.
// main.js는 createChatFeature() 한 번과 openWindow()/shutdown()만 호출합니다.

// 앱을 켜 둔 동안 CLI 버전·로그인·모델 목록을 다시 확인하는 간격입니다.
// (버전 확인은 가볍고, 모델 카탈로그는 캐시 TTL이 지났을 때만 다시 조회합니다.)
const PROVIDER_RECHECK_INTERVAL_MS = 60 * 60 * 1000;

function createChatFeature(options) {
  const { electron, onWindowReady } = options;
  const { ipcMain, dialog, BrowserWindow, shell } = electron;
  // AnchorMind 기억 애드온의 입구(main.js의 createAnchorMind). 없으면(기존 시험 전부) 기능이 통째로 꺼진다.
  const anchorMind = options.anchorMind;

  // 출력 hard limit은 사용자 설정입니다. 설정이 없거나 0 이하이면 상한 없이 실행합니다.
  // getHardOutputLimitBytes를 주입하지 않으면 상한은 항상 비활성입니다.
  function resolveHardOutputLimit() {
    if (typeof options.getHardOutputLimitBytes !== "function") return null;
    try {
      const value = Number(options.getHardOutputLimitBytes());
      return Number.isFinite(value) && value > 0 ? value : null;
    } catch {
      return null;
    }
  }

  let store = null;
  let storeError = null;
  let projectStore = null;
  let projectStoreError = null;
  let workflowStore = null;
  let workflowStoreError = null;
  let memoryStore = null;
  let memoryStoreError = null;
  let capabilityService = null;
  let providerRecheckTimer = null;
  let chatWindow = null;
  let shuttingDown = false;
  const rooms = new Map();
  // 실행 중 질문 중계소: 앱 전체에서 하나, 처음 질문 도구를 붙일 때 시작하고 종료 때 멈춘다.
  // 콜백은 질문이 속한 방(sessionId)으로 전달된다.
  let questionBroker = null;
  function ensureQuestionBroker() {
    if (!questionBroker) {
      questionBroker = createUserQuestionBroker({
        ...(options.questionBrokerOptions || {}),
        ...questionBrokerHooks((sessionId) => rooms.get(sessionId) || null),
        onCallbackError: (error, name) => console.warn(`[agora] 질문 중계소 콜백(${name}) 오류:`, error?.message || error),
      });
    }
    return questionBroker;
  }
  // 세션별 "아직 전송 전" 첨부: id → 내부 레코드(fileName 포함)
  const pendingAttachments = new Map();
  // 프로바이더 실행은 HarnessAdapter 경계 뒤에 둔다. ProcessHarnessAdapter는 턴마다 CLI
  // 프로세스를 새로 띄우는 runAgentProcess에 그대로 위임한다. 권한·작업 폴더·argv 계산은
  // makeRunAgent에 남는다. 테스트는 options로 주입한다.
  const harnessAdapter = options.harnessAdapter || new ProcessHarnessAdapter();
  // 계정 전환 트랜잭션이 열린 provider → token. 같은 provider에서 전환·로그아웃·로그인 준비·
  // 초기화가 겹치지 않게 막는다(마지막 writer가 이기는 상황 방지).
  const accountTransitions = new Map();
  let accountTransitionSeq = 0;

  function ensureStore() {
    if (store || storeError) return store;
    try {
      store = new ChatStore({ root: options.storeRoot }).init();
      hydrateClaudeResolvedModels(store);
    } catch (error) {
      storeError = error?.message || String(error);
      console.warn("[agora] 채팅 저장소 초기화 실패:", storeError);
    }
    return store;
  }

  function ensureProjectStore() {
    if (projectStore || projectStoreError) return projectStore;
    const chatStore = ensureStore();
    if (!chatStore) return null;
    try {
      projectStore = new ProjectStore({ root: chatStore.root }).init();
      migrateSessionsToProjects(chatStore, projectStore);
    } catch (error) {
      projectStoreError = error?.message || String(error);
      console.warn("[agora] 프로젝트 저장소 초기화 실패:", projectStoreError);
    }
    return projectStore;
  }

  function ensureWorkflowStore() {
    if (workflowStore || workflowStoreError) return workflowStore;
    const chatStore = ensureStore();
    if (!chatStore) return null;
    try {
      workflowStore = new WorkflowStore({ root: chatStore.root }).init();
    } catch (error) {
      workflowStoreError = error?.message || String(error);
      console.warn("[agora] 작업 기록 저장소 초기화 실패:", workflowStoreError);
    }
    return workflowStore;
  }

  function ensureMemoryStore() {
    if (memoryStore || memoryStoreError) return memoryStore;
    const chatStore = ensureStore();
    if (!chatStore) return null;
    try {
      memoryStore = new MemoryStore({ root: chatStore.root }).init();
    } catch (error) {
      memoryStoreError = error?.message || String(error);
      console.warn("[agora] Memory Bank 초기화 실패:", memoryStoreError);
    }
    return memoryStore;
  }

  function ensureCapabilityService() {
    if (capabilityService) return capabilityService;
    capabilityService = options.capabilities || createCapabilityService({
      cache: {
        get: () => ensureStore()?.getConfig()?.capabilityCache || null,
        set: (value) => ensureStore()?.patchConfig({ capabilityCache: value }),
      },
    });
    return capabilityService;
  }

  // 오케스트레이터의 지휘 모델·노력·읽기 전용을 검증하고 저장할 값으로 정리한다. 모델은 지휘 AI 공급자의 모델 목록 안에서,
  // 노력은 그 모델(없으면 참가자의 현재 모델)이 지원하는 목록 안에서만 받는다. 빈 문자열·"default"·null은 "참가자 설정 그대로"다.
  function resolveLeadSettings({ current, nextLeadId, leadModel, leadEffort, leadReadOnly, room }) {
    const clean = (value) => {
      const text = typeof value === "string" ? value.trim().slice(0, 64) : "";
      return text && text !== "default" ? text : null;
    };
    const sameLead = Boolean(current.enabled) && current.leadId === nextLeadId;
    let model = sameLead ? clean(current.leadModel) : null;
    let effort = sameLead ? clean(current.leadEffort) : null;
    const readOnly = leadReadOnly === undefined ? Boolean(current.leadReadOnly) : Boolean(leadReadOnly);
    if (leadModel !== undefined) model = clean(leadModel);
    if (leadEffort !== undefined) effort = clean(leadEffort);
    const record = ensureCapabilityService().getRecord(nextLeadId);
    const modelOptions = record ? concreteModelOptions(record) : [];
    if (model && !modelOptions.some((option) => option.id === model)) {
      throw new Error("지휘 모델로 쓸 수 없는 모델입니다.");
    }
    if (effort) {
      const effectiveModel = model || room?.findAgent(nextLeadId)?.model;
      const option = modelOptions.find((entry) => entry.id === effectiveModel);
      const efforts = (Array.isArray(option?.efforts) ? option.efforts : record?.efforts || []).filter((value) => value !== "default");
      if (!efforts.includes(effort)) throw new Error("이 모델에서 쓸 수 없는 지휘 노력 수준입니다.");
    }
    return { model, effort, readOnly };
  }

  // renderer로 가는 공급자 목록은 전부 여기서 만든다(첫 화면 상태·broadcast·재탐지).
  function providersPayload(records) {
    return {
      providers: toPublicProviders(records, { claudeObservations: claudeObservations() }),
      diagnostics: toDiagnostics(records),
    };
  }

  // 모델 목록이 바뀌면 방 참가자의 모델 해석(fable → 실제 옵션 등)도 다시 계산하고
  // 화면에 새 목록을 밀어 넣습니다. 열려 있는 모델 선택은 다시 열어야 반영됩니다.
  function publishProviders(records, { modelsChanged = false } = {}) {
    for (const sessionId of rooms.keys()) refreshRoomAgents(sessionId);
    broadcast("chat:providers", { ...providersPayload(records), modelsChanged });
  }

  // discover()가 캐시로 응답해 둔 오래된 모델 카탈로그를 뒤에서 다시 조회합니다.
  // 시작(chat:state)을 막지 않으려고 기다리지 않고, 실제로 바뀌었을 때만 알립니다.
  async function refreshStaleModelCatalogs(service) {
    if (typeof service?.refreshStaleCatalogs !== "function") return;
    if (typeof service.hasStaleCatalogs === "function" && !service.hasStaleCatalogs()) return;
    try {
      const result = await service.refreshStaleCatalogs();
      if (result?.changed && !shuttingDown) publishProviders(result.records, { modelsChanged: true });
    } catch (error) {
      console.warn("[agora] 모델 목록 갱신 실패:", error?.message || error);
    }
  }

  // 앱을 켜 둔 채 CLI를 업데이트하거나 로그인이 바뀐 경우를 잡기 위해 주기적으로
  // 버전·로그인을 다시 확인합니다. 캐시가 유효하면 카탈로그 조회는 생기지 않습니다.
  async function recheckProviders() {
    if (shuttingDown) return;
    const service = ensureCapabilityService();
    if (typeof service?.discover !== "function") return;
    try {
      const before = JSON.stringify(providersPayload(await service.discover()));
      const records = await service.discover({ recheck: true });
      if (shuttingDown) return;
      if (JSON.stringify(providersPayload(records)) !== before) publishProviders(records);
      await refreshStaleModelCatalogs(service);
    } catch (error) {
      console.warn("[agora] CLI 재확인 실패:", error?.message || error);
    }
  }

  function startProviderRecheck() {
    // 종료 뒤에 들어온 요청이 타이머를 되살리면, shutdown()은 이미 한 번
    // 지웠으므로 아무도 걷어 가지 않는 interval이 남는다.
    if (shuttingDown) return;
    if (providerRecheckTimer || !Number.isFinite(PROVIDER_RECHECK_INTERVAL_MS)) return;
    providerRecheckTimer = setInterval(() => {
      recheckProviders();
    }, PROVIDER_RECHECK_INTERVAL_MS);
    if (typeof providerRecheckTimer.unref === "function") providerRecheckTimer.unref();
  }

  // 창이 있어 실제로 보냈으면 true. 안내처럼 "받았는지"가 중요한 쪽이 이 값을 본다.
  function broadcast(channel, payload) {
    if (chatWindow && !chatWindow.isDestroyed()) {
      chatWindow.webContents.send(channel, payload);
      return true;
    }
    return false;
  }

  // Show account/proxy errors in the chat window when the pet is off.
  // sessionId가 있으면 그 방에서만 보인다(없으면 지금 열린 방).
  function showSystemNotice(text, sessionId) {
    return broadcast("chat:system-notice", sessionId ? { text, sessionId } : { text });
  }

  // 저장 실패 안내는 방마다 한 번만 낸다. 다시 저장에 성공하면 다음 실패 때 또 알린다.
  const saveFailureNoticed = new Set();

  function projectIdForMeta(meta) {
    const projects = ensureProjectStore();
    if (meta?.projectId && projects?.hasProject(meta.projectId)) return meta.projectId;
    return UNCATEGORIZED_PROJECT_ID;
  }

  // 읽기 전용 저장소는 설정 파일을 못 쓰므로, 둘러보는 중인 대화는 메모리에만 둔다.
  // (그러지 않으면 화면은 고른 대화를 그리는데 활성 대화는 옛것으로 남아 전송·이벤트가 엉뚱한 방으로 간다)
  let browsingReadOnly = null;

  function getActiveProjectId() {
    const projects = ensureProjectStore();
    if (!ensureStore() || !projects) return null;
    if (store.readOnly && browsingReadOnly && projects.hasProject(browsingReadOnly.projectId)) {
      return browsingReadOnly.projectId;
    }
    const configured = store.getConfig().activeProjectId;
    if (configured && projects.hasProject(configured)) return configured;
    const activeSessionId = store.getConfig().activeSessionId;
    const activeMeta = activeSessionId && store.hasSession(activeSessionId)
      ? store.readMeta(activeSessionId)
      : null;
    if (activeMeta) return projectIdForMeta(activeMeta);
    return projects.getProject(UNCATEGORIZED_PROJECT_ID)?.id || projects.listProjects()[0]?.id || null;
  }

  function setActiveProjectId(projectId) {
    if (!ensureStore() || store.readOnly || !projectId) return;
    store.patchConfig({ activeProjectId: projectId });
  }

  function listSessionsForProject(projectId) {
    if (!ensureStore() || !projectId) return [];
    return store.listSessions().filter((entry) => projectIdForMeta(entry) === projectId);
  }

  // 프로젝트 workspace 변경을 프로젝트에 속한 모든 세션 meta에 일괄 반영합니다.
  // 워크스페이스의 유일한 출처는 프로젝트이며 세션 개별 폴더 설계는 없습니다.
  // workspace를 설정할 때는 세션의 기존 권한을 유지하고, 해제할 때만 chat으로
  // 되돌립니다(해제 전에 workspace 권한으로 실행 중이던 세션 보호).
  function syncProjectWorkspaceToSessions(projectId, workspace) {
    if (!ensureStore() || !projectId) return;
    for (const entry of listSessionsForProject(projectId)) {
      const patch = { workspace };
      if (workspace == null) {
        patch.permissionMode = "chat";
      }
      store.updateMeta(entry.id, patch);
      refreshRoomAgents(entry.id);
    }
  }

  function workflowForProject(projectId = getActiveProjectId()) {
    const workflow = ensureWorkflowStore();
    if (!workflow || !projectId) {
      return {
        decisions: [],
        tasks: [],
        roles: ROLE_DEFS,
        statuses: TASK_STATUSES,
        readOnly: Boolean(workflowStoreError),
      };
    }
    return workflow.forProject(projectId);
  }

  function getActiveSessionId(projectId = getActiveProjectId()) {
    if (!ensureStore() || !projectId) return null;
    if (store.readOnly && browsingReadOnly?.projectId === projectId && store.hasSession(browsingReadOnly.sessionId)) {
      return browsingReadOnly.sessionId;
    }
    const config = store.getConfig();
    const configured = config.activeSessionIdsByProject?.[projectId];
    if (configured && store.hasSession(configured) && projectIdForMeta(store.readMeta(configured)) === projectId) {
      return configured;
    }
    if (config.activeSessionId && store.hasSession(config.activeSessionId)) {
      const meta = store.readMeta(config.activeSessionId);
      if (projectIdForMeta(meta) === projectId) return config.activeSessionId;
    }
    const first = listSessionsForProject(projectId)[0];
    return first ? first.id : null;
  }

  function setActiveSessionId(sessionId) {
    if (!ensureStore() || !sessionId) return;
    const meta = store.readMeta(sessionId);
    if (!meta) return;
    const projectId = projectIdForMeta(meta);
    if (store.readOnly) {
      browsingReadOnly = { projectId, sessionId };
      return;
    }
    const activeSessionIdsByProject = {
      ...(store.getConfig().activeSessionIdsByProject || {}),
      [projectId]: sessionId,
    };
    store.patchConfig({ activeProjectId: projectId, activeSessionId: sessionId, activeSessionIdsByProject });
  }

  function createSessionForProject(projectId = getActiveProjectId()) {
    const projects = ensureProjectStore();
    const project = projects?.getProject(projectId) || projects?.getProject(UNCATEGORIZED_PROJECT_ID);
    return store.createSession(sessionDefaultsFromProject(project));
  }

  async function chooseWorkspace(title, parent = chatWindow) {
    const result = await dialog.showOpenDialog(parent || undefined, {
      properties: ["openDirectory"],
      title,
    });
    if (result.canceled || !result.filePaths?.[0]) return null;
    try {
      const workspace = fs.realpathSync(result.filePaths[0]);
      if (!fs.statSync(workspace).isDirectory()) throw new Error("not a directory");
      return workspace;
    } catch {
      throw new Error("선택한 폴더를 확인할 수 없습니다.");
    }
  }

  // 프로젝트 트리 사이드바용: 모든 세션을 프로젝트별로 묶어 내려줍니다.
  // 사용자의 답을 기다리는 질문 카드가 있는 방에는 표시를 단다(다른 방을 보고 있어도 사이드바에서 알 수 있게).
  // 이미 방이 들고 있는 상태에서 계산하므로 따로 조회하거나 주기적으로 확인하지 않는다.
  function withQuestionWaiting(entry) {
    return rooms.get(entry.id)?.hasPendingQuestion() ? { ...entry, waitingQuestion: true } : entry;
  }

  function sessionsByProjectPayload() {
    if (!ensureStore()) return {};
    const grouped = {};
    for (const entry of store.listSessions()) {
      const projectId = projectIdForMeta(entry);
      if (!grouped[projectId]) grouped[projectId] = [];
      grouped[projectId].push(withQuestionWaiting(entry));
    }
    return grouped;
  }

  function sessionsPayload() {
    const activeProjectId = getActiveProjectId();
    const list = listSessionsForProject(activeProjectId);
    return {
      projects: ensureProjectStore()?.listProjects() || [],
      workflow: workflowForProject(activeProjectId),
      activeProjectId,
      sessions: list.map(withQuestionWaiting),
      sessionsByProject: sessionsByProjectPayload(),
      activeSessionId: getActiveSessionId(activeProjectId),
      readOnly: Boolean(store?.readOnly || storeError || projectStoreError || workflowStoreError || memoryStoreError),
    };
  }

  // 렌더러가 구조화 토론 UI를 그릴 때 쓰는 Preset 목록. 정의는
  // discussion-protocol.js 한 곳에만 있고 렌더러는 이 요약본만 본다.
  function publicDiscussionPresets() {
    return Object.values(DISCUSSION_PRESETS).map((preset) => {
      const slotLabels = [];
      for (const step of preset.steps) {
        if (!slotLabels[step.slot]) slotLabels[step.slot] = step.roleName;
      }
      return {
        id: preset.id,
        name: preset.name,
        slotCount: preset.slotCount,
        slotLabels,
        stepNames: preset.steps.map((step) => step.roleName),
        // cycle 상한은 토론 전체 hard ceiling(50턴)에서 유도된다.
        maxCycles: maxCycleBudget(preset.steps.length),
      };
    });
  }

  async function fullState({ refreshProviders = false } = {}) {
    ensureStore();
    const service = ensureCapabilityService();
    const records = await service.discover({ force: refreshProviders });
    // 오래된 모델 목록은 캐시로 먼저 응답했으니 뒤에서 갱신하고, 이후에는 주기적으로
    // CLI 업데이트를 다시 확인합니다.
    if (!refreshProviders) void refreshStaleModelCatalogs(service);
    startProviderRecheck();

    if (store && !store.readOnly && store.listSessions().length === 0) {
      store.createSession(sessionDefaultsFromProject(ensureProjectStore()?.getProject(getActiveProjectId())));
    }
    const activeSessionId = getActiveSessionId();
    return {
      // 저장소 문제는 하드 실패가 아니라 경고 배너로 전달합니다.
      error: storeError || null,
      // 공급자 목록은 broadcast·재탐지와 같은 providersPayload로 만든다. 예전에는 여기서만
      // 목록을 따로 조립해, 실행에서 확인해 저장해 둔 Claude 버전 표시가 앱을 켠 첫
      // 화면에는 빠지고 CLI 버전 추측값("Opus 5")이 나왔다.
      ...providersPayload(records),
      permissionModes: PERMISSION_MODES,
      discussionMaxTurns: DEFAULT_DISCUSSION_RUN_BUDGET,
      discussionPresets: publicDiscussionPresets(),
      ...sessionsPayload(),
      activeSessionId,
      session: activeSessionId ? sessionState(activeSessionId) : null,
    };
  }

  function requireSession(sessionId) {
    if (!ensureStore()) throw new Error(storeError || "저장소를 사용할 수 없습니다.");
    if (!sessionId || !store.hasSession(sessionId)) throw new Error("세션을 찾을 수 없습니다.");
  }

  // forRead: 읽기만 하는 IPC(Memory Bank·규칙 읽기, 프로젝트 둘러보기)는 읽기 전용 저장소·프로젝트에서도
  // 통과시킵니다. 쓰기 IPC는 기본값(forRead=false)으로 그대로 막힙니다.
  function requireProject(projectId, { forRead = false } = {}) {
    const projects = ensureProjectStore();
    if (!projects) throw new Error(projectStoreError || "프로젝트 저장소를 사용할 수 없습니다.");
    // 채팅 저장소가 읽기 전용(더 새 버전이 만든 데이터)이면 프로젝트·메모리·
    // 결정·작업 쓰기 IPC도 함께 막습니다. 화면에는 읽기 전용으로 표시되므로
    // 실제 쓰기가 조용히 성공해 데이터가 어긋나는 일을 막습니다.
    if (!forRead && store && store.readOnly) throw new Error("이 .agora 저장소는 읽기 전용 상태라 변경할 수 없습니다.");
    const project = projects.getProject(projectId);
    if (!project) throw new Error("프로젝트를 찾을 수 없습니다.");
    if (!forRead && project.readOnly) throw new Error("이 프로젝트는 더 새로운 버전에서 만들어져 읽기 전용입니다.");
    return project;
  }

  // 보내기·에이전트 실행·첨부 복사처럼 저장소에 기록이 남아야 하는 대화 IPC용입니다.
  // 읽기 전용 저장소는 대화를 저장하지 못하므로(화면에는 보이지만 재시작하면 사라짐) 시작 전에 막습니다.
  function requireWritableSession(sessionId) {
    requireSession(sessionId);
    if (store.readOnly) {
      throw new Error("이 저장소는 더 새로운 버전의 Agora가 만든 것이라 읽기 전용입니다. 대화를 보내거나 에이전트를 실행할 수 없습니다. 최신 버전의 Agora를 사용해 주세요.");
    }
  }

  function requireSessionForProject(sessionId, projectId) {
    if (!sessionId) return null;
    requireSession(sessionId);
    if (projectIdForMeta(store.readMeta(sessionId)) !== projectId) {
      throw new Error("선택한 채팅이 프로젝트에 속하지 않습니다.");
    }
    return sessionId;
  }

  function wrap(handler) {
    return async (_event, input) => {
      try {
        const data = await handler(input || {});
        return { ok: true, ...(data || {}) };
      } catch (error) {
        return { ok: false, error: error?.message || String(error) };
      }
    };
  }

  function registerIpcHandlers() {
    // 채널은 영역별 모듈(src/chat/ipc/channels-*.js)이 등록한다.
    registerAppChannels(ctx);
    registerProjectChannels(ctx);
    registerWorkflowChannels(ctx);
    registerAnchorMindChannels(ctx);
    registerConversationChannels(ctx);
    registerRoomSettingsChannels(ctx);
    registerAttachmentChannels(ctx);
  }

  function openWindow() {
    if (chatWindow && !chatWindow.isDestroyed()) {
      chatWindow.show();
      chatWindow.focus();
      return chatWindow;
    }
    chatWindow = createChatWindow({
      BrowserWindow,
      onReady: () => {
        if (typeof onWindowReady === "function") onWindowReady(chatWindow);
      },
      onClosed: () => {
        chatWindow = null;
      },
    });
    return chatWindow;
  }

  function getWindow() {
    return chatWindow && !chatWindow.isDestroyed() ? chatWindow : null;
  }

  // 앱 종료: 진행 중이던 세션은 interrupted로 남겨 다음 시작 때 안내합니다.
  function shutdown() {
    shuttingDown = true;
    // 여러 CLI를 동시에 돌리다 종료해도 하나도 남지 않게, 아래 중지는 taskkill이 끝나기를 기다린다.
    useSynchronousTreeKill();
    if (providerRecheckTimer) {
      clearInterval(providerRecheckTimer);
      providerRecheckTimer = null;
    }
    for (const [sessionId, room] of rooms) {
      // 답을 기다리던 질문은 '중단됨'으로 남기고(다시 켜도 같은 상태), 그다음 실행을 끊는다.
      try {
        room.interruptQuestions();
      } catch {
        // 앱을 끄는 중이라 한 방의 정리 실패가 다른 방의 정리를 막지 않게 한다.
      }
      try {
        // 오케스트레이션이 떠 있으면 앱 종료로 조용히 사라지지 않게 한 줄 남긴다(저장되어 다시 열어도
        // 보인다). stopAllSilently가 바로 뒤에서 this.orchestration을 null로 되돌린다.
        if (room.orchestration) {
          const o = room.orchestration;
          room.appendSystem(
            `오케스트레이터 ⟦${o.leadId}⟧ 호출이 ${o.round}라운드/실행 ${o.executions}회에서 앱 종료로 멈췄습니다. 다시 시작하려면 지휘 AI에게 메시지를 보내 주세요.`
          );
        }
        // 토론 중이면 턴 사이라도 'running'으로 남겨, 다시 켠 뒤 끊긴 토론을 닫는다(chat-store closeDanglingDiscussions).
        if ((room.activeRuns > 0 || room.discussionActive) && store && !store.readOnly) {
          store.setSessionStatus(sessionId, "running");
        } else if (store && !store.readOnly) {
          const meta = store.readMeta(sessionId);
          if (meta && meta.status === "running") store.setSessionStatus(sessionId, "idle");
        }
        room.stopAllSilently();
      } catch {
        // 앱을 끄는 중이라 한 방의 정리 실패가 다른 방의 정리를 막지 않게 한다.
      }
    }
    // 중계소는 질문 연결이 모두 정리된 뒤 멈춘다. 멈추는 중 오류는 종료를 막지 않는다.
    if (questionBroker) questionBroker.stop().catch((error) => console.warn("[agora] 질문 중계소 종료 실패:", error?.message || error));
  }

  // 계정 전환 경계: account-switching이 live credential을 바꾸기 전에 await한다.
  // 같은 provider의 전환이 이미 열려 있으면 거부한다(fail-closed). 호출자는 credential
  // 변경이 확정된 뒤 finally에서 complete()를 불러 닫는다.
  async function notifyProviderAccountChanged(providerId) {
    if (!providerId) {
      throw new Error("provider account lifecycle boundary: providerId가 필요합니다.");
    }
    const pid = String(providerId);
    if (accountTransitions.has(pid)) {
      const error = new Error(`${pid} 계정 전환이 이미 진행 중입니다.`);
      error.accountSwitchSafe = true;
      throw error;
    }
    const token = `apt-${pid}-${++accountTransitionSeq}`;
    accountTransitions.set(pid, token);
    return {
      ok: true,
      providerId: pid,
      token,
      // 오래 늦은 complete가 더 새 전환을 열어 주지 않도록 토큰이 같을 때만 닫는다.
      complete: () => {
        if (accountTransitions.get(pid) !== token) return false;
        accountTransitions.delete(pid);
        return true;
      },
    };
  }

  // 탐지해 둔 CLI 버전(--version 첫 줄). 아직 탐지 전이면 null이며, 여기서 탐지를 일으키지 않는다.
  // 사용량 조회가 공급자 서버에 CLI와 같은 버전을 밝히는 데 쓴다(AGY).
  function providerVersion(id) {
    return capabilityService?.getRecord?.(id)?.version || null;
  }

  // src/chat/ipc/로 나눈 모듈을 조립한다. 모듈은 함께 쓰는 상태와 함수를 ctx 하나로 받는다.
  // let 상태는 접근자로 넘겨 늘 지금 값을 읽게 하고, 모듈이 내놓은 함수도 ctx에 더해 모듈끼리 부를 수 있게 한다.
  const ctx = {
    options,
    ipcMain,
    dialog,
    shell,
    anchorMind,
    resolveHardOutputLimit,
    get store() {
      return store;
    },
    get storeError() {
      return storeError;
    },
    get projectStoreError() {
      return projectStoreError;
    },
    get memoryStoreError() {
      return memoryStoreError;
    },
    get chatWindow() {
      return chatWindow;
    },
    get shuttingDown() {
      return shuttingDown;
    },
    rooms,
    ensureQuestionBroker,
    pendingAttachments,
    harnessAdapter,
    ensureStore,
    ensureProjectStore,
    ensureWorkflowStore,
    ensureMemoryStore,
    ensureCapabilityService,
    resolveLeadSettings,
    providersPayload,
    publishProviders,
    broadcast,
    showSystemNotice,
    saveFailureNoticed,
    projectIdForMeta,
    getActiveProjectId,
    setActiveProjectId,
    syncProjectWorkspaceToSessions,
    workflowForProject,
    getActiveSessionId,
    setActiveSessionId,
    createSessionForProject,
    chooseWorkspace,
    sessionsPayload,
    fullState,
    requireSession,
    requireProject,
    requireWritableSession,
    requireSessionForProject,
    wrap,
  };
  const { claudeObservations } = Object.assign(ctx, createClaudeModelRecords(ctx));
  Object.assign(ctx, createAttachmentHelpers(ctx));
  Object.assign(ctx, createWorkflowContext(ctx));
  Object.assign(ctx, createRunAgent(ctx));
  Object.assign(ctx, createProjectMemory(ctx));
  const { refreshRoomAgents, sessionState } = Object.assign(ctx, createRooms(ctx));

  return {
    registerIpcHandlers,
    openWindow,
    getWindow,
    shutdown,
    showSystemNotice,
    notifyProviderAccountChanged,
    providerVersion,
    chooseWorkspace,
  };
}

module.exports = {
  createChatFeature,
  publicMeta,
  publicAttachment,
  attachmentContextLines,
  createRunLogWriter,
  persistInvocationMetrics,
  MAX_RUN_LOG_FILES,
};
