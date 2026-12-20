"use strict";

// 오케스트레이션: 지휘 AI의 답을 읽어 단계를 실행하고, 결과를 모아 지휘 AI에게 돌려준다.
// OrchestrationMethods의 메서드는 chat-room.js가 ChatRoom.prototype에 붙인다(attachMethods). this는 방(ChatRoom)이다.

const { parseMentions, resolveStageTargets } = require("../chat-mention");

// 지휘 AI에게 넘기는 작업자 결과 블록에서 보고 하나당 싣는 글자 수(넘으면 앞부분만 싣고 전체 글자 수를 적는다).
const LEAD_REPORT_CHARS = 6000;
// 다음 단계 참가자에게 넘기는 앞 단계 결과에서 보고 하나당 싣는 글자 수(검수자가 보고를 온전히 읽을 수 있게 넉넉히).
const STAGE_FORWARD_CHARS = 40000;
// 한 라운드에 지휘 AI가 계획할 수 있는 단계 수(2026-10-20 개정).
const MAX_ORCHESTRATION_STAGES = 4;

function clipReport(text, limit) {
  const value = String(text || "");
  return value.length > limit ? `${value.slice(0, limit)}…(생략, 전체 ${value.length}자)` : value;
}

// 실패한 실행이 남긴 응답은 뒤쪽(가장 최근 출력)이 보고에 가깝다 — 러너는 화면에 흐른 조각을 최대 2MB까지 쌓아 두고
// 실패 말풍선도 끝부분을 보여 준다. 그래서 앞이 아니라 뒤를 남긴다.
function clipTail(text, limit) {
  const value = String(text || "");
  return value.length > limit ? `…(앞부분 생략, 전체 ${value.length}자)\n${value.slice(-limit)}` : value;
}

// 작업자 한 명의 턴 결과를 단계 결과 항목으로 바꾼다. status: done | failed | ask | unavailable | skipped.
// files는 실행 중 Agora가 관찰한 변경 파일(Edit·Write 도구 호출 기준)이다. 작업자가 보고에 쓴 말과 따로 적는다.
function stageEntryFromOutcome(id, outcome) {
  if (outcome === undefined) return { id, status: "unavailable" };
  const files = outcome.evidence?.toolSummary?.changedFiles || [];
  const filesDropped = outcome.evidence?.toolSummary?.changedFilesDropped || 0;
  if (!outcome.ok) {
    return {
      id,
      status: "failed",
      stopReason: outcome.stopReason || "실패",
      error: String(outcome.error || ""),
      partialText: outcome.partialText ? String(outcome.partialText) : "",
      files,
      filesDropped,
    };
  }
  if (outcome.controlRequest?.action === "ASK_USER") {
    return { id, status: "ask", question: outcome.controlRequest.question || "", options: outcome.controlRequest.options || [] };
  }
  return { id, status: "done", text: String(outcome.text || ""), files, filesDropped };
}

function filesLine(entry) {
  if (entry.files.length === 0) return [];
  const more = entry.filesDropped > 0 ? ` 외 ${entry.filesDropped}개` : "";
  return [`관찰된 변경 파일(Edit·Write 도구 호출 기준): ${entry.files.join(", ")}${more}`];
}

// 부를 수 없는 참가자의 까닭(방 권한·설치·로그인, chat-agents.js). 사용자가 꺼 둔 참가자는 까닭이 없다.
function unavailableReasonOf(agent) {
  return agent && !agent.available ? agent.reason || "" : "";
}

function renderStageEntry(entry, limit, reason = "") {
  const id = entry.id;
  if (entry.status === "unavailable") return [`[@${id}] 사용할 수 없음(${reason || "비활성화되었거나 설치되지 않음"})`];
  if (entry.status === "skipped") return [`[@${id}] 건너뜀(${entry.reason})`];
  if (entry.status === "failed") {
    const lines = [`[@${id}] 실패(${entry.stopReason})`, entry.error.slice(0, 1000)];
    if (entry.partialText) {
      lines.push("(실패 전까지 받은 응답)");
      lines.push(clipTail(entry.partialText, limit));
    }
    return [...lines, ...filesLine(entry)];
  }
  if (entry.status === "ask") {
    const lines = [`[@${id}] 질문 있음: ${entry.question}`];
    if (entry.options.length > 0) lines.push(`OPTION: ${entry.options.join(", ")}`);
    return lines;
  }
  return [`[@${id}] 완료`, clipReport(entry.text, limit), ...filesLine(entry)];
}

