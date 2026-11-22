"use strict";

// 실행 지켜보기: 시작하지 못한 차례와 진전 없는 실행을 알리는 멈춤 감지, 실행 수와 입력 중 표시 추적.
// RunWatchMethods의 메서드는 chat-room.js가 ChatRoom.prototype에 붙인다(attachMethods). this는 방(ChatRoom)이다.

const LOST_TURN_STALL_SECONDS = 120;
// 실행 중인 일반 턴이 이 시간 넘게 진전(delta·도구·파일)이 없으면 한 번 안내한다.
// 큐 정체 경고는 "시작 못 한 턴"만 보고, 러너 무음 감지는 실행을 죽이지 않으므로,
// 한도로 조용히 멈춘 실행에는 이 안내가 유일한 탈출 신호다.
const PROGRESS_STALL_MINUTES = 10;

class RunWatchMethods {
  trackTurnWait(item) {
    if (!this.isGeneralTurn(item)) return;
    if (this.lostTurnNotified.has(item.turnId)) return;
    this.turnStartedAt.set(item.turnId, Date.now());
    const stallTimer = setTimeout(() => this.checkTurnStall(item.turnId), LOST_TURN_STALL_SECONDS * 1000);
    if (typeof stallTimer.unref === "function") stallTimer.unref();
  }

  checkTurnStall(turnId) {
    const startedAt = this.turnStartedAt.get(turnId);
    if (startedAt === undefined) return;
    if (Date.now() - startedAt < LOST_TURN_STALL_SECONDS * 1000) return;
    if (this.lostTurnNotified.has(turnId)) return;
    const queued = this.turnQueue.some((item) => item.turnId === turnId)
      || this.deferredTurnQueue.some((item) => item.turnId === turnId);
    if (!queued) return;
    const item = this.turnQueue.find((item) => item.turnId === turnId)
      || this.deferredTurnQueue.find((item) => item.turnId === turnId);
    // 앞 순서가 돌고 있으면 유실이 아니라 정상 대기다. 예전에는 둘을 구분하지
    // 않고 "유실됐을 수 있으니 다시 보내 주세요"라고만 안내해, 멀쩡히 기다리는
    // 턴을 사용자가 다시 보내게 만들었다.
    //
    // 이때 lostTurnNotified를 소비하면 안 된다. 그 집합은 "이 턴의 유실을 이미
    // 알렸다"는 표시이고, notifyLostTurn이 그걸 보고 건너뛴다. 대기 안내로
    // 태워 버리면 나중에 이 턴이 중지로 실제 버려질 때 아무 안내도 남지 않는다.
    const blockers = this.stallBlockers(item);
    if (blockers) {
      const running = blockers.map((id) => `@${id}`).join(", ");
      this.appendSystem(
        "@" + item.agent.id + " 응답은 아직 차례를 기다리고 있습니다" + (running ? ` (${running} 실행 중)` : "") + ". 그대로 기다리면 이어서 실행됩니다."
        + (this.pendingUserQuestionList().some((question) => blockers.includes(question.agentId)) ? " 실행 중인 응답이 사용자의 답을 기다리는 질문이 있습니다. 그 질문에 답하면 이어집니다." : "")
      );
      return;
    }
    this.lostTurnNotified.add(turnId);
    this.appendSystem("@" + item.agent.id + " 응답이 " + LOST_TURN_STALL_SECONDS + "초 넘게 시작되지 않고 있습니다. 응답이 유실됐을 수 있으니 기다리지 말고 다시 보내 주세요.");
  }

  // 대기 중인 항목이 지금 시작하지 못하는 까닭이 정말 있는지. 있으면 막고 있는 담당자들(비어 있을 수 있다),
  // 없으면 null(= 시작할 수 있는데 못 시작한 상태). 빠른 항목은 자기 단위의 담당자가 돌 때만 막힌 것이고,
  // 다른 담당자가 돌고 있다는 사실은 그 항목을 막지 않는다.
  stallBlockers(item) {
    const running = [...new Set([...this.runningTurns].map((entry) => entry.agent.id))];
    const deferred = this.deferredTurnQueue.includes(item);
    if (item.lane === "fast" && !deferred) {
      const own = [...new Set(this.unitOfQueued(item).map((member) => member.agent.id))].filter((id) => this.agentIsRunning(id));
      return own.length > 0 ? own : null;
    }
    if (deferred && (this.discussionActive || this.discussionRequested)) return running;
    return this.hasNonOrchestrationActiveUnit() || running.length > 0 ? running : null;
  }

