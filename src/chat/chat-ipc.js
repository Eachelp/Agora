const path = require("node:path");
const { ChatStore } = require("./chat-store");
const {
  ProjectStore,
  sessionDefaultsFromProject,
  migrateSessionsToProjects,
} = require("../agora/project-store");
const {
  WorkflowStore,
} = require("../agora/workflow-store");
const { MemoryStore } = require("../agora/memory-store");
const { createMemoryStore } = require("../agora/memory/store");
const {
  createCapabilityService,
} = require("../providers/provider-capabilities");
const { agyAccessPaused } = require("../providers/agy-policy");
const { concreteModelOptions } = require("./chat-agents");
const {
  DEFAULT_DISCUSSION_RUN_BUDGET,
} = require("./chat-room");
const { DISCUSSION_PRESETS, maxCycleBudget } = require("../agora/discussion-protocol");
const {
  PERMISSION_MODES,
} = require("./chat-argv");
const { useSynchronousTreeKill } = require("./process-tree");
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
const { createAttention } = require("./ipc/attention");
const { createRooms, publicMeta } = require("./ipc/rooms");
const { registerAppChannels } = require("./ipc/channels-app");
const { registerProjectChannels } = require("./ipc/channels-projects");
const { registerWorkflowChannels } = require("./ipc/channels-workflow");
const { registerMemoryChannels } = require("./ipc/channels-memory");
const { stopConsolidation } = require("./ipc/channels-consolidate");
const { registerAnchorMindChannels } = require("./ipc/channels-anchormind");
const { registerAttachmentChannels } = require("./ipc/channels-attachments");
const { registerConversationChannels } = require("./ipc/channels-conversation");
const { registerRoomSettingsChannels } = require("./ipc/channels-room-settings");
const { registerSearchChannels } = require("./ipc/channels-search");
const { registerLayoutChannels } = require("./ipc/channels-layout");
const { registerGitChannels } = require("./ipc/channels-git");
const { registerCommandChannels, stopCommand } = require("./ipc/channels-command");
const { registerBrowserChannels, destroyBrowser } = require("./ipc/channels-browser");
const { createMemorySync, registerMemorySyncChannels } = require("./ipc/channels-memory-sync");
const { createProviderUpdates } = require("./ipc/providers");
const { createSessionList } = require("./ipc/sessions");
const { createWorkspacePicker } = require("./ipc/workspace-picker");
const { rememberLastDirectory } = require("./dialog-directory");

// 채팅 기능 전체(저장소·세션·프로바이더 실행·IPC·창)를 묶는 조립 모듈.
// main.js는 createChatFeature() 한 번과 openWindow()/shutdown()만 호출합니다.

