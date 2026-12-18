"use strict";

// 프로젝트 기억: 열린 방의 기억·작업 기록 문맥 새로 고침, AnchorMind 기억 불러오기와 남기기,
// 토론이 끝난 뒤의 기록 담당 차례, 기록 담당 요약 저장.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const { resolveRecordTarget } = require("../../agora/project-store");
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

  // 아직 끝나지 않은 토론 기록의 표식. 기록 턴이 앱 종료로 끊기면 표식이 남아, 그 대화를 다음에 열 때 한 번 더 만든다.
  // 대화마다 하나만 둔다(토론이 연달아 끝나도 가장 최근 것만 다시 만든다).
  function setPendingDiscussionRecord(sessionId, discussionId) {
    try {
      const next = discussionId || null;
      if (ctx.store && !ctx.store.readOnly && (ctx.store.readMeta(sessionId)?.pendingDiscussionRecord || null) !== next) {
        ctx.store.updateMeta(sessionId, { pendingDiscussionRecord: next });
      }
    } catch (error) {
      console.warn("[agora] 토론 기록 표식 저장 실패:", error?.message || error);
    }
  }

  async function recordDiscussion(sessionId, discussionId) {
    const room = ctx.getRoom(sessionId);
    const meta = ctx.store.readMeta(sessionId);
    const project = ctx.projectForSession(meta);
    if (!room || !project) return { ok: false, error: "토론 프로젝트를 찾을 수 없습니다." };
    // 기록 담당을 정한 프로젝트에서만 기록한다(recordAgent, 없으면 옛 recorder→review 역할).
    // 기록은 방 권한과 상관없이 대화만으로 돈다. 그 차례를 맡을 수 없는 담당(CLI 모드 Gemini)은 쓸 수 없는 담당처럼 건너뛴다.
    const capabilities = ctx.ensureCapabilityService();
    const candidates = room.enabledAgents().filter((agent) => capabilities.getRecord(agent.id)?.permissions?.chat?.supported !== false);
    const recorder = resolveRecordTarget(project, candidates);
    // 기록할 필요가 없거나 할 수 없는 경우는 표식을 남기지 않는다(다시 시도해도 같다).
    if (!recorder) {
      setPendingDiscussionRecord(sessionId, null);
      return { ok: false, error: "이 프로젝트는 토론 자동 기록을 쓰지 않거나, 담당 에이전트를 사용할 수 없습니다." };
    }
    // 방 전체가 아니라 끝난 그 토론의 구간만 기록 근거로 쓴다.
    const range = room.discussionRecordOf(discussionId);
    if (!range.ok) {
      setPendingDiscussionRecord(sessionId, null);
      return range;
    }
    setPendingDiscussionRecord(sessionId, discussionId);
    // 토론 기록은 대화를 읽는 일반 턴으로 실행하고 출력 형식만 기록 계약을 씁니다.
    const result = await room.scheduleResponse(recorder.agent, {
      discussionSummary: { record: true, discussionId },
      discussionSummaryMessages: range.messages,
      agentConfig: recorder.agentConfig,
    });
    if (result?.ok && result.text) {
      const entry = saveRecorderOutput(project.id, result.text, "토론 요약 초안", {
        chatId: sessionId,
        recorderAgentId: recorder.agent?.id || null,
      });
      if (entry) {
        setPendingDiscussionRecord(sessionId, null);
        // 기록관 요약은 AnchorMind에도 남긴다. 같은 토론을 다시 기록해도 한 번만 저장되게 토론마다 고정 키를 쓴다.
        rememberInBackground(project.id, {
          type: "episode", content: entry.content, idempotencyKey: `agora-e-${discussionId}`,
        }, sessionId);
        return { ok: true, entry };
      }
    }
    // 앱이 끝나는 중이면 표식을 남겨 다음에 다시 만든다. 그 밖의 실패(중지·실행 오류)는 다시 시도하지 않고 알린다.
    if (ctx.shuttingDown) return { ok: false, error: "앱 종료로 토론 기록이 끊겼습니다." };
    setPendingDiscussionRecord(sessionId, null);
    try {
      room.appendSystem("토론 자동 기록을 만들지 못했습니다. 필요하면 토론의 '결론 종합하기'로 요약을 받아 메모리에 직접 남겨 주세요.");
    } catch {
      // 안내를 남기지 못해도 기록 실패 처리는 그대로 끝낸다.
    }
    return { ok: false, error: "기록관이 요약을 만들지 못했습니다." };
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
    recordDiscussion,
    saveRecorderOutput,
  };
}

module.exports = { createProjectMemory };
