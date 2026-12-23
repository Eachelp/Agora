"use strict";

// 응답 차례 하나 실행하기: 실행 설정, 기억 대기, 프롬프트 조립, CLI 실행과 승인 재시도, 결과를 대화에 남기기.
// ResponseTurnMethods의 메서드는 chat-room.js가 ChatRoom.prototype에 붙인다(attachMethods). this는 방(ChatRoom)이다.

const { parseMentions } = require("../chat-mention");
const { buildAgentPrompt } = require("../chat-prompt");
const {
  parseRememberLines,
  createLeadStreamFilter,
  parseOrchestrationControl,
  parseControlOutput,
  stripControlOutput,
} = require("../control-output");
const { approvalGrant } = require("./questions");
const { redactSensitiveText } = require("../redact");
const { createRepeatFailureDetector, repeatFailureNotice } = require("../chat-repeat-failure");
const { createStepTracker } = require("../chat-run-steps");
const { MAX_ORCHESTRATION_STAGES } = require("./orchestration");

// 작업용 채팅에서는 캐릭터 이모티콘 이미지를 더 이상 렌더링하지 않습니다.
// 다만 예전 습관이나 실수로 에이전트가 [[CODEPET_EMOTE:...]] 표기를 남기면
// 화면에 제어 태그가 그대로 노출되지 않도록 텍스트에서만 조용히 제거합니다.
// 성공한 새 응답(readTurnReply)에만 적용합니다. 실패한 차례의 부분 출력과 저장된 옛 기록을 읽는 길에서는 쓰지 않습니다.
const EMOTICON_TAG_PATTERN = /\[\[CODEPET_EMOTE:[^\]\r\n]+\]\]/g;

