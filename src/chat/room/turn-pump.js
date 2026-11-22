"use strict";

// 대기열 돌리기: 다음에 실행할 차례 단위를 골라 실행하고, 끝나면 다음 차례로 넘긴다. 방이 쉬는지도 여기서 본다.
// TurnPumpMethods의 메서드는 chat-room.js가 ChatRoom.prototype에 붙인다(attachMethods). this는 방(ChatRoom)이다.

class TurnPumpMethods {
  // 시작할 수 있는 단위를 모두 시작하는 재진입 펌프(한 번의 동기 패스). 멱등이라 할 일이 없으면 아무것도 하지 않는다.
  // 시작한 단위들의 약속을 모아 돌려준다. 패스가 도는 중에 다시 불리면 끝나기 직전에 한 번 더 돈다.
  //
  // 규칙: 낡은 세대 항목은 치운다. 빠른 줄은 단위의 담당자가 모두 비어 있으면(runningTurns에 없으면) 시작한다.
  // 일반 줄은 돌고 있는 단위가 하나도 없을 때만 맨 앞 단위를 시작한다(엄격한 FIFO).
  pumpTurnQueue() {
    if (this.pumpSuspended > 0) return Promise.resolve();
    if (this.pumping) {
      this.pumpAgain = true;
      return Promise.resolve();
    }
    this.pumping = true;
    const started = [];
    try {
      do {
        this.pumpAgain = false;
        started.push(...this.pumpPass());
      } while (this.pumpAgain);
    } finally {
      this.pumping = false;
    }
    return Promise.all(started);
  }

  // 같은 단위(같은 parallelGroupId 또는 workerUnitId의 큐 항목 전부, 없으면 항목 하나)로 같이 시작하는 항목들.
  // workerUnitId는 오케스트레이션 작업자 묶음을 묻는 키다(설계 §(4) — parallelGroupId는 쓰지 않는다,
  // 그 필드가 buildAgentPrompt의 무거운 "자기 폴더에만" 계약과 폴더 밖 변경 감시를 함께 켜기 때문이다).
  unitOfQueued(item) {
    const groupId = item.context?.parallelGroupId || item.context?.workerUnitId;
    if (!groupId) return [item];
    return this.turnQueue.filter((entry) => (entry.context?.parallelGroupId || entry.context?.workerUnitId) === groupId);
  }

  // 오케스트레이션 턴이 아닌 활성 단위가 하나라도 있는가. 메인 줄 게이트와 정체 진단이 같이 쓴다(§2.4(c)).
  hasNonOrchestrationActiveUnit() {
    return [...this.activeUnits].some((unit) => !unit.items[0].context.orchestration);
  }

  agentIsRunning(agentId) {
    for (const running of this.runningTurns) {
      if (running.agent.id === agentId) return true;
    }
    return false;
  }

  pumpPass() {
    // 0. 낡은 세대 항목은 시작하지 않고 치운다(시험이 직접 넣은 항목 등).
    const stale = this.turnQueue.filter((item) => item.generation !== this.generation);
    if (stale.length > 0) {
      for (const item of stale) {
        this.removeQueued(item);
        try {
          this.retireTurn(item, undefined, { lost: true });
        } catch (error) {
          console.warn("[agora] 낡은 턴 정리 중 실패:", error?.message || error);
        }
      }
      this.emitTurnStateSafe();
    }

    // 시작할 단위를 모두 고르고 한꺼번에 "돌고 있음"으로 등록한 뒤에 실행을 띄운다. 같은 패스에서 시작하는 턴이
    // 서로를 동시에 도는 턴으로 보게 하려는 것이다.
    const units = [];
    const seen = new Set();
    for (const item of [...this.turnQueue]) {
      if (item.lane !== "fast" || seen.has(item)) continue;
      const members = this.unitOfQueued(item);
      for (const member of members) seen.add(member);
      if (members.some((member) => this.agentIsRunning(member.agent.id))) continue;
      units.push(this.claimUnit(members));
    }
    // 메인 줄은 "활성 단위가 하나도 없을 때"가 아니라 "오케스트레이션이 아닌 활성 단위가 하나도 없을 때"
    // 시작한다(설계 §2.4(c)) — 오케스트레이션이 라운드를 쉬지 않고 도는 동안에도 @all 같은 메인 줄
    // 메시지가 굶지 않는다. activeUnits가 비었으면 every()가 참을 돌려줘 기존 동작과 같다.
    if (!this.hasNonOrchestrationActiveUnit()) {
      const head = this.turnQueue.find((item) => item.lane !== "fast");
      if (head) {
        const members = this.unitOfQueued(head);
        // 돌고 있는 단위가 없으면 runningTurns도 비어 있지만 방어로 한 번 더 본다.
        if (!members.some((member) => this.agentIsRunning(member.agent.id))) units.push(this.claimUnit(members));
      }
    }
    if (units.length === 0) return [];

    // 같은 단위가 아닌, 지금 돌고 있는 다른 턴의 담당자. 모든 단위를 등록한 뒤에 정해야 같은 패스의 턴끼리도 서로 보인다.
    for (const unit of units) {
      for (const item of unit.items) {
        item.concurrentAgents = [...new Set(
          this.liveTurns().filter((running) => !unit.items.includes(running)).map((running) => running.agent.id)
        )];
      }
    }
    this.syncCurrentTurn();
    this.emitTurnStateSafe();
    return units.map((unit) => this.runUnit(unit));
  }

