"use strict";

// 차례 예약과 대기열 상태: 메시지에 답할 차례 만들기, 빠른 답 가능 여부, 대기열과 진행 중 차례 상태,
// 끼어들기와 취소.
// TurnQueueMethods의 메서드는 chat-room.js가 ChatRoom.prototype에 붙인다(attachMethods). this는 방(ChatRoom)이다.

const { GROUP_ALIASES } = require("../chat-agents");
const { parseMentions, hasGroupMention } = require("../chat-mention");

class TurnQueueMethods {
  // 바로 답하기(빠른 줄) 자격: 이 사용자 메시지의 턴을 빠른 줄에 세워도 되는가. 설계 §2.2의 조건 2~6이다
  // (1은 사용자 메시지만 이 함수를 부른다는 뜻이다).
  isFastEligible(text, order, independent) {
    // 2·3. 이름으로 부른 에이전트가 있고 그룹 별칭이 없다.
    if (parseMentions(text, this.agents).length === 0 || hasGroupMention(text, GROUP_ALIASES)) return false;
    // 4. 답할 사람이 정확히 한 명이거나 독립 발언이다(이어 발언 둘 이상은 뒷사람이 앞 답을 읽어야 한다).
    if (order.length !== 1 && !independent) return false;
    // 5. 토론 중·토론 시작을 기다리는 중이 아니다.
    if (this.discussionActive || this.discussionRequested) return false;
    // 6. 끼어 있는 일반 턴이 없다: 결론 종합·기록관 턴이 대기·실행 중이거나, 답할 담당자에게 갈아끼울 수 없는 대기 턴이 있으면
    //    이 메시지가 그 앞을 질러 시작하면 안 된다.
    const queued = [...this.turnQueue, ...this.deferredTurnQueue];
    if ([...queued, ...this.liveTurns()].some((item) => item.context.discussionSummary)) return false;
    const agentIds = new Set(order.map((agent) => agent.id));
    // 오케스트레이션 턴은 막는 걸로도 안 친다(걷어낼 수도 없다, 위와 같은 교차점) — 직접 @other는
    // 그 담당자가 작업자로 바쁘더라도 빠른 줄에 서고, 담당자 게이트가 뒤로 미룬다.
    return !queued.some((item) => agentIds.has(item.agent.id) && !item.context.orchestration
      && !(item.context.turnRootId && this.isFreeChatContext(item.context)));
  }

