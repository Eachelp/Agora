"use strict";

// 방의 질문과 승인: AI가 실행 중에 사용자에게 묻는 질문 카드, 도구 승인 요청, 답변 대기 표시.
// QuestionMethods의 메서드는 chat-room.js가 ChatRoom.prototype에 붙인다(attachMethods). this는 방(ChatRoom)이다.

const path = require("node:path");

// 실행 중 질문(ask_user) 기록. 끝난(되돌릴 수 없는) 상태와, 방이 기억하는 기록 수 상한.
const QUESTION_TERMINAL = new Set(["answered", "cancelled", "interrupted"]);
const MAX_USER_QUESTIONS = 200;

// 중계소가 쓰는 상태 이름 → 화면·기록이 쓰는 상태 이름.
const QUESTION_STATUS = Object.freeze({
  pending: "pending",
  submitted: "submitting",
  delivered: "answered",
  cancelled: "cancelled",
  expired: "cancelled",
});

// 질문이 처리됐을 때 대화에 남기는 한 줄(시스템 줄이라 AI 프롬프트에는 들어가지 않는다).
// 답은 길어질 수 있어 한 줄에 맞게 줄인다. 대기 중이 아니던 질문(이미 보낸 답의 전달 확인 등)은 다시 쓰지 않는다.
const QUESTION_LINE_ANSWER_CHARS = 160;
function questionOutcomeLine(previous, record) {
  if (!previous || previous.status !== "pending" || record.status === "pending") return null;
  const who = `@${record.agentId}의 질문 ${record.questions.length}개`;
  if (record.status === "submitting" || record.status === "answered") {
    // 여러 줄로 쓴 답도 대화에는 한 줄로 남긴다(줄바꿈·연속 공백은 한 칸으로, 전체 답은 질문 기록에 그대로 있다).
    const clip = (text, max) => {
      const flat = String(text).replace(/\s+/g, " ").trim();
      return flat.length > max ? `${flat.slice(0, max)}…` : flat;
    };
    const parts = (record.answers || []).map((answer) => {
      const picked = [...(answer.selected || []), ...(answer.other ? [`기타 "${clip(answer.other, 60)}"`] : [])];
      return answer.text !== undefined ? `"${clip(answer.text, 60)}"` : picked.join(", ");
    });
    const body = parts.length > 1 ? parts.map((part, index) => `${index + 1}) ${part}`).join(" · ") : parts[0] || "";
    return `${who} → 답: ${clip(body, QUESTION_LINE_ANSWER_CHARS)}`;
  }
  switch (record.reason) {
    case "user-skip": return `${who}를 건너뛰었습니다. 답 없이 이어 가도록 알렸습니다.`;
    case "timeout": return `${who}에 오래 답이 없어 닫았습니다.`;
    case "stopped": return `${who}: 중지로 닫혔습니다.`; // 중지·삭제·잠깐. 무엇을 물었는지 남긴다.
    case "server-error":
    case "connection-lost": return `${who}: 연결이 끊겨 닫혔습니다. 작업은 질문 없이 이어질 수 있습니다.`;
    case "app-quit":
    case "app-restart": return `${who}는 앱이 꺼져 답을 받지 못했습니다. 필요하면 다시 말을 걸어 주세요.`;
    default: return `${who}는 답을 받기 전에 작업이 끝나 닫혔습니다.`;
  }
}

// 승인 요청 하나를 승인했을 때 다시 실행에서 무엇을 여는지.
// 경로를 청한 요청은 그 폴더만 더 연다({kind: "folder", dir}). 명령 실행처럼 좁혀서 허락할
// 방법이 없는 요청은 모든 확인을 끈 채 다시 실행한다({kind: "all"}) — 예전에는 모든 승인이
// 이쪽이었다. 2026-10-15 agy 1.3.4에서 승인을 청한 폴더를 --add-dir로 열면 모든 확인을
// 끄지 않고도 그 폴더에만 쓰는 것을 확인했다(AIG 아틀리에 21ab9e68).
function approvalGrant(approval) {
  const target = approval?.target;
  if (target?.type === "path" && typeof target.path === "string" && target.path.trim()) {
    const dir = target.isDirectory ? target.path : path.dirname(target.path);
    if (dir && dir !== "." && dir !== target.path) return { kind: "folder", dir };
    if (target.isDirectory) return { kind: "folder", dir: target.path };
  }
  return { kind: "all" };
}