function createChatFeature(options) {
  const { electron, onWindowReady, windowState, windowBackground } = options;
  const { ipcMain, BrowserWindow, shell } = electron;
  const dialog = rememberLastDirectory(electron.dialog);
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
  // Gemini(@agy)의 API 모드(providers/gemini-api.js). main.js만 넘기고, 없으면 토글이 보이지 않고 늘 AGY CLI 방식이다.
  const geminiApi = options.geminiApi || null;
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

  // 내장 기억 저장소(설계 3.6). 만들 때는 파일을 읽지도 폴더를 만들지도 않는다(첫 쓰기 때 만든다).
  let builtinMemory = null;
  function ensureBuiltinMemory() {
    const chatStore = ensureStore();
    // 기억을 쓸 때마다 동기화 쪽에 알린다(꺼져 있으면 그 쪽이 바로 돌아온다).
    if (!builtinMemory && chatStore) builtinMemory = createMemoryStore({ dir: path.join(chatStore.root, "memory", "builtin"), onChange: () => ctx.touchMemorySync() });
    return builtinMemory;
  }

  function ensureCapabilityService() {
    if (capabilityService) return capabilityService;
    capabilityService = options.capabilities || createCapabilityService({
      agyAccessPaused: agyAccessPaused(),
      // 시험이 실제 자격 증명·네트워크에 닿지 않게 main.js가 넘길 때만 붙인다.
      ...(geminiApi ? { apiMode: geminiApi } : {}),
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
    // 이번 요청에서 고른 값만 검증하고, 무효면 거절한다. 이번 요청에서 건드리지 않은 저장값은 지금 목록에 없어도(모델 목록
    // 조회 실패, Gemini의 API 모드 전환 등) 거절하지도 지우지도 않고 그대로 둔다. 목록이 돌아오면 다시 그대로 쓰인다.
    if (leadModel !== undefined && model && !modelOptions.some((option) => option.id === model)) {
      throw new Error("지휘 모델로 쓸 수 없는 모델입니다.");
    }
    if (leadEffort !== undefined && effort) {
      const effectiveModel = model || room?.findAgent(nextLeadId)?.model;
      const option = modelOptions.find((entry) => entry.id === effectiveModel);
      const efforts = (Array.isArray(option?.efforts) ? option.efforts : record?.efforts || []).filter((value) => value !== "default");
      if (!efforts.includes(effort)) throw new Error("이 모델에서 쓸 수 없는 지휘 노력 수준입니다.");
    }
    return { model, effort, readOnly };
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
    registerMemoryChannels(ctx);
    registerAnchorMindChannels(ctx);
    registerConversationChannels(ctx);
    registerRoomSettingsChannels(ctx);
    registerAttachmentChannels(ctx);
    registerSearchChannels(ctx);
    registerLayoutChannels(ctx);
    registerGitChannels(ctx);
    registerCommandChannels(ctx);
    registerBrowserChannels(ctx);
    registerMemorySyncChannels(ctx);
  }

  // 패널의 일(도는 명령, 웹 뷰)은 창과 함께 끝나고, 방 없이 도는 백그라운드 일(기억 정리·동기화)은 앱과 함께 끝난다(shutdown).
  function stopPanelWork() {
    stopCommand();
    destroyBrowser();
  }

  function openWindow() {
    if (chatWindow && !chatWindow.isDestroyed()) {
      chatWindow.show();
      chatWindow.focus();
      return chatWindow;
    }
    chatWindow = createChatWindow({
      BrowserWindow,
      windowState,
      backgroundColor: windowBackground?.(),
      onReady: () => {
        if (typeof onWindowReady === "function") onWindowReady(chatWindow);
      },
      onClosed: () => {
        chatWindow = null;
        // 도는 명령의 출력을 받을 창이 없다. 명령도 함께 끝낸다. 웹 뷰도 창과 함께 닫는다.
        stopPanelWork();
      },
    });
    // 창이 뒤에 있는 동안 끝난 방을 보고 있었다면, 다시 앞으로 올 때 그 표시를 걷는다(방을 새로 고르지 않으니 select를 지나지 않는다).
    chatWindow.on("focus", clearActiveAttention);
    // 채팅 화면이 새로 실리면(처음 싣기, 새로 고침, 렌더러 재시작) 패널의 상태(탭·주소·출력)는 사라진다. main에 남은 명령과 웹 뷰도 함께 끝내, 화면이 모르는 채로 돌거나 대화를 덮지 않게 한다.
    chatWindow.webContents.on?.("did-start-loading", stopPanelWork);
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
    // 방 없이 도는 AI 기억 정리와 기억 동기화, 패널의 일도 앱과 함께 끊는다.
    stopConsolidation();
    stopPanelWork();
    ctx.stopMemorySync();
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

  // 사용량을 공식 CLI로 읽을 때 쓰는 실행 파일(main 프로세스 안에서만 쓴다. 화면으로 보내지 않는다).
  // 설정 창이 채팅 창보다 먼저 열려도 쓸 수 있게 탐지를 기다린다(이미 탐지했으면 캐시를 돌려준다).
  async function providerCommand(id) {
    const service = ensureCapabilityService();
    await service.discover();
    // 매시간 재확인 같은 탐지가 도는 중이면 끝난 뒤에 CLI를 띄운다.
    if (typeof service.whenIdle === "function") await service.whenIdle();
    const record = service.getRecord(id);
    if (!record?.commandPath || record.status !== "cli") return null;
    return { commandPath: record.commandPath, needsShell: Boolean(record.needsShell), version: record.version || null };
  }

  // src/chat/ipc/로 나눈 모듈을 조립한다. 모듈은 함께 쓰는 상태와 함수를 ctx 하나로 받는다.
  // let 상태는 접근자로 넘겨 늘 지금 값을 읽게 하고, 모듈이 내놓은 함수도 ctx에 더해 모듈끼리 부를 수 있게 한다.
  // 팩토리는 만들어지는 동안 ctx를 읽지 않는다(이 구역이 ctx를 채우는 도중이다). 시험 chat-ipc-ctx가 이 규칙과
  // 모듈이 쓰는 ctx.이름이 모두 여기서 주어지는지를 확인한다.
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
    get workflowStoreError() {
      return workflowStoreError;
    },
    get memoryStoreError() {
      return memoryStoreError;
    },
    get providerRecheckTimer() {
      return providerRecheckTimer;
    },
    set providerRecheckTimer(value) {
      providerRecheckTimer = value;
    },
    get chatWindow() {
      return chatWindow;
    },
    get shuttingDown() {
      return shuttingDown;
    },
    rooms,
    ensureQuestionBroker,
    openWindow,
    pendingAttachments,
    harnessAdapter,
    geminiApi,
    ensureStore,
    ensureProjectStore,
    ensureWorkflowStore,
    ensureMemoryStore,
    ensureBuiltinMemory,
    ensureCapabilityService,
    resolveLeadSettings,
    broadcast,
    showSystemNotice,
    saveFailureNoticed,
    fullState,
    requireSession,
    requireProject,
    requireWritableSession,
    requireSessionForProject,
    wrap,
  };
  Object.assign(ctx, createClaudeModelRecords(ctx));
  Object.assign(ctx, createAttachmentHelpers(ctx));
  Object.assign(ctx, createWorkflowContext(ctx));
  Object.assign(ctx, createRunAgent(ctx));
  const { clearActiveAttention } = Object.assign(ctx, createAttention(ctx));
  Object.assign(ctx, createProjectMemory(ctx));
  Object.assign(ctx, createMemorySync(ctx));
  const { sessionState } = Object.assign(ctx, createRooms(ctx));
  const {
    providersPayload,
    refreshApiProvider,
    refreshProviderLogin,
    refreshStaleModelCatalogs,
    startProviderRecheck,
  } = Object.assign(ctx, createProviderUpdates(ctx));
  const {
    projectIdForMeta,
    getActiveProjectId,
    getActiveSessionId,
    sessionsPayload,
  } = Object.assign(ctx, createSessionList(ctx));
  const { chooseWorkspace } = Object.assign(ctx, createWorkspacePicker(ctx));

  return {
    registerIpcHandlers,
    openWindow,
    getWindow,
    shutdown,
    showSystemNotice,
    notifyProviderAccountChanged,
    providerCommand,
    chooseWorkspace,
    // 설정 창에서 Gemini API 키를 저장·지운 뒤 main이 부른다.
    refreshApiProvider,
    // 설정을 저장한 뒤 main이 부른다. 기억 동기화가 켜졌거나 폴더가 바뀐 때만 한 번 동기화한다.
    memorySyncChanged: () => ctx.memorySyncChanged(),
    // 앱 안 로그인·로그아웃이 끝난 뒤 main이 CLI 대기열에서 부른다.
    refreshProviderLogin,
    // 설정 창에서 내장 기억·AnchorMind 전역 스위치를 바꾼 뒤 main이 부른다. 누적 요약이 방식을 따르므로 열린 방의 문맥을
    // 다시 만들고, 프로젝트마다 실효 기억 방식이 실린 목록을 다시 보낸다(설계 9.4).
    refreshMemorySettings() {
      for (const [sessionId] of rooms) ctx.refreshRoomAgents(sessionId);
      broadcast("chat:sessions-changed", sessionsPayload());
    },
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