class OrchestrationMethods {
  // 화면이 구독하는 오케스트레이션 스냅숏(라운드·실행 횟수만 — 설계 §(5)). 일시 정지 표시는
  // 렌더러가 기존 pendingApprovals/userQuestions 스냅숏에서 따로 계산한다(§(9)).
  orchestrationSnapshot() {
    if (!this.orchestration) return null;
    // agentIds: 지휘 AI + 지금 이 오케스트레이션으로 돌고 있는 작업자(§(9) "지휘 AI 또는 작업자 턴이
    // pendingApprovals에 걸려 있으면"의 scope). 화면 상시 표시(라운드·실행 횟수만, §(5))에는 안 쓰고
    // 일시 정지 판정을 무관한 곁가지 대화와 가르는 데만 쓴다.
    const workerIds = this.liveTurns()
      .filter((item) => item.context.orchestration?.id === this.orchestration.id
        && item.context.orchestration.role === "worker")
      .map((item) => item.agent.id);
    return {
      active: true,
      round: this.orchestration.round,
      executions: this.orchestration.executions,
      leadId: this.orchestration.leadId,
      agentIds: [...new Set([this.orchestration.leadId, ...workerIds])],
      // 단계를 실행하는 동안만 있다(상태 줄의 "k/n단계"). 지휘 AI 차례에는 null.
      stage: this.orchestration.stage ? { ...this.orchestration.stage } : null,
    };
  }

  // 지휘 AI에게 가는 메시지가 claim되는 순간(스케줄 시점이 아니라) 조건을 다시 확인하고 오케스트레이션을
  // 만든다(설계 §2.3). 조건이 안 맞으면(모드 꺼짐·지휘 AI 바뀜) 조용히 보통 턴으로 둔다 — 시작한 적 없는
  // 오케스트레이션은 정리할 것이 없다. 토론과 겹치는 좁은 창(§2.4(a))만 한 줄 안내한다.
  maybeStartOrchestration(item) {
    const start = item.context.orchestrationStart;
    const cfg = this.meta.orchestrator || {};
    const stillValid = Boolean(cfg.enabled) && cfg.leadId === start.leadId;
    if (stillValid && (this.discussionRequested || this.discussionActive)) {
      this.appendSystem("오케스트레이션이 토론 시작과 겹쳐 이번 요청은 보통 대화로 처리합니다. 토론이 끝난 뒤 다시 말씀해 주세요.");
      return;
    }
    if (!stillValid || this.orchestration) return;
    this.orchestrationSeq += 1;
    this.orchestration = {
      id: `o${this.sessionId || "s"}-${this.orchestrationSeq}`,
      leadId: start.leadId,
      round: 1,
      executions: 0,
      heldMessages: [],
      rootMessageId: item.context.turnRootId,
      ceilingNoticed: false,
      // 단계 계획(라운드마다 지휘 AI의 STAGE 줄로 짠다)과 지금 실행 중인 단계, 자동 재촉 표시.
      plan: null,
      stage: null,
      nudged: false,
      lastResultBlock: "",
      // 이 오케스트레이션의 모든 턴(지휘 AI 회신·작업자)이 매번 받는 첨부. 첫 요청의 첨부로 시작하고,
      // 지휘 AI가 받은 보류 메시지의 첨부가 더해진다(claimUnit).
      attachments: [...(item.context.attachments || [])],
    };
    item.context.orchestration = { id: this.orchestration.id, role: "lead", round: 1 };
  }

  // runUnit의 finally 전용 공용 문(설계 §(4)) — 오케스트레이션 턴이 아니면 아무것도 하지 않는다.
  // 끝났거나 바뀐 오케스트레이션의 늦은 결과는 역할과 무관하게 조용히 버린다(§(13) 불변식 15).
  handleOrchestrationUnit(unit, outcomes) {
    const marker = unit.items[0].context.orchestration;
    if (!marker) return;
    if (!this.orchestration || this.orchestration.id !== marker.id) return;
    if (marker.role === "lead") {
      this.handleLeadTurnEnd(unit.items[0], outcomes[0]);
    } else if (marker.role === "worker") {
      this.finishWorkerUnit(unit.items, outcomes);
    }
  }