function stripEmoticonTags(value) {
  return String(value || "")
    .replace(EMOTICON_TAG_PATTERN, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// 기억: 차례가 시작할 때 그 사용자 메시지의 recall 결과를 기다리는 최대 시간. 넘으면 그 차례는 기억 없이 간다.
const MEMORY_WAIT_MS = 3000;
// ponytail: 방이 recall 약속을 들고 있는 뿌리 메시지 수. 방은 앱이 켜져 있는 동안 닫히지 않아 가장 오래된 뿌리부터 버린다.
// 그사이 새 뿌리가 50개 넘게 생긴 아주 긴 오케스트레이션은 다음 차례에 recall을 한 번 더 한다(문제가 되면 진행 중인 오케스트레이션의 뿌리를 고정한다).
const MEMORY_ROOTS = 50;

// recall 약속을 최대 MEMORY_WAIT_MS만 기다린다(약속은 reject하지 않는다). 늦게 온 결과는 방의 캐시에 남아 같은 뿌리의 다음 차례가 쓴다.
function waitMemory(pending) {
  let timer;
  const late = new Promise((resolve) => {
    timer = setTimeout(() => resolve({
      block: "",
      reason: `기억을 ${MEMORY_WAIT_MS / 1000}초 안에 받지 못했습니다.`,
    }), MEMORY_WAIT_MS);
    if (typeof timer.unref === "function") timer.unref();
  });
  return Promise.race([pending, late]).finally(() => clearTimeout(timer));
}

// 일하는 도중 묻는 질문 도구를 붙일 수 있는 방 권한(파일 작업). 대화 전용(chat)에는 붙이지 않는다.
const FILE_WORK_PERMISSIONS = new Set(["workspace-read", "workspace-write"]);

class ResponseTurnMethods {
  promptMessages(promptLimit = null, independent = false, turnRootId = null) {
    const messages = this.messages;
    if (!Number.isInteger(promptLimit) || promptLimit < 0) {
      return messages.filter((message) => message.authorType !== "system" && !message.error);
    }
    const cap = Math.min(promptLimit, messages.length);
    const base = messages.slice(0, cap);
    if (independent) {
      // 독립 발언은 같은 뿌리의 형제 답만 뺀다. 그 밖의 시작 전에 끝난 답(앞 질문의 답 포함)은 본다.
      return base.filter((message) => message.authorType !== "system" && !message.error
        && !(turnRootId && message.turnRootId === turnRootId && message.authorType === "agent"));
    }
    const roots = new Set(base.map((message) => message.turnRootId).filter(Boolean));
    const extra = messages.slice(cap).filter(
      (message) => message.turnRootId && roots.has(message.turnRootId)
    );
    return [...base, ...extra].filter((message) => message.authorType !== "system" && !message.error);
  }

  // 이 차례에 붙일 기억 약속(없으면 null). recall은 뿌리(이 차례를 일으킨 사용자 메시지)마다 처음 온 차례가 한 번만
  // 시작하고(갈아끼워지거나 중지돼 시작하지 못한 메시지는 부르지 않는다), 같은 뿌리의 다음 차례는 그 약속을 다시 쓴다. 작업자의
  // turnRootId는 지휘 AI 답이라(scheduleStage) 오케스트레이션의 뿌리로 찾는다. 토론 참가자 차례는 뿌리가 없어 토론의 주제 메시지를 뿌리로 삼는다:
  // 그 메시지로 이미 받은 recall이 있으면 다시 쓰고, 없으면 토론 전체가 한 번만 부른다. 기록관·결론 종합·쉽게 설명·전달 차례는 뿌리가 없어 기억이 없다.
  // 토론은 새 메시지 없이도 언제든 열 수 있어서 토론 차례는 받아 둔 약속을 꺼내기 전에 지금도 기억을 쓰는 방인지 먼저 본다(끈 뒤에 연 토론이 옛 기억을 쓰지 않게).
  // 약속은 지우지 않는다: 다시 켜면 다시 쓰고, 끈 채 보낸 메시지의 null도 그대로라 그 뒤에 켜도 새 메시지 전까지는 기억이 없다. 한 메시지로 이어지는 다른 차례는 끈 뒤에도 받은 기억을 쓴다(끄기는 다음 메시지부터).
  memoryFor(context) {
    if (!this.recallMemory) return null;
    const rootId = context.orchestration?.role === "worker"
      ? this.orchestration?.rootMessageId
      : context.turnRootId || context.discussion?.topicMessageId;
    if (!rootId) return null;
    if (context.discussion && this.memoryOn && !this.memoryOn()) return null;
    if (!this.memoryRecalls.has(rootId)) {
      const root = this.messages.find((message) => message.id === rootId);
      // 글이 있는 사용자 메시지만 질의가 된다(첨부만 보낸 빈 글은 아니다). 사용자 메시지가 없는 방의 토론은 첫 메시지(시스템·AI 글)를
      // 주제 메시지로 삼아 뿌리가 사용자 글이 아닐 수 있다. 부르지 않은 뿌리도 null로 적어 둔다.
      this.memoryRecalls.set(rootId, root?.authorType === "user" && root.text ? this.recallMemory(root.text) : null);
      if (this.memoryRecalls.size > MEMORY_ROOTS) this.memoryRecalls.delete(this.memoryRecalls.keys().next().value);
    }
    return this.memoryRecalls.get(rootId);
  }

  async respond(agent, context = {}, generation = this.generation) {
    // 이 에이전트가 새 턴을 시작한다 = 직전 되질문에 대한 응답이 진행된다.
    // 대기 배지를 먼저 내려, 답을 받는 동안 옛 질문이 남아 있지 않게 한다.
    this.clearAwaitingUser(agent.id);
    return this.runResponseTurn(agent, context, generation);
  }

  async runResponseTurn(agent, context = {}, generation = this.generation) {
    // 큐에서 기다리는 사이 참가자가 비활성화되거나 CLI가 사라졌다면 실행하지 않습니다.
    const turn = this.prepareTurnSettings(agent, context);
    if (!turn) return;
    agent = turn.agent;
    const { responseAgentMeta, orchestrationRole, questionPurpose, questionToolPossible } = turn;
    // 기억을 쓰는 차례만 여기서 최대 3초 기다린다(이미 풀린 약속이면 바로 지나간다). 쓰지 않는 차례(null)는 await 없이 지나가 지금과 같은 순간에 시작한다.
    let memoryBlock = "";
    const memoryPending = this.memoryFor(context);
    if (memoryPending) {
      const memory = await waitMemory(memoryPending);
      // 기다리는 사이 세대가 바뀌었거나(중지·잠깐·초기화) 오케스트레이션이 끝났으면 시작하지 않는다. run-start 전이라 거둘 초안이 없다.
      if (generation !== this.generation) return;
      if (context.orchestration && this.orchestration?.id !== context.orchestration.id) return;
      // 이유는 실패가 이어지는 동안 한 번만 알리고, 기억을 받으면(관련 기억이 없었어도) 다음 실패 때 다시 알린다(chat-ipc saveFailureNoticed와 같은 규칙).
      if (memory.reason && !this.memoryNoticed) this.appendSystem(`${memory.reason} 기억 없이 진행합니다.`);
      this.memoryNoticed = Boolean(memory.reason);
      memoryBlock = memory.block;
    }
    // 기억을 쓰는 차례(작업자는 빼고)는 오래 남길 것을 답 끝 REMEMBER 줄로 고르게 하고 그 줄을 읽어 넘긴다. 토론 발언은 확정된 사실이 아니라 주장이라
    // 기억을 읽기만 하고 저장하지 않는다(토론의 결과는 기록관 요약이 맡는다). 쓰지 않는 차례는 지금과 같다.
    turn.rememberable = Boolean(memoryPending && this.rememberMemory) && orchestrationRole !== "worker" && !context.discussion;
    let prompt;
    let buildPrompt;
    try {
      buildPrompt = this.turnPromptBuilder(turn, context, memoryBlock);
      prompt = buildPrompt(questionToolPossible);
    } catch (error) {
      const stopReason = error?.code || "PROMPT_BUILD_FAILED";
      this.appendSystem(`프롬프트를 만들지 못해 응답을 시작하지 않았습니다. (${error?.message || "알 수 없는 오류"})`);
      return { ok: false, stopReason, error: error?.message || stopReason };
    }

    let result;
    let runId;
    let approvedRetry = false;
    // 승인한 요청의 범위(approvalGrant). 다시 실행할 때 무엇을 열지 정한다.
    let approvedGrant = null;
    // 승인 뒤 다시 실행할 때 승인을 요청한 앞 실행의 runId. 실행 요약(runs.jsonl)이 한 차례의 두 줄을 잇는다.
    let retryOf = null;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const started = this.startTurnRun(turn, context, generation);
      runId = started.runId;
      const emitEvent = started.emitEvent;
      let run;
      let runPrompt = prompt;
      let questionHandle = null;
      try {
        if (typeof this.prepareAgent === "function") {
          await this.prepareAgent({ agent, runId });
          if (generation !== this.generation) {
            this.discardLiveRun(runId, agent);
            return;
          }
        }
        if (questionToolPossible) {
          questionHandle = await this.beginQuestionRun(agent, runId, context.turnId, questionPurpose);
          if (generation !== this.generation) {
            this.discardLiveRun(runId, agent);
            return;
          }
          // 못 붙였으면 프롬프트도 도구 없는 모양으로(ask_user를 쓰라고 해 놓고 없으면 안 된다).
          if (!questionHandle) runPrompt = buildPrompt(false);
        }
        // 일반 대화의 Claude·Codex는 앞 차례의 CLI 세션을 이어받는다(승인 뒤 재실행은 늘 새 실행이다. 승인한 폴더(grantDirs)는 그 재실행에만 생기고 Codex 이어받기로는 열 수 없다). 계획의 전체 프롬프트가 이 차례의 프롬프트다.
        const cliSession = approvedRetry ? null : this.cliSessions?.plan(
          this.turnPromptArgs(turn, context, memoryBlock, Boolean(questionHandle)),
          { rawMessages: this.messages, workspace: this.meta.workspace }
        ) || null;
        if (cliSession) runPrompt = cliSession.prompt;
        const runInput = { runId, runPrompt, emitEvent, approvedRetry, approvedGrant, questionHandle, retryOf, cliSession };
        run = this.runAgent(this.turnRunRequest(turn, context, runInput));
        const questionRun = this.questionRuns.get(runId);
        if (questionRun) questionRun.run = run;
        this.cancels.add(run.cancel);
        result = await run.promise;
        // 별칭(fable)으로 실행했더라도 CLI가 보고한 실제 모델을 응답 헤더에 남깁니다.
        if (typeof result?.resolvedModel === "string" && result.resolvedModel) {
          responseAgentMeta.resolvedModel = result.resolvedModel;
        }
      } catch (error) {
        const detail = error?.message || (error == null ? "" : String(error));
        result = { ok: false, error: detail || "에이전트 실행 중 내부 오류가 발생했습니다." };
      } finally {
        if (run) this.cancels.delete(run.cancel);
        // 질문 도구가 붙었던 실행이면 남은 질문을 정리하고 중계소 등록을 푼다(중지로 이미 정리됐어도 안전하다).
        this.closeQuestionRun(runId, { submitting: result?.ok ? "answered" : "interrupted" });
        this.setTyping(agent.id, false);
        this.trackRunEnd(generation);
      }
      if (generation !== this.generation || result?.cancelled) {
        this.discardLiveRun(runId, agent);
        return;
      }
      emitEvent({ kind: "run-end", ok: Boolean(result?.ok) });
      if (result?.rateLimited) this.noteRateLimitedRun(runId, agent, context);
      if (!result?.approvalRequired || agent.autoApprove || approvedRetry) break;
      // 승인할 수 없는 권한이면 카드를 띄우지 않고 무엇을 바꿔야 하는지 사유를 단 실패로 끝낸다(unapprovableResult).
      const unapprovable = this.unapprovableResult(turn, result);
      if (unapprovable) {
        result = unapprovable;
        break;
      }
      // 이 실행의 결과 메시지는 오지 않는다(승인 뒤 다시 실행). 승인을 기다리는 동안 점선
      // 초안 말풍선이 응답 중으로 남지 않게 거둔다.
      this.discardLiveRun(runId, agent);
      approvedGrant = approvalGrant(result.approval);
      // 승인 카드의 설명도 CLI 원문이라 가려서 보낸다.
      const approved = await this.requestApproval(agent, { ...result.approval, detail: redactSensitiveText(String(result.approval?.detail || "")) });
      if (generation !== this.generation) return;
      if (!approved) {
        // 사유만 바꾸고 진단 정보는 남긴다. 실패 문구가 "원본 로그를 확인해
        // 주세요"라고 안내하는데 정작 그 로그 이름과 부분 출력을 여기서
        // 버리면, 거부한 사용자만 아무 단서도 못 보게 된다.
        result = {
          ...result,
          ok: false,
          approvalRequired: false,
          error: "권한 요청을 거부했습니다.",
        };
        break;
      }
      approvedRetry = true;
      retryOf = runId;
    }

    // 세대가 바뀌었으면(중지/초기화) 결과를 버립니다. 늦게 도착한 응답이
    // 새 대화에 끼어드는 것을 막는 stale-run 가드입니다.
    if (generation !== this.generation || result?.cancelled) return;

    if (!result?.ok) return this.recordFailedTurn(turn, context, result, runId);
    return this.recordTurnReply(turn, context, result, runId);
  }

  // 실행 설정: 이 차례에 쓸 참가자 설정(지휘 차례면 지휘 모델·노력·읽기 전용), 응답 머리글, 권한, 질문 도구를 정한다.
  // 큐에서 기다리는 사이 참가자가 꺼졌거나 CLI가 사라졌으면 null이다.
  prepareTurnSettings(agent, context) {
    const currentAgent = this.findAgent(agent.id);
    if (!currentAgent || !currentAgent.available || currentAgent.enabled === false) return null;
    agent = {
      ...currentAgent,
      ...(context.agentConfig || {}),
    };
    // 지휘 차례만 방이 따로 정한 지휘 모델·노력·읽기 전용을 쓴다(2026-10-20 개정). 읽는 시점이 이 턴의 실행 직전이라
    // 설정을 바꾸면 다음 지휘 차례부터 적용된다. 작업자 차례는 참가자의 원래 설정 그대로 돈다.
    const leadSettings = context.orchestration?.role === "lead" ? (this.meta.orchestrator || {}) : null;
    if (leadSettings?.leadModel) agent = { ...agent, model: leadSettings.leadModel, resolvedModel: null };
    if (leadSettings?.leadEffort) agent = { ...agent, effort: leadSettings.leadEffort };
    // 읽기 전용은 쓰기 방에서만 뜻이 있다(대화 전용·읽기 방은 이미 파일을 못 고친다). 자동 승인은 쓰기 권한에서만 유효하므로 같이 끈다.
    const leadReadOnly = Boolean(leadSettings?.leadReadOnly) && this.meta.permissionMode === "workspace-write";
    if (leadReadOnly) agent = { ...agent, autoApprove: false };
    // 자기 호출을 허용하는지는 이 지휘 차례를 시작한 때의 설정으로 정한다. 프롬프트가 그렇게 안내했으므로, 답이 끝나기 전에
    // 지휘 모델 설정이 바뀌어도 이 답의 계획은 흔들리지 않는다(바뀐 설정은 다음 지휘 차례부터 적용된다).
    const leadCanCallSelf = Boolean(leadSettings?.leadModel);
    const responseAgentMeta = {
      model: agent.model || "default",
      resolvedModel: agent.resolvedModel || (agent.model && agent.model !== "default" ? agent.model : null),
      effort: agent.effort || "default",
      version: agent.version || "",
      ...(context.discussionSummary
        ? { discussionSummary: context.discussionSummary }
        : {}),
    };

    // 토론 결론 종합과 쉽게 설명은 대화 전용이다. 나머지는 방 권한 그대로다.
    const permissionMode = context.discussionSummary || context.simplifyMeta
      ? "chat"
      : leadReadOnly
        ? "workspace-read"
        : this.meta.permissionMode;

    const mentionDepth = context.mentionDepth || 0;
    const orchestrationRole = context.orchestration?.role || null;

    // 이 턴이 실행 중 질문 도구를 붙일 수 있는 종류인가. 자유 대화이면서 파일 작업 권한(읽기·쓰기)이 있는
    // 턴만이다. 토론·결론 종합·쉽게 설명 같은 도우미 턴과 대화 전용(chat) 턴은 아니다 — 대화 전용 답은
    // 짧아 끝에서 묻는 것으로 충분하고, 붙이면 시작이 느려지고 토큰이 늘기만 한다. 작업자는 늘 꺼진다
    // (설계 §(6)) — 작업자가 되물을 유일한 길은 응답 끝 ASK_USER(지휘 AI에게 전달)뿐이다.
    const questionPurpose = orchestrationRole === "worker"
      ? "other"
      : this.isFreeChatContext(context) && FILE_WORK_PERMISSIONS.has(permissionMode) ? "chat" : "other";
    let questionToolPossible = false;
    try {
      questionToolPossible = Boolean(this.questionTool?.canAttach?.(agent, questionPurpose));
      // 셸 래퍼(.cmd) 설치는 조용히 빠지면 카드가 왜 안 뜨는지 알 길이 없다. 이 방에서 에이전트마다 한 번 알린다(기억은 앱을 켜 둔 동안만이라 다시 켜면 다시 한 번).
      if (!questionToolPossible && questionPurpose === "chat" && this.questionTool?.support?.(agent, questionPurpose)?.code === "shell" && !this.questionShellNoticed.has(agent.id)) {
        this.questionShellNoticed.add(agent.id);
        this.appendSystem(`@${agent.id}는 설치 방식 때문에 작업 중 질문 기능을 쓸 수 없습니다. 결정이 필요하면 답변 끝에서 선택지로 묻습니다.`);
      }
    } catch {
      // 질문 도구를 붙일 수 있는지 알 수 없으면 붙이지 않고 진행한다.
    }
    return {
      agent,
      leadReadOnly,
      leadCanCallSelf,
      responseAgentMeta,
      permissionMode,
      mentionDepth,
      orchestrationRole,
      questionPurpose,
      questionToolPossible,
      // 기억을 쓰는 차례인지는 기억 대기 뒤 runResponseTurn이 정한다. 프롬프트·스트림 필터·답 읽기가 그 값을 쓴다.
      rememberable: false,
    };
  }

  // 프롬프트 조립: 질문 도구를 붙이는지(userQuestionTool)만 달리해 다시 만들 수 있게 함수로 돌려준다.
  // 대화 기록·참가자·지휘 AI는 부를 때 읽는다.
  turnPromptBuilder(turn, context, memoryBlock) {
    return (userQuestionTool) => buildAgentPrompt(this.turnPromptArgs(turn, context, memoryBlock, userQuestionTool));
  }

  // 이 차례가 보는 대화.
  turnMessages(context) {
    return context.discussionSummaryMessages || this.promptMessages(context.promptLimit, context.independent, context.turnRootId);
  }

  // buildAgentPrompt에 넘길 값. CLI 세션 이어받기 계획(chat/cli-sessions.js)도 같은 값을 쓴다.
  turnPromptArgs(turn, context, memoryBlock, userQuestionTool) {
    const { agent, permissionMode, mentionDepth, orchestrationRole, leadReadOnly, leadCanCallSelf, rememberable } = turn;
    return {
      agent,
      agents: this.enabledAgents(),
      messages: this.turnMessages(context),
      maxMessages: this.maxPromptMessages,
      permissionMode,
      projectContext: this.meta.projectContext,
      memoryBlock,
      memoryRemember: rememberable,
      rulesContext: this.meta.rulesContext,
      workflowContext: this.meta.workflowContext,
      discussion: context.discussion || null,
      discussionSummary: context.discussionSummary || null,
      simplifyMeta: context.simplifyMeta || null,
      broadcast: context.broadcast || null,
      // 독립 발언 묶음으로 동시에 도는 턴이면, 각자 자기 폴더에서만 쓰도록
      // 계약을 준다(폴더 이름은 담당자 id — 누가 만들었는지 그대로 남는다).
      // 단위의 실제 크기가 1이면(구성원이 갈아끼워지거나 취소됐으면) 함께 도는 참가자가 없으므로 계약도 없다.
      parallel: context.parallelGroupId && context.parallelTotal !== 1
        ? { folder: agent.id, total: context.parallelTotal || 0 }
        : null,
      // 같은 단위가 아닌, 지금 돌고 있는 다른 턴(쓰기 방의 동시 작업 계약과 "아직 대화에 없는 답" 안내).
      concurrentWork: context.concurrentWork || [],
      // 시작 시점 기록을 쓰는 턴(빠른 턴, 독립 발언 턴)이 답할 사용자 메시지.
      replyTarget: context.replyTarget || null,
      handoff: context.handoff || null,
      // 토론·결론 종합·쉽게 설명에서는 @멘션 호출을 끈다. 연쇄 깊이 상한도 여기서 막는다
      // ('AI끼리 계속 부르기'가 켜져 있으면 scheduleMentionReplies가 깊이 상한을 보지 않으므로 여기서도 막지 않는다).
      // 지휘 AI는 상한 없이 늘 호출할 수 있고(§(13) 불변식 4), 작업자는 늘 못 부른다(불변식 3).
      mentionsEnabled: orchestrationRole === "lead"
        ? true
        : orchestrationRole === "worker"
          ? false
          : !context.discussion && !context.discussionSummary && !context.simplifyMeta
            && (this.meta.keepCalling || mentionDepth < this.mentionChainLimit),
      userQuestionTool,
      orchestration: context.orchestration
        ? {
            role: orchestrationRole,
            leadId: this.orchestration?.leadId || null,
            maxStages: MAX_ORCHESTRATION_STAGES,
            readOnly: leadReadOnly,
            canCallSelf: leadCanCallSelf,
            stage: context.orchestration.stageTotal > 1
              ? { index: context.orchestration.stage, total: context.orchestration.stageTotal }
              : null,
          }
        : null,
      // 작업자 결과·보류 메시지 블록(설계 §(7)) — 기본값 []이면 기존 턴은 한 글자도 안 바뀐다.
      extraLines: context.extraLines || [],
    };
  }

  // 실행 하나를 시작한다: 실행 번호를 매기고, 화면에 흘려보낼 이벤트 함수를 만들고, 입력 중 표시와 run-start를 낸다.
  startTurnRun(turn, context, generation) {
    const { agent, responseAgentMeta, orchestrationRole, rememberable } = turn;
    this.runSeq += 1;
    const runId = `r${this.sessionId || "s"}-${this.runSeq}`;
    // 지휘 차례의 끝 제어 줄(STAGE·DONE …)과 기억을 쓰는 차례의 끝 REMEMBER 줄은 최종 말풍선에서 빠지므로 흘러가는 초안에서도 숨긴다.
    const leadStream = orchestrationRole === "lead" || rememberable
      ? createLeadStreamFilter({ control: orchestrationRole === "lead", remember: rememberable })
      : null;
    const publish = (event) => this.emit("run-event", {
      runId,
      agentId: agent.id,
      model: responseAgentMeta.model,
      effort: responseAgentMeta.effort,
      ...event,
    });
    // 같은 호출이 같은 오류로 연달아 실패하면 실행당 한 번 방에 알린다(실행은 멈추지 않는다).
    const observeRepeatFailure = createRepeatFailureDetector();
    // 읽는 파일·도는 명령은 단계 목록으로 화면에 보낸다(비밀값은 가려서).
    const observeStep = createStepTracker({ workspace: this.meta.workspace });
    const emitEvent = (event) => {
      if (generation !== this.generation || !event) return;
      this.noteProgressStall(runId, agent, context, event);
      const repeated = observeRepeatFailure(event);
      if (repeated) this.appendSystem(repeatFailureNotice(agent.id, repeated.count));
      const step = observeStep(event);
      if (step) publish(step);
      if (leadStream && event.kind === "delta") {
        const shown = leadStream.push(event.text);
        if (shown) publish({ ...event, text: shown });
        return;
      }
      if (leadStream && event.kind === "run-end") {
        const rest = leadStream.end();
        if (rest) publish({ kind: "delta", text: rest });
      }
      publish(event);
    };
    this.setTyping(agent.id, true);
    this.trackRunStart(generation);
    emitEvent({ kind: "run-start" });
    return { runId, emitEvent };
  }

  // CLI 실행 요청. 승인 재시도면 승인한 범위(approvedGrant)만큼 더 연다.
  turnRunRequest(turn, context, { runId, runPrompt, emitEvent, approvedRetry, approvedGrant, questionHandle, retryOf = null, cliSession = null }) {
    const { agent, permissionMode } = turn;
    const attachments = context.attachments || [];
    // 앞선 메시지의 첨부. 이번 차례의 첨부와 섞지 않는다(전달 여부 표시는 이번 첨부만 말한다).
    const current = new Set(attachments.map((attachment) => attachment.id));
    const earlierAttachments = this.turnMessages(context)
      .flatMap((message) => message.attachments || [])
      .filter((attachment) => !current.has(attachment.id));
    return {
      agent,
      prompt: runPrompt,
      runId,
      attachments,
      ...(earlierAttachments.length > 0 ? { earlierAttachments } : {}),
      emitEvent,
      permissionMode,
      // 자동 승인은 workspace-write에서만 실제 argv에 반영된다(IPC 경계가 다시 막는다).
      // 승인한 요청이 폴더면 그 폴더만 더 열고(grantDirs), 좁힐 수 없는 요청일 때만
      // 모든 확인을 끈다 — 카드가 그 차이를 미리 알린다(approvalGrant).
      autoApprove: agent.autoApprove || (approvedRetry && approvedGrant?.kind !== "folder"),
      // 승인한 폴더가 있을 때만 싣는다. 보통 실행의 인자 모양은 그대로 둔다(question-ipc·question-room 시험).
      ...(approvedRetry && approvedGrant?.kind === "folder" ? { grantDirs: [approvedGrant.dir] } : {}),
      ...(questionHandle ? { userQuestion: questionHandle } : {}),
      // 지휘·작업자 차례만 역할·라운드·단계를 싣는다. 실행 요약(runs.jsonl)에 남기고, 보통 차례의 요청 모양은 그대로 둔다.
      ...(context.orchestration ? { orchestration: { ...context.orchestration } } : {}),
      // 승인 뒤 다시 실행한 요청만 앞 실행의 runId를 싣는다(보통 실행의 요청 모양은 그대로).
      ...(retryOf ? { retryOf } : {}),
      // 이어받기 대상인 일반 대화 차례만 계획을 싣는다(보통 실행의 요청 모양은 그대로).
      ...(cliSession ? { cliSession } : {}),
    };
  }

  // 승인 요청으로 끝났지만 이 차례에서는 승인해도 풀리지 않으면, 무엇을 바꿔야 하는지 사유를 단 실패 결과. 승인할 수 있으면 null.
  unapprovableResult(turn, result) {
    // 승인 재시도는 다음 실행에 자동 승인을 실어 보내는 것이고, 자동 승인은
    // workspace-write에서만 유효하다(chat-argv.js). 그 아래 권한에서 승인 카드를
    // 띄우면 사용자가 승인해도 같은 실행이 같은 이유로 실패한다 — 카드를 띄우지
    // 않고, 무엇을 바꿔야 하는지 사유로 알린다.
    if (turn.permissionMode === "workspace-write") return null;
    // 방 권한은 쓰기인데 이 응답만 대화 전용으로 돈 경우(결론 종합·쉽게 설명)는
    // 방 설정을 올려도 풀리지 않는다. 읽기 전용으로 설정한 지휘 차례도 같다. 무엇을 바꿔야 하는지 구분해 알린다.
    const cappedByTurn = this.meta.permissionMode === "workspace-write";
    return {
      ...result,
      ok: false,
      error: cappedByTurn
        ? (turn.leadReadOnly
          ? "지휘 AI는 읽기 전용으로 설정돼 있어 도구 실행 권한을 승인할 수 없습니다. 고치는 일은 STAGE로 작업자에게 맡기거나, 오케스트레이터 설정에서 '지휘 AI는 읽기만'을 끄세요."
          : "이 응답은 대화 전용이라 도구 실행 권한을 승인할 수 없습니다.")
        : "이 도구 실행에는 파일 변경 권한이 필요합니다. 방 권한을 '워크스페이스 쓰기'로 올린 뒤 다시 시도해 주세요.",
    };
  }

  // 실패한 실행: 실패 말풍선을 남기고, 호출한 쪽(오케스트레이션 등)에 돌려줄 실패 결과를 만든다.
  recordFailedTurn(turn, context, result, runId) {
    const { agent, responseAgentMeta } = turn;
    // 실패한 실행에서도 화면에 보였던 중간 출력과 진단 정보를 잃지 않습니다.
    // 출력 상한 때문에 끊긴 경우는 timeout/프로바이더 실패와 구분해 표시합니다.
    const failureKind = result?.outputLimited
      ? "output-limit"
      : result?.timedOut
        ? "timeout"
        : "error";
    // 승인 요청으로 끝났는데 자동 승인이 켜져 있으면 이 결과가 그대로 실패로
    // 그려진다. 그때 사유만 적으면 "무슨 권한인지"를 알 수 없으므로 CLI가 준
    // 원문을 함께 남긴다(길면 잘라서).
    // 사유와 승인 원문은 CLI 출력이라 토큰·쿠키가 섞일 수 있어 기록·화면·지휘 AI로 보내기 전에 가린다.
    // 원문은 자르기 전에 가린다. 자른 뒤에는 머리(Authorization 등)가 잘린 토큰 조각을 알아보지 못한다.
    const error = redactSensitiveText(String(result?.error || ""));
    const approvalDetail = result?.approvalRequired ? redactSensitiveText(String(result.approval?.detail || "")).trim() : "";
    const failureText = error
      ? (approvalDetail ? `${error}\n\n${approvalDetail.slice(-1000)}` : error)
      : "알 수 없는 오류 (원본 로그를 확인해 주세요)";
    this.appendMessage({
      authorType: "agent",
      author: agent.id,
      text: failureText,
      error: true,
      failureKind,
      ...(result?.partialText ? { partialText: result.partialText } : {}),
      ...(context.turnRootId ? { turnRootId: context.turnRootId } : {}),
      ...(result?.output ? { runOutput: result.output } : {}),
      runId,
      agentMeta: responseAgentMeta,
    });
    // 한도 제안은 한도 오류 말풍선 뒤에 와야 한다(noteRateLimitedRun은 말풍선보다 앞이라 여기서 따로 부른다).
    if (result?.rateLimited) this.proposeLimitHandoff(agent, context);
    return {
      ok: false,
      stopReason: result?.stopReason || (result?.outputLimited ? "OUTPUT_LIMITED" : result?.timedOut ? "TIMED_OUT" : "TRANSPORT_FAILED"),
      error: error || "에이전트 실행에 실패했습니다.",
      // 실패 전까지 받은 응답. 오케스트레이션 결과 블록이 오류 문구와 함께 지휘 AI에게 넘긴다.
      ...(result?.partialText ? { partialText: String(result.partialText) } : {}),
      evidence: result?.evidence || null,
      transport: result?.cancelled ? "CANCELLED" : result?.timedOut ? "TIMED_OUT" : result?.outputLimited ? "OUTPUT_LIMITED" : "FAILED",
    };
  }

  // 성공한 답 읽기: 답 끝의 제어 줄(토론 신호, REMEMBER, 지휘 AI의 STAGE·DONE, ASK_USER)을 읽어 떼어 내고 말풍선 글을 정한다.
  // 역할 없는 토론에서 덧붙일 말이 없다고(PASS) 답했으면 passed다(말풍선을 남기지 않는다).
  readTurnReply(turn, context, result) {
    const { orchestrationRole, leadCanCallSelf, rememberable } = turn;
    let rawText = String(result.text || "").trim();
    let discussionSignal = null;
    if (context.discussion) {
      const match = rawText.match(/\[\[CODEPET_DISCUSSION:(CONTINUE|AGREE|PASS|CONCLUDE)\]\]\s*$/i);
      discussionSignal = match ? match[1].toUpperCase() : "CONTINUE";
      if (match) rawText = rawText.slice(0, match.index).trim();
    }
    // 기억을 쓰는 차례는 끝의 REMEMBER 줄부터 떼어 낸다. 그 줄이 맨 끝에 와도 아래에서 지휘 AI의 STAGE·DONE 줄과 끝 ASK_USER 줄을 읽는다.
    const remembered = rememberable ? parseRememberLines(rawText, { control: orchestrationRole === "lead" }) : { items: [], text: rawText };
    rawText = remembered.text;
    // 지휘 AI 턴은 답 끝의 STAGE·DONE 줄을 따로 읽고 화면 텍스트에서 뺀다(2026-10-20 개정). 일반·작업자 턴은 이 줄을 모른다.
    let orchestrationControl = null;
    if (orchestrationRole === "lead") {
      const parsedLead = parseOrchestrationControl(rawText);
      if (parsedLead.stages.length > 0 || parsedLead.done) {
        orchestrationControl = { stageLines: parsedLead.stages, done: parsedLead.done, canCallSelf: leadCanCallSelf };
        rawText = parsedLead.text;
      }
    }
    // 일반 채팅 턴은 응답 꼬리의 질문 계약(ASK_USER + OPTION)만 읽는다. 다른 제어
    // 줄(HANDOFF·COMPLETE)은 산문으로 남긴다(strip하지 않는다).
    let controlRequest = null;
    if (this.isFreeChatContext(context)) {
      const parsed = parseControlOutput(rawText);
      if (parsed && parsed.action === "ASK_USER") {
        controlRequest = parsed;
        // 모호한 질문(질문 2개 등)은 원문 제어 줄을 그대로 남겨, 사용자가 무엇을
        // 물었는지 잃지 않게 한다.
        if (!parsed.ambiguous) rawText = stripControlOutput(rawText);
      }
    }

    let text = stripEmoticonTags(rawText);
    // 제어 줄만 쓴 답이 빈 말풍선으로 남지 않게 한다.
    if (!text && orchestrationControl) text = orchestrationControl.stageLines.length > 0 ? "(작업을 맡깁니다)" : "(완료)";
    if (!text && remembered.items.length > 0) text = "(기억에 남깁니다)";
    if (context.discussion) {
      if (discussionSignal === "AGREE" && !text) {
        text = "동의합니다.";
      }
      if (discussionSignal === "PASS" && !text) {
        if (context.discussion.role) {
          // 구조화 토론의 단계 발언은 조용히 사라지면 안 된다. 빈 PASS를
          // 그냥 건너뛰면 다음 단계가 이 단계가 실행된 사실조차 못 보고,
          // cyclesCompleted는 실행된 것으로 세어진다. "덧붙일 것 없음"도
          // 단계의 결과이므로 기록으로 남긴다.
          text = "(이 단계에서 덧붙일 내용이 없습니다.)";
        } else {
          return { passed: true, discussionSignal };
        }
      }
    }
    return { text, discussionSignal, remembered, orchestrationControl, controlRequest };
  }

  // 성공한 답 기록: 말풍선을 남기고 고른 기억을 넘긴 뒤, 멘션 호출과 답변 대기를 건다.
  recordTurnReply(turn, context, result, runId) {
    const { agent, responseAgentMeta, orchestrationRole, mentionDepth } = turn;
    // 답한 참가자는 한도에서 풀린 것이다(room/limit-handoff.js가 넘길 곳을 고를 때 건너뛰지 않게).
    this.limitedAt.delete(agent.id);
    const reply = this.readTurnReply(turn, context, result);
    if (reply.passed) return { ok: true, discussionSignal: reply.discussionSignal };
    const { text, discussionSignal, remembered, orchestrationControl, controlRequest } = reply;
    // 같은 실행의 앞 턴 답(Claude가 백그라운드 서브에이전트를 기다리며 턴을 여러 번 돈 경우)은 저장·표시할 글의 앞에만
    // 붙인다. 멘션 호출·질문 카드·지휘 제어·작업자 보고는 지금처럼 마지막 답(text)만 읽는다 — 앞 답의 @이름이나
    // 끝 줄 표시가 뒤늦게 동작하지 않게 한다. 그래서 앞 답 끝의 제어 줄은 글로 보일 수 있다.
    const previousTexts = (Array.isArray(result.previousTexts) ? result.previousTexts : [])
      .map((value) => stripEmoticonTags(String(value || "").trim()))
      .filter(Boolean);
    const savedText = previousTexts.length > 0 ? [...previousTexts, text].filter(Boolean).join("\n\n") : text;
    // 호출한 쪽(토론 결론 종합 등)이 이 발화를 가리킬 수 있도록 id를 돌려준다.
    const appended = this.appendMessage({
      authorType: "agent",
      author: agent.id,
      text: savedText,
      runId,
      // 실제 실행 시 적용된 역할별 모델을 저장합니다. 일반 채팅의 기본 모델과
      // 달라도 최종·오류 헤더가 실행값을 그대로 표시할 수 있습니다.
      agentMeta: responseAgentMeta,
      ...(context.discussionSummary ? { discussionSummary: context.discussionSummary } : {}),
      ...(context.simplifyMeta ? { simplifyMeta: context.simplifyMeta } : {}),
      ...(context.turnRootId ? { turnRootId: context.turnRootId } : {}),
      // 구조화 토론의 임시 역할은 참가자 identity가 아니라 그 발화의 역사적
      // metadata다. 나중에 "GPT · 비평가" 배지나 과거 토론 재현에 쓰인다.
      ...(context.discussion?.role
        ? {
            discussionTurnMeta: {
              presetId: context.discussion.presetId || null,
              cycle: context.discussion.cycle,
              step: context.discussion.step,
              roleName: context.discussion.role.name,
            },
          }
        : {}),
      ...(result.deliveries ? { deliveries: result.deliveries } : {}),
    });
    if (result.cliSession) this.cliSessions?.save(agent.id, { ...result.cliSession, runId });
    // 이 차례에 관찰된 변경 파일은 있을 때만 함께 넘긴다(기억의 작업 증거, 선택 기능이 켜졌을 때 배선이 읽는다).
    const changedFiles = result.evidence?.toolSummary?.changedFiles;
    if (remembered.items.length > 0) this.rememberMemory(remembered.items, { messageId: appended.id, ...(changedFiles?.length ? { changedFiles } : {}) });
    // 토론 모드는 자체 턴 오케스트레이션이 있으므로 멘션 호출을 만들지 않습니다.
    if (!context.discussion && !context.discussionSummary && !context.simplifyMeta) {
      if (orchestrationRole === "lead") {
        // 작업자 호출은 여기서 걸지 않는다 — runUnit의 finally(§(4))가 건다(타이밍 문제: 이 턴이
        // 아직 runningTurns에 남아 있는 동안 걸면 concurrentWork가 지휘 AI 자신을 "아직 답이 없는
        // 참가자"로 작업자에게 잘못 알린다). setAwaitingUser도 그 자리에서 조건부로 부른다(§(6)).
      } else if (orchestrationRole === "worker") {
        // 작업자는 다른 참가자를 못 부른다(§(13) 불변식 3). 호출을 시도했으면 한 줄만 안내한다.
        const attempted = parseMentions(text, this.agents).filter((id) => id !== agent.id);
        if (attempted.length > 0) {
          this.appendSystem(`@${agent.id}가 다른 참가자를 부르려 했지만 작업자는 다른 참가자를 부를 수 없습니다. 필요하면 지휘 AI가 다음 회신에서 다시 맡길 수 있습니다.`);
        }
      } else {
        this.scheduleMentionReplies(
          agent,
          text,
          mentionDepth,
          context.attachments || [],
          context.turnRootId
        );
        // 일반 채팅 턴이 계약(ASK_USER + OPTION)으로 물었을 때만 '답변 대기'로
        // 세운다. 산문의 물음표·목록을 읽는 휴리스틱은 쓰지 않는다 — 뜻을 못 읽어
        // 도움 제안 마무리나 방향 메뉴까지 질문으로 오인했고, 계약이 있는 지금은
        // 에이전트가 "사용자 답 없이는 못 간다"고 스스로 표시한 것만 세우는 편이
        // 맞다. 사용자는 선택지 칩이나 입력창 타이핑으로 답하고, ×로 답 없이 지운다.
        if (controlRequest?.action === "ASK_USER" && !controlRequest.ambiguous) {
          this.setAwaitingUser(agent.id, controlRequest.question || "", controlRequest.options || [], controlRequest.multi);
        }
      }
    }
    return {
      ok: true,
      discussionSignal,
      controlRequest,
      ...(orchestrationControl ? { orchestrationControl } : {}),
      messageId: appended?.id || null,
      text,
      runId,
      // 작업자 보고에 붙일 관찰된 변경 파일(오케스트레이션이 읽는다). 실패한 차례(recordFailedTurn)도 같은 칸으로 돌려준다.
      evidence: result.evidence || null,
      transport: "COMPLETED",
    };
  }
}

module.exports = { ResponseTurnMethods };
