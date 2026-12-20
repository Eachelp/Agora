const { EventEmitter } = require("node:events");
const { GROUP_ALIASES } = require("./chat-agents");
const { parseMentions, hasGroupMention } = require("./chat-mention");
const { filesModifiedSince } = require("../agora/workspace-scan");
// 응답 꼬리의 질문 계약(ASK_USER + OPTION).
const { attachMethods } = require("./room/attach-methods");
const { QuestionMethods } = require("./room/questions");
const { TurnQueueMethods } = require("./room/turn-queue");
const { TurnPumpMethods } = require("./room/turn-pump");
const { OrchestrationMethods } = require("./room/orchestration");
const { RunWatchMethods } = require("./room/run-watch");
const { LimitHandoffMethods } = require("./room/limit-handoff");
const {
  DiscussionMethods,
  DISCUSSION_TURN_BUDGET_MIN,
  DISCUSSION_TURN_BUDGET_MAX,
  clampDiscussionTurnBudget,
} = require("./room/discussion");
const { ResponseTurnMethods } = require("./room/response-turn");

// 채팅방 오케스트레이션.
// - 멘션이 없으면 세션 참가자 전체, 있으면 멘션된 참가자만 응답합니다.
// - 모든 에이전트 발화는 방 전체의 단일 턴 큐를 통과합니다. 한 번에
//   한 명만 말하고, 뒤 순서는 앞 답변이 끝난 뒤 대화 기록을 읽습니다.
// - 에이전트 답변 속 @멘션은 실제 호출입니다: 호출된 에이전트가 이어서
//   응답합니다. 무한 연쇄는 사용자 발화 기준 연쇄 깊이 상한
//   (mentionChainLimit, 기본 2)으로 차단합니다. @ 없이 이름만 쓰면 언급입니다.
// - 에이전트 간 토론은 startDiscussion()으로만, 라운드(1~3)와
//   총 실행 예산 두 가지 상한 아래에서만 진행됩니다.
const DEFAULT_DISCUSSION_RUN_BUDGET = 9;

const DEFAULT_MENTION_CHAIN_LIMIT = 2;
// 오케스트레이터 안전선(계획 v4 §2-8, 설계 §(5)): 라운드 50 또는 실행 150회.
// 보통 대화의 "AI끼리 계속 부르기" 합계 상한(설계 §(10))도 같이 둔다. 시험이 주입할 수 있게 생성자 옵션으로도 받는다.
const ORCHESTRATION_ROUND_CEILING = 50;
const ORCHESTRATION_EXECUTION_CEILING = 150;
const KEEP_CALLING_CEILING = 50;

let messageSeq = 0;
function nextMessageId() {
  messageSeq += 1;
  return `m${Date.now()}-${messageSeq}`;
}