  // 지휘 AI 턴이 끝났다. 읽는 순서(2026-10-20 개정): STAGE 줄(단계 계획) → DONE 줄 → 본문의 @멘션(옛 방식, 한 단계로
  // 동시 실행) → 끝 ASK_USER → 아무 표시 없음(첫 라운드면 그 답이 최종 답, 그 뒤면 한 번 재촉). 옛 방식의 @멘션과
  // ASK_USER가 같이 오면 지금처럼 질문은 버려진다(설계 §(6)).
  handleLeadTurnEnd(item, outcome) {
    const orch = this.orchestration;
    if (outcome === undefined) {
      this.endOrchestration(`@${orch.leadId}를 더 쓸 수 없어 오케스트레이션을 끝냅니다. 지금까지의 결과는 위에 있습니다.`);
      return;
    }
    if (!outcome.ok) {
      this.endOrchestration(`@${orch.leadId} 응답이 실패해 오케스트레이션을 끝냅니다. 지금까지의 결과는 위에 있습니다.`);
      return;
    }
    const control = outcome.orchestrationControl || null;
    if (control && control.stageLines.length > 0) {
      const built = this.buildStagePlan(control.stageLines, orch.leadId, control.canCallSelf);
      if (built.notes.length > 0) {
        this.appendSystem(`STAGE 줄에서 일부를 뺐습니다: ${built.notes.join(", ")}.`);
      }
      if (built.stages.length === 0) {
        this.endOrchestration("STAGE 줄에서 맡길 수 있는 참가자를 찾지 못해 맡기지 못했습니다.");
        return;
      }
      orch.nudged = false;
      this.startStages(item, outcome.messageId, built.stages);
      return;
    }
    if (control && control.done) {
      this.endLeadAnswer(orch, outcome);
      return;
    }
    // 옛 방식: 본문의 @멘션을 한 단계로 읽는다. 그룹 별칭 없이(§(4) — isFastEligible이 쓰는 호출 방식과 같다),
    // 자기 자신을 뺀 멘션이다.
    const text = outcome.text || "";
    const mentionedIds = [...new Set(parseMentions(text, this.agents))].filter((id) => id !== orch.leadId);
    if (mentionedIds.length > 0) {
      const available = new Set(this.enabledAgents().map((agent) => agent.id));
      const workerIds = mentionedIds.filter((id) => available.has(id));
      const unavailableIds = mentionedIds.filter((id) => !available.has(id));
      if (workerIds.length === 0) {
        const reasons = [...new Set(unavailableIds.map((id) => unavailableReasonOf(this.findAgent(id))).filter(Boolean))];
        this.endOrchestration(`⟦${unavailableIds.join(", ")}⟧을 부를 수 없어 맡기지 못했습니다.${reasons.map((reason) => ` ${reason}`).join("")}`);
        return;
      }
      orch.nudged = false;
      this.startStages(item, outcome.messageId, [{ ids: workerIds, unavailable: unavailableIds }]);
      return;
    }
    if (outcome.controlRequest?.action === "ASK_USER") {
      this.endLeadAnswer(orch, outcome);
      return;
    }
    // 아무 표시가 없다. 사용자 요청에 처음 답한 라운드는 그 답이 최종 답이다. 작업 결과를 받은 뒤라면 다음 단계도
    // 완료도 알 수 없으므로 한 번 재촉하고, 재촉한 답도 비어 있으면 안내하고 멈춘다.
    if (orch.nudged) {
      this.endOrchestration("지휘 AI가 다음 단계나 완료를 표시하지 않아 멈췄습니다. 이어 가려면 메시지를 보내 주세요.");
      return;
    }
    if (item.context.orchestration.round >= 2) {
      this.nudgeLead(item);
      return;
    }
    this.endOrchestration(null);
  }

  // 지휘 AI의 이 답이 최종 답이다. 끝 ASK_USER가 있으면 답변 대기 카드를 세우고 끝낸다(설계 §(6)).
  endLeadAnswer(orch, outcome) {
    if (outcome.controlRequest?.action === "ASK_USER" && !outcome.controlRequest.ambiguous) {
      this.setAwaitingUser(orch.leadId, outcome.controlRequest.question || "", outcome.controlRequest.options || [], outcome.controlRequest.multi);
    }
    this.endOrchestration(null);
  }