class QuestionMethods {
  // 질문 카드를 기다리는 동안 보낸 메시지는 카드의 답이 아니라 새 차례로 줄을 선다. 그 턴이 실제로 카드를 쥔 실행 뒤에서
  // 기다릴 때만 알린다(바로 시작한 턴은 알리지 않는다). 질문마다, 받는 에이전트마다 한 번이고,
  // 여러 에이전트에게 한꺼번에 보낸 메시지에서 같은 줄이 겹치면 한 번만 낸다.
  // 빠른 턴은 자기 담당자가 카드를 쥔 때만 기다리므로 그 카드(own)만 알리고, 다른 담당자의 카드는 알리지 않는다.
  announceQuestionWait(items) {
    const told = new Set();
    for (const item of items) {
      if (!this.turnQueue.includes(item) && !this.deferredTurnQueue.includes(item)) continue;
      const agent = item.agent;
      const fresh = this.pendingUserQuestionList().filter((question) => !this.questionHinted.has(`${question.questionId}:${agent.id}`));
      const own = fresh.find((question) => question.agentId === agent.id);
      const others = item.lane === "fast" ? [] : fresh.filter((question) => question.agentId !== agent.id);
      for (const question of own ? [own, ...others] : others) this.questionHinted.add(`${question.questionId}:${agent.id}`);
      if (own) this.appendSystem(`@${agent.id}가 질문 카드에 답을 기다리는 중입니다. 이 메시지는 카드에 답하거나 건너뛴 뒤 전달됩니다.`);
      if (others.length > 0) {
        const names = [...new Set(others.map((question) => `@${question.agentId}`))].join(", ");
        const line = `지금 ${names}가 질문 카드의 답을 기다리는 중이라, 이 메시지는 카드에 답하거나 건너뛴 뒤 전달됩니다.`;
        if (!told.has(line)) this.appendSystem(line);
        told.add(line);
      }
    }
  }

  requestApproval(agent, approval) {
    this.approvalSeq += 1;
    const approvalId = `a${this.sessionId || "s"}-${this.approvalSeq}`;
    const payload = {
      approvalId,
      agentId: agent.id,
      summary: approval?.summary || "도구 실행 권한이 필요합니다.",
      detail: approval?.detail || "",
      retryScope: "turn",
      // 승인하면 어디까지 풀리는지. 카드가 이것을 그대로 보여 준다.
      grant: approvalGrant(approval),
    };
    return new Promise((resolve) => {
      // 이벤트는 창이 열려 있을 때만 닿는다. 요청 내용도 함께 들고 있어야 창이 닫혀 있던
      // 사이에 온 요청을 상태 스냅숏(pendingApprovalList)으로 다시 보여 줄 수 있다.
      this.pendingApprovals.set(approvalId, { resolve, payload });
      this.emit("approval-request", payload);
      this.emit("approval-wait");
    });
  }

  // 아직 답하지 않은 승인 요청. 화면이 (다시) 붙을 때 상태 스냅숏에 실려 나간다.
  pendingApprovalList() {
    return [...this.pendingApprovals.values()].map((entry) => ({ ...entry.payload }));
  }

  resolveApproval(approvalId, decision) {
    const entry = this.pendingApprovals.get(approvalId);
    if (!entry) return false;
    this.pendingApprovals.delete(approvalId);
    entry.resolve(decision === "approve");
    this.emit("approval-wait");
    return true;
  }

  userQuestionList() {
    return [...this.userQuestions.values()].map((question) => ({ ...question }));
  }

  // 지금 사용자의 답을 기다리는 질문. 화면이 (다시) 붙을 때 상태 스냅숏에 실려 나간다.
  pendingUserQuestionList() {
    return this.userQuestionList().filter((question) => question.status === "pending");
  }

  hasPendingQuestion() {
    return this.pendingUserQuestionList().length > 0;
  }