class ChatRoom extends EventEmitter {
  constructor(options = {}) {
    super();
    this.sessionId = options.sessionId || null;
    this.agents = options.agents || [];
    this.maxPromptMessages = options.maxPromptMessages;
    // runAgent({agent, prompt, runId, attachments, emitEvent}) => { promise, cancel }
    this.runAgent = options.runAgent;
    this.prepareAgent = options.prepareAgent;
    // 기억(내장·AnchorMind): recallMemory(text) => Promise<{ block, reason, kind? }> | null. 내장은 kind: "builtin"이다. 동기로 던지거나 reject하면 안 된다(방이 감싸지 않아 그 차례가 말없이 사라진다). 옵션이 없으면 기억 없이 돈다.
    this.recallMemory = options.recallMemory || null;
    // 뿌리 사용자 메시지 id → 그 메시지의 recall 약속(부르지 않았으면 null). 같은 뿌리의 다음 차례가 다시 쓴다.
    this.anchorMemoryRecalls = new Map();
    this.anchorMemoryNoticed = false;
    // AI가 기억을 쓰는 차례의 답 끝에 고른 기억: rememberMemory(items, { messageId, changedFiles? }). changedFiles는 그 차례에 관찰된 변경 파일이다. 기다리지 않고, 동기로 던지면 안 된다(그 차례의 결과가 사라져 지휘 AI의 계획도 읽히지 않는다).
    this.rememberMemory = options.rememberMemory || null;
    // CLI 세션 이어받기(chat/cli-sessions.js의 createCliSessions): plan(promptArgs, ...)·save(agentId, ...). 옵션이 없으면 매번 새 실행이다.
    this.cliSessions = options.cliSessions || null;
    // 지금 이 방이 기억을 쓰는지 동기로 답하는 문(던지면 안 된다). 토론은 주제 메시지로 받아 둔 recall을 다시 쓰므로 그 뒤에 기억을 끈 것을 이 문으로 안다. 옵션이 없으면 묻지 않는다.
    this.memoryOn = options.memoryOn || null;
    this.meta = {
      permissionMode: "chat",
      ...(options.meta || {}),
    };
    // 오케스트레이터 모드·"AI끼리 계속 부르기"는 permissionMode와 같은 자리(세션 메타)에 산다. 기본값은 꺼짐.
    if (!this.meta.orchestrator) this.meta.orchestrator = { enabled: false, leadId: null };
    if (typeof this.meta.keepCalling !== "boolean") this.meta.keepCalling = false;
    this.discussionRunBudget = Number.isInteger(options.discussionRunBudget)
      ? options.discussionRunBudget
      : DEFAULT_DISCUSSION_RUN_BUDGET;
    this.mentionChainLimit = Number.isInteger(options.mentionChainLimit)
      ? options.mentionChainLimit
      : DEFAULT_MENTION_CHAIN_LIMIT;
    this.roundCeiling = Number.isInteger(options.roundCeiling) ? options.roundCeiling : ORCHESTRATION_ROUND_CEILING;
    this.executionCeiling = Number.isInteger(options.executionCeiling) ? options.executionCeiling : ORCHESTRATION_EXECUTION_CEILING;
    this.keepCallingCeiling = Number.isInteger(options.keepCallingCeiling) ? options.keepCallingCeiling : KEEP_CALLING_CEILING;
    // 방에 한 번에 하나뿐인 오케스트레이션(휘발 상태, 재시작하면 사라진다). null이거나 하나.
    this.orchestration = null;
    this.orchestrationSeq = 0;
    // turnRootId(연쇄를 처음 일으킨 사용자 메시지) → 지금까지 만든 자동 호출 수. keepCalling 합계 상한에 쓴다.
    this.mentionCallCounts = new Map();
    this.keepCallingCeilingNoticed = new Set();
    // 사용 한도에 걸린 참가자 id → 그때의 시각(room/limit-handoff.js). 한도 넘기기 제안이 같은 참가자를 다시 권하지 않게 한다. 그 참가자가 답하면 지운다.
    this.limitedAt = new Map();
    // 브로드캐스트 응답 순서 셔플에 쓰는 난수원. 테스트에서 고정 순서를
    // 만들 수 있도록 주입 가능합니다.
    this.random = typeof options.random === "function" ? options.random : Math.random;
    this.messages = Array.isArray(options.initialMessages) ? [...options.initialMessages] : [];
    this.generation = 0;
    // 앱을 다시 켜도 이전 실행의 로그·지표 파일과 runId가 겹치지 않도록, 호출자가
    // 디스크에 이미 있는 번호를 읽어 그 다음부터 매기게 넘겨 준다.
    this.runSeq = Number.isInteger(options.runSeqStart) && options.runSeqStart > 0 ? options.runSeqStart : 0;
    this.turnSeq = 0;
    this.turnQueue = [];
    this.deferredTurnQueue = [];
    this.pendingTurns = new Map();
    this.lostTurnNotified = new Set();
    this.progressStallNotified = new Set();
    this.turnStartedAt = new Map();
    // 시작해서 아직 끝나지 않은 단위(한 번에 같이 시작하는 묶음). 일반 줄은 이게 비어야 시작하고, 유휴 판정도 이걸 본다.
    this.activeUnits = new Set();
    // 펌프 패스의 재진입 방지. 패스 도중 다시 불리면 pumpAgain만 켜고 패스가 끝나기 직전에 한 번 더 돈다.
    this.pumping = false;
    this.pumpAgain = false;
    // 지금 실행 중인 턴들. 일반·빠른 턴과 독립 발언 묶음이 섞여 여러 개가 동시에 들어간다.
    // 중지는 비우지 않는다: 취소한 프로세스가 실제로 끝나야 빠진다(같은 담당자의 프로세스가 겹치지 않게).
    this.runningTurns = new Set();
    // 팬아웃 중에는 펌프를 미룬다(0이면 평소처럼 즉시 실행).
    this.pumpSuspended = 0;
    this.currentTurn = null;
    // 사용자가 "잠깐"으로 개입하면 다음 사용자 발화 전까지 에이전트발
    // 멘션 호출을 만들지 않습니다. (현재 발언자의 답변 속 @도 포함)
    this.mentionsMuted = false;
    this.discussionInterrupted = false;
    this.idleWaiters = [];
    this.discussionActive = false;
    this.discussionRequested = false;
    this.cancels = new Set();
    this.typingCounts = new Map();
    // agentId → { question } : 되질문으로 턴을 끝내 사용자 답을 기다리는 에이전트.
    this.awaitingUsers = new Map();
    this.activeRuns = 0;
    // activeRuns는 화면 busy 표시용이라 중지하면 즉시 0으로 되돌린다.
    // liveRuns는 "정말로 살아 있는 실행"이며, subprocess가 실제로 끝나야만
    // 줄어든다. 세션 삭제는 이쪽이 0이 될 때까지 기다린다.
    this.liveRuns = 0;
    this.approvalSeq = 0;
    this.pendingApprovals = new Map();
    // 실행 중 질문(ask_user). questionTool = { broker, canAttach(agent, purpose), attach({...}) }.
    // 없으면 질문 도구 없이 예전처럼 돈다.
    this.questionTool = options.questionTool || null;
    // runId → { handle, agentId, turnId, run } : 질문 도구가 붙은 실행.
    this.questionRuns = new Map();
    this.questionShellNoticed = new Set();
    // 질문 카드가 기다리는 동안 보낸 메시지에 안내를 이미 낸 "질문 id:받는 에이전트 id" 짝.
    this.questionHinted = new Set();
    // questionId → 질문 기록. 다시 켠 뒤에는 답을 기다리던 질문이 '중단됨'으로 돌아온다(답할 수 없다).
    this.userQuestions = new Map();
    this.interruptedOnLoad = [];
    for (const question of options.initialQuestions || []) {
      if (!question?.questionId) continue;
      const open = question.status === "pending" || question.status === "submitting";
      const restored = open ? { ...question, status: "interrupted", reason: "app-restart" } : { ...question };
      this.userQuestions.set(restored.questionId, restored);
      if (open) this.interruptedOnLoad.push({ ...restored });
    }
  }