  // STAGE 줄들을 단계 계획으로 바꾼다. 알 수 없는 이름·자기 자신(canCallSelf가 아닐 때)·중복·단계 수 초과는 버리고
  // 이유를 notes로 돌려준다. canCallSelf는 그 지휘 차례를 시작한 때의 설정이다(지휘 모델을 따로 정했는가). 비활성·미설치
  // 참가자는 단계에 남겨 두었다가 결과에 "사용할 수 없음"으로 적는다.
  buildStagePlan(lines, leadId, canCallSelf = false) {
    const available = new Set(this.enabledAgents().map((agent) => agent.id));
    const seen = new Set();
    const notes = [];
    const stages = [];
    for (const content of lines) {
      const { ids, unknown } = resolveStageTargets(content, this.agents);
      if (unknown.length > 0) notes.push(`알 수 없는 이름 ${unknown.map((token) => `⟦${token}⟧`).join(", ")}`);
      const stage = { ids: [], unavailable: [] };
      for (const id of ids) {
        if (id === leadId && !canCallSelf) {
          notes.push(`지휘 AI @${id} 자신`);
          continue;
        }
        if (seen.has(id)) {
          notes.push(`중복 @${id}`);
          continue;
        }
        seen.add(id);
        (available.has(id) ? stage.ids : stage.unavailable).push(id);
      }
      if (stage.ids.length === 0 && stage.unavailable.length === 0) continue;
      if (stages.length >= MAX_ORCHESTRATION_STAGES) {
        notes.push(`${MAX_ORCHESTRATION_STAGES}단계를 넘은 줄(${[...stage.ids, ...stage.unavailable].map((id) => `@${id}`).join(" ")})`);
        continue;
      }
      stages.push(stage);
    }
    return { stages, notes };
  }

  // 지휘 AI 답이 가리키는 단계 계획을 세우고 첫 단계를 시작한다. 단계 하나는 한 묶음(unit)으로 같이 시작하고,
  // 묶음이 끝나면 finishWorkerUnit이 다음 단계를 잇거나 지휘 AI에게 돌아간다.
  startStages(leadItem, leadMessageId, stages) {
    const orch = this.orchestration;
    orch.plan = {
      round: leadItem.context.orchestration.round,
      leadMessageId,
      stages: stages.map((stage) => ({ ids: [...stage.ids], unavailable: [...stage.unavailable], gone: [] })),
      results: [],
      current: -1,
    };
    this.scheduleStage(0);
  }

  // index번째 단계(0부터)를 한 묶음으로 올린다. 묶음은 쪼개지지 않게 올린다(설계 §(4) — pumpSuspended로 감싼다).
  scheduleStage(index) {
    const orch = this.orchestration;
    const plan = orch.plan;
    const stage = plan.stages[index];
    plan.current = index;
    // 시작 직전에 다시 본다 — 계획을 짠 뒤 참가자가 비활성이 됐을 수 있다.
    const available = new Set(this.enabledAgents().map((agent) => agent.id));
    const runnable = stage.ids.filter((id) => available.has(id));
    stage.gone = [...stage.unavailable, ...stage.ids.filter((id) => !available.has(id))];
    if (runnable.length === 0) {
      plan.results[index] = stage.gone.map((id) => ({ id, status: "unavailable" }));
      this.afterStage(index);
      return;
    }
    if (orch.executions + runnable.length > this.executionCeiling) {
      this.endOrchestration(`실행 횟수 안전선(${this.executionCeiling}회)에 닿아 더 맡기지 않았습니다. 메시지를 보내면 이어 갑니다.`);
      return;
    }
    orch.stage = { index: index + 1, total: plan.stages.length, agentIds: runnable };
    // 앞 단계 결과는 다음 단계 참가자의 프롬프트로 넘긴다. 작업자는 서로의 답을 대화 기록에서 못 보므로(independent) 이 블록이 유일한 통로다.
    const priorBlock = index > 0 ? [this.renderStageBlock(plan, "앞 단계 결과", index, STAGE_FORWARD_CHARS)] : [];
    const workerUnitId = `wu-${orch.id}-${plan.round}-${index + 1}`;
    // 원 요청의 첨부와 지휘 AI가 이미 받은 보류 메시지의 첨부를 작업자에게도 그대로 물려준다.
    const attachments = [...orch.attachments];
    this.pumpSuspended += 1;
    try {
      for (const agentId of runnable) {
        const agent = this.findAgent(agentId);
        if (!agent) continue;
        this.scheduleTurn(agent, {
          orchestration: { id: orch.id, role: "worker", round: plan.round, stage: index + 1, stageTotal: plan.stages.length },
          workerUnitId,
          turnRootId: plan.leadMessageId,
          independent: true,
          attachments,
          extraLines: priorBlock,
        }, { lane: "fast" });
      }
    } finally {
      this.pumpSuspended -= 1;
      this.pumpTurnQueue();
    }
    this.emitTurnStateSafe();
  }

