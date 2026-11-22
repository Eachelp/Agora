"use strict";

// 방 설정 채널: 작업 폴더, 권한, 오케스트레이터, 계속 부르기, 참가자 설정.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const { PERMISSION_MODES } = require("../chat-argv");
const { publicMeta } = require("./rooms");

function registerRoomSettingsChannels(ctx) {
  ctx.ipcMain.handle(
    "chat:workspace:choose",
    ctx.wrap(async ({ sessionId }) => {
      ctx.requireSession(sessionId);
      // 워크스페이스는 이제 프로젝트 단위입니다. 세션 호출은 프로젝트로 위임합니다.
      const project = ctx.projectForSession(ctx.store.readMeta(sessionId));
      if (!project) return { canceled: true };
      const workspace = await ctx.chooseWorkspace("프로젝트 워크스페이스 선택");
      if (!workspace) return { canceled: true };
      ctx.ensureProjectStore().updateProject(project.id, { workspace });
      ctx.syncProjectWorkspaceToSessions(project.id, workspace);
      return { meta: publicMeta(ctx.store.readMeta(sessionId)), ...ctx.sessionsPayload() };
    })
  );

  ctx.ipcMain.handle(
    "chat:workspace:pick",
    ctx.wrap(async () => {
      const workspace = await ctx.chooseWorkspace("폴더 선택");
      if (!workspace) return { canceled: true };
      return { workspace };
    })
  );

  ctx.ipcMain.handle(
    "chat:workspace:clear",
    ctx.wrap(async ({ sessionId }) => {
      ctx.requireSession(sessionId);
      // 프로젝트 단위 해제. 같은 프로젝트의 모든 세션 권한을 chat으로 되돌립니다.
      const project = ctx.projectForSession(ctx.store.readMeta(sessionId));
      if (project) {
        ctx.ensureProjectStore().updateProject(project.id, { workspace: null });
        ctx.syncProjectWorkspaceToSessions(project.id, null);
      }
      return { meta: publicMeta(ctx.store.readMeta(sessionId)), ...ctx.sessionsPayload() };
    })
  );

  ctx.ipcMain.handle(
    "chat:permission:set",
    ctx.wrap(async ({ sessionId, mode }) => {
      ctx.requireSession(sessionId);
      if (!PERMISSION_MODES.includes(mode)) throw new Error("알 수 없는 권한 모드입니다.");
      const meta = ctx.store.readMeta(sessionId);
      const workspace = ctx.canonicalWorkspaceForMeta(meta);
      if (mode !== "chat" && !workspace) {
        throw new Error("먼저 워크스페이스 폴더를 선택해 주세요.");
      }
      ctx.store.updateMeta(sessionId, { permissionMode: mode });
      ctx.refreshRoomAgents(sessionId);
      return { meta: publicMeta(ctx.store.readMeta(sessionId)) };
    })
  );

  ctx.ipcMain.handle(
    "chat:orchestrator:set",
    ctx.wrap(async ({ sessionId, enabled, leadId, leadModel, leadEffort, leadReadOnly }) => {
      ctx.requireSession(sessionId);
      const room = ctx.getRoom(sessionId);
      const meta = ctx.store.readMeta(sessionId);
      const nextEnabled = Boolean(enabled);
      const nextLeadId = nextEnabled ? (leadId || null) : null;
      if (nextEnabled) {
        const lead = room ? room.findAgent(nextLeadId) : null;
        if (!nextLeadId || !lead || !lead.available || lead.enabled === false) {
          throw new Error("지휘 AI로 쓸 수 있는 에이전트를 골라 주세요.");
        }
      }
      const current = meta.orchestrator || { enabled: false, leadId: null };
      // 모드를 끄거나 지휘 AI를 바꾸면 "모드 꺼짐"과 같은 정리 사유다(설계 §2.1) — 지금 진행 중인
      // 오케스트레이션이 있으면 끝낸다. 켜진 채로 같은 지휘 AI를 다시 보내는 것은 아무 일도 안 한다.
      const endsCurrent = current.enabled && (!nextEnabled || current.leadId !== nextLeadId);
      // 지휘 모델·노력·읽기 전용(2026-10-20 개정)은 지휘 차례에만 쓰이는 선택 설정이다. 생략하면 저장값을 유지하고,
      // 끄거나 지휘 AI를 바꾸면 모델·노력을 비운다(그 공급자의 목록에 없을 수 있다). 바꿔도 진행 중인 오케스트레이션은
      // 끝내지 않는다 — 다음 지휘 차례부터 적용된다.
      const lead = nextEnabled
        ? ctx.resolveLeadSettings({ current, nextLeadId, leadModel, leadEffort, leadReadOnly, room })
        : { model: null, effort: null, readOnly: false };
      ctx.store.updateMeta(sessionId, {
        orchestrator: {
          enabled: nextEnabled,
          leadId: nextLeadId,
          ...(lead.model ? { leadModel: lead.model } : {}),
          ...(lead.effort ? { leadEffort: lead.effort } : {}),
          ...(lead.readOnly ? { leadReadOnly: true } : {}),
        },
      });
      if (room) {
        room.setMeta(ctx.roomMeta(ctx.store.readMeta(sessionId)));
        if (endsCurrent && room.orchestration) {
          room.endOrchestration(
            !nextEnabled
              ? "오케스트레이터 모드를 꺼서 오케스트레이션을 끝냅니다. 지금까지의 결과는 위에 있습니다."
              : "지휘 AI를 바꿔서 오케스트레이션을 끝냅니다. 지금까지의 결과는 위에 있습니다."
          );
        }
      }
      return { meta: publicMeta(ctx.store.readMeta(sessionId)) };
    })
  );

  ctx.ipcMain.handle(
    "chat:keep-calling:set",
    ctx.wrap(async ({ sessionId, enabled }) => {
      ctx.requireSession(sessionId);
      ctx.store.updateMeta(sessionId, { keepCalling: Boolean(enabled) });
      const room = ctx.getRoom(sessionId);
      if (room) room.setMeta(ctx.roomMeta(ctx.store.readMeta(sessionId)));
      return { meta: publicMeta(ctx.store.readMeta(sessionId)) };
    })
  );

  ctx.ipcMain.handle(
    "chat:agent:configure",
    ctx.wrap(async ({ sessionId, agentId, patch }) => {
      ctx.requireSession(sessionId);
      const service = ctx.ensureCapabilityService();
      const record = service.getRecord(agentId);
      if (!record) throw new Error("알 수 없는 에이전트입니다.");
      const meta = ctx.store.readMeta(sessionId);
      const current = meta.agents?.[agentId] || {};
      const next = { ...current };
      if (typeof patch?.enabled === "boolean") next.enabled = patch.enabled;
      if (typeof patch?.model === "string") next.model = patch.model.slice(0, 64);
      if (typeof patch?.effort === "string") next.effort = patch.effort.slice(0, 16);
      if (typeof patch?.autoApprove === "boolean") {
        if (patch.autoApprove && meta.permissionMode !== "workspace-write") {
          throw new Error("자동 승인은 워크스페이스 쓰기 권한에서만 켤 수 있습니다.");
        }
        next.autoApprove = patch.autoApprove;
      }
      ctx.store.updateMeta(sessionId, { agents: { ...meta.agents, [agentId]: next } });
      ctx.refreshRoomAgents(sessionId);
      return { meta: publicMeta(ctx.store.readMeta(sessionId)) };
    })
  );
}

module.exports = { registerRoomSettingsChannels };
