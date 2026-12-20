"use strict";

// 대화방(ChatRoom) 만들기와 방 상태: 방 정보 계산, 참가자 구성, 방 이벤트를 저장소·화면에 잇기,
// 화면에 보낼 대화 상태. 토론이 끝난 뒤의 기록 담당 차례는 project-memory.js에 있다.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const { UNCATEGORIZED_PROJECT_ID } = require("../../agora/project-store");
const { roomAgentsFromCapabilities } = require("../chat-agents");
const { ChatRoom } = require("../chat-room");
const { createCliSessions } = require("../cli-sessions");
const { createRoomQuestionTool } = require("../user-question-run");
const { publicAttachment } = require("./attachments");
const { publicSkill } = require("../chat-skills");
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

// 화면으로 가는 메시지의 스킬에는 칩에 필요한 칸만 둔다. 지침 본문과 스킬 폴더 경로(block)는 main과 대화 기록에만 있다.
function withPublicSkills(message) {
  return message.skills ? { ...message, skills: message.skills.map(publicSkill) } : message;
}

function createRooms(ctx) {
  function buildRoomAgents(meta) {
    const records = ctx.ensureCapabilityService();
    // 방 권한을 지원하지 않는 참가자는 빠진다(chat-agents.js). 권한을 바꾸면 refreshRoomAgents로 다시 만든다.
    const permissionMode = meta?.permissionMode || "chat";
    // 탐지된 레코드 전부가 참가자다(API 모드 Gemini도 agy 자리에 있다). getRecords가 없는 탐지 서비스(시험의 가짜)는 defs를 돈다.
    if (typeof records.getRecords === "function") {
      return roomAgentsFromCapabilities(records.getRecords(), meta?.agents || {}, permissionMode);
    }
    const discovered = [];
    for (const def of records.defs) {
      const record = records.getRecord(def.id);
      if (record) discovered.push(record);
    }
    return roomAgentsFromCapabilities(discovered, meta?.agents || {}, permissionMode);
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
      // 누적 요약(Memory Bank 꼬리)은 AnchorMind 프로젝트만 싣는다(설계 8.1). 내장·끔에는 없다.
      memoryContext: memory && project && ctx.memoryModeOf(project.id) === "anchormind" ? memory.readForPrompt(project.id) : "",
      rulesContext: memory && project ? memory.readRules(project.id) : "",
      workflowContext: project ? ctx.buildWorkflowContext(project.id) : "",
      orchestrator: meta?.orchestrator || { enabled: false, leadId: null },
      keepCalling: Boolean(meta?.keepCalling),
    };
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
      // 설정 스위치가 없으면 옵션 자체를 넘기지 않는다(기존 시험의 방은 그대로).
      ...(ctx.options.cliSessionsOn ? { cliSessions: createCliSessions({ store: ctx.store, roomId: sessionId, isOn: ctx.options.cliSessionsOn }) } : {}),
      // 입구도 내장 기억 스위치도 없으면 옵션 자체를 넘기지 않는다(기존 시험의 방은 그대로). 방식은 부를 때마다 고른다(설계 9.3).
      ...(ctx.anchorMind || ctx.options.builtinMemoryOn ? {
        recallMemory: (text) => ctx.recallMemoryFor(sessionId, text),
        rememberMemory: (items, { messageId, changedFiles }) => ctx.rememberMemoryFor(sessionId, items, messageId, changedFiles),
        // 방은 전역 스위치·프로젝트 칸을 모른다. 토론이 받아 둔 기억을 쓰기 전에 지금도 기억을 쓰는 방인지 묻는 데 쓴다.
        memoryOn: () => ctx.memoryModeOf(ctx.projectIdForMeta(ctx.store.readMeta(sessionId))) !== "off",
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
      const outbound = withPublicSkills(message.attachments
        ? { ...message, attachments: message.attachments.map(publicAttachment) }
        : message);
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
    // 끝남·실패·승인 대기·질문 대기는 방 메타의 attention으로 남고 OS 알림으로 이어진다(attention.js).
    ctx.watchAttention(room, sessionId, on);
    on("busy", syncRoomStatus);
    on("approval-wait", syncRoomStatus);
    // 질문이 생기거나 처리되면 사이드바의 '질문 대기' 표시도 맞춘다(승인 대기와 같은 방식).
    on("user-question", syncRoomStatus);

    ctx.rooms.set(sessionId, room);
    // 지난번에 앱 종료로 끊긴 토론 기록이 있으면 이 대화를 연 지금 한 번 더 만든다.
    const pendingRecord = session.meta.pendingDiscussionRecord;
    if (pendingRecord && !ctx.store.readOnly && !ctx.shuttingDown) {
      setImmediate(() => {
        if (!ctx.shuttingDown) ctx.recordDiscussion(sessionId, pendingRecord).catch((error) => console.warn("[agora] 토론 기록 재시도 실패:", error?.message || error));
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
      messages: room.messages.map((message) => withPublicSkills({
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
    getRoom,
    refreshRoomAgents,
    sessionState,
  };
}

module.exports = { createRooms, publicMeta };