  // 단계 하나가 끝났다(plan.results[index]가 채워졌다): 다음 단계를 잇거나 지휘 AI에게 돌아간다.
  // 일부만 실패하면 다음 단계를 계속하고, 단계의 참가자가 모두 실패·불가용이거나 누가 질문(ASK_USER)을 남겼으면
  // 남은 단계를 건너뛰고 돌아간다.
  afterStage(index) {
    const orch = this.orchestration;
    const plan = orch.plan;
    const entries = plan.results[index];
    const hasNext = index + 1 < plan.stages.length;
    const allBad = entries.every((entry) => entry.status === "failed" || entry.status === "unavailable");
    const asked = entries.some((entry) => entry.status === "ask");
    if (hasNext && !allBad && !asked) {
      this.scheduleStage(index + 1);
      return;
    }
    if (hasNext) {
      const reason = allBad ? "앞 단계가 모두 실패했거나 쓸 수 없어" : "앞 단계에서 질문이 나와";
      for (let later = index + 1; later < plan.stages.length; later += 1) {
        const stage = plan.stages[later];
        plan.results[later] = [...stage.ids, ...stage.unavailable].map((id) => ({ id, status: "skipped", reason }));
      }
    }
    this.replyToLead();
  }

  // 작업자 묶음(단계 하나)이 전부 끝났다: 결과를 단계 결과에 적고 다음으로 넘어간다(설계 §(7)).
  finishWorkerUnit(members, outcomes) {
    const orch = this.orchestration;
    const plan = orch.plan;
    const marker = members[0].context.orchestration;
    const index = (marker.stage || 1) - 1;
    if (!plan || plan.round !== marker.round || plan.current !== index || plan.results[index]) return;
    const entries = members.map((item, position) => stageEntryFromOutcome(item.agent.id, outcomes[position]));
    // 시작 전에 걸러져 claim하지 않은 작업자도 결과에서 빠지지 않게 적는다(설계 §(7)·불변식 7).
    for (const id of plan.stages[index].gone) entries.push({ id, status: "unavailable" });
    plan.results[index] = entries;
    this.afterStage(index);
  }

  // 단계 결과 블록. 단계가 하나뿐이면 예전 모양 그대로고, 둘 이상이면 [k단계] 머리를 붙인다.
  renderStageBlock(plan, title, upTo, limit) {
    const multi = plan.stages.length > 1;
    const lines = [`=== ${title}(라운드 ${plan.round}) ===`];
    for (let index = 0; index < upTo; index += 1) {
      if (multi) lines.push(`[${index + 1}단계]`);
      for (const entry of plan.results[index] || []) {
        lines.push(...renderStageEntry(entry, limit, unavailableReasonOf(this.findAgent(entry.id))));
        lines.push("---");
      }
    }
    lines.push(`=== ${title} 끝 ===`);
    return lines.join("\n");
  }

  // 지휘 AI 회신·재촉처럼 차례를 하나 더 여는 곳에서 실행 횟수 안전선을 본다. 닿으면 오케스트레이션을 끝내고 true를 돌려준다.
  endIfExecutionCeiling(what) {
    if (this.orchestration.executions + 1 <= this.executionCeiling) return false;
    this.endOrchestration(`실행 횟수 안전선(${this.executionCeiling}회)에 닿아 ${what}. 메시지를 보내면 이어 갑니다.`);
    return true;
  }

  // 지휘 AI의 다음 차례(회신·재촉)를 여는 단 하나의 입구. 실행 횟수 안전선, 라운드 안전선, 지휘 AI 사용 가능 여부를 한 곳에서
  // 본 뒤 차례를 예약한다. 하나라도 걸리면 오케스트레이션을 끝내고 열지 않는다.
  // 보류 메시지는 여기서 싣지 않는다 — claimUnit이 이 턴이 "실제로 claim되는" 순간에 싣고 비운다(§(7)·claimUnit 참고). 예약과
  // claim 사이에 또 보류 메시지가 들어올 수 있고, claim되지 못한 채 버려지면(안전선이 다시 걸리거나 ×로 지워지는 등) heldMessages가
  // 그대로 남아 있어야 endOrchestration의 "전달되지 않았습니다" 안내가 정확히 나간다(§(13) 불변식 10).
  openLeadTurn(round, extraLines, ceilingNotice) {
    const orch = this.orchestration;
    if (this.endIfExecutionCeiling(ceilingNotice)) return;
    if (round > this.roundCeiling) {
      this.endOrchestration(`라운드 안전선(${this.roundCeiling})에 닿아 멈췄습니다. 메시지를 보내면 이어 갑니다.`);
      return;
    }
    const leadAgent = this.findAgent(orch.leadId);
    if (!leadAgent || !leadAgent.available || leadAgent.enabled === false) {
      this.endOrchestration(`@${orch.leadId}를 더 쓸 수 없어 오케스트레이션을 끝냅니다. 지금까지의 결과는 위에 있습니다.`);
      return;
    }
    this.scheduleTurn(leadAgent, {
      orchestration: { id: orch.id, role: "lead", round },
      turnRootId: orch.rootMessageId,
      extraLines,
      // 원 요청의 첨부(와 앞 라운드에서 받은 보류 메시지의 첨부)를 2라운드 이상에서도 다시 싣는다(단계 작업자와 같은 패턴, 9b 감사).
      attachments: [...orch.attachments],
    }, { lane: "fast" });
  }