  setAgents(agents) {
    this.agents = agents || [];
    // 목록에서 빠진 에이전트의 대기 상태는 남겨 둘 이유가 없다.
    if (this.awaitingUsers.size > 0) {
      const live = new Set(this.agents.map((agent) => agent.id));
      for (const agentId of [...this.awaitingUsers.keys()]) {
        if (!live.has(agentId)) this.awaitingUsers.delete(agentId);
      }
    }
    this.emit("agents", this.publicAgents());
  }

  setMeta(patch) {
    this.meta = { ...this.meta, ...patch };
    // meta는 chat:permission:set 같은 요청·응답으로 바뀔 때는 호출자가 받는 값으로 화면이 갱신되지만,
    // refreshRoomAgents의 지휘 AI 자동 꺼짐처럼 요청자 없이 바뀔 때는 이 emit이 유일한 통지 경로다.
    this.emit("meta");
  }

  enabledAgents() {
    return this.agents.filter((agent) => agent.available && agent.enabled !== false);
  }

  // renderer로 나가는 뷰: 실행 경로/셸 정보는 포함하지 않습니다.
  publicAgents() {
    return this.agents.map((agent) => ({
      id: agent.id,
      name: agent.name,
      color: agent.color,
      aliases: agent.aliases,
      available: Boolean(agent.available),
      connection: agent.connection === "api-key" ? "api-key" : "cli",
      enabled: agent.enabled !== false,
      reason: agent.reason || "",
      model: agent.model || "default",
      effort: agent.effort || "default",
      version: agent.version || "",
      autoApprove: Boolean(agent.autoApprove),
      // 되질문으로 턴을 끝내 사용자 답을 기다리는 상태. 동시 실행 중에도
      // 화면이 "누가 나를 기다리는가"를 배지로 모아 보여줄 수 있게 낸다.
      awaitingUser: this.awaitingUsers.has(agent.id),
      awaitingQuestion: this.awaitingUsers.get(agent.id)?.question || null,
      // 산문에서 뽑은 보기(있으면). 화면이 클릭 가능한 칩으로 띄운다.
      awaitingOptions: this.awaitingUsers.get(agent.id)?.options || [],
      // 보기를 여러 개 고를 수 있는 질문인가(MULTI: yes).
      awaitingMulti: Boolean(this.awaitingUsers.get(agent.id)?.multi),
    }));
  }

