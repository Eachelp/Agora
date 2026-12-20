const { contextBridge, ipcRenderer, webUtils } = require("electron");

// invoke 채널은 모두 { ok, ... } 형태로 응답합니다.
const INVOKE = Object.freeze({
  STATE: "chat:state",
  PROVIDERS_REFRESH: "chat:providers:refresh",
  OPEN_EXTERNAL: "chat:open-external",
  LINK_OPEN_WEB: "chat:link:open-web",
  LINK_OPEN_FILE: "chat:link:open-file",
  GEMINI_API_MODE: "chat:gemini-api-mode:set",
  OPEN_SETTINGS: "chat:open-settings",
  USAGE: "chat:usage",
  APPEARANCE_GET: "chat:appearance:get",
  PROJECTS_CREATE: "chat:projects:create",
  PROJECTS_SELECT: "chat:projects:select",
  PROJECTS_UPDATE: "chat:projects:update",
  PROJECTS_DELETE: "chat:projects:delete",
  PROJECTS_WORKSPACE_CHOOSE: "chat:projects:workspace:choose",
  WORKSPACE_PICK: "chat:workspace:pick",
  PROJECTS_WORKSPACE_CLEAR: "chat:projects:workspace:clear",
  MEMORY_READ: "chat:memory:read",
  MEMORY_APPEND: "chat:memory:append",
  RULES_READ: "chat:memory:rules:read",
  RULES_SAVE: "chat:memory:rules:save",
  ANCHORMIND_STATUS: "chat:anchormind:status",
  ANCHORMIND_REMEMBER: "chat:anchormind:remember",
  ANCHORMIND_LIST: "chat:anchormind:list",
  ANCHORMIND_FORGET: "chat:anchormind:forget",
  ANCHORMIND_AMEND: "chat:anchormind:amend",
  MEMORIES_LIST: "chat:memories:list",
  MEMORIES_ADD: "chat:memories:add",
  MEMORIES_UPDATE: "chat:memories:update",
  MEMORIES_DELETE: "chat:memories:delete",
  MEMORIES_PURGE: "chat:memories:purge",
  MEMORIES_CONSOLIDATE: "chat:memories:consolidate",
  MEMORIES_CONSOLIDATE_APPLY: "chat:memories:consolidate-apply",
  MEMORIES_CONSOLIDATE_STOP: "chat:memories:consolidate-stop",
  MEMORIES_SYNC: "chat:memories:sync",
  DECISIONS_CREATE: "chat:decisions:create",
  DECISIONS_UPDATE: "chat:decisions:update",
  DECISIONS_DELETE: "chat:decisions:delete",
  DECISIONS_RESOLVE: "chat:decisions:resolve",
  TASKS_CREATE: "chat:tasks:create",
  TASKS_UPDATE: "chat:tasks:update",
  TASKS_DELETE: "chat:tasks:delete",
  TASKS_RESOLVE: "chat:tasks:resolve",
  TASKS_READ_FILE: "chat:tasks:read-file",
  SESSIONS_CREATE: "chat:sessions:create",
  SESSIONS_FORK: "chat:sessions:fork",
  SESSIONS_SELECT: "chat:sessions:select",
  SESSIONS_MOVE: "chat:sessions:move",
  SESSIONS_RENAME: "chat:sessions:rename",
  SESSIONS_DELETE: "chat:sessions:delete",
  SESSIONS_SEARCH: "chat:sessions:search",
  SESSIONS_EXPORT: "chat:sessions:export",
  SESSIONS_PIN: "chat:sessions:pin",
  SESSIONS_ARCHIVE: "chat:sessions:archive",
  SESSIONS_REORDER: "chat:sessions:reorder",
  GIT_STATUS: "chat:git:status",
  GIT_DIFF: "chat:git:diff",
  COMMAND_RUN: "chat:command:run",
  COMMAND_STOP: "chat:command:stop",
  BROWSER_GO: "chat:browser:go",
  BROWSER_NAV: "chat:browser:nav",
  BROWSER_PLACE: "chat:browser:place",
  BROWSER_CLOSE: "chat:browser:close",
  SEND: "chat:send",
  SKILLS_LIST: "chat:skills:list",
  STOP: "chat:stop",
  TURN_INTERJECT: "chat:turn:interject",
  TURN_CANCEL: "chat:turn:cancel",
  AWAITING_DISMISS: "chat:awaiting:dismiss",
  DISCUSSION_START: "chat:discussion:start",
  DISCUSSION_SUMMARIZE: "chat:discussion:summarize",
  RUN_LOG_OPEN_FOLDER: "chat:run-log:open-folder",
  MESSAGE_HANDOFF: "chat:message:handoff",
  LIMIT_HANDOFF: "chat:limit-handoff",
  APPROVAL_RESPOND: "chat:approval:respond",
  QUESTION_ANSWER: "chat:question:answer",
  QUESTION_CANCEL: "chat:question:cancel",
  WORKSPACE_CHOOSE: "chat:workspace:choose",
  WORKSPACE_CLEAR: "chat:workspace:clear",
  PERMISSION_SET: "chat:permission:set",
  AGENT_CONFIGURE: "chat:agent:configure",
  ORCHESTRATOR_SET: "chat:orchestrator:set",
  KEEP_CALLING_SET: "chat:keep-calling:set",
  ATTACH_ADD: "chat:attachments:add",
  ATTACH_ADD_DROPPED: "chat:attachments:add-dropped",
  ATTACH_ADD_PASTED: "chat:attachments:add-pasted",
  ATTACH_REMOVE: "chat:attachments:remove",
  ATTACH_PREVIEW: "chat:attachments:preview",
});