  // 모든 단계가 끝났다: 결과 블록을 짜고 안전선을 거쳐 지휘 AI의 다음 회신 턴을 claim한다.
  replyToLead() {
    const orch = this.orchestration;
    const plan = orch.plan;
    const round = plan.round;
    const block = this.renderStageBlock(plan, "작업자 결과", plan.stages.length, LEAD_REPORT_CHARS);
    orch.plan = null;
    orch.stage = null;
    orch.lastResultBlock = block;
    this.emitTurnStateSafe();
    this.openLeadTurn(round + 1, [block], "지휘 AI의 회신을 열지 않았습니다. 작업자 결과는 위에 있습니다");
  }

  // 작업 결과를 받은 지휘 AI가 STAGE·DONE·질문·@멘션 어느 것도 쓰지 않았다: 한 번 더 열어 표시를 요청한다.
  // 재촉 차례도 라운드와 실행 횟수에 들어간다. 앞 라운드의 결과 블록을 다시 실어 판단 근거를 잃지 않게 한다.
  nudgeLead(item) {
    const orch = this.orchestration;
    orch.nudged = true;
    const notice = [
      "=== 지휘 차례 안내 ===",
      "직전 답에 `STAGE:` 줄도 `DONE` 줄도 `ASK_USER` 줄도 없어서 Agora가 다음에 무엇을 할지 알 수 없습니다.",
      "맡길 작업이 더 있으면 답 맨 끝에 `STAGE: @이름` 줄을 쓰고, 모두 끝났으면 `DONE` 줄로 마무리하세요. 이미 사용자에게 보일 최종 답을 썼다면 같은 내용을 반복하지 말고 `DONE` 한 줄만 쓰세요.",
      "=== 지휘 차례 안내 끝 ===",
    ].join("\n");
    this.openLeadTurn(item.context.orchestration.round + 1, [...(orch.lastResultBlock ? [orch.lastResultBlock] : []), notice], "지휘 AI에게 다시 묻지 않았습니다");
  }

  // 오케스트레이션을 끝내는 모든 경로(×취소·모드 끔·지휘 AI 못 씀·안전선·정상 끝맺음)가 공유하는 헬퍼
  // (중지·잠깐·삭제·종료는 stopAllSilently가 이미 큐 전체를 치우므로 이 헬퍼를 쓰지 않는다, 설계 §(8)).
  endOrchestration(notice) {
    if (!this.orchestration) return;
    const orch = this.orchestration;
    // 형제를 치운다: 같은 오케스트레이션 id의 아직 claim 안 된 대기 항목(작업자 묶음의 나머지,
    // 지휘 AI의 대기 중인 회신 턴)을 전부 큐에서 뺀다. 개별 유실 안내는 내지 않는다.
    for (const item of [...this.turnQueue, ...this.deferredTurnQueue]) {
      if (item.context.orchestration?.id === orch.id) {
        this.removeQueued(item);
        this.retireTurn(item, undefined, { lost: false });
      }
    }
    let line = notice || "";
    if (orch.heldMessages.length > 0) {
      const heldNotice = "그 사이 보낸 메시지 " + orch.heldMessages.length + "개는 지휘 AI에게 따로 묶어 전달되지 않았습니다(대화에는 그대로 남아 있습니다).";
      line = line ? `${line} ${heldNotice}` : heldNotice;
    }
    if (line) this.appendSystem(line);
    this.orchestration = null;
    this.resolveIdleWaiters();
    this.pumpAfterTurn();
    this.emitTurnStateSafe();
  }
}

module.exports = { OrchestrationMethods, MAX_ORCHESTRATION_STAGES };
