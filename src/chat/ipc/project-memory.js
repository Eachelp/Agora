"use strict";

// 프로젝트 기억: 열린 방의 기억·작업 기록 문맥 새로 고침, AnchorMind 기억 불러오기와 남기기,
// 기록 담당 요약 저장.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const { parseRecorderOutput } = require("../../agora/recorder-output");

function createProjectMemory(ctx) {
  function refreshMemoryForProject(projectId) {
    for (const [sessionId] of ctx.rooms) {
      const meta = ctx.store.readMeta(sessionId);
      if (ctx.projectIdForMeta(meta) === projectId) ctx.refreshRoomAgents(sessionId);
    }
  }

  // Refresh open rooms' workflow context after decision/task changes.
  function refreshWorkflowForProject(projectId) {
    for (const [sessionId] of ctx.rooms) {
      const meta = ctx.store.readMeta(sessionId);
      if (ctx.projectIdForMeta(meta) === projectId) ctx.refreshRoomAgents(sessionId);
    }
  }

  // 기억을 쓰는 프로젝트인가. 방 정보(roomMeta)에 담지 않고 쓸 때마다 읽는다: 설정 창의 켜기·끄기는 방을 다시 만들지 않는다.
  function anchorMindProject(projectId) {
    if (!ctx.anchorMind?.status().enabled || ctx.store?.readOnly) return null;
    const project = ctx.ensureProjectStore()?.getProject(projectId);
    return project?.anchorMindEnabled === true && !project.readOnly ? project : null;
  }

  function requireAnchorMindProject(projectId) {
    const project = ctx.requireProject(projectId);
    if (!anchorMindProject(project.id)) {
      throw new Error("이 프로젝트에서는 AnchorMind 기억을 쓸 수 없습니다. 설정의 기억 애드온과 프로젝트 설정을 확인해 주세요.");
    }
    return project;
  }

  // 방이 사용자 메시지마다 한 번 부른다(같은 메시지로 이어진 차례는 방이 결과를 다시 쓴다). 꺼져 있으면 방 정보를
  // 읽기 전에 동기로 null — 방은 Promise를 받았을 때만 기다리므로 차례 순서가 지금과 같다. 꺼진 서버는 입구가 켠다.
  function recallAnchorMemory(sessionId, text) {
    if (!ctx.anchorMind.status().enabled || !String(text || "").trim()) return null;
    const project = anchorMindProject(ctx.store.readMeta(sessionId)?.projectId);
    return project ? ctx.anchorMind.recall({ projectId: project.id, text }) : null;
  }

  // 기록관 요약·확정된 결정·AI가 고른 기억을 AnchorMind에도 남긴다. 기다리지 않고, 실패해도 다시 보내지 않는다(같은 기억이 두 번
  // 저장되지 않게). 안내는 방마다 한 번만, 그 방에서 저장이 다시 성공하면 또 알린다.
  function rememberInBackground(projectId, memory, sessionId) {
    if (!anchorMindProject(projectId)) return;
    const roomId = sessionId || ctx.getActiveSessionId(projectId);
    const noticeKey = `anchormind:${roomId}`;
    ctx.anchorMind.remember(projectId, memory).then(() => ctx.saveFailureNoticed.delete(noticeKey), (error) => {
      // AI가 고른 기억(agora-r- 키)이 짧다고 입구가 거절하면(검증 거절에는 실패 종류 kind가 없다) 사람이 할 일이 없어 알리지 않는다.
      const chosen = memory.idempotencyKey.startsWith("agora-r-");
      if (ctx.saveFailureNoticed.has(noticeKey) || (chosen && !error?.kind)) return;
      const what = chosen ? "AI가 고른 기억" : memory.type === "episode" ? "토론 요약" : "확정한 결정";
      const delivered = ctx.showSystemNotice(`AnchorMind에 ${what}을 저장하지 못했습니다. 자동으로 다시 보내지 않습니다. (${error?.message || error})`, roomId);
      if (delivered) ctx.saveFailureNoticed.add(noticeKey);
    });
  }

  // 사람이 확정한 결정만 남긴다(후보를 남기면 거부된 결정이 기억에 남는다). 결정마다 고정 키라 다시 보내도 한 번만 저장된다.
  function rememberDecision(projectId, decision) {
    rememberInBackground(projectId, {
      type: "decision",
      content: decision.title ? `${decision.title}: ${decision.content}` : decision.content,
      idempotencyKey: `agora-d-${decision.id}`,
    });
  }

  // AI가 기억을 쓰는 차례의 답 끝에 고른 기억(방이 REMEMBER 줄을 읽어 넘긴다). 메시지와 줄 순서로 키를 정해 한 번만 저장된다.
  function rememberChosen(sessionId, items, messageId) {
    const projectId = ctx.store.readMeta(sessionId)?.projectId;
    items.forEach((item, index) => rememberInBackground(projectId, { ...item, idempotencyKey: `agora-r-${messageId}-${index}` }, sessionId));
  }

  function saveRecorderOutput(projectId, content, title, options = {}) {
    // 읽기 전용 저장소에서는 기록관 자동 저장도 Memory Bank·작업 기록에 쓰지 않습니다.
    if (ctx.store && ctx.store.readOnly) return null;
    const memory = ctx.ensureMemoryStore();
    if (!memory || !content) return null;
    const { chatId = null, recorderAgentId = null, runId = null } = options;
    const parsed = parseRecorderOutput(content);
    const entry = memory.append(projectId, {
      source: "agent",
      status: "draft",
      title,
      content: parsed.summary,
    });
    if (entry) {
      refreshMemoryForProject(projectId);
    }
    const workflow = ctx.ensureWorkflowStore();
    if (workflow) {
      try {
        for (const decision of parsed.decisions) {
          workflow.createDecision({
            projectId,
            title: decision.title,
            content: decision.content,
            chatId,
            messageIds: decision.messageIds,
            status: "proposed",
            origin: "recorder",
            recorderAgentId,
            runId,
          });
        }
        for (const action of parsed.nextActions) {
          workflow.createTask({
            projectId,
            title: action.title,
            description: action.description,
            chatId,
            status: "proposed",
            origin: "recorder",
            recorderAgentId,
            runId,
          });
        }
      } catch (error) {
        // 요약 저장 자체는 유지하되, 후보 등록 실패는 조용히 넘기지 않고 로그로 남깁니다.
        if (entry) console.error("[Agora] 기록관 후보 등록 실패:", error && (error.message || error));
      }
    }
    if (entry) ctx.broadcast("chat:sessions-changed", ctx.sessionsPayload());
    return entry;
  }

  return {
    refreshMemoryForProject,
    refreshWorkflowForProject,
    anchorMindProject,
    requireAnchorMindProject,
    recallAnchorMemory,
    rememberInBackground,
    rememberDecision,
    rememberChosen,
    saveRecorderOutput,
  };
}

module.exports = { createProjectMemory };