function subscribe(channel, handler) {
  if (typeof handler !== "function") return () => {};
  const listener = (_event, value) => handler(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld("chatApi", {
  state: (input) => ipcRenderer.invoke(INVOKE.STATE, input),
  providersRefresh: () => ipcRenderer.invoke(INVOKE.PROVIDERS_REFRESH),
  openExternal: (url) => ipcRenderer.invoke(INVOKE.OPEN_EXTERNAL, { url }),
  // 답 속 링크: 무엇을 열지는 main이 판정한다.
  openLink: (url) => ipcRenderer.invoke(INVOKE.LINK_OPEN_WEB, { url }),
  openFile: (href) => ipcRenderer.invoke(INVOKE.LINK_OPEN_FILE, { href }),
  openSettings: (section) => ipcRenderer.send(INVOKE.OPEN_SETTINGS, section),
  // Gemini 팝오버의 "API 모드" 토글. 응답은 새 공급자 목록(providers·diagnostics)이다.
  setGeminiApiMode: (enabled) => ipcRenderer.invoke(INVOKE.GEMINI_API_MODE, { enabled: enabled === true }),
  usage: (force = false) => ipcRenderer.invoke(INVOKE.USAGE, { force }),
  // 창을 새로고침하면 main이 다시 밀어 주지 않으므로, 시작할 때 저장된 화면 설정을 직접 가져온다.
  appearanceGet: () => ipcRenderer.invoke(INVOKE.APPEARANCE_GET),

  projectsCreate: (name, workspace) => ipcRenderer.invoke(INVOKE.PROJECTS_CREATE, { name, workspace }),
  projectsSelect: (projectId) => ipcRenderer.invoke(INVOKE.PROJECTS_SELECT, { projectId }),
  projectsUpdate: (projectId, patch) =>
    ipcRenderer.invoke(INVOKE.PROJECTS_UPDATE, { projectId, patch }),
  projectsDelete: (projectId) => ipcRenderer.invoke(INVOKE.PROJECTS_DELETE, { projectId }),
  workspacePick: () => ipcRenderer.invoke(INVOKE.WORKSPACE_PICK),
  projectsWorkspaceChoose: (projectId) =>
    ipcRenderer.invoke(INVOKE.PROJECTS_WORKSPACE_CHOOSE, { projectId }),
  projectsWorkspaceClear: (projectId) =>
    ipcRenderer.invoke(INVOKE.PROJECTS_WORKSPACE_CLEAR, { projectId }),
  memoryRead: (projectId) => ipcRenderer.invoke(INVOKE.MEMORY_READ, { projectId }),
  memoryAppend: (projectId, content, title) =>
    ipcRenderer.invoke(INVOKE.MEMORY_APPEND, { projectId, content, title }),
  rulesRead: (projectId) => ipcRenderer.invoke(INVOKE.RULES_READ, { projectId }),
  rulesSave: (projectId, content) => ipcRenderer.invoke(INVOKE.RULES_SAVE, { projectId, content }),
  // AnchorMind 기억 애드온. 지우기·고치기는 그 프로젝트 목록에서 받은 id만 넘긴다.
  anchorMindStatus: () => ipcRenderer.invoke(INVOKE.ANCHORMIND_STATUS),
  anchorMindRemember: (sessionId, messageId, type, content) =>
    ipcRenderer.invoke(INVOKE.ANCHORMIND_REMEMBER, { sessionId, messageId, type, content }),
  anchorMindList: (projectId) => ipcRenderer.invoke(INVOKE.ANCHORMIND_LIST, { projectId }),
  anchorMindForget: (projectId, id) => ipcRenderer.invoke(INVOKE.ANCHORMIND_FORGET, { projectId, id }),
  anchorMindAmend: (projectId, id, type, content) =>
    ipcRenderer.invoke(INVOKE.ANCHORMIND_AMEND, { projectId, id, type, content }),
  // 내장 기억. scope는 "project"(이 프로젝트)나 "user"(내 기억)이고, patch는 { type?, text?, pinned? }다.
  memoriesList: (projectId, scope, query) => ipcRenderer.invoke(INVOKE.MEMORIES_LIST, { projectId, scope, query }),
  memoriesAdd: (projectId, scope, type, text, sessionId, messageId) =>
    ipcRenderer.invoke(INVOKE.MEMORIES_ADD, { projectId, scope, type, text, sessionId, messageId }),
  memoriesUpdate: (projectId, scope, id, patch) => ipcRenderer.invoke(INVOKE.MEMORIES_UPDATE, { ...patch, projectId, scope, id }),
  memoriesDelete: (projectId, scope, id) => ipcRenderer.invoke(INVOKE.MEMORIES_DELETE, { projectId, scope, id }),
  memoriesPurge: (projectId, scope) => ipcRenderer.invoke(INVOKE.MEMORIES_PURGE, { projectId, scope }),
  // AI 기억 정리(선택 기능): 정리 실행 → 제안 목록, 제안 하나 적용(제안 id), 실행 중지.
  memoriesConsolidate: (projectId, scope) => ipcRenderer.invoke(INVOKE.MEMORIES_CONSOLIDATE, { projectId, scope }),
  memoriesConsolidateApply: (projectId, scope, proposalId) => ipcRenderer.invoke(INVOKE.MEMORIES_CONSOLIDATE_APPLY, { projectId, scope, proposalId }),
  memoriesConsolidateStop: () => ipcRenderer.invoke(INVOKE.MEMORIES_CONSOLIDATE_STOP),
  // 기억 동기화 폴더(선택 기능): [지금 동기화] → { status }(마지막 동기화 결과 한 줄).
  memoriesSync: () => ipcRenderer.invoke(INVOKE.MEMORIES_SYNC),

  decisionsCreate: (input) => ipcRenderer.invoke(INVOKE.DECISIONS_CREATE, input),
  decisionsUpdate: (projectId, decisionId, patch) =>
    ipcRenderer.invoke(INVOKE.DECISIONS_UPDATE, { projectId, decisionId, patch }),
  decisionsDelete: (projectId, decisionId) =>
    ipcRenderer.invoke(INVOKE.DECISIONS_DELETE, { projectId, decisionId }),
  decisionsResolve: (projectId, ids, action) =>
    ipcRenderer.invoke(INVOKE.DECISIONS_RESOLVE, { projectId, ids, action }),
  tasksCreate: (input) => ipcRenderer.invoke(INVOKE.TASKS_CREATE, input),
  tasksUpdate: (projectId, taskId, patch) =>
    ipcRenderer.invoke(INVOKE.TASKS_UPDATE, { projectId, taskId, patch }),
  tasksReadFile: (projectId, taskPath) =>
    ipcRenderer.invoke(INVOKE.TASKS_READ_FILE, { projectId, taskPath }),
  tasksDelete: (projectId, taskId) => ipcRenderer.invoke(INVOKE.TASKS_DELETE, { projectId, taskId }),
  tasksResolve: (projectId, ids, action) =>
    ipcRenderer.invoke(INVOKE.TASKS_RESOLVE, { projectId, ids, action }),

  sessionsCreate: (projectId) => ipcRenderer.invoke(INVOKE.SESSIONS_CREATE, { projectId }),
  sessionsFork: (sessionId, messageId) => ipcRenderer.invoke(INVOKE.SESSIONS_FORK, { sessionId, messageId }),
  sessionsSelect: (sessionId) => ipcRenderer.invoke(INVOKE.SESSIONS_SELECT, { sessionId }),
  // 프로젝트 이동 시 대상 프로젝트의 workspace를 항상 상속합니다(선택 옵션 없음).
  sessionsMove: (sessionId, projectId) =>
    ipcRenderer.invoke(INVOKE.SESSIONS_MOVE, { sessionId, projectId }),
  sessionsRename: (sessionId, title) =>
    ipcRenderer.invoke(INVOKE.SESSIONS_RENAME, { sessionId, title }),
  sessionsDelete: (sessionId) => ipcRenderer.invoke(INVOKE.SESSIONS_DELETE, { sessionId }),
  sessionsSearch: (query) => ipcRenderer.invoke(INVOKE.SESSIONS_SEARCH, { query }),
  sessionsExport: (sessionId) => ipcRenderer.invoke(INVOKE.SESSIONS_EXPORT, { sessionId }),
  sessionsPin: (sessionId, pinned) => ipcRenderer.invoke(INVOKE.SESSIONS_PIN, { sessionId, pinned }),
  sessionsArchive: (sessionId, archived) => ipcRenderer.invoke(INVOKE.SESSIONS_ARCHIVE, { sessionId, archived }),
  sessionsReorder: (sessionId, targetId, before) => ipcRenderer.invoke(INVOKE.SESSIONS_REORDER, { sessionId, targetId, before }),

  // 변경 파일 패널(선택 기능): 이 방 작업 폴더의 git 변경 목록과 파일 하나의 diff. 읽기 전용이다.
  gitStatus: (sessionId) => ipcRenderer.invoke(INVOKE.GIT_STATUS, { sessionId }),
  gitDiff: (sessionId, path) => ipcRenderer.invoke(INVOKE.GIT_DIFF, { sessionId, path }),

  // 명령 실행기(선택 기능): 패널의 입력 칸에서 [실행]한 명령 한 줄을 이 방 작업 폴더에서 실행하고, 중지한다. 출력과 종료 코드는 onCommandUpdate로 온다.
  commandRun: (sessionId, command) => ipcRenderer.invoke(INVOKE.COMMAND_RUN, { sessionId, command }),
  commandStop: () => ipcRenderer.invoke(INVOKE.COMMAND_STOP, {}),

  // 내장 브라우저(선택 기능): 주소 칸의 글을 열고, 뒤로·앞으로·새로 고침, 웹 영역의 자리(null이면 숨김), 닫기. 주소와 오류는 onBrowserUpdate로 온다.
  browserGo: (address) => ipcRenderer.invoke(INVOKE.BROWSER_GO, { address }),
  browserNav: (action) => ipcRenderer.invoke(INVOKE.BROWSER_NAV, { action }),
  browserPlace: (bounds) => ipcRenderer.invoke(INVOKE.BROWSER_PLACE, { bounds }),
  browserClose: () => ipcRenderer.invoke(INVOKE.BROWSER_CLOSE, {}),

  send: (sessionId, text, attachmentIds, independent = false) =>
    ipcRenderer.invoke(INVOKE.SEND, { sessionId, text, attachmentIds, independent }),
  listSkills: (sessionId) => ipcRenderer.invoke(INVOKE.SKILLS_LIST, { sessionId }),
  stop: (sessionId) => ipcRenderer.invoke(INVOKE.STOP, { sessionId }),
  turnInterject: (sessionId) => ipcRenderer.invoke(INVOKE.TURN_INTERJECT, { sessionId }),
  turnCancel: (sessionId, turnId) =>
    ipcRenderer.invoke(INVOKE.TURN_CANCEL, { sessionId, turnId }),
  awaitingDismiss: (sessionId, agentId) =>
    ipcRenderer.invoke(INVOKE.AWAITING_DISMISS, { sessionId, agentId }),
  discussionStart: (sessionId, agentIds, options = {}) =>
    ipcRenderer.invoke(INVOKE.DISCUSSION_START, { sessionId, agentIds, ...options }),
  discussionSummarize: (sessionId, discussionId, agentId) =>
    ipcRenderer.invoke(INVOKE.DISCUSSION_SUMMARIZE, { sessionId, discussionId, agentId }),
  openRunLogFolder: (sessionId) =>
    ipcRenderer.invoke(INVOKE.RUN_LOG_OPEN_FOLDER, { sessionId }),
  handoffMessage: (sessionId, targetAgentId, messageId, intent) =>
    ipcRenderer.invoke(INVOKE.MESSAGE_HANDOFF, { sessionId, targetAgentId, messageId, intent }),
  limitHandoff: (sessionId, messageId) => ipcRenderer.invoke(INVOKE.LIMIT_HANDOFF, { sessionId, messageId }),
  approvalRespond: (sessionId, approvalId, decision) =>
    ipcRenderer.invoke(INVOKE.APPROVAL_RESPOND, { sessionId, approvalId, decision }),

  // 실행 중 질문(ask_user): answers[i]는 questions[i]에 대응한다 — 선택지 질문은 { selected: [문구] }, 직접 입력은 { text }.
  questionAnswer: (sessionId, questionId, answers) =>
    ipcRenderer.invoke(INVOKE.QUESTION_ANSWER, { sessionId, questionId, answers }),
  questionCancel: (sessionId, questionId) =>
    ipcRenderer.invoke(INVOKE.QUESTION_CANCEL, { sessionId, questionId }),

  workspaceChoose: (sessionId) => ipcRenderer.invoke(INVOKE.WORKSPACE_CHOOSE, { sessionId }),
  workspaceClear: (sessionId) => ipcRenderer.invoke(INVOKE.WORKSPACE_CLEAR, { sessionId }),
  permissionSet: (sessionId, mode) =>
    ipcRenderer.invoke(INVOKE.PERMISSION_SET, { sessionId, mode }),
  agentConfigure: (sessionId, agentId, patch) =>
    ipcRenderer.invoke(INVOKE.AGENT_CONFIGURE, { sessionId, agentId, patch }),
  // lead(선택): { leadModel, leadEffort, leadReadOnly } — 지휘 차례에만 쓰는 설정. 생략한 필드는 저장값을 유지한다.
  orchestratorSet: (sessionId, enabled, leadId, lead = {}) =>
    ipcRenderer.invoke(INVOKE.ORCHESTRATOR_SET, {
      sessionId,
      enabled,
      leadId,
      ...(lead.leadModel !== undefined ? { leadModel: lead.leadModel } : {}),
      ...(lead.leadEffort !== undefined ? { leadEffort: lead.leadEffort } : {}),
      ...(lead.leadReadOnly !== undefined ? { leadReadOnly: lead.leadReadOnly } : {}),
    }),
  keepCallingSet: (sessionId, enabled) =>
    ipcRenderer.invoke(INVOKE.KEEP_CALLING_SET, { sessionId, enabled }),

  attachmentsAdd: (sessionId) => ipcRenderer.invoke(INVOKE.ATTACH_ADD, { sessionId }),
  attachmentsAddDropped: (sessionId, paths) =>
    ipcRenderer.invoke(INVOKE.ATTACH_ADD_DROPPED, { sessionId, paths }),
  // 경로가 없는 붙여 넣은 그림: [{ name, type, data(Uint8Array) }]
  attachmentsAddPasted: (sessionId, images) =>
    ipcRenderer.invoke(INVOKE.ATTACH_ADD_PASTED, { sessionId, images }),
  attachmentsRemove: (sessionId, attachmentId) =>
    ipcRenderer.invoke(INVOKE.ATTACH_REMOVE, { sessionId, attachmentId }),
  attachmentsPreview: (sessionId, attachmentId) =>
    ipcRenderer.invoke(INVOKE.ATTACH_PREVIEW, { sessionId, attachmentId }),

  // 드래그된 File 객체 → 절대 경로 (main에서 다시 검증됩니다)
  pathForFile: (file) => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return null;
    }
  },

  onMessage: (handler) => subscribe("chat:message", handler),
  onTyping: (handler) => subscribe("chat:typing", handler),
  onTurnState: (handler) => subscribe("chat:turn-state", handler),
  onCommandUpdate: (handler) => subscribe("chat:command:update", handler),
  onBrowserUpdate: (handler) => subscribe("chat:browser:update", handler),
  onReset: (handler) => subscribe("chat:reset", handler),
  onRunEvent: (handler) => subscribe("chat:run-event", handler),
  onSessionsChanged: (handler) => subscribe("chat:sessions-changed", handler),
  onWorkflowChanged: (handler) => subscribe("chat:workflow-changed", handler),
  onAgents: (handler) => subscribe("chat:agents", handler),
  onProviders: (handler) => subscribe("chat:providers", handler),
  onApprovalRequest: (handler) => subscribe("chat:approval-request", handler),
  onApprovalResolved: (handler) => subscribe("chat:approval-resolved", handler),
  onUserQuestion: (handler) => subscribe("chat:user-question", handler),
  onSystemNotice: (handler) => subscribe("chat:system-notice", handler),
  onOrchestration: (handler) => subscribe("chat:orchestration", handler),
  onMeta: (handler) => subscribe("chat:meta", handler),
  onAnchorMindStatus: (handler) => subscribe("chat:anchormind-status", handler),
  onAppearance: (handler) => subscribe("appearance:update", handler),
  onMaximizedState: (handler) => subscribe("chat:maximized-state", handler),

  minimize: () => ipcRenderer.send("chat:minimize"),
  maximize: () => ipcRenderer.send("chat:maximize"),
  close: () => ipcRenderer.send("chat:close"),
});