  // 되질문으로 끝난 에이전트를 '답변 대기'로 세운다. 질문·보기가 그대로면
  // 재방출하지 않아 렌더러가 불필요하게 다시 그리지 않는다.
  setAwaitingUser(agentId, question, options = [], multi = false) {
    const trimmed = (question || "").trim() || null;
    const opts = Array.isArray(options) ? options : [];
    // 고를 보기가 없으면 '여러 개 고르기'는 뜻이 없다.
    const isMulti = Boolean(multi) && opts.length > 0;
    const prev = this.awaitingUsers.get(agentId);
    if (
      prev &&
      prev.question === trimmed &&
      Boolean(prev.multi) === isMulti &&
      JSON.stringify(prev.options || []) === JSON.stringify(opts)
    ) {
      return;
    }
    this.awaitingUsers.set(agentId, { question: trimmed, options: opts, multi: isMulti });
    this.emit("agents", this.publicAgents());
  }

  // 사용자가 답했거나(그 에이전트가 새 턴을 시작), 대상이 사라지면 대기를 푼다.
  clearAwaitingUser(agentId) {
    if (!this.awaitingUsers.has(agentId)) return;
    this.awaitingUsers.delete(agentId);
    this.emit("agents", this.publicAgents());
  }

  state() {
    return {
      sessionId: this.sessionId,
      agents: this.publicAgents(),
      messages: this.messages,
      typing: [...this.typingCounts.keys()],
      orchestration: this.orchestrationSnapshot(),
    };
  }

  appendMessage(message) {
    const entry = { id: nextMessageId(), ts: Date.now(), ...message };
    this.messages.push(entry);
    this.emit("message", entry);
    return entry;
  }

  appendSystem(text) {
    return this.appendMessage({ authorType: "system", author: "system", text });
  }

  findAgent(agentId) {
    return this.agents.find((agent) => agent.id === agentId) || null;
  }