  // 중계소가 알려 준 질문 묶음(set)을 기록에 반영한다. 끝난 질문은 되살리지 않는다.
  noteQuestionSet(set) {
    if (!set?.setId || set.sessionId !== this.sessionId) return;
    const status = QUESTION_STATUS[set.status];
    if (!status) return;
    const previous = this.userQuestions.get(set.setId);
    if (previous && QUESTION_TERMINAL.has(previous.status)) return;
    this.setQuestion({
      questionId: set.setId,
      sessionId: this.sessionId,
      agentId: set.agentId,
      runId: set.runId,
      turnId: set.turnId ?? null,
      questions: set.questions,
      status,
      createdAt: set.createdAt,
      ...(set.answers ? { answers: set.answers } : {}),
      ...(status === "submitting" || status === "answered" ? { answeredAt: previous?.answeredAt || Date.now() } : {}),
      ...(set.reason ? { reason: set.reason } : {}),
    });
  }

  setQuestionStatus(question, status, extra = {}) {
    this.setQuestion({
      ...question,
      status,
      ...extra,
      ...(status === "answered" && !question.answeredAt ? { answeredAt: Date.now() } : {}),
    });
  }

  setQuestion(record) {
    const previous = this.userQuestions.get(record.questionId);
    this.userQuestions.set(record.questionId, record);
    if (this.userQuestions.size > MAX_USER_QUESTIONS) {
      for (const [id, question] of this.userQuestions) {
        if (this.userQuestions.size <= MAX_USER_QUESTIONS) break;
        if (QUESTION_TERMINAL.has(question.status)) this.userQuestions.delete(id);
      }
    }
    // 시간 제한을 먼저 맞춘다. 알림을 받는 쪽이 예외를 던져도 실행이 멈춘 채 남지 않게.
    this.syncQuestionWaiting(record.runId);
    // 대화에 남기는 한 줄은 질문 알림을 막지 않는다(기록이 실패해도 답·건너뛰기는 그대로 간다).
    try {
      const line = questionOutcomeLine(previous, record);
      if (line) this.appendSystem(line);
    } catch (error) {
      console.warn("[agora] 질문 처리 기록 실패:", error?.message || error);
    }
    this.emit("user-question", { ...record });
  }

  // 답을 기다리는 질문이 있는 동안 그 실행의 시간 제한·무음 경고를 멈춘다.
  syncQuestionWaiting(runId) {
    const entry = this.questionRuns.get(runId);
    const run = entry?.run;
    if (typeof run?.setWaitingUser !== "function") return;
    const waiting = [...this.userQuestions.values()].some((question) => question.runId === runId && question.status === "pending");
    if (Boolean(entry.waiting) === waiting) return;
    entry.waiting = waiting;
    try {
      run.setWaitingUser(waiting);
    } catch (error) {
      console.warn("[agora] 질문 대기 시간 제한 조정 실패:", error?.message || error);
    }
  }

  // 사용자가 보낸 답(또는 건너뛰기)을 받을 수 있는 질문인지 확인한다. 아니면 이유를 돌려준다.
  findAnswerableQuestion(questionId, runId) {
    const question = this.userQuestions.get(String(questionId || ""));
    if (!question) return { ok: false, error: "이 대화에 없는 질문입니다." };
    if (runId !== undefined && runId !== question.runId) return { ok: false, error: "이 질문은 다른 작업에 속합니다." };
    if (question.status !== "pending") return { ok: false, error: "이 질문은 이미 처리되었습니다." };
    if (!this.questionTool?.broker || !this.questionRuns.has(question.runId)) {
      return { ok: false, error: "이 질문을 던진 작업은 이미 끝났습니다." };
    }
    return { ok: true, question };
  }

  // 답은 같은 실행으로 돌아간다. 검증(질문 수·선택지·글자 수)은 중계소가 한 번 더 한다.
  answerUserQuestion({ questionId, runId, answers } = {}) {
    const found = this.findAnswerableQuestion(questionId, runId);
    if (!found.ok) return found;
    const result = this.questionTool.broker.answer({ runId: found.question.runId, setId: found.question.questionId, answers });
    return result.ok ? { ok: true } : { ok: false, error: result.error, code: result.code };
  }

