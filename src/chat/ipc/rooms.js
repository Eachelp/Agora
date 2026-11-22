"use strict";

// 대화방(ChatRoom) 만들기와 방 상태: 방 정보 계산, 참가자 구성, 방 이벤트를 저장소·화면에 잇기,
// 토론 기록 차례, 화면에 보낼 대화 상태.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const { UNCATEGORIZED_PROJECT_ID, resolveRecordTarget } = require("../../agora/project-store");
const { roomAgentsFromCapabilities } = require("../chat-agents");
const { ChatRoom } = require("../chat-room");
const { createRoomQuestionTool } = require("../user-question-run");
const { publicAttachment } = require("./attachments");
const { maxRunSeq } = require("./run-logs");

// 질문 이벤트(방의 user-question)를 대화 기록에 남길 때의 종류. 상태마다 한 줄씩 쌓이고,
// 다시 켤 때는 질문별 마지막 줄이 그 질문의 상태다(chat-store readUserQuestions).
const QUESTION_EVENT_KINDS = Object.freeze({
  pending: "user_question_requested",
  submitting: "user_answer_submitted",
  answered: "user_answer_delivered",
  cancelled: "user_question_cancelled",
  interrupted: "user_question_interrupted",
});

function publicMeta(meta) {
  if (!meta) return null;
  return {
    id: meta.id,
    title: meta.title,
    projectId: meta.projectId || UNCATEGORIZED_PROJECT_ID,
    workspace: meta.workspace || null,
    permissionMode: meta.permissionMode || "chat",
    agents: meta.agents || {},
    status: meta.status || "idle",
    readOnly: Boolean(meta.readOnly),
    orchestrator: meta.orchestrator || { enabled: false, leadId: null },
    keepCalling: Boolean(meta.keepCalling),
  };
}