  sendUserMessage(input) {
    const payload = typeof input === "string" ? { text: input } : input || {};
    const trimmed = String(payload.text || "").trim();
    const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
    const independent = Boolean(payload.independent);
    // 입력창에서 $이름으로 붙인 스킬(chat-skills.js). 글은 그대로 두고 따로 싣는다: 본문의 @호출·기억 검색·제목에 섞이지 않게.
    const skills = Array.isArray(payload.skills) ? payload.skills : [];
    if (!trimmed && attachments.length === 0) return null;
    const entry = this.appendMessage({
      authorType: "user",
      author: "user",
      text: trimmed,
      ...(attachments.length > 0 ? { attachments } : {}),
      ...(skills.length > 0 ? { skills } : {}),
    });
    entry.turnRootId = entry.id;

    this.mentionsMuted = false;
    // ONE @ 규칙(설계 §(3)): 이름으로 부른 메시지는 모드와 무관하게 그 AI에게 간다. 모드가 가르는
    // 것은 @ 없는 메시지의 수신자뿐이다. 그룹 별칭(@all 등)은 지휘 AI를 거치지 않고 늘 그대로 모두에게 간다.
    const groupMentioned = hasGroupMention(trimmed, GROUP_ALIASES);
    const specificIds = parseMentions(trimmed, this.agents);
    const orchestrator = this.meta.orchestrator || {};
    const leadId = orchestrator.enabled ? orchestrator.leadId : null;
    const routeToLead = Boolean(leadId) && !groupMentioned
      && (specificIds.length === 0 || (specificIds.length === 1 && specificIds[0] === leadId));
    if (routeToLead && this.orchestration) {
      // 보류: 턴을 만들지 않는다. 메시지는 대화에 그대로 남고 heldMessages에 쌓인다(설계 §(3)·§(8)).
      // 첨부도 함께 쌓아 둔다 — claimUnit의 heldBlock이 비어서 조용히 사라지지 않게(9b 감사).
      this.orchestration.heldMessages.push({ text: trimmed, attachments });
      const leadWaiting = this.awaitingUsers.has(leadId)
        || this.pendingUserQuestionList().some((question) => question.agentId === leadId);
      this.appendSystem(leadWaiting
        ? `@${leadId}가 질문 카드에 답을 기다리는 중입니다. 이 메시지는 그 카드에 답하거나 건너뛴 뒤, 다음 회신에 함께 전달됩니다.`
        : "결과가 모이면 이 메시지까지 보고 이어 갑니다. 지금 바로 바꾸려면 [잠깐]을 누르세요.");
      return entry;
    }
    const mentionedIds = parseMentions(trimmed, this.agents, GROUP_ALIASES);
    const targets = routeToLead
      ? [this.findAgent(leadId)].filter(Boolean)
      : mentionedIds.length > 0
        ? mentionedIds.map((agentId) => this.findAgent(agentId)).filter(Boolean)
        : this.enabledAgents();
    const respondents = [];
    for (const agent of targets) {
      if (!agent.available) {
        this.appendSystem(
          agent.reason || `@${agent.id} (${agent.name})는 이 컴퓨터에서 CLI를 찾지 못했습니다.`
        );
        continue;
      }
      if (agent.enabled === false) {
        this.appendSystem(`@${agent.id} (${agent.name})는 이 세션에서 비활성화되어 있습니다.`);
        continue;
      }
      respondents.push(agent);
    }

    if (respondents.length > 0) {
      const order = respondents.length > 1 ? this.shuffle(respondents) : respondents;
      // 독립 발언은 서로의 답을 보지 않는다 = 앞 사람을 기다릴 이유가 없다.
      // 한 그룹으로 묶어 동시에 실행한다(이어 발언은 앞 답을 입력으로 쓰므로 순차).
      const parallelGroupId = independent && order.length > 1 ? `pg-${entry.id}` : null;
      const fastEligible = this.isFastEligible(trimmed, order, independent);
      // 걷어낼 대기 턴을 먼저 모두 모은다(걷어내기 전에). 줄과 자리는 메시지 단위로 정한다.
      const victimsOf = order.map((agent) => this.collectSupersedable(agent.id));
      const victims = victimsOf.flat();
      // 하나라도 일반 줄 항목이면 메시지 전체가 일반 줄이다(그 항목의 자리를 지키기 위해서).
      const lane = fastEligible && victims.every((item) => item.lane === "fast") ? "fast" : "main";
      // 새 턴들은 결정된 줄에서 걷어낸 가장 앞선 항목의 자리에 붙여서 들어간다(빠른 자격이 없으면 지금처럼 맨 뒤).
      let insertAt = null;
      if (fastEligible) {
        const anchor = this.turnQueue.find((item) => victims.includes(item) && (item.lane === "fast") === (lane === "fast"));
        if (anchor) {
          const anchorIndex = this.turnQueue.indexOf(anchor);
          insertAt = anchorIndex - this.turnQueue.slice(0, anchorIndex).filter((item) => victims.includes(item)).length;
        }
      }
      const newItems = [];
      // 전원을 큐에 올린 뒤에 한 번만 펌프를 돌린다(묶음이 쪼개지지 않게).
      this.pumpSuspended += 1;
      try {
        // 아직 시작하지 않은 이 담당자의 턴은 방금 온 메시지를 보지 못하므로 걷어내고 새로 잡는다.
        // 새 턴은 걷어낸 턴이 답하려던 메시지의 첨부를 함께 받고, 걷어낸 턴의 중복 방지 키도 물려받는다.
        for (const item of victims) this.removeQueued(item);
        order.forEach((agent, index) => {
          const mine = victimsOf[index];
          for (const item of mine) this.retireTurn(item, undefined, { keepKeys: true });
          const roots = [...new Set(mine.map((item) => item.context.turnRootId))];
          // 갈아끼운 턴이 앞 메시지들에서 이미 이어받은 첨부도 함께 넘긴다. 뿌리 메시지에서만 다시 읽으면
          // 세 번째 갈아끼움부터 맨 처음 메시지의 첨부가 빠진다(그 메시지는 더는 뿌리가 아니다).
          const carried = mine.flatMap((item) => item.context.attachments || []);
          const newItem = this.scheduleTurn(agent, {
            attachments: roots.length > 0
              ? [...new Set([...carried, ...this.attachmentsOfMessages([...roots, entry.id])])]
              : attachments,
            turnRootId: entry.id,
            independent,
            ...(parallelGroupId ? { parallelGroupId, parallelTotal: order.length } : {}),
            ...(order.length > 1 && !independent
              ? { broadcast: { position: index + 1, total: order.length } }
              : {}),
            ...(routeToLead ? { orchestrationStart: { leadId } } : {}),
          }, {
            lane,
            insertAt: insertAt === null ? null : insertAt + index,
            inheritKeys: mine.flatMap((item) => item.dedupeKeys),
          });
          newItems.push(newItem);
        });
      } finally {
        this.pumpSuspended -= 1;
        this.pumpTurnQueue();
      }
      this.announceQuestionWait(newItems);
    }
    return entry;
  }

  // ---- 실행 중 질문(ask_user) ----
  // 질문 하나 = 도구 호출 하나(질문 1~4개 묶음). 실행 프로세스는 답이 올 때까지 같은 자리에서 기다린다.

