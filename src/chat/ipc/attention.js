"use strict";

// 주의 표시: 방이 일을 끝냈거나 실패했거나 승인·질문을 기다리면 방 메타의 attention에 남기고(사이드바가 읽는다),
// 채팅 창이 앞에 없을 때만 OS 알림 1건과 작업표시줄 깜박임을 낸다. 그 방을 열면 표시가 사라진다. 숫자 배지는 두지 않는다.
// 설정의 끄기 스위치(chatAttentionOn)는 OS 알림과 깜박임만 끈다. 사이드바 표시는 그대로다.
// 출처: CodePet src/main.js showChatAttentionNotification, src/chat/chat-ipc.js markAttention·clearAttention (0954842), MIT
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

// 마지막 답은 방이 쉬기 시작한 뒤에 붙고, 이어지는 다음 차례나 토론의 다음 턴이 곧 시작할 수 있다. 잠깐 기다렸다가 그때도 쉬고 있을 때만 끝났다고 본다.
const SETTLE_MS = 300;
const LABELS = Object.freeze({ done: "끝남", failed: "실패", approval: "승인 대기", question: "질문 대기" });
const BODIES = Object.freeze({
  done: "대화를 열어 확인해 주세요.",
  failed: "대화를 열어 확인해 주세요.",
  approval: "작업 승인을 기다리고 있습니다.",
  question: "질문에 답을 기다리고 있습니다.",
});

// 돌고 있는 실행도, 기다리는 차례도, 토론·오케스트레이션도, 답을 기다리는 카드도 없다.
function roomIsQuiet(room) {
  return room.activeRuns === 0 && room.isIdle() && !room.discussionActive && !room.discussionRequested
    && room.pendingApprovals.size === 0 && !room.hasPendingQuestion();
}