function createRooms(ctx) {
  function buildRoomAgents(meta) {
    const records = ctx.ensureCapabilityService();
    const discovered = [];
    for (const def of records.defs) {
      const record = records.getRecord(def.id);
      if (record) discovered.push(record);
    }
    return roomAgentsFromCapabilities(discovered, meta?.agents || {});
  }

  function projectForSession(meta) {
    const projects = ctx.ensureProjectStore();
    return projects?.getProject(ctx.projectIdForMeta(meta)) || null;
  }

  function canonicalWorkspaceForMeta(meta) {
    const project = projectForSession(meta);
    return project?.workspace || null;
  }

  function roomMeta(meta) {
    const project = projectForSession(meta);
    const memory = ctx.ensureMemoryStore();
    return {
      permissionMode: meta?.permissionMode || "chat",
      workspace: canonicalWorkspaceForMeta(meta),
      projectContext: project?.context || "",
      memoryContext: memory && project ? memory.readForPrompt(project.id) : "",
      rulesContext: memory && project ? memory.readRules(project.id) : "",
      workflowContext: project ? ctx.buildWorkflowContext(project.id) : "",
      orchestrator: meta?.orchestrator || { enabled: false, leadId: null },
      keepCalling: Boolean(meta?.keepCalling),
    };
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
    const room = getRoom(sessionId);
    const meta = ctx.store.readMeta(sessionId);
    const project = projectForSession(meta);
    if (!room || !project) return { ok: false, error: "토론 프로젝트를 찾을 수 없습니다." };
    // 기록 담당을 정한 프로젝트에서만 기록한다(recordAgent, 없으면 옛 recorder→review 역할).
    const recorder = resolveRecordTarget(project, room.enabledAgents());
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
      const entry = ctx.saveRecorderOutput(project.id, result.text, "토론 요약 초안", {
        chatId: sessionId,
        recorderAgentId: recorder.agent?.id || null,
      });
      if (entry) {
        setPendingDiscussionRecord(sessionId, null);
        // 기록관 요약은 AnchorMind에도 남긴다. 같은 토론을 다시 기록해도 한 번만 저장되게 토론마다 고정 키를 쓴다.
        ctx.rememberInBackground(project.id, {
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

  function getRoom(sessionId) {
    if (ctx.rooms.has(sessionId)) return ctx.rooms.get(sessionId);
    if (!ctx.ensureStore()) return null;
    const session = ctx.store.getSession(sessionId);
    if (!session) return null;

    const room = new ChatRoom({
      sessionId,
      agents: buildRoomAgents(session.meta),
      initialMessages: session.messages,
      runSeqStart: maxRunSeq(ctx.store, sessionId, session.messages),
      runAgent: ctx.options.runAgent || ctx.makeRunAgent(sessionId),
      prepareAgent: ctx.options.prepareAgent,
      meta: roomMeta(session.meta),
      // 실행 중 질문(ask_user) 도구. CLI가 셸 래퍼로 설치됐는지는 방이 모르므로 여기서 알려 준다.
      questionTool: createRoomQuestionTool({
        broker: ctx.ensureQuestionBroker(),
        sessionId,
        needsShellOf: (agent) => ctx.ensureCapabilityService().getRecord(agent.id)?.needsShell,
      }),
      initialQuestions: ctx.store.readUserQuestions(sessionId),
      // 입구가 없으면 옵션 자체를 넘기지 않는다(기존 시험의 방은 그대로).
      ...(ctx.anchorMind ? {
        recallMemory: (text) => ctx.recallAnchorMemory(sessionId, text),
        rememberMemory: (items, { messageId }) => ctx.rememberChosen(sessionId, items, messageId),
        // 방은 전역 스위치·프로젝트 칸을 모른다. 토론이 받아 둔 기억을 쓰기 전에 지금도 기억을 쓰는 방인지 묻는 데 쓴다.
        memoryOn: () => Boolean(ctx.anchorMindProject(ctx.store.readMeta(sessionId)?.projectId)),
      } : {}),
    });

    // 방 이벤트 리스너에서 난 예외는 emit한 방 코드(턴 시작·승인 카드·중지)로 올라가 응답을
    // 삼키거나 중지를 막는다. 저장소·화면 쓰기 실패는 기록만 남기고 방에는 올리지 않는다.
    const on = (event, listener) => room.on(event, (...args) => {
      try {
        listener(...args);
      } catch (error) {
        console.warn(`[agora] 방 이벤트(${event}) 처리 실패:`, error?.message || error);
      }
    });

    on("message", (message) => {
      // 저장이 실패해도 예외를 방 안쪽(토론·턴 진행)으로 올리지 않는다. 올리면 토론 플래그가
      // 남아 대화가 멈춘다. 대신 화면에는 그대로 보여 주고, 저장 실패는 알림으로 알린다.
      try {
        ctx.store.appendEvent(sessionId, { kind: "message", message });
        ctx.saveFailureNoticed.delete(sessionId);
      } catch (error) {
        console.warn("[agora] 대화 기록 저장 실패:", error?.message || error);
        // 받은 창이 없으면(닫힘·펫 모드) 알린 것으로 치지 않는다. 다음 실패 때 다시 알린다.
        if (!ctx.saveFailureNoticed.has(sessionId)) {
          const delivered = ctx.showSystemNotice(`대화 기록을 디스크에 저장하지 못했습니다. 방금 메시지는 다시 열면 보이지 않을 수 있습니다. (${error?.message || error})`, sessionId);
          if (delivered) ctx.saveFailureNoticed.add(sessionId);
        }
      }
      let claudeObservationChanged = false;
      try {
        claudeObservationChanged = ctx.rememberClaudeResolvedModel(message);
      } catch (error) {
        console.warn("[agora] Claude 모델 확인값 저장 실패:", error?.message || error);
      }
      // renderer로는 첨부 내부 레코드(fileName/sha256)를 제거한 사본만 보냅니다.
      const outbound = message.attachments
        ? { ...message, attachments: message.attachments.map(publicAttachment) }
        : message;
      ctx.broadcast("chat:message", { sessionId, message: outbound });
      ctx.broadcast("chat:sessions-changed", ctx.sessionsPayload());
      if (claudeObservationChanged) {
        // 실행 id는 계속 fable/opus/sonnet 별칭을 쓰고, 표시명만 방금 확인한 실제
        // 버전으로 갱신합니다. 모델 카탈로그 자체가 바뀐 것은 아니므로 알림 토스트는
        // 띄우지 않습니다.
        const service = ctx.ensureCapabilityService();
        if (typeof service?.discover === "function") {
          void Promise.resolve(service.discover())
            .then((records) => {
              if (!ctx.shuttingDown) ctx.publishProviders(records);
            })
            .catch((error) => {
              console.warn("[agora] Claude 모델 표시명 갱신 실패:", error?.message || error);
            });
        }
      }
    });
    on("typing", (payload) => ctx.broadcast("chat:typing", { sessionId, ...payload }));
    on("turn-state", (payload) => ctx.broadcast("chat:turn-state", { sessionId, ...payload }));
    // 오케스트레이션 상태(라운드·실행 횟수, 설계 §(5)) — turnState()의 기존 모양은 바꾸지 않고 별도로 낸다.
    on("orchestration", (orchestration) => ctx.broadcast("chat:orchestration", { sessionId, orchestration }));
    on("reset", () => ctx.broadcast("chat:reset", { sessionId }));
    on("run-event", (payload) => ctx.broadcast("chat:run-event", { sessionId, ...payload }));
    on("agents", (agents) => ctx.broadcast("chat:agents", { sessionId, agents }));
    // room.setMeta가 요청자 없이(예: refreshRoomAgents의 지휘 AI 자동 꺼짐) 불려도 화면이 머리줄
    // 칩·안내문을 다시 그릴 수 있게 최신 meta를 밀어 준다(store가 이미 갱신된 뒤라 다시 읽기만 한다).
    on("meta", () => ctx.broadcast("chat:meta", { sessionId, meta: publicMeta(ctx.store.readMeta(sessionId)) }));
    on("approval-request", (payload) => ctx.broadcast("chat:approval-request", { sessionId, ...payload }));
    on("approval-resolved", (payload) => ctx.broadcast("chat:approval-resolved", { sessionId, ...payload }));
    // 질문 기록은 저장이 실패해도 화면에는 그대로 알린다. 저장 실패는 방(실행·답)으로 올리지 않고 알림으로만 알린다.
    const persistQuestion = (question) => {
      const noticeKey = `question:${sessionId}`;
      try {
        ctx.store.appendEvent(sessionId, { kind: QUESTION_EVENT_KINDS[question.status] || "user_question_interrupted", question });
        ctx.saveFailureNoticed.delete(noticeKey);
      } catch (error) {
        console.warn("[agora] 질문 기록 저장 실패:", error?.message || error);
        if (!ctx.saveFailureNoticed.has(noticeKey)) {
          const delivered = ctx.showSystemNotice(`질문과 답을 디스크에 저장하지 못했습니다. 다시 열면 방금 질문이 보이지 않을 수 있습니다.`, sessionId);
          if (delivered) ctx.saveFailureNoticed.add(noticeKey);
        }
      }
    };
    on("user-question", (question) => {
      persistQuestion(question);
      ctx.broadcast("chat:user-question", { sessionId, question });
    });
    // 앱을 다시 켜기 전에 답을 기다리던 질문은 방이 '중단됨'으로 돌려놓았다. 그 줄도 기록에 남긴다.
    for (const question of room.interruptedOnLoad) persistQuestion(question);
    room.announceInterruptedQuestions();
    // 승인 카드를 기다리는 방은 실행 중 턴이 없어도 일하는 중이다. 다른 방을 보고 있어도
    // 사이드바에 표시가 남도록 상태를 함께 센다.
    const syncRoomStatus = () => {
      if (ctx.shuttingDown) return;
      const writeStatus = () => {
        const working = room.activeRuns > 0 || room.pendingApprovals.size > 0 || room.hasPendingQuestion();
        ctx.store.setSessionStatus(sessionId, working ? "running" : "idle");
      };
      try {
        writeStatus();
      } catch (error) {
        // 저장이 한 번 실패해도 디스크에 'running'이 남아 다시 켠 뒤 "앱 종료로 중단" 안내가 잘못 뜨지
        // 않게, 잠시 뒤 지금 상태로 한 번 더 쓰고 사이드바도 맞춘다. 이번 예외는 on()이 기록만 남긴다.
        setTimeout(() => {
          if (ctx.shuttingDown) return;
          try {
            writeStatus();
            ctx.broadcast("chat:sessions-changed", ctx.sessionsPayload());
          } catch (retryError) {
            console.warn("[agora] 대화 상태 저장 재시도 실패:", retryError?.message || retryError);
          }
        }, 500).unref?.();
        throw error;
      } finally {
        ctx.broadcast("chat:sessions-changed", ctx.sessionsPayload());
      }
    };
    on("busy", syncRoomStatus);
    on("approval-wait", syncRoomStatus);
    // 질문이 생기거나 처리되면 사이드바의 '질문 대기' 표시도 맞춘다(승인 대기와 같은 방식).
    on("user-question", syncRoomStatus);

    ctx.rooms.set(sessionId, room);
    // 지난번에 앱 종료로 끊긴 토론 기록이 있으면 이 대화를 연 지금 한 번 더 만든다.
    const pendingRecord = session.meta.pendingDiscussionRecord;
    if (pendingRecord && !ctx.store.readOnly && !ctx.shuttingDown) {
      setImmediate(() => {
        if (!ctx.shuttingDown) recordDiscussion(sessionId, pendingRecord).catch((error) => console.warn("[agora] 토론 기록 재시도 실패:", error?.message || error));
      });
    }
    return room;
  }

  function refreshRoomAgents(sessionId) {
    const room = ctx.rooms.get(sessionId);
    if (!room || !ctx.store) return;
    const meta = ctx.store.readMeta(sessionId);
    room.setAgents(buildRoomAgents(meta));
    if (meta) room.setMeta(roomMeta(meta));
    // 지휘 AI가 비활성화되거나 CLI를 찾지 못하게 되면, 일반 모드로 돌아가는 길이 막히지 않도록
    // 모드를 스스로 끈다(원칙: 일반 모드로 돌아가는 것은 어떤 상태에서도 막히면 안 된다).
    const orchestrator = meta?.orchestrator;
    if (orchestrator?.enabled && orchestrator.leadId) {
      const lead = room.findAgent(orchestrator.leadId);
      if (!lead || !lead.available || lead.enabled === false) {
        const notice = `지휘 AI @${orchestrator.leadId}를 쓸 수 없어 오케스트레이터 모드를 껐습니다.`;
        if (room.orchestration) room.endOrchestration(notice);
        else room.appendSystem(notice);
        ctx.store.updateMeta(sessionId, { orchestrator: { enabled: false, leadId: null } });
        room.setMeta(roomMeta(ctx.store.readMeta(sessionId)));
      }
    }
  }

  function sessionState(sessionId) {
    const room = getRoom(sessionId);
    const meta = ctx.store?.readMeta(sessionId);
    if (!room || !meta) return null;
    // 기억을 쓰는 방을 열면 AnchorMind를 미리 깨운다. 처음 켜는 데 7~26초가 걸려 차례는 기다리지 않는다.
    if (ctx.anchorMindProject(meta.projectId)) ctx.anchorMind.ensureStarted();
    return {
      meta: publicMeta(meta),
      agents: room.publicAgents(),
      messages: room.messages.map((message) => ({
        ...message,
        attachments: (message.attachments || []).map(publicAttachment),
      })),
      typing: room.state().typing,
      turnState: room.turnState(),
      // 라운드·실행 횟수만(§(5)) — 일시 정지 표시는 화면이 pendingApprovals/userQuestions에서 계산한다(§(9)).
      orchestration: room.orchestrationSnapshot(),
      // 창이 닫혀 있던 사이 온 승인 요청도 창이 다시 붙을 때 이 목록으로 되살아난다.
      pendingApprovals: room.pendingApprovalList().map((approval) => ({ sessionId, ...approval })),
      // 답을 기다리는 질문(창이 다시 붙을 때 되살아난다)과, 끝난 것·중단된 것을 포함한 질문 기록 전체.
      pendingQuestions: room.pendingUserQuestionList(),
      userQuestions: room.userQuestionList(),
      pendingAttachments: [...ctx.pendingFor(sessionId).values()].map(publicAttachment),
    };
  }

  return {
    projectForSession,
    canonicalWorkspaceForMeta,
    roomMeta,
    recordDiscussion,
    getRoom,
    refreshRoomAgents,
    sessionState,
  };
}

module.exports = { createRooms, publicMeta };
