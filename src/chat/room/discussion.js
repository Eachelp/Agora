"use strict";

// 구조화 토론: 역할을 돌아가며 정해진 턴만큼 토론하고, 끝나면 기록과 결론 종합을 남긴다.
// DiscussionMethods의 메서드는 chat-room.js가 ChatRoom.prototype에 붙인다(attachMethods). this는 방(ChatRoom)이다.

const {
  resolveProtocol,
  speakerForTurn,
  isFinalStep,
  DISCUSSION_HARD_TURN_CEILING,
} = require("../../agora/discussion-protocol");
const { RATE_LIMITED_STOP_REASON } = require("../rate-limit-signal");

// V1.5: 토론 길이를 사용자가 고를 수 있다(짧게 9 / 보통 15 / 길게 30 / 직접
// 설정). 렌더러가 어떤 값을 보내든 실행 상한은 이 범위를 넘지 못한다.
// 상한은 구조화 토론의 cycle 상한과 같은 hard ceiling을 공유한다.
const DISCUSSION_TURN_BUDGET_MIN = 3;
const DISCUSSION_TURN_BUDGET_MAX = DISCUSSION_HARD_TURN_CEILING;

function clampDiscussionTurnBudget(value, fallback) {
  if (!Number.isInteger(value)) return fallback;
  return Math.max(DISCUSSION_TURN_BUDGET_MIN, Math.min(DISCUSSION_TURN_BUDGET_MAX, value));
}

class DiscussionMethods {
  // 끝난 토론 한 편의 결론 정보(discussionMeta)와 그 구간의 대화 메시지(시스템·오류 제외).
  // 결론 종합과 자동 기록이 같은 구간을 쓰도록 여기 한 곳에서 자른다.
  discussionRecordOf(discussionId) {
    const conclusionMsg = this.messages.find(
      (m) => m.discussionMeta && m.discussionMeta.discussionId === discussionId
    );
    if (!conclusionMsg || !conclusionMsg.discussionMeta) {
      return { ok: false, error: "해당 토론 기록을 찾을 수 없습니다." };
    }
    const meta = conclusionMsg.discussionMeta;
    let startIndex = meta.startMessageId ? this.messages.findIndex((m) => m.id === meta.startMessageId) : 0;
    if (startIndex === -1) startIndex = 0;
    let endIndex = meta.endMessageId ? this.messages.findIndex((m) => m.id === meta.endMessageId) : this.messages.length - 1;
    if (endIndex === -1) endIndex = this.messages.length - 1;
    const messages = this.messages
      .slice(startIndex, endIndex + 1)
      .filter((m) => m.authorType !== "system" && !m.error);
    if (messages.length === 0) return { ok: false, error: "요약할 토론 메시지가 없습니다." };
    return { ok: true, meta, messages };
  }

  // 토론 결론 종합: 최근 사용자 질문부터 토론 종료까지의 발언을 대상 에이전트가 요약합니다.
  summarizeDiscussion(discussionId, agentId) {
    if (this.discussionRequested || this.discussionActive) {
      return Promise.resolve({ ok: false, error: "토론이 진행 중에는 요약할 수 없습니다." });
    }
    const agent = this.findAgent(agentId);
    if (!agent || !agent.available || agent.enabled === false) {
      return Promise.resolve({ ok: false, error: "요약할 에이전트를 사용할 수 없습니다." });
    }

    const found = this.discussionRecordOf(discussionId);
    if (!found.ok) return Promise.resolve(found);
    const { incomplete, participants, reason, failures } = found.meta;
    const discussionMessages = found.messages;

    return this.scheduleResponse(agent, {
      discussionSummary: {
        discussionId,
        incomplete,
        participants,
        reason,
        failures: failures || 0,
      },
      discussionSummaryMessages: discussionMessages,
    });
  }