  // 담당자별 폴더 계약 감시 — 실행 전후 상태를 비교해 "폴더 밖이 바뀌었다"를 알린다.
  //
  // 계약 자체는 프롬프트로 준 지시이고 강제가 아니다(argv 경계는 작업 폴더 전체를
  // 열어 준다). 그래서 여기서 하는 일은 막는 것이 아니라 **보이게 하는 것**이다.
  // 조용히 덮어써진 파일을 사용자가 나중에 발견하는 것이 가장 나쁜 결과다.
  async reportFolderContractBreaches(batch, startedAt) {
    if (!this.meta.workspace) return;
    let outside;
    try {
      const scan = await filesModifiedSince(this.meta.workspace, startedAt);
      // 훑지 못했으면(너무 큰 폴더, 시간 초과) 아무 말도 하지 않는다.
      if (!scan.ok) return;
      const changed = scan.paths;
      if (changed.length === 0) return;
      // 담당자 폴더 안의 변경은 계약대로다. 누가 남의 폴더에 썼는지는 알 수 없고
      // (동시에 돌았으므로 변경을 담당자에게 귀속시킬 수 없다), 그 판단은 사용자가
      // 결과를 보고 하는 편이 정확하다. 여기서는 "폴더 밖"만 센다.
      const folders = batch.map((item) => `${item.agent.id}/`);
      outside = changed.filter((rel) => !folders.some((folder) => rel.startsWith(folder)));
      if (outside.length === 0) return;
    } catch {
      return;
    }
    const shown = outside.slice(0, 8).map((rel) => `\`${rel}\``).join(", ");
    const rest = outside.length > 8 ? ` 외 ${outside.length - 8}개` : "";
    const folders = batch.map((item) => `\`${item.agent.id}/\``).join(", ");
    this.appendSystem(
      `이 묶음이 실행되는 동안 담당자 폴더(${folders}) 밖에서 바뀐 파일(다른 대화나 직접 수정일 수 있음): ${shown}${rest}. `
      + "각자 자기 폴더에서만 작업하도록 안내했지만 강제되지는 않습니다 — "
      + "서로의 결과를 덮어썼을 수 있으니 확인해 주세요."
    );
  }

  isFreeChatContext(context = {}) {
    return !context.discussion && !context.discussionSummary && !context.simplifyMeta;
  }

  // 에이전트가 @이름으로 부르면 그 에이전트가 실제로 이어서 응답합니다.
  // 자기 자신은 제외하고, 그룹 별칭 호출은 허용하지 않으며(폭주 방지),
  // 연쇄 깊이 상한으로 무한 호출을 막습니다.
  scheduleMentionReplies(agent, text, depth, attachments = [], turnRootId = null) {
    if (this.mentionsMuted) return;
    const mentionedIds = parseMentions(text, this.agents).filter((id) => id !== agent.id);
    // 켜짐이 아니면 지금처럼 깊이 상한에서 멈춘다. 다른 점은: 걸러진 멘션이 있으면 한 줄 안내한다
    // (지금은 조용히 버림 — 설계 §(10) 결정으로 바뀌는 부분).
    if (!this.meta.keepCalling) {
      if (depth >= this.mentionChainLimit) {
        if (mentionedIds.length > 0) {
          const names = mentionedIds.map((id) => `@${id}`).join(", ");
          this.appendSystem(`${names} 호출이 전달 상한(${this.mentionChainLimit})에 걸려 전달되지 않았습니다. 계속 이어 가려면 입력창 위 'AI끼리 계속 부르기'를 켜세요.`);
        }
        return;
      }
      // scheduleResponse 대신 scheduleTurn + 묶음 announceQuestionWait를 쓴다(sendUserMessage와 같은 패턴).
      // 멘션마다 scheduleResponse를 따로 부르면 각자 새 told Set으로 announceQuestionWait를 실행해,
      // 같은 질문 카드를 쥔 제3의 에이전트 안내가 멘션 대상 수만큼 중복으로 남는다.
      const items = [];
      for (const agentId of mentionedIds) {
        const target = this.findAgent(agentId);
        if (!target || !target.available || target.enabled === false) continue;
        items.push(this.scheduleTurn(target, { mentionDepth: depth + 1, attachments, turnRootId }));
      }
      this.announceQuestionWait(items);
      return;
    }
    // 켜짐: 깊이 상한을 보지 않는다. 대신 이 메시지(turnRootId)에서 이어진 자동 호출의 합계를
    // 50에서 막는다 — 갈래가 퍼져도 합계로 막는다. 안내는 루트마다 한 번이다.
    const items = [];
    for (const agentId of mentionedIds) {
      const target = this.findAgent(agentId);
      if (!target || !target.available || target.enabled === false) continue;
      const count = this.mentionCallCounts.get(turnRootId) || 0;
      if (count >= this.keepCallingCeiling) {
        if (!this.keepCallingCeilingNoticed.has(turnRootId)) {
          this.keepCallingCeilingNoticed.add(turnRootId);
          this.appendSystem(`이 메시지에서 이어진 자동 호출이 ${this.keepCallingCeiling}번에 닿아 멈췄습니다. 메시지를 보내면 이어 갑니다.`);
        }
        break;
      }
      this.mentionCallCounts.set(turnRootId, count + 1);
      items.push(this.scheduleTurn(target, { mentionDepth: depth + 1, attachments, turnRootId }));
    }
    this.announceQuestionWait(items);
  }