function createAttention(ctx) {
  // 방마다 마지막으로 띄운 알림. 같은 방의 새 알림은 앞의 것을 대신한다.
  const notices = new Map();

  function windowFocused() {
    const win = ctx.chatWindow;
    return Boolean(win && !win.isDestroyed() && win.isVisible?.() !== false && win.isFocused?.() && !win.isMinimized?.());
  }

  function notify(sessionId, kind, agentName) {
    if (ctx.options.chatAttentionOn?.() === false) return;
    try {
      const win = ctx.chatWindow;
      if (win && !win.isDestroyed()) win.flashFrame?.(true);
      const { Notification } = ctx.options.electron;
      if (!Notification || Notification.isSupported?.() === false) return;
      notices.get(sessionId)?.close();
      const title = ctx.store.readMeta(sessionId)?.title || "채팅";
      const notice = new Notification({
        title: `${title} · ${LABELS[kind]}`,
        body: agentName ? `${agentName} · ${BODIES[kind]}` : BODIES[kind],
      });
      notices.set(sessionId, notice);
      notice.once("click", () => ctx.openWindow());
      notice.once("close", () => { if (notices.get(sessionId) === notice) notices.delete(sessionId); });
      notice.show();
    } catch (error) {
      // 알림이 안 떠도 채팅은 그대로 간다.
      console.warn("[agora] 알림 표시 실패:", error?.message || error);
    }
  }

  function markAttention(sessionId, kind, agentName) {
    if (ctx.shuttingDown || !ctx.store?.hasSession(sessionId)) return;
    const focused = windowFocused();
    // 끝남·실패는 창이 그 방을 보여 주고 있으면 알릴 것이 없다. 승인·질문은 카드가 떠 있는 동안 표시가 방 상태를 따른다.
    if (focused && ctx.getActiveSessionId() === sessionId && (kind === "done" || kind === "failed")) return;
    if (ctx.store.setSessionAttention(sessionId, kind)) ctx.broadcast("chat:sessions-changed", ctx.sessionsPayload());
    if (!focused) notify(sessionId, kind, agentName);
  }

  // 방을 연 때와 창이 다시 앞으로 온 때. 승인·질문 카드가 아직 떠 있으면 그 표시는 방 상태라 남긴다. 바뀐 것이 있으면 true.
  function clearAttention(sessionId) {
    if (!sessionId || !ctx.store?.hasSession(sessionId)) return false;
    const room = ctx.rooms.get(sessionId);
    if (room && (room.pendingApprovals.size > 0 || room.hasPendingQuestion())) return false;
    try {
      return ctx.store.setSessionAttention(sessionId, null);
    } catch (error) {
      // 표시가 안 걷혀도 방은 열려야 하고(setActiveSessionId), 창 이벤트에서 예외가 새면 안 된다(focus).
      console.warn("[agora] 주의 표시 걷기 실패:", error?.message || error);
      return false;
    }
  }

  // 창이 다시 앞으로 올 때: 보고 있는 방의 표시를 걷고, 작업표시줄 깜박임을 멈춘다(Electron은 flashFrame(false)로 꺼야 멈춘다).
  function clearActiveAttention() {
    ctx.chatWindow?.flashFrame?.(false);
    if (clearAttention(ctx.getActiveSessionId())) ctx.broadcast("chat:sessions-changed", ctx.sessionsPayload());
  }

  // 방 이벤트를 주의 표시로 잇는다. on은 rooms.js의 이벤트 구독(리스너의 예외를 방 안으로 올리지 않는다).
  function watchAttention(room, sessionId, on) {
    const nameOf = (agentId) => room.findAgent(agentId)?.name || agentId || "";
    // 마지막 에이전트 답에서 모은 결과. 방이 쉬어지면 표시로 바뀐다.
    let outcome = null;
    let timer = null;
    let idleWait = false;
    let waiting = null;

    const settle = () => {
      clearTimeout(timer);
      timer = setTimeout(() => {
        timer = null;
        if (!outcome || ctx.shuttingDown) return;
        if (!roomIsQuiet(room)) {
          // 차례가 끝난 뒤의 뒷일(폴더 확인 등)이 길면 그 뒤로는 turn-state도 busy도 오지 않는다. 방이 쉬어질 때 다시 본다.
          // 토론 중이거나 카드를 기다리는 때는 그 끝의 이벤트가 다시 부른다.
          if (!room.isIdle() && !idleWait) {
            idleWait = true;
            room.waitForIdle().then(() => { idleWait = false; settle(); });
          }
          return;
        }
        const { failed, agentId } = outcome;
        outcome = null;
        try {
          markAttention(sessionId, failed ? "failed" : "done", nameOf(agentId));
        } catch (error) {
          console.warn("[agora] 주의 표시 실패:", error?.message || error);
        }
      }, SETTLE_MS);
      timer.unref?.();
    };

    on("message", (message) => {
      if (message.authorType !== "agent") return;
      outcome = { agentId: message.author, failed: Boolean(outcome?.failed || message.error) };
      settle();
    });
    // 쉬었다가 곧 이어지는 일(다음 에이전트·지휘 AI·토론의 다음 턴)이 있을 수 있으니, 방이 바빠지면 기다림을 접고 다시 쉴 때 센다.
    on("busy", (busy) => {
      if (busy) clearTimeout(timer);
      else if (outcome) settle();
    });
    // 토론은 마지막 턴이 끝난 뒤에 풀리고(discussionActive), 그때 busy가 다시 오지 않는다.
    on("turn-state", () => { if (outcome) settle(); });

    // 승인·질문을 기다리는 방은 그 상태를 그대로 따른다: 생기면 표시와 알림 1건, 모두 풀리면 표시를 거둔다.
    const syncWaiting = () => {
      const next = room.pendingApprovals.size > 0 ? "approval" : room.hasPendingQuestion() ? "question" : null;
      if (next === waiting) return;
      waiting = next;
      if (next) {
        const agentId = (next === "approval" ? room.pendingApprovalList() : room.pendingUserQuestionList())[0]?.agentId;
        markAttention(sessionId, next, nameOf(agentId));
      } else if (clearAttention(sessionId)) {
        ctx.broadcast("chat:sessions-changed", ctx.sessionsPayload());
      }
    };
    on("approval-wait", syncWaiting);
    on("user-question", syncWaiting);
  }

  return { watchAttention, clearAttention, clearActiveAttention };
}

module.exports = { createAttention };