  // 자율 토론: 차례대로 말하고, 나머지 전원이 동의하면 끝냅니다. CONCLUDE는 결론 제안이고 PASS는 동의가 아닙니다.
  // V1.5: options.protocol이 있으면 구조화 토론이다 — Preset이 정한 임시
  // 역할·발언 순서·cycle 수를 따르고, 모델 출력은 그 순서를 바꿀 수 없다.
  async startDiscussion(options = {}) {
    // 오케스트레이션이 있으면 상태를 건드리기 전에 즉시 거절한다(§2.4(a)) — 기다리게 두면
    // discussionRequested가 메인 줄의 줄 계산을 어지럽힌다(설계 §2.4).
    if (this.orchestration) {
      return { ok: false, error: "오케스트레이션이 끝난 뒤에 토론을 시작할 수 있습니다." };
    }
    const enabled = this.enabledAgents();
    const agentById = new Map(enabled.map((agent) => [agent.id, agent]));
    let pool = enabled;
    let protocol = null;
    if (options.protocol) {
      const resolved = resolveProtocol(options.protocol);
      if (!resolved.ok) return { ok: false, error: resolved.error };
      protocol = resolved.protocol;
      const missing = protocol.participantIds.filter((id) => !agentById.has(id));
      if (missing.length > 0) {
        return {
          ok: false,
          error: `구조화 토론에 배정된 참가자를 사용할 수 없습니다: ${missing.join(", ")}`,
        };
      }
      pool = [...new Set(protocol.participantIds)].map((id) => agentById.get(id));
    } else if (Array.isArray(options.agentIds) && options.agentIds.length > 0) {
      const wanted = new Set(options.agentIds);
      pool = pool.filter((agent) => wanted.has(agent.id));
    }
    if (pool.length < 2) {
      return { ok: false, error: "토론에는 사용 가능한 에이전트가 두 명 이상 필요합니다." };
    }
    if (this.discussionRequested || this.discussionActive) {
      return { ok: false, error: "이미 토론이 진행 중입니다." };
    }

    const requestedGeneration = this.generation;
    this.discussionRequested = true;
    // 풀림과 아래 줄 사이에 새 턴이 끼면 토론 첫 턴과 그 턴이 동시에 돈다. 풀린 뒤 유휴를 다시 확인하고,
    // 같은 동기 구간에서 discussionActive를 켠다. 어느 길로 빠져나가도 요청 표시는 푼다.
    let ready = false;
    try {
      do {
        await this.waitForIdle();
        if (requestedGeneration !== this.generation) return { ok: false, cancelled: true };
      } while (!this.isIdle());
      this.discussionActive = true;
      ready = true;
    } finally {
      if (!ready) this.discussionRequested = false;
    }

    // 이번 토론을 촉발한 직전 사용자 질문을 시작 메시지로 특정합니다.
    let startMessageId = null;
    for (let i = this.messages.length - 1; i >= 0; i -= 1) {
      if (this.messages[i].authorType === "user") {
        startMessageId = this.messages[i].id;
        break;
      }
    }
    if (!startMessageId && this.messages.length > 0) {
      startMessageId = this.messages[0].id;
    }
    const discussionId = `disc-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

    // 호출별 turnBudget이 방 기본값보다 우선한다. 방 인스턴스는 세션 수명
    // 동안 캐시되므로 생성자 옵션만으로는 실행 중 길이 변경이 불가능하다.
    // 구조화 토론의 길이는 발언 수가 아니라 Protocol cycle 수가 결정한다.
    const budget = protocol
      ? protocol.totalTurns
      : clampDiscussionTurnBudget(options.turnBudget, this.discussionRunBudget);
    // 시작 안내를 기록하다 실패해도 토론 플래그가 남아 대화가 멈추지 않게 한다.
    try {
      // 시작 메시지에 토론 id를 남겨 둔다. 앱이 토론 도중 끝나 결론 메시지가 없을 때, 다시 켠 뒤
      // 이 표식으로 끊긴 토론을 찾아 닫는다(chat-store.js closeDanglingDiscussions).
      const discussionStart = {
        discussionId,
        startMessageId,
        participants: pool.map((agent) => agent.id),
        budget,
      };
      this.appendMessage({
        authorType: "system",
        author: "system",
        text: protocol
          ? `구조화 토론 시작 · ${protocol.presetName} Preset · ${pool.map((agent) => `@${agent.id}`).join(", ")} · ${protocol.cycleBudget}사이클(최대 ${budget}턴)`
          : `자율 토론 시작 · ${pool.map((agent) => `@${agent.id}`).join(", ")} · 최대 ${budget}턴`,
        discussionStart,
      });
    } catch (error) {
      this.endDiscussionState();
      throw error;
    }

    const generation = this.generation;
    let completed = 0;
    let successfulSteps = 0;
    // 자유 토론의 합의: 마지막 기여(CONTINUE·CONCLUDE) 뒤에 명시적으로 동의한 참가자 집합이다. 결론을 제안한 사람은 동의한 것으로 친다.
    // PASS는 기권이라 세지 않는다. 마지막 기여 뒤 새 의견 없이 답한 참가자(quiet)가 전원이면 한 바퀴가 돈 것이라 결론 없이 끝낸다. 구조화 토론은 이 규칙을 쓰지 않는다.
    const agreed = new Set();
    let proposal = false;
    const quiet = new Set();
    const failStreak = new Map();
    let noConsensus = false;
    let concluded = false;
    let failures = 0;
    let wasStopped = false;
    let protocolFailedStep = null;
    // 자유 토론에서 사용 한도에 걸린 참가자는 남은 토론 동안 차례에서 뺀다.
    const limitedIds = new Set();
    let poolExhausted = false;
    // 주제 메시지의 첨부는 대화 기록에 [첨부: …]로 보이므로 참가자 턴에도 실어 준다.
    const topicAttachments = this.attachmentsOfMessages([startMessageId]);
    try {
      for (let turn = 1; turn <= budget; turn += 1) {
        if (generation !== this.generation) { wasStopped = true; break; }
        if (this.discussionInterrupted) { concluded = true; wasStopped = true; break; }
        const speaker = protocol ? speakerForTurn(protocol, turn) : null;
        const activePool = pool.filter((candidate) => !limitedIds.has(candidate.id));
        if (!protocol && activePool.length < 2) { poolExhausted = true; break; }
        const agent = protocol
          ? agentById.get(speaker.agentId)
          : activePool[(turn - 1) % activePool.length];
        const outcome = await this.scheduleResponse(agent, {
          ...(topicAttachments.length > 0 ? { attachments: topicAttachments } : {}),
          discussion: protocol
            ? {
                turn,
                maxTurns: budget,
                presetId: protocol.presetId,
                role: speaker.role,
                cycle: speaker.cycle,
                cycleBudget: protocol.cycleBudget,
                step: speaker.step,
                stepCount: protocol.stepCount,
                finalStep: isFinalStep(protocol, turn),
                topicMessageId: startMessageId,
              }
            : { turn, maxTurns: budget, topicMessageId: startMessageId, proposal },
        });
        completed += 1;
        if (outcome?.ok) successfulSteps += 1;
        else failures += 1;
        const signal = outcome?.discussionSignal || "CONTINUE";
        if (!protocol && outcome?.stopReason === RATE_LIMITED_STOP_REASON && !limitedIds.has(agent.id)) {
          limitedIds.add(agent.id);
          this.appendSystem(`@${agent.id}가 사용 한도에 도달해 이 토론의 남은 차례에서 제외합니다.`);
        }
        if (protocol) {
          // 구조화 토론의 각 단계는 다음 단계의 입력 계약이다. 한 단계가
          // 실패한 채 계속 가면 "비평 없는 비평 반영"처럼 계약이 조용히
          // 무너지고, cyclesCompleted는 정상 실행으로 세어진다. 자유토론은
          // 한 명이 빠져도 나머지가 말할 수 있지만 여기서는 즉시 중단한다.
          if (!outcome?.ok && !wasStopped && generation === this.generation) {
            protocolFailedStep = speaker;
            break;
          }
          // 구조화 토론의 조기 종료는 cycle 마지막 단계(종합/판정)의 CONCLUDE
          // 뿐이다. 중간 단계의 신호는 순서를 바꾸지 못한다(INV-1). 연속
          // AGREE/PASS 규칙도 쓰지 않는다 — 같은 참가자가 여러 slot을 맡으면
          // "전원이 조용한 한 바퀴"라는 의미가 성립하지 않기 때문이다.
          if (signal === "CONCLUDE" && isFinalStep(protocol, turn)) {
            concluded = true;
            break;
          }
          continue;
        }
        // 실패한 턴은 합의 여부를 알려 주지 않으므로 agreed는 건드리지 않는다. 일시 오류 한 번은 봐주되(F173),
        // 같은 참가자가 연달아 실패하면 새 의견이 없는 것과 같으니 quiet로 센다. 안 세면 계속 실패하는 한 명 때문에
        // 한 바퀴가 영영 돌지 않아 나머지가 예산이 다할 때까지 같은 동의만 되풀이한다.
        // 합의는 사람 집합으로 세어, 한 명이 두 번 동의해도 다른 참가자가 아직 답하지 않았다면 끝나지 않게 한다.
        if (outcome?.ok) {
          failStreak.delete(agent.id);
          if (signal === "CONTINUE" || signal === "CONCLUDE") {
            proposal = signal === "CONCLUDE";
            agreed.clear();
            if (proposal) agreed.add(agent.id);
            quiet.clear();
          } else {
            if (signal === "AGREE") agreed.add(agent.id);
            quiet.add(agent.id);
          }
        } else {
          failStreak.set(agent.id, (failStreak.get(agent.id) || 0) + 1);
          if (failStreak.get(agent.id) >= 2) quiet.add(agent.id);
        }
        // 한도로 빠진 참가자를 뺀 나머지가 둘 이상일 때만 센다. 결론 제안이 걸려 있고 그 전원이 동의했으면 끝낸다.
        // 제안 없는 AGREE는 새 의견이 아니라 합의로 세지 않는다. 새 기여 없이 한 바퀴가 지났는데 동의가 모자라면
        // 더 이어 가도 결론이 달라지지 않으니 결론 없이 끝낸다.
        const remainingPool = pool.filter((candidate) => !limitedIds.has(candidate.id));
        if (remainingPool.length >= 2) {
          if (proposal && remainingPool.every((candidate) => agreed.has(candidate.id))) { concluded = true; break; }
          if (remainingPool.every((candidate) => quiet.has(candidate.id))) { noConsensus = true; break; }
        }
      }
    } finally {
      if (generation !== this.generation) wasStopped = true;
      const endMessageId = this.messages[this.messages.length - 1]?.id || startMessageId;
      const incomplete = Boolean(wasStopped || noConsensus || (!concluded && completed >= budget) || failures > 0);
      // "failed"는 구조화 토론의 즉시 중단(단계 실패로 break)과, 자유토론에서
      // 한도에 걸리지 않은 참가자가 한 명만 남아 더 이어갈 수 없을 때 쓴다.
      // 자유토론은 한 명이 실패해도
      // 나머지가 계속 말하고 예산까지 진행하므로, 도중의 일시적 실패로
      // "실패로 마쳤습니다"로 오표기하지 않는다(실제 종료 사유는 예산 도달).
      const structuredFailure = Boolean(protocolFailedStep);
      // 자유토론이라도 실행된 턴이 전부 실패했다면 '예산 도달'이 아니라 실패다.
      const allFailed = !protocol && completed > 0 && failures >= completed && !concluded;
      const reason = wasStopped
        ? "interrupted"
        : (structuredFailure || allFailed || poolExhausted)
          ? "failed"
          : noConsensus
            ? "no-consensus"
            : (!concluded && completed >= budget)
              ? "budget"
              : "concluded";
      // 표시 문구도 같은 우선순위(interrupted > failed > no-consensus > budget > concluded).
      const budgetText = failures > 0
        ? `토론 실행 예산(${budget}회)에 도달해 여기서 마쳤습니다. (일부 응답 실패 포함)`
        : `토론 실행 예산(${budget}회)에 도달해 여기서 마쳤습니다.`;
      const conclusionText = wasStopped
        ? (this.discussionInterrupted ? "사용자 개입으로 토론을 여기서 마쳤습니다." : "사용자가 중지해 토론을 여기서 마쳤습니다.")
        : structuredFailure
          ? `${protocolFailedStep.role.name} 단계 응답 실패로 구조화 토론을 중단했습니다.`
          : allFailed
            ? "모든 에이전트 응답이 실패해 토론을 마쳤습니다."
            : poolExhausted
              ? "사용 한도에 걸리지 않은 참가자가 한 명뿐이라 토론을 여기서 마쳤습니다."
            : noConsensus
              ? "새 의견 없이 한 바퀴가 지났지만 전원이 동의하지 않아 결론 없이 토론을 마쳤습니다."
            : (!concluded && completed >= budget)
              ? budgetText
            : "참가자들이 합의하거나 결론에 도달해 토론을 마쳤습니다.";

      const conclusionMessage = {
        authorType: "system",
        author: "system",
        text: conclusionText,
        discussionMeta: {
          discussionId,
          startMessageId,
          endMessageId,
          concluded,
          completed,
          budget,
          incomplete,
          reason,
          failures,
          participants: pool.map((agent) => agent.id),
          // 구조화 토론에만 존재하는 additive 필드 — 예전 판은 무시한다.
          ...(protocol
            ? {
                protocol: {
                  presetId: protocol.presetId,
                  presetName: protocol.presetName,
                  cycleBudget: protocol.cycleBudget,
                  stepCount: protocol.stepCount,
                  // 실행 시도가 아니라 성공한 step 기준이다. completed로
                  // 세면 마지막 step(종합)이 실패한 cycle도 완료로 기록된다.
                  cyclesCompleted: Math.floor(successfulSteps / protocol.stepCount),
                  // slot 순서 그대로의 역할 배정. 과거 토론을 다시 열 때
                  // "이 답변은 당시 무슨 역할이었나"를 재현할 근거다.
                  roleAssignments: [...protocol.participantIds],
                  ...(protocolFailedStep
                    ? {
                        failedStep: {
                          cycle: protocolFailedStep.cycle,
                          step: protocolFailedStep.step,
                          roleName: protocolFailedStep.role.name,
                        },
                      }
                    : {}),
                },
              }
            : {}),
        },
      };
      // 결론 기록이 예외를 던져도 플래그·대기 턴 복구는 반드시 거친다.
      try {
        this.appendMessage(conclusionMessage);
      } finally {
        this.endDiscussionState();
      }
    }
    return { ok: true, completed, truncated: !concluded && !noConsensus && completed >= budget, concluded, discussionId };
  }

  // 토론 상태를 풀고, 토론 동안 미뤄 둔 일반 턴을 큐로 돌려보낸다.
  endDiscussionState() {
    this.discussionActive = false;
    this.discussionRequested = false;
    this.discussionInterrupted = false;
    this.turnQueue.push(...this.deferredTurnQueue.splice(0));
    this.emitTurnStateSafe();
    this.pumpTurnQueue();
  }
}

module.exports = {
  DiscussionMethods,
  DISCUSSION_TURN_BUDGET_MIN,
  DISCUSSION_TURN_BUDGET_MAX,
  clampDiscussionTurnBudget,
};