  // 다른 AI가 보낸 특정 메시지를 선택한 에이전트에게 전달해 이어서 답하게 합니다.
  // intent: "REVIEW_OPINION"(검토 요청) 또는 "CONTINUE"(이어서 작업).
  handoffMessage(targetAgentId, messageId, intent = "CONTINUE") {
    if (this.discussionRequested || this.discussionActive) {
      return { ok: false, error: "토론이 진행 중에는 전달할 수 없습니다." };
    }
    const target = this.findAgent(targetAgentId);
    if (!target || !target.available || target.enabled === false) {
      return { ok: false, error: "전달 대상 에이전트를 사용할 수 없습니다." };
    }
    const source = this.messages.find((message) => message.id === messageId);
    if (!source || source.authorType === "system" || source.authorType === "user") {
      return { ok: false, error: "전달할 메시지를 찾을 수 없습니다." };
    }
    if (intent === "SIMPLIFY_SELF") {
      // 메시지 바로 아래 직접 버튼 [쉽게 설명]: "같은 저자 + 같은 모델" 고정 계약.
      // 원문을 작성한 에이전트만 수행할 수 있고 다른 에이전트로 대체(fallback)하지
      // 않으며, 원문 작성 당시의 model/effort를 그대로 재사용한다.
      if (target.id !== source.author) {
        return { ok: false, error: "쉽게 설명은 원문을 작성한 에이전트만 수행할 수 있습니다." };
      }
      const sourceModel =
        source.agentMeta?.resolvedModel ||
        (source.agentMeta?.model && source.agentMeta.model !== "default"
          ? source.agentMeta.model
          : null);
      if (!sourceModel) {
        return {
          ok: false,
          error: "원문 작성 당시 실제 모델을 확인할 수 없어 같은 모델로 다시 설명할 수 없습니다.",
        };
      }
      const sourceEffort = source.agentMeta?.effort && source.agentMeta.effort !== "default"
        ? source.agentMeta.effort
        : null;
      const simplifyMeta = {
        text: source.text || "",
        fromAgentId: source.author,
        messageId,
        sourceModel,
        sourceEffort,
      };
      const agentConfig = {
        model: sourceModel,
        ...(sourceEffort ? { effort: sourceEffort } : {}),
      };
      this.appendSystem(`@${target.id}에게 ${source.author}의 메시지를 알기 쉽게 풀어달라고 요청합니다.`);
      this.scheduleResponse(target, {
        simplifyMeta,
        agentConfig,
      });
      return { ok: true };
    }
    if (intent === "SIMPLIFY") {
      // Handoff 팝오버의 [다른 AI에게 전달 → 쉽게 설명]: 사용자가 선택한 대상 AI가
      // 자신의 현재/설정된 model을 사용하여 원문을 알기 쉽게 풀어 설명한다.
      const simplifyMeta = {
        text: source.text || "",
        fromAgentId: source.author,
        messageId,
      };
      this.appendSystem(`@${target.id}에게 ${source.author}의 메시지를 알기 쉽게 풀어달라고 요청합니다.`);
      this.scheduleResponse(target, { simplifyMeta });
      return { ok: true };
    }
    const handoff = {
      intent: intent === "REVIEW_OPINION" ? "REVIEW_OPINION" : "CONTINUE",
      text: source.text || "",
      fromAgentId: source.author,
      messageId,
    };
    this.appendSystem(`@${target.id}에게 ${source.author}의 메시지를 전달합니다.`);
    this.scheduleResponse(target, { handoff });
    return { ok: true };
  }

  stopAll() {
    // 승인 카드를 기다리는 턴은 실행도 입력 중 표시도 없어 따로 센다.
    const hadWork = this.cancels.size > 0 || this.typingCounts.size > 0
      || this.liveTurns().length > 0 || this.pendingApprovals.size > 0
      || this.turnQueue.length > 0 || this.deferredTurnQueue.length > 0;
    const lost = this.queuedGeneralTurnCount();
    this.stopAllSilently({ notifyLost: false });
    if (hadWork) this.appendSystem("응답을 중지했습니다." + this.droppedQuestionsNote(lost));
  }