  // 단위를 큐에서 빼 "돌고 있음"으로 등록한다. 던질 수 있는 일은 하지 않는다.
  claimUnit(members) {
    const unit = { items: members };
    for (const item of members) {
      this.removeQueued(item);
      this.releaseQueuedTurn(item);
      this.runningTurns.add(item);
      // 지휘 AI의 첫 턴(사용자 메시지)만 이 표식을 갖는다. claim 시점에 조건이 맞으면 오케스트레이션을
      // 새로 만든다 — 큐에서 기다리는 동안 모드가 꺼지거나 지휘 AI가 바뀌었으면 보통 턴으로 돈다(설계 §2.3).
      if (item.context.orchestrationStart && !item.context.orchestration) {
        this.maybeStartOrchestration(item);
      }
      // 오케스트레이션이 사는 동안 claim되는 모든 오케스트레이션 턴(지휘 AI+작업자)마다 실행 횟수를 올린다(§(5)).
      // round는 "지휘 AI 턴이 지금까지 몇 번 돌았나"이므로 지휘 AI 턴이 claim될 때만 그 값으로 맞춘다.
      if (item.context.orchestration && this.orchestration && this.orchestration.id === item.context.orchestration.id) {
        this.orchestration.executions += 1;
        if (item.context.orchestration.role === "lead") this.orchestration.round = item.context.orchestration.round;
      }
      // 보류 메시지는 "예약 시점"이 아니라 지휘 AI 턴이 실제로 claim되는 이 순간에 확정한다(설계 §(7) —
      // "지휘 AI 턴이 실제로 claim될 때(예약 때가 아니라)"). 예약된 뒤 claim되기 전까지 더 들어온 보류
      // 메시지도 여기서 함께 싣고, 이 턴이 claim되지 못한 채 버려지면(§(8) endOrchestration의 형제
      // 치우기, ×취소 등) heldMessages가 비어 있지 않은 그대로 남아 "전달되지 않았습니다" 안내가 나간다.
      if (item.context.orchestration?.role === "lead" && this.orchestration
        && this.orchestration.id === item.context.orchestration.id && this.orchestration.heldMessages.length > 0) {
        const heldBlock = [
          "=== 사용자가 그 사이 보낸 메시지 ===",
          // 텍스트 없이 첨부만 보낸 메시지는 빈 인용부호 대신 첨부 표시만 남긴다(9b 감사).
          ...this.orchestration.heldMessages.map((held) => {
            const attachNote = held.attachments?.length > 0 ? ` [첨부 ${held.attachments.length}개]` : "";
            return held.text ? `"${held.text}"${attachNote}` : `(첨부만)${attachNote}`;
          }),
          "=== 사용자가 그 사이 보낸 메시지 끝 ===",
        ].join("\n");
        item.context.extraLines = [...(item.context.extraLines || []), heldBlock];
        // 보류 메시지의 첨부는 안내 줄만이 아니라 실제 파일로도 이 턴에 실린다. 오케스트레이션이 모아 두므로
        // 이후 라운드의 지휘 AI 턴과 작업자 턴에도 계속 실린다(CLI 실행은 매번 새 프로세스라 다시 주지 않으면 잃는다).
        this.orchestration.attachments = [...new Set([
          ...this.orchestration.attachments,
          ...this.orchestration.heldMessages.flatMap((held) => held.attachments || []),
        ])];
        item.context.attachments = [...this.orchestration.attachments];
        this.orchestration.heldMessages = [];
      }
      // 단위의 실제 크기는 지금 센다: 구성원이 갈아끼워져 줄었으면 "참가자 N명" 계약도 그 크기를 쓴다.
      item.parallelTotal = members.length;
      // 빠른 턴과 독립 발언 턴은 시작 시점에 끝난 답까지 본다. 일반(이어 발언) 턴은 예약 시점의 기록을 그대로 쓴다.
      if (item.lane === "fast" || item.context.independent) {
        item.promptLimit = this.messages.length;
        // 답할 메시지가 기록의 마지막이면 예전 문구("마지막 메시지에 이어")가 그대로 맞으므로 프롬프트를 바꾸지 않는다.
        // 그 뒤에 다른 참가자의 답이 끝나 들어와 있을 때만 그 메시지를 직접 가리킨다.
        const history = this.promptMessages(item.promptLimit, item.context.independent, item.context.turnRootId);
        const rootMessage = item.context.turnRootId
          ? this.messages.find((message) => message.id === item.context.turnRootId)
          : null;
        const target = history.at(-1)?.id === item.context.turnRootId
          ? ""
          : String(rootMessage?.text || "").replace(/\s+/g, " ").trim().slice(0, 400);
        item.replyTarget = target || null;
      }
    }
    this.activeUnits.add(unit);
    return unit;
  }