  // 사용자가 답하지 않기로 한다. 모델에는 "답 없이 이어 가라"는 결과가 돌아간다.
  cancelUserQuestion({ questionId, runId } = {}) {
    const found = this.findAnswerableQuestion(questionId, runId);
    if (!found.ok) return found;
    const result = this.questionTool.broker.cancel({ runId: found.question.runId, setId: found.question.questionId, reason: "user-skip" });
    return result.ok ? { ok: true } : { ok: false, error: result.error, code: result.code };
  }

  // 사용자가 답하지 않기로 한 질문을 모델이 계속 던지면 실행을 멈춘다(중계소가 알려 준다).
  noteQuestionRepeatLimit(info) {
    const entry = this.questionRuns.get(info?.runId);
    if (!entry) return;
    try {
      entry.run?.cancel();
    } catch {
      // 이미 끝난 실행이면 취소할 것이 없다.
    }
    this.appendSystem(
      `@${entry.agentId}가 ${info.reason === "budget" ? "질문 횟수 한도를 넘겨" : "답하지 않기로 한 질문을 계속 던져"} 이번 실행을 멈췄습니다. 필요하면 다시 말을 걸어 주세요.`
    );
  }

  // 질문 도구를 붙인다. 붙이지 못하면 이유를 안내하고 null(끝에서 묻는 방식으로 진행).
  async beginQuestionRun(agent, runId, turnId, purpose) {
    let handle;
    try {
      handle = await this.questionTool.attach({ agent, runId, turnId, purpose });
    } catch (error) {
      handle = { attached: false, reason: "작업 중 질문 기능을 준비하지 못했습니다.", detail: error?.message || String(error) };
    }
    if (!handle?.attached) {
      // 원인 글은 로그에만 남기고, 대화에는 쉬운 말로 알린다.
      console.warn("[agora] 작업 중 질문 기능을 붙이지 못했습니다:", handle?.reason, handle?.detail || "");
      this.appendSystem(`@${agent.id}: 작업 중 질문 기능을 켜지 못했습니다. 이번에는 답변 끝에서 선택지로 묻습니다.`);
      return null;
    }
    this.questionRuns.set(runId, { handle, agentId: agent.id, turnId: turnId ?? null, run: null });
    return handle;
  }

  // 실행이 끝났다(성공·실패·중지·삭제·종료). 기다리던 질문을 정리하고 중계소의 실행 등록을 푼다.
  // pending: 답을 기다리던 질문이 되는 상태, submitting: 답은 보냈지만 도구 결과 전달 확인이 없던 질문이 되는 상태.
  closeQuestionRun(runId, { reason = "run-ended", pending = "cancelled", submitting = "interrupted" } = {}) {
    const entry = this.questionRuns.get(runId);
    this.questionRuns.delete(runId);
    const open = [...this.userQuestions.values()].filter(
      (question) => question.runId === runId && (question.status === "pending" || question.status === "submitting")
    );
    try {
      for (const question of open) {
        this.setQuestionStatus(question, question.status === "pending" ? pending : submitting, { reason });
      }
    } finally {
      try {
        entry?.handle?.cleanup?.(reason);
      } catch (error) {
        console.warn("[agora] 질문 연결 정리 실패:", error?.message || error);
      }
    }
  }

  // 다시 켠 뒤, 답을 기다리다 중단된 질문을 대화에 한 줄로 알린다(저장된 질문 상태가 '중단됨'이 되므로 한 번만 나온다).
  announceInterruptedQuestions() {
    for (const question of this.interruptedOnLoad) {
      const line = questionOutcomeLine({ status: "pending" }, question);
      if (line) this.appendSystem(line);
    }
  }

  // 앱 종료: 답을 기다리던 질문을 '중단됨'으로 남긴다(다시 켜도 같은 상태).
  interruptQuestions() {
    for (const runId of [...this.questionRuns.keys()]) {
      this.closeQuestionRun(runId, { reason: "app-quit", pending: "interrupted" });
    }
  }
}

module.exports = { QuestionMethods, approvalGrant };