  clear() {
    this.stopAllSilently();
    this.messages = [];
    this.awaitingUsers.clear();
    this.userQuestions.clear();
    this.emit("reset");
  }

  // notifyLost=false면 버려진 대기 턴마다 안내하지 않는다(부르는 쪽이 한 줄로 합쳐 알린다).
  stopAllSilently({ notifyLost = true } = {}) {
    this.generation += 1;
    // 실행 중인 프로세스부터 끊는다. 아래 emit 리스너가 예외를 던져도 중지는 이미 걸려 있다.
    for (const cancel of this.cancels) {
      try {
        cancel();
      } catch {
        // 이미 끝난 실행이면 취소할 것이 없다.
      }
    }
    this.cancels.clear();
    // 답을 기다리던 질문도 함께 끝낸다. 프로세스는 위에서 이미 끊었다.
    try {
      for (const runId of [...this.questionRuns.keys()]) this.closeQuestionRun(runId, { reason: "stopped" });
    } catch (error) {
      console.warn("[agora] 중지 중 질문 정리 실패:", error?.message || error);
    }
    for (const item of [...this.turnQueue, ...this.deferredTurnQueue]) {
      this.retireTurn(item, undefined, { lost: notifyLost });
    }
    this.turnQueue = [];
    this.deferredTurnQueue = [];
    this.pendingTurns.clear();
    this.turnStartedAt.clear();
    // 실행 중이던 턴도 방금 취소했다. runningTurns는 비우지 않는다: 취소한 프로세스가 실제로 끝나야 빠지고,
    // 그때까지 같은 담당자의 새 턴이 겹쳐 시작하지 않는다. 화면(turnState)은 세대가 지난 항목을 이미 없는 턴으로 센다.
    this.syncCurrentTurn();
    this.mentionsMuted = false;
    // interject()처럼 오케스트레이션을 끝낸 스냅숏으로 emit해야 화면이 멈춘 라운드를 안 든다 —
    // 취소한 작업자 프로세스가 실제로 끝나는 건 한참 뒤일 수 있다(Windows taskkill 지연 등).
    this.orchestration = null;
    this.emitTurnStateSafe();
    // Stop/interject/reset로 turn을 중지하면 화면에 보이는 모든 승인 카드는 stale하다.
    // resolver를 부르기 전에 provider-neutral approval-resolved를 내보내 renderer가 카드를
    // dismiss하게 한다(same-turn action 승인 · legacy whole-turn 승인 공통). 이후 adapter가
    // 뒤늦게 AbortController를 abort해도 이미 settled라 중복 이벤트는 나오지 않는다.
    for (const [approvalId, entry] of this.pendingApprovals) {
      this.emit("approval-resolved", { approvalId });
      entry.resolve(false);
    }
    const hadApprovals = this.pendingApprovals.size > 0;
    this.pendingApprovals.clear();
    for (const agentId of [...this.typingCounts.keys()]) {
      this.typingCounts.delete(agentId);
      this.emit("typing", { agentId, busy: false });
    }
    if (this.activeRuns > 0) {
      this.activeRuns = 0;
      this.emit("busy", false);
    }
    // orchestration=null은 위(emit 전)에서 이미 끝냈다 — resolveIdleWaiters()보다는 여전히 앞(§2.4(b)).
    // 늦게 끝나는 지휘 AI·작업자 프로세스의 결과는 runUnit의 공용 문(§(4))에서 id 불일치로 폐기된다.
    this.mentionCallCounts.clear();
    this.keepCallingCeilingNoticed.clear();
    this.anchorMemoryRecalls.clear();
    this.resolveIdleWaiters();
    if (hadApprovals) this.emit("approval-wait");
  }
}

// 메서드 묶음(src/chat/room/)을 붙인다. 이름이 겹치면 attachMethods가 던진다.
attachMethods(ChatRoom, QuestionMethods);
attachMethods(ChatRoom, TurnQueueMethods);
attachMethods(ChatRoom, TurnPumpMethods);
attachMethods(ChatRoom, OrchestrationMethods);
attachMethods(ChatRoom, RunWatchMethods);
attachMethods(ChatRoom, LimitHandoffMethods);
attachMethods(ChatRoom, DiscussionMethods);
attachMethods(ChatRoom, ResponseTurnMethods);

module.exports = {
  ChatRoom,
  DEFAULT_DISCUSSION_RUN_BUDGET,
  DISCUSSION_TURN_BUDGET_MIN,
  DISCUSSION_TURN_BUDGET_MAX,
  clampDiscussionTurnBudget,
};