  // 지금 실행 중인 턴들. 순차 실행에서는 언제나 0개 또는 1개다.
  syncCurrentTurn() {
    this.currentTurn = this.liveTurns()[0] || null;
  }

  // 단위를 실행한다: 항목들을 동시에 돌리고, 쓰기 방의 독립 발언 단위면 폴더 계약을 본 뒤, 단위를 끝낸다.
  //
  // 같은 파일을 두 담당자가 함께 고치면 나중 쓰기가 이깁니다 — 사용자가 각자
  // 따로 만들라고 지시한 경우를 위한 실행 방식이며, 파일 단위 충돌은 막지 않습니다.
  async runUnit(unit) {
    const members = unit.items;
    // 담당자별 폴더 계약이 지켜졌는지는 실행이 끝난 뒤에 본다. 시작 시각만
    // 기억해 두면 되므로 실행이 늦어지지 않는다. 쓰기 권한 방에서만 본다.
    const startedAt = members.length > 1 && members[0].context.parallelGroupId && this.meta.permissionMode === "workspace-write"
      ? Date.now()
      : null;
    const generation = this.generation;
    let outcomes = [];
    try {
      outcomes = await Promise.all(members.map((item) => this.runQueuedTurn(item)));
      // 중지·초기화로 세대가 바뀌었으면 알리지 않는다. 비워진 대화에 뒤늦은
      // 안내만 남는다.
      if (startedAt !== null && generation === this.generation) {
        await this.reportFolderContractBreaches(members, startedAt);
      }
    } catch (error) {
      console.warn("[agora] 턴 단위 실행 중 실패:", error?.message || error);
    } finally {
      // 단위가 끝나야 일반 줄이 시작할 수 있다. 오케스트레이션 다음 단계(작업자 묶음 짓기, 결과 수집)는
      // activeUnits에서 뺀 뒤·유휴 대기자를 깨우기 전에 건다(설계 §(4)의 자리 — this.orchestration이
      // 여기서 null이 돼야 토론이 기다리고 있었으면 깬다, §2.4(b)).
      this.activeUnits.delete(unit);
      try {
        this.handleOrchestrationUnit(unit, outcomes);
      } catch (error) {
        console.warn("[agora] 오케스트레이션 처리 중 실패:", error?.message || error);
        this.endOrchestration("오케스트레이션이 내부 오류로 끝났습니다. 지금까지의 결과는 위에 있습니다.");
      }
      this.resolveIdleWaiters();
      this.pumpAfterTurn();
    }
  }

  // 펌프 호출이 던져도 약속이 이미 풀린 항목·단위의 정리를 막지 않는다.
  pumpAfterTurn() {
    try {
      this.pumpTurnQueue();
    } catch (error) {
      console.warn("[agora] 턴 펌프 실패:", error?.message || error);
    }
  }

  // 이미 등록(claim)된 항목 하나의 실행. 어떤 예외 뒤에도 장부를 되돌리고 약속을 정확히 한 번 푼다.
  async runQueuedTurn(item) {
    let outcome;
    try {
      outcome = await this.respond(
        item.agent,
        {
          ...item.context,
          promptLimit: item.promptLimit,
          turnId: item.turnId,
          ...(item.parallelTotal !== undefined ? { parallelTotal: item.parallelTotal } : {}),
          ...(item.replyTarget ? { replyTarget: item.replyTarget } : {}),
          ...(item.concurrentAgents?.length > 0 ? { concurrentWork: item.concurrentAgents } : {}),
        },
        item.generation
      );
    } catch {
      outcome = undefined;
    } finally {
      this.runningTurns.delete(item);
      this.syncCurrentTurn();
      this.emitTurnStateSafe();
      item.resolve(outcome);
      // 담당자 게이트는 이 항목이 runningTurns에서 빠지는 순간 풀린다. 단위가 아직 안 끝났어도
      // 풀린 담당자의 빠른 항목은 지금 시작해야 한다.
      this.pumpAfterTurn();
    }
    // runUnit의 Promise.all이 이 값을 받아 오케스트레이션 결과 수집에 쓴다(§(4)·§(7)).
    // item.promise(= scheduleResponse 호출자가 받는 약속)와는 별개 경로다.
    return outcome;
  }

  // 유휴: 돌고 있는 단위(승인·질문 카드를 기다리는 턴, 폴더 감시 중인 단위, 중지했지만 프로세스가 아직 안 끝난 단위 포함)도
  // 기다리는 턴도 없다.
  isIdle() {
    return !this.orchestration && this.activeUnits.size === 0 && this.turnQueue.length === 0 && this.deferredTurnQueue.length === 0;
  }

  waitForIdle() {
    if (this.isIdle()) {
      return Promise.resolve();
    }
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  // 토론이 아닌 일반 턴이 중지·세대 교체로 사라지면 조용히 넘기지 않고
  // 다시 보내라고 알린다.
  isGeneralTurn(item) {
    return !item.context.discussion;
  }

  resolveIdleWaiters() {
    if (!this.isIdle()) return;
    const waiters = this.idleWaiters.splice(0);
    for (const resolve of waiters) resolve();
  }
}

module.exports = { TurnPumpMethods };
