"use strict";

// 프로젝트와 대화(세션) 채널: 만들기, 고르기, 고치기, 다른 프로젝트로 옮기기, 지우기.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const { UNCATEGORIZED_PROJECT_ID, defaultPermissionMode } = require("../../agora/project-store");
const { scopeOf } = require("../../agora/memory/store");
const { waitForClosingRunLogs } = require("./run-logs");
const { publicMeta } = require("./rooms");
const { forkSession } = require("../chat-fork");

function registerProjectChannels(ctx) {
  ctx.ipcMain.handle(
    "chat:projects:create",
    ctx.wrap(async ({ name, workspace }) => {
      if (!ctx.ensureStore()) throw new Error(ctx.storeError || "저장소를 사용할 수 없습니다.");
      if (ctx.store.readOnly) throw new Error("이 .agora 저장소는 읽기 전용 상태라 변경할 수 없습니다.");
      const project = ctx.ensureProjectStore().createProject({ name, workspace });
      const meta = ctx.createSessionForProject(project.id);
      ctx.setActiveSessionId(meta.id);
      await ctx.ensureCapabilityService().discover();
      return { ...ctx.sessionsPayload(), session: ctx.sessionState(meta.id) };
    })
  );

  ctx.ipcMain.handle(
    "chat:projects:select",
    ctx.wrap(async ({ projectId }) => {
      // 읽기 전용 저장소에서도 프로젝트 둘러보기는 됩니다(저장은 setActiveProjectId가 건너뜁니다).
      const project = ctx.requireProject(projectId, { forRead: Boolean(ctx.ensureStore() && ctx.store.readOnly) });
      let sessionId = ctx.getActiveSessionId(project.id);
      // 읽기 전용 저장소는 새 대화를 만들 수 없고, 둘러보는 프로젝트는 고른 대화를 통해서만 메모리에 기억됩니다.
      // 대화가 없는 프로젝트를 그냥 받으면 응답이 옛 프로젝트·빈 대화로 돌아가 사이드바 선택이 말없이 되돌아갑니다.
      if (!sessionId && ctx.store.readOnly) {
        throw new Error("이 저장소는 더 새로운 버전의 Agora가 만든 것이라 읽기 전용입니다. 대화가 없는 프로젝트는 새 대화를 만들 수 없어 열 수 없습니다. 최신 버전의 Agora를 사용해 주세요.");
      }
      ctx.setActiveProjectId(project.id);
      if (!sessionId) sessionId = ctx.createSessionForProject(project.id).id;
      ctx.setActiveSessionId(sessionId);
      await ctx.ensureCapabilityService().discover();
      return { ...ctx.sessionsPayload(), session: sessionId ? ctx.sessionState(sessionId) : null };
    })
  );

  ctx.ipcMain.handle(
    "chat:projects:update",
    ctx.wrap(async ({ projectId, patch }) => {
      ctx.requireProject(projectId);
      const next = {};
      if (typeof patch?.name === "string") next.name = patch.name;
      if (typeof patch?.context === "string") next.context = patch.context;
      if (typeof patch?.defaultPermissionMode === "string") {
        next.defaultPermissionMode = patch.defaultPermissionMode;
      }
      if (typeof patch?.recordAgent === "string") next.recordAgent = patch.recordAgent;
      if (typeof patch?.anchorMindEnabled === "boolean") {
        // 미분류는 서로 관계없는 대화가 섞여 AnchorMind 기억 대상에서 뺀다. 읽기 전용은 requireProject가 막는다.
        if (patch.anchorMindEnabled && projectId === UNCATEGORIZED_PROJECT_ID) {
          throw new Error("기본 프로젝트(분류되지 않음)에서는 AnchorMind 기억을 켤 수 없습니다.");
        }
        next.anchorMindEnabled = patch.anchorMindEnabled;
        if (patch.anchorMindEnabled) next.memoryOff = false;
      }
      // 기억 방식 끔. 끔과 AnchorMind가 함께 켜지지 않게 한쪽을 켜면 다른 쪽을 끈다. 둘 다 켜라고 오면 끔이 이긴다(설계 9.2 진리표 순서).
      if (typeof patch?.memoryOff === "boolean") {
        next.memoryOff = patch.memoryOff;
        if (patch.memoryOff) next.anchorMindEnabled = false;
      }
      if (patch?.defaultAgents && typeof patch.defaultAgents === "object" && !Array.isArray(patch.defaultAgents)) {
        next.defaultAgents = patch.defaultAgents;
      }
      const project = ctx.ensureProjectStore().updateProject(projectId, next);
      for (const [sessionId] of ctx.rooms) {
        const meta = ctx.store.readMeta(sessionId);
        if (ctx.projectIdForMeta(meta) === projectId) ctx.refreshRoomAgents(sessionId);
      }
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      return { ...payload, project };
    })
  );

  ctx.ipcMain.handle(
    "chat:projects:workspace:choose",
    ctx.wrap(async ({ projectId }) => {
      ctx.requireProject(projectId);
      const workspace = await ctx.chooseWorkspace("프로젝트 워크스페이스 선택");
      if (!workspace) return { canceled: true, ...ctx.sessionsPayload() };
      const project = ctx.ensureProjectStore().updateProject(projectId, { workspace });
      ctx.syncProjectWorkspaceToSessions(projectId, workspace);
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      // 폴더를 바꾸면 이 프로젝트 대화의 권한도 함께 바뀐다. 보고 있는 대화의 meta를 같이 돌려줘 헤더가 맞게 한다.
      const activeMeta = payload.activeSessionId ? publicMeta(ctx.store.readMeta(payload.activeSessionId)) : null;
      return { ...payload, project, activeMeta };
    })
  );

  ctx.ipcMain.handle(
    "chat:projects:workspace:clear",
    ctx.wrap(async ({ projectId }) => {
      ctx.requireProject(projectId);
      const project = ctx.ensureProjectStore().updateProject(projectId, { workspace: null });
      ctx.syncProjectWorkspaceToSessions(projectId, null);
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      // 폴더를 바꾸면 이 프로젝트 대화의 권한도 함께 바뀐다. 보고 있는 대화의 meta를 같이 돌려줘 헤더가 맞게 한다.
      const activeMeta = payload.activeSessionId ? publicMeta(ctx.store.readMeta(payload.activeSessionId)) : null;
      return { ...payload, project, activeMeta };
    })
  );

  ctx.ipcMain.handle(
    "chat:projects:delete",
    ctx.wrap(async ({ projectId }) => {
      const project = ctx.requireProject(projectId);
      if (project.id === UNCATEGORIZED_PROJECT_ID) {
        throw new Error("기본 프로젝트는 삭제할 수 없습니다.");
      }
      const deletingActive = ctx.getActiveProjectId() === project.id;
      // 옮겨진 대화는 chat:sessions:move와 같이 대상(기본 프로젝트) 기준으로
      // workspace·권한을 다시 씁니다. 옛 폴더가 남으면 재시작 때 기본 프로젝트의
      // workspace로 되살아납니다.
      const target = ctx.ensureProjectStore().getProject(UNCATEGORIZED_PROJECT_ID);
      for (const entry of ctx.store.listSessions()) {
        const meta = ctx.store.readMeta(entry.id);
        if (ctx.projectIdForMeta(meta) !== project.id) continue;
        // order: 옮긴 방은 옛 프로젝트에서 손으로 놓은 자리를 잃는다(chat:sessions:move와 같다).
        const patch = { projectId: UNCATEGORIZED_PROJECT_ID, order: undefined };
        if (target?.workspace) {
          patch.workspace = target.workspace;
          patch.permissionMode = defaultPermissionMode(target.defaultPermissionMode, target.workspace);
        } else {
          patch.workspace = null;
          patch.permissionMode = "chat";
        }
        ctx.store.updateMeta(entry.id, patch);
        ctx.refreshRoomAgents(entry.id);
      }
      ctx.ensureWorkflowStore()?.moveProjectItems(project.id, UNCATEGORIZED_PROJECT_ID);
      if (!ctx.ensureProjectStore().deleteProject(project.id)) {
        throw new Error("프로젝트를 삭제하지 못했습니다.");
      }
      // 프로젝트 파일을 지운 뒤에만 메모리·규칙 파일과 내장 기억을 정리합니다.
      // 순서를 바꾸면 삭제가 실패했을 때 기록만 사라질 수 있습니다.
      try {
        ctx.ensureMemoryStore()?.deleteProject(project.id);
      } catch {
        // 기억 파일을 못 지워도 프로젝트 삭제는 계속한다.
      }
      try {
        ctx.ensureBuiltinMemory()?.removeScope(scopeOf(project.id));
      } catch {
        // 내장 기억도 같다. Memory Bank를 못 지웠어도 따로 지운다(삭제 확인 문구가 약속한다).
      }
      const nextProjectId = deletingActive ? UNCATEGORIZED_PROJECT_ID : ctx.getActiveProjectId();
      ctx.setActiveProjectId(nextProjectId);
      let sessionId = ctx.getActiveSessionId(nextProjectId);
      if (!sessionId && !ctx.store.readOnly) sessionId = ctx.createSessionForProject(nextProjectId).id;
      if (sessionId) ctx.setActiveSessionId(sessionId);
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      return { ...payload, session: sessionId ? ctx.sessionState(sessionId) : null };
    })
  );

  ctx.ipcMain.handle(
    "chat:sessions:create",
    ctx.wrap(async ({ projectId } = {}) => {
      if (!ctx.ensureStore()) throw new Error(ctx.storeError || "저장소를 사용할 수 없습니다.");
      // 트리 사이드바의 프로젝트별 + 버튼이 대상 프로젝트를 지정합니다.
      // 지정이 없으면 기존처럼 활성 프로젝트에 만듭니다.
      const meta = ctx.createSessionForProject(projectId ? ctx.requireProject(projectId).id : undefined);
      ctx.setActiveSessionId(meta.id);
      await ctx.ensureCapabilityService().discover();
      return { ...ctx.sessionsPayload(), session: ctx.sessionState(meta.id) };
    })
  );

  // 메시지의 ⋯ 메뉴 "여기서 새 방으로"(chat-fork.js). 만든 새 방을 지금 방으로 열어 create와 같은 모양으로 돌려준다.
  ctx.ipcMain.handle(
    "chat:sessions:fork",
    ctx.wrap(async ({ sessionId, messageId }) => {
      ctx.requireWritableSession(sessionId);
      // 새 방은 원본과 같은 프로젝트에 생기므로, chat:sessions:create처럼 읽기 전용 프로젝트에서는 만들지 않는다.
      ctx.requireProject(ctx.projectIdForMeta(ctx.store.readMeta(sessionId)));
      const meta = forkSession(ctx.store, sessionId, messageId);
      ctx.setActiveSessionId(meta.id);
      await ctx.ensureCapabilityService().discover();
      return { ...ctx.sessionsPayload(), session: ctx.sessionState(meta.id) };
    })
  );

  ctx.ipcMain.handle(
    "chat:sessions:select",
    ctx.wrap(async ({ sessionId }) => {
      ctx.requireSession(sessionId);
      ctx.setActiveSessionId(sessionId);
      await ctx.ensureCapabilityService().discover();
      return { ...ctx.sessionsPayload(), session: ctx.sessionState(sessionId) };
    })
  );

  ctx.ipcMain.handle(
    "chat:sessions:move",
    ctx.wrap(async ({ sessionId, projectId }) => {
      ctx.requireSession(sessionId);
      const targetProject = ctx.requireProject(projectId);
      const currentMeta = ctx.store.readMeta(sessionId);
      const wasActive = ctx.getActiveSessionId() === sessionId;
      const projectChanged = ctx.projectIdForMeta(currentMeta) !== targetProject.id;
      if (projectChanged) {
        // 옛 프로젝트에서 손으로 놓은 순서(order)는 새 프로젝트에서 뜻이 없으니 지운다(undefined는 저장 때 빠진다).
        const patch = { projectId: targetProject.id, order: undefined };
        // 대화가 프로젝트로 이동하면 항상 대상 프로젝트의 workspace를 상속합니다.
        // 채팅 단위 workspace는 설계에서 제거되었으므로 선택지가 없습니다.
        if (targetProject.workspace) {
          patch.workspace = targetProject.workspace;
          patch.permissionMode = defaultPermissionMode(
            targetProject.defaultPermissionMode,
            targetProject.workspace
          );
        } else {
          patch.workspace = null;
          patch.permissionMode = "chat";
        }
        ctx.store.updateMeta(sessionId, patch);
        // 대화가 다른 프로젝트로 옮겨지면, 이 대화에 연결된 결정/작업의 프로젝트 연결을 정리합니다.
        const workflowMove = ctx.ensureWorkflowStore();
        if (workflowMove) workflowMove.detachChatItems(sessionId);
        ctx.refreshRoomAgents(sessionId);
      }
      if (wasActive) {
        ctx.setActiveProjectId(targetProject.id);
        ctx.setActiveSessionId(sessionId);
      }
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      return {
        ...payload,
        session: wasActive ? ctx.sessionState(sessionId) : null,
      };
    })
  );

  ctx.ipcMain.handle(
    "chat:sessions:rename",
    ctx.wrap(async ({ sessionId, title }) => {
      ctx.requireSession(sessionId);
      ctx.store.renameSession(sessionId, title);
      return { ...ctx.sessionsPayload(), meta: publicMeta(ctx.store.readMeta(sessionId)) };
    })
  );

  ctx.ipcMain.handle(
    "chat:sessions:delete",
    ctx.wrap(async ({ sessionId }) => {
      ctx.requireSession(sessionId);
      // 실행을 멈추고 방을 치우기 전에 막는다. 저장소가 거절해도 그 정리는 이미 끝나 버린다.
      if (ctx.store.isSessionReadOnly(sessionId)) {
        throw new Error("이 대화는 더 새로운 버전의 Agora가 만든 것이라 읽기 전용입니다. 지울 수 없습니다.");
      }
      const room = ctx.rooms.get(sessionId);
      if (room) {
        room.stopAllSilently();
        // 실행이 실제로 끝나 로그 파일이 닫힐 때까지 기다린다. 열린 파일이 있으면
        // Windows에서 폴더를 옮기거나 지울 수 없어 삭제가 중간에 끊긴다.
        const deadline = Date.now() + 8000;
        while (room.liveRuns > 0 && Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        if (room.liveRuns > 0) {
          throw new Error("답변 중인 작업이 아직 끝나지 않아 삭제하지 못했습니다. 잠시 뒤 다시 시도해 주세요.");
        }
        // 실행이 끝나도 원본 로그 핸들은 잠시 더 열려 있다. 닫힐 때까지 기다린다.
        await waitForClosingRunLogs();
      }
      // 실패하면 던진다: 세션은 그대로 남고 화면에 오류가 보인다(좀비 세션 방지).
      ctx.store.deleteSession(sessionId);
      ctx.rooms.delete(sessionId);
      ctx.pendingAttachments.delete(sessionId);
      let nextId = ctx.getActiveSessionId();
      if (!nextId && !ctx.store.readOnly) {
        nextId = ctx.createSessionForProject().id;
      }
      if (nextId) ctx.setActiveSessionId(nextId);
      return { ...ctx.sessionsPayload(), session: nextId ? ctx.sessionState(nextId) : null };
    })
  );
}

module.exports = { registerProjectChannels };