  shuffle(list) {
    const result = [...list];
    for (let i = result.length - 1; i > 0; i -= 1) {
      const j = Math.floor(this.random() * (i + 1));
      [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
  }

  // 방 전체 턴 큐. 일반 응답과 멘션 호출은 대기 중인 같은 에이전트의
  // 턴을 공유해, 한 릴레이에서 같은 발언권이 중복 예약되지 않게 합니다.
  scheduleResponse(agent, context = {}) {
    const item = this.scheduleTurn(agent, context);
    // sendUserMessage는 새 턴을 만든 뒤 스스로 announceQuestionWait를 부른다(배치 안내를 합치려고).
    // 이 밖의 모든 길(전달·멘션 연쇄·토론)은 scheduleResponse 하나로 모이므로 여기서 한 번만 불러
    // 어디로 들어오든 대상이 질문 카드를 쥐고 있으면 조용히 줄서지 않게 한다.
    this.announceQuestionWait([item]);
    return item.promise;
  }

  // scheduleResponse의 본체. 큐에 선 항목(이미 같은 키의 대기·실행 턴이 있으면 그 항목)을 돌려준다.
  // placement: { lane: "fast"|"main", insertAt: 큐 위치(없으면 맨 뒤), inheritKeys: 갈아끼운 항목에게 물려받는 중복 방지 키 }.
  scheduleTurn(agent, context = {}, placement = {}) {
    const generation = this.generation;
    // 담당 에이전트까지 키에 넣는다. 빼면 같은 토론·메시지를 다른 AI에게 한 두 번째
    // 요청이 첫 턴의 promise를 받고 조용히 사라진다.
    // 오케스트레이션 턴(지휘 AI·작업자)은 별도 키 공간을 쓴다(설계 §(4)) — 지휘 AI 답의 메시지 id를
    // turnRootId로 재사용했으므로 보통 자유 대화 키와 같은 모양이면 그 뒤에 같은 메시지로 또 온
    // @멘션 호출과 섞일 수 있고, collectSupersedable/isFastEligible도 이 키로 오케스트레이션 턴을 가려낸다.
    const dedupeKey = context.orchestration
      ? `orch:${context.orchestration.id}:${context.orchestration.round}:${context.orchestration.role}:${context.orchestration.stage || 0}:${agent.id}`
      : context.discussionSummary
        ? `summary:${context.discussionSummary.discussionId}:${context.discussionSummary.record ? "record" : "summary"}:${agent.id}`
        : context.simplifyMeta
          ? `simplify:${context.simplifyMeta.messageId}:${agent.id}`
          : (context.discussion || !context.turnRootId ? null : `${context.turnRootId}:${agent.id}`);
    if (dedupeKey) {
      if (this.pendingTurns.has(dedupeKey)) {
        return this.pendingTurns.get(dedupeKey);
      }
      // 실행 중인 턴 전체를 본다. 병렬 묶음에서는 currentTurn 하나만 보면
      // 같은 사용자 메시지가 같은 대상에게 두 번 배정될 수 있다.
      //
      // 다만 실행 중인 턴은 이미 프롬프트를 만들어 들어갔으므로, 방금 도착한
      // @멘션을 대신 볼 수 없다. 그 promise를 돌려주면 호출이 조용히 사라진다
      // — 동시 실행에서만 열리는 창이고(순차 실행에서는 멘션 대상이 실행 중일
      // 수 없다), 사용자에겐 "불렀는데 아무도 대답하지 않는" 것으로 보인다.
      // 그래서 최초 배정(mentionDepth 0)만 접고, 멘션 호출은 새 턴으로 잡는다.
      // 중지로 취소 중인 턴(세대가 지난 것)은 새 요청을 대신 받지 않는다.
      if (!context.mentionDepth) {
        for (const running of this.liveTurns()) {
          if (running.dedupeKey === dedupeKey) return running;
        }
      }
    }

    let resolveTurn;
    const promise = new Promise((resolve) => {
      resolveTurn = resolve;
    });
    this.turnSeq += 1;
    // 갈아끼운 항목의 키를 물려받는다: 옛 뿌리로 오는 @멘션 호출이 이 대기 턴에 접힌다(그 턴이 이미 그 멘션을 본다).
    const dedupeKeys = [...new Set([dedupeKey, ...(placement.inheritKeys || [])].filter(Boolean))];
    // 토론이 진행 중이면 일반 턴은 끼어들지 못하게 뒤로 미룬다.
    const deferGeneral = this.discussionActive && !context.discussion;
    const item = {
      turnId: `t${this.turnSeq}`,
      agent,
      context,
      generation,
      dedupeKey,
      dedupeKeys,
      // 빠른 줄은 토론·토론 요청 중에는 만들 수 없다(그 사이에 상태가 바뀌었으면 일반 줄이다).
      lane: placement.lane === "fast" && !deferGeneral && !context.discussion && !this.discussionRequested ? "fast" : "main",
      promise,
      resolve: resolveTurn,
      promptLimit: this.messages.length,
    };
    for (const key of dedupeKeys) this.pendingTurns.set(key, item);
    this.trackTurnWait(item);
    const queue = deferGeneral
      ? this.deferredTurnQueue
      : this.turnQueue;
    if (Number.isInteger(placement.insertAt) && placement.insertAt >= 0 && placement.insertAt <= queue.length) {
      queue.splice(placement.insertAt, 0, item);
    } else {
      queue.push(item);
    }
    this.emitTurnStateSafe();
    // 한 발화가 여러 명에게 팬아웃되는 동안에는 펌프를 미룬다. 첫 턴을 넣자마자
    // 돌리면 나머지가 큐에 들어오기 전에 실행이 시작돼, 같이 돌아야 할 독립
    // 발언 묶음이 한 명씩으로 쪼개진다.
    if (this.pumpSuspended === 0) this.pumpTurnQueue();
    return item;
  }

  // 시작해서 아직 끝나지 않았고 현재 세대인 턴. 중지로 취소했지만 프로세스가 아직 끝나지 않은 턴은 runningTurns에는
  // 남아 있어도(같은 담당자가 겹쳐 시작하지 않게) 화면·개입·중지 판정에서는 이미 없는 턴이다.
  liveTurns() {
    return [...this.runningTurns].filter((item) => item.generation === this.generation);
  }

  // 발언 큐 UI가 구독하는 방 전체 턴 상태 스냅숏.
  turnState() {
    const view = (item) => ({
      turnId: item.turnId,
      agentId: item.agent.id,
      discussion: Boolean(item.context.discussion),
      fast: item.lane === "fast",
      // ×가 이 항목만이 아니라 오케스트레이션 전체를 끝낸다는 것(설계 §(8))을 화면이
      // 다른 툴팁으로 알릴 수 있게 한다. claim 전(orchestrationStart만 있는 턴)은 false다.
      orchestration: Boolean(item.context.orchestration),
    });
    const live = this.liveTurns();
    return {
      current: live.length > 0 ? live[0].agent.id : null,
      // 동시에 도는 턴이 여럿일 수 있다(독립 발언, 바로 답하기). current는 그중 첫 번째다.
      running: live.map((item) => item.agent.id),
      queue: this.turnQueue.map(view),
      deferred: this.deferredTurnQueue.map(view),
    };
  }

  emitTurnState() {
    this.emit("turn-state", this.turnState());
  }

  // 스케줄러가 직접 내는 turn-state. 리스너가 던져도 방은 그대로 간다(경고만 남긴다). 오케스트레이션
  // 스냅숏도 같은 전환 지점마다 함께 낸다(turnState()의 기존 모양은 바꾸지 않는다 — 기존 시험이 그
  // 전체 모양을 deepEqual로 견주므로, 화면은 별도 이벤트 "orchestration"으로 구독한다, §(5)·§(9)).
  emitTurnStateSafe() {
    try {
      this.emitTurnState();
      this.emit("orchestration", this.orchestrationSnapshot());
    } catch (error) {
      console.warn("[agora] turn-state 리스너 실패:", error?.message || error);
    }
  }

  // 중지로 버려질 일반 대기 턴 수(토론 턴은 안내 대상이 아니다).
  queuedGeneralTurnCount() {
    return [...this.turnQueue, ...this.deferredTurnQueue].filter((item) => this.isGeneralTurn(item)).length;
  }

  droppedQuestionsNote(count) {
    return count > 0 ? ` 대기 중이던 메시지 ${count}개는 전달되지 않았으니 필요하면 다시 보내 주세요.` : "";
  }

  // 사용자 개입("잠깐"): 현재 실행과 대기 턴을 모두 중지하고 발언권을
  // 사용자에게 돌려줍니다. 중지 직전에 도착한 응답이나 @멘션도 세대 가드로
  // 버리며, 다음 사용자 발화 전까지 에이전트발 호출을 만들지 않습니다.
  interject() {
    const dropped = this.turnQueue.length + this.deferredTurnQueue.length;
    const interrupted = dropped > 0 || this.liveTurns().length > 0 || this.cancels.size > 0;
    const lost = this.queuedGeneralTurnCount();
    // 대기 턴마다 따로 안내하지 않고, 아래 한 줄에 합친다.
    this.stopAllSilently({ notifyLost: false });
    this.mentionsMuted = true;
    if (interrupted) {
      this.appendSystem("사용자가 개입해 진행 중인 응답과 대기 턴을 중지했습니다. 다음 차례는 사용자입니다." + this.droppedQuestionsNote(lost));
    }
    this.emitTurnStateSafe();
    return { dropped, interrupted };
  }

  // 큐를 떠나는 턴의 장부 정리. 실행되든 버려지든 반드시 거친다 — dedupe 키가
  // 남으면 같은 요청을 다시 보낼 수 없고, 대기 타이머가 남으면 이미 끝난 턴에
  // "유실됐을 수 있다" 안내가 뜬다. keepKeys는 갈아끼우기용이다: 키를 새 항목이 이미 물려받았다.
  releaseQueuedTurn(item, { keepKeys = false } = {}) {
    if (!keepKeys) {
      for (const key of item.dedupeKeys || (item.dedupeKey ? [item.dedupeKey] : [])) {
        if (this.pendingTurns.get(key) === item) this.pendingTurns.delete(key);
      }
    }
    this.turnStartedAt.delete(item.turnId);
  }

  // 실행 없이 끝나는 턴. lost면 사용자에게 다시 보내라고 안내한다(중지·취소).
  // 갈아끼우기처럼 질문이 새 턴으로 그대로 전달되는 경우는 안내하지 않는다.
  retireTurn(item, outcome, { lost = false, keepKeys = false } = {}) {
    this.releaseQueuedTurn(item, { keepKeys });
    item.resolve(outcome);
    if (lost) this.notifyLostTurn(item);
  }

  // 큐(대기·미룸)에서 항목 하나를 뺀다. 빠졌으면 true.
  removeQueued(item) {
    for (const queue of [this.turnQueue, this.deferredTurnQueue]) {
      const index = queue.indexOf(item);
      if (index >= 0) {
        queue.splice(index, 1);
        return true;
      }
    }
    return false;
  }

  // 발언 큐 UI에서 대기 중인 턴 하나를 콕 집어 취소합니다.
  cancelTurn(turnId) {
    const item = [...this.turnQueue, ...this.deferredTurnQueue].find((entry) => entry.turnId === turnId);
    if (!item) return false;
    // 이미 claim된(=오케스트레이션이 생긴) 지휘 AI 회신 턴·작업자 묶음 항목은 그 한 항목만 지우지 않고
    // 오케스트레이션 전체를 끝낸다(설계 §(8)·§(13) 불변식 14). 아직 claim 전(orchestrationStart만 있는
    // 턴)은 끝낼 오케스트레이션이 없으므로 보통 × 그대로다.
    if (item.context.orchestration) {
      this.endOrchestration("오케스트레이션을 여기서 끝냅니다. 지금까지의 결과는 위에 있습니다.");
      return true;
    }
    this.removeQueued(item);
    // 사용자가 일부러 지운 턴이다. "유실됐을 수 있다"는 안내를 붙이지 않는다.
    this.retireTurn(item, undefined, { lost: false });
    this.emitTurnStateSafe();
    // 이 항목이 막고 있던 뒤 항목이 풀릴 수 있다.
    this.pumpTurnQueue();
    return true;
  }

  // 사용자 메시지에 뿌리를 둔 이 담당자의 대기 턴(걷어낼 수 있는 것)을 모은다. 걷어내지는 않는다.
  //
  // 대기 턴은 예약 시점의 히스토리(promptLimit)를 붙들고 있어, 사용자가 생각을
  // 나눠 보내면 앞 조각만 보고 답하고 조각마다 턴이 하나씩 생겨 같은 담당자가
  // 여러 번 답했다. 새 메시지로 다시 잡으면 전체를 보고 한 번만 답한다. 실행
  // 중인 턴은 이미 프롬프트가 들어갔으므로 건드리지 않고, 유실 안내도 내지
  // 않는다 — 질문은 새 턴이 그대로 전달한다.
  collectSupersedable(agentId) {
    return [...this.turnQueue, ...this.deferredTurnQueue].filter(
      (item) => item.agent.id === agentId && item.context.turnRootId && this.isFreeChatContext(item.context)
        // 오케스트레이션 턴(지휘 AI·작업자)은 걷어낼 수 없다 — 직접 @other 메시지가 진행 중인
        // 작업자 할당을 지워버리면 안 된다(설계 §(4) "교차점").
        && !item.context.orchestration
    );
  }

  // 이 사용자 메시지들에 딸린 첨부를 대화 순서대로 모은다. 첨부는 턴 context로
  // 러너에 전달되지만 원천은 메시지 엔트리다 — 턴을 갈아끼워도 여기서 다시 읽으면
  // 된다.
  attachmentsOfMessages(messageIds) {
    const wanted = new Set(messageIds);
    return this.messages
      .filter((message) => wanted.has(message.id) && Array.isArray(message.attachments))
      .flatMap((message) => message.attachments);
  }
}

module.exports = { TurnQueueMethods };