  // 이 실행 때문에 막힌 대기 턴의 담당자들: 일반 줄의 대기 턴은 전부(일반 줄은 도는 턴이 모두 끝나야 시작한다),
  // 빠른 줄은 이 담당자의 대기 턴만(다른 담당자의 빠른 턴은 이 실행과 상관없이 시작한다).
  // 같은 담당자가 이어 보낸 메시지도 이 실행 뒤에서 기다리므로 "다른 에이전트만" 거르지 않는다.
  queuedAgentsBehind(agentId) {
    const ids = [];
    for (const item of [...this.turnQueue, ...this.deferredTurnQueue]) {
      if (!this.isGeneralTurn(item)) continue;
      const id = item.agent && item.agent.id;
      if (item.lane === "fast" && id !== agentId) continue;
      if (id && !ids.includes(id)) ids.push(id);
    }
    return ids;
  }

  // 러너가 "N분째 응답 없음"을 알리면, 한도로 멈췄을 수 있음을 한 번만 안내하고
  // 뒤에 막힌 턴을 같이 보여 준다. 실행은 죽이지 않는다(긴 빌드·테스트일 수도 있다).
  noteProgressStall(runId, agent, context, event) {
    if (!event || event.kind !== "status" || !this.isFreeChatContext(context)) return;
    const match = /^(\d+)분째 응답 없음$/.exec(String(event.label || ""));
    if (!match || Number(match[1]) < PROGRESS_STALL_MINUTES) return;
    if (this.progressStallNotified.has(runId)) return;
    this.progressStallNotified.add(runId);
    const behind = this.queuedAgentsBehind(agent.id);
    const tail = behind.length > 0 ? ` 뒤에서 기다리는 턴: ${behind.map((id) => `@${id}`).join(", ")}.` : "";
    this.appendSystem(
      `@${agent.id} 응답이 ${match[1]}분째 진전이 없습니다. 사용량 한도로 멈춰 있을 수 있습니다 — 중지한 뒤 다시 보내거나 다른 담당자에게 보내 주세요.${tail}`
    );
  }

  // 한도로 끝난 실행 뒤에 기다리던 턴이 있으면, 그것들이 이제 이어진다는 것을 알린다.
  noteRateLimitedRun(runId, agent, context) {
    if (!this.isFreeChatContext(context)) return;
    const key = `${runId}:limited`;
    if (this.progressStallNotified.has(key)) return;
    this.progressStallNotified.add(key);
    const behind = this.queuedAgentsBehind(agent.id);
    if (behind.length === 0) return;
    this.appendSystem(
      `@${agent.id}가 사용 한도로 멈춰 실행을 끝냈습니다. 기다리던 ${behind.map((id) => `@${id}`).join(", ")} 턴이 이어서 실행됩니다.`
    );
  }

  notifyLostTurn(item) {
    if (!this.isGeneralTurn(item)) return;
    if (this.lostTurnNotified.has(item.turnId)) return;
    this.lostTurnNotified.add(item.turnId);
    this.turnStartedAt.delete(item.turnId);
    this.appendSystem("중지로 @" + item.agent.id + " 응답 대기가 취소됐습니다. 방금 메시지는 전달되지 않았을 수 있으니 필요하면 다시 보내 주세요.");
  }

  setTyping(agentId, busy) {
    const count = this.typingCounts.get(agentId) || 0;
    const nextCount = busy ? count + 1 : Math.max(0, count - 1);
    if (nextCount === 0) this.typingCounts.delete(agentId);
    else this.typingCounts.set(agentId, nextCount);
    this.emit("typing", { agentId, busy: nextCount > 0 });
  }

  // 화면의 실시간 초안 말풍선을 거둔다. 결과 메시지가 대신 오지 않는 끝(중지·취소·승인 재시도)에서
  // 쓴다. 중지로 세대가 바뀐 뒤에도 가야 하므로 emitEvent의 세대 가드를 거치지 않는다.
  discardLiveRun(runId, agent) {
    this.emit("run-event", { runId, agentId: agent.id, kind: "run-discard" });
  }

  // 실행은 시작한 세대를 기억한다: 중지는 activeRuns를 즉시 0으로 되돌리므로, 취소한 옛 프로세스의 종료가 그 뒤 새로 시작한
  // 실행의 activeRuns를 깎거나 busy:false를 내보내지 않게 세대가 같을 때만 activeRuns를 센다. liveRuns는 세대와 무관하다.
  trackRunStart(generation = this.generation) {
    this.liveRuns += 1;
    if (generation !== this.generation) return generation;
    this.activeRuns += 1;
    if (this.activeRuns === 1) this.emit("busy", true);
    return generation;
  }

  trackRunEnd(generation = this.generation) {
    this.liveRuns = Math.max(0, this.liveRuns - 1);
    if (generation !== this.generation) return;
    this.activeRuns = Math.max(0, this.activeRuns - 1);
    if (this.activeRuns === 0) this.emit("busy", false);
  }
}

module.exports = { RunWatchMethods };
