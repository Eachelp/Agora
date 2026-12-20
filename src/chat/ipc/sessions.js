"use strict";

// 프로젝트와 대화 목록: 지금 보고 있는 프로젝트와 대화, 프로젝트 작업 폴더를 대화에 반영하기,
// 사이드바에 보낼 목록.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const {
  UNCATEGORIZED_PROJECT_ID,
  sessionDefaultsFromProject,
} = require("../../agora/project-store");
const { orderRooms } = require("../chat-room-layout");

function createSessionList(ctx) {
  function projectIdForMeta(meta) {
    const projects = ctx.ensureProjectStore();
    if (meta?.projectId && projects?.hasProject(meta.projectId)) return meta.projectId;
    return UNCATEGORIZED_PROJECT_ID;
  }

  // 읽기 전용 저장소는 설정 파일을 못 쓰므로, 둘러보는 중인 대화는 메모리에만 둔다.
  // (그러지 않으면 화면은 고른 대화를 그리는데 활성 대화는 옛것으로 남아 전송·이벤트가 엉뚱한 방으로 간다)
  let browsingReadOnly = null;

  function getActiveProjectId() {
    const projects = ctx.ensureProjectStore();
    if (!ctx.ensureStore() || !projects) return null;
    if (ctx.store.readOnly && browsingReadOnly && projects.hasProject(browsingReadOnly.projectId)) {
      return browsingReadOnly.projectId;
    }
    const configured = ctx.store.getConfig().activeProjectId;
    if (configured && projects.hasProject(configured)) return configured;
    const activeSessionId = ctx.store.getConfig().activeSessionId;
    const activeMeta = activeSessionId && ctx.store.hasSession(activeSessionId)
      ? ctx.store.readMeta(activeSessionId)
      : null;
    if (activeMeta) return projectIdForMeta(activeMeta);
    return projects.getProject(UNCATEGORIZED_PROJECT_ID)?.id || projects.listProjects()[0]?.id || null;
  }

  function setActiveProjectId(projectId) {
    if (!ctx.ensureStore() || ctx.store.readOnly || !projectId) return;
    ctx.store.patchConfig({ activeProjectId: projectId });
  }

  function listSessionsForProject(projectId) {
    if (!ctx.ensureStore() || !projectId) return [];
    return orderRooms(ctx.store.listSessions()).filter((entry) => projectIdForMeta(entry) === projectId);
  }

  // 프로젝트 workspace 변경을 프로젝트에 속한 모든 세션 meta에 일괄 반영합니다.
  // 워크스페이스의 유일한 출처는 프로젝트이며 세션 개별 폴더 설계는 없습니다.
  // workspace를 설정할 때는 세션의 기존 권한을 유지하고, 해제할 때만 chat으로
  // 되돌립니다(해제 전에 workspace 권한으로 실행 중이던 세션 보호).
  function syncProjectWorkspaceToSessions(projectId, workspace) {
    if (!ctx.ensureStore() || !projectId) return;
    for (const entry of listSessionsForProject(projectId)) {
      const patch = { workspace };
      if (workspace == null) {
        patch.permissionMode = "chat";
      }
      ctx.store.updateMeta(entry.id, patch);
      ctx.refreshRoomAgents(entry.id);
    }
  }

  function getActiveSessionId(projectId = getActiveProjectId()) {
    if (!ctx.ensureStore() || !projectId) return null;
    if (ctx.store.readOnly && browsingReadOnly?.projectId === projectId && ctx.store.hasSession(browsingReadOnly.sessionId)) {
      return browsingReadOnly.sessionId;
    }
    const config = ctx.store.getConfig();
    const configured = config.activeSessionIdsByProject?.[projectId];
    if (configured && ctx.store.hasSession(configured) && projectIdForMeta(ctx.store.readMeta(configured)) === projectId) {
      return configured;
    }
    if (config.activeSessionId && ctx.store.hasSession(config.activeSessionId)) {
      const meta = ctx.store.readMeta(config.activeSessionId);
      if (projectIdForMeta(meta) === projectId) return config.activeSessionId;
    }
    // 정한 방이 없을 때 여는 방은 사이드바 맨 위 방이다(최근 갱신 순이 아니라 고정·손으로 놓은 순서를 따른다). 보관한 방은 맨 끝이라 다른 방이 없을 때만 열린다.
    const first = listSessionsForProject(projectId)[0];
    return first ? first.id : null;
  }

  function setActiveSessionId(sessionId) {
    if (!ctx.ensureStore() || !sessionId) return;
    const meta = ctx.store.readMeta(sessionId);
    if (!meta) return;
    const projectId = projectIdForMeta(meta);
    // 방을 보여 주는 길은 모두 여기를 지난다. 열면 끝남·실패 표시가 사라진다(payload를 만들기 전에 걷는다).
    ctx.clearAttention(sessionId);
    if (ctx.store.readOnly) {
      browsingReadOnly = { projectId, sessionId };
      return;
    }
    const activeSessionIdsByProject = {
      ...(ctx.store.getConfig().activeSessionIdsByProject || {}),
      [projectId]: sessionId,
    };
    ctx.store.patchConfig({ activeProjectId: projectId, activeSessionId: sessionId, activeSessionIdsByProject });
  }

  function createSessionForProject(projectId = getActiveProjectId()) {
    const projects = ctx.ensureProjectStore();
    const project = projects?.getProject(projectId) || projects?.getProject(UNCATEGORIZED_PROJECT_ID);
    return ctx.store.createSession(sessionDefaultsFromProject(project));
  }

  // 프로젝트 트리 사이드바용: 모든 세션을 프로젝트별로 묶어 내려줍니다.
  // 사용자의 답을 기다리는 질문 카드가 있는 방에는 표시를 단다(다른 방을 보고 있어도 사이드바에서 알 수 있게).
  // 이미 방이 들고 있는 상태에서 계산하므로 따로 조회하거나 주기적으로 확인하지 않는다.
  function withQuestionWaiting(entry) {
    return ctx.rooms.get(entry.id)?.hasPendingQuestion() ? { ...entry, waitingQuestion: true } : entry;
  }

  function sessionsByProjectPayload() {
    if (!ctx.ensureStore()) return {};
    const grouped = {};
    // 고정·손으로 놓은 순서·보관(chat-room-layout.js)은 여기서 정한다. 저장소의 목록은 최근 갱신 순 그대로다(검색 등이 기댄다).
    for (const entry of orderRooms(ctx.store.listSessions())) {
      const projectId = projectIdForMeta(entry);
      if (!grouped[projectId]) grouped[projectId] = [];
      grouped[projectId].push(withQuestionWaiting(entry));
    }
    return grouped;
  }

  function sessionsPayload() {
    const activeProjectId = getActiveProjectId();
    const list = listSessionsForProject(activeProjectId);
    const builtinMemoryOn = Boolean(ctx.options.builtinMemoryOn?.());
    return {
      // 프로젝트마다 실효 기억 방식(내장·AnchorMind·끔)과 설정 창의 내장 기억 스위치. 기억 방식 선택 상자와 기억 표시가 읽는다(설계 9.4, 11.4).
      projects: (ctx.ensureProjectStore()?.listProjects() || []).map((project) => ({
        ...project, memoryMode: ctx.memoryModeOfProject(project, builtinMemoryOn), builtinMemoryOn,
      })),
      workflow: ctx.workflowForProject(activeProjectId),
      activeProjectId,
      sessions: list.map(withQuestionWaiting),
      sessionsByProject: sessionsByProjectPayload(),
      activeSessionId: getActiveSessionId(activeProjectId),
      readOnly: Boolean(ctx.store?.readOnly || ctx.storeError || ctx.projectStoreError || ctx.workflowStoreError || ctx.memoryStoreError),
    };
  }

  return {
    projectIdForMeta,
    getActiveProjectId,
    setActiveProjectId,
    syncProjectWorkspaceToSessions,
    getActiveSessionId,
    setActiveSessionId,
    createSessionForProject,
    sessionsPayload,
  };
}

module.exports = { createSessionList };
