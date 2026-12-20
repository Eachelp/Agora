"use strict";

// CLI 세션 이어받기: 일반 대화 차례의 Claude·Codex는 매번 새로 시작하지 않고 앞 차례의 CLI 세션을 이어받는다.
// 캐시가 살아 있는 연속 차례에서 새로 처리하는 입력이 크게 준다(전체 입력 토큰은 같다). 이어받는 세션은 사용자의 CLI 기록(Claude는 작업 폴더 기준, Codex는 ~/.codex/sessions)에 남고 Agora는 그 파일을 지우지 않는다.
// 범위 밖(지금처럼 매번 새 실행): 토론·지휘·작업자·기록 담당·승인 뒤 재실행, AGY, Gemini API.
// Codex: codex exec resume에는 --sandbox·--cd·--add-dir이 없고 -c만 받는다. 2026-12-20 실제 CLI(codex-cli 0.177.3, Windows)로 확인했다: 쓰기로 시작한 스레드를
// -c sandbox_mode="read-only"로 이어받으면 쓰기가 샌드박스에 막히고 "workspace-write"로 이어받으면 쓰기가 된다. 이어받을 때 -c가 저장된 정책을 양쪽으로 덮으므로 권한은 매 차례 다시 건다.
// 작업 폴더는 프로세스 cwd가 정하며 처음 실행과 같은 값이다(chat-argv.js의 cwd). 승인한 폴더(--add-dir)가 있는 차례는 승인 뒤 재실행뿐이라 늘 새 실행이다.
//
// 상태: 방 메타의 cliSessions[참가자 id] = { sessionId, lastMessageId, fingerprint, runId }. lastMessageId는 세션이 받은 프롬프트의 마지막 메시지이고,
// runId는 그 실행의 답(세션이 이미 아는 자기 답)을 차이에서 빼는 데 쓴다.
//  - 계획(plan)을 세울 때 저장된 세션을 꺼낸다(check-out). 답이 기록되지 못한 차례(중지·실패·승인 대기·방 비우기·앱 종료)는 세션이 남지 않는다.
//  - 저장(save)은 방이 답을 기록한 뒤에만 한다.
// 지문은 첫 프롬프트의 머리(참가자·규칙·프로젝트 맥락·권한·질문 도구 안내 등 대화와 기억 블록을 뺀 실제 프롬프트 글)와 모델·노력·작업 폴더·자동 승인의 해시다.
// 머리를 글 그대로 해시하므로 차례마다 달라지는 줄(바로 답하기, 동시 작업, 독립 발언 폴더 계약)이 다르면 자동으로 전체를 보낸다.
// 브로드캐스트 순서 줄만 뺀다: 순서가 차례마다 섞이는 @all 방에서 지문에 넣으면 이어받기가 절반 안팎만 되므로, 이어받는 차례의 차이 프롬프트가 이번 차례의 순서를 싣는다.

const crypto = require("node:crypto");
const { SESSION_ID_PATTERN } = require("./chat-argv");
const { MEMORY_FRAME, DEFAULT_MAX_MESSAGES, buildAgentPrompt, broadcastLine, speakerLabel, attachmentSuffix } = require("./chat-prompt");

const RESUMABLE_PROVIDERS = new Set(["claude", "codex"]);
// 이어받기를 실패로 보고 전체 프롬프트로 다시 돌리면 안 되는 결과: 사용자가 멈췄거나, 승인·한도·시간·출력 상한 같은 다시 해도 같은 이유이거나, 이미 화면에 글이 나간 것.
const NO_RERUN = ["cancelled", "approvalRequired", "rateLimited", "timedOut", "outputLimited", "partialText"];
// 도구나 명령을 이미 돌렸다면(파일을 고쳤을 수 있다) 같은 일을 소리 없이 되풀이하지 않는다. 세션이 없어 곧바로 죽는 실패는 도구를 돌리기 전이다.
const didWork = (result) => result.runMetrics?.tools?.started > 0 || result.runMetrics?.commands?.total > 0;

const isPromptVisible = (message) => message.authorType !== "system" && !message.error;
const hashOf = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 32);

// 이어받은 차례의 프롬프트: 세션이 이미 아는 머리는 빼고, 그 뒤의 메시지(사용자의 새 글, 그 사이 다른 참가자의 발언), 이번 차례에 고른 기억, 스킬 지침만 싣는다.
function resumePrompt(args, list, delta) {
  const lines = ["=== 이어받은 대화 ===", "이 대화는 앞서 받은 참가자·규칙·프로젝트 맥락 그대로 이어집니다. 아래는 그 뒤에 새로 생긴 내용입니다."];
  const memory = String(args.memoryBlock || "").trim();
  if (memory) {
    const [head, notice, end] = MEMORY_FRAME;
    lines.push("", head, notice, memory, end);
  }
  const agentsById = new Map(args.agents.map((entry) => [entry.id, entry]));
  // 스킬 지침은 가장 나중의 사용자 메시지에 붙은 것만 싣는다(전체 프롬프트와 같은 규칙).
  const skillHolder = list.findLast((message) => message.authorType === "user");
  lines.push("", "=== 새 메시지 ===");
  for (const message of delta) {
    lines.push(`[${speakerLabel(message, agentsById)}] ${String(message.text || "")}${attachmentSuffix(message)}`);
    if (message === skillHolder && message.skills?.length > 0) for (const skill of message.skills) lines.push(skill.block);
  }
  // 순서 줄은 지문에서 빼므로(plan) 이번 차례의 것을 여기서 싣는다.
  const orderLine = broadcastLine(args.broadcast);
  lines.push("=== 새 메시지 끝 ===", "", ...(orderLine ? [orderLine] : []), `지금 "@${args.agent.id}"로서 답할 차례입니다.`);
  return lines.join("\n");
}

// 방 하나의 이어받기 계획·저장. isOn은 설정 스위치를 부를 때마다 읽는다.
function createCliSessions({ store, roomId, isOn }) {
  function readAll() {
    return store.readMeta(roomId)?.cliSessions || {};
  }

  function take(agentId) {
    const all = readAll();
    const entry = all[agentId];
    if (!entry) return null;
    const { [agentId]: removed, ...rest } = all;
    store.updateMeta(roomId, { cliSessions: rest });
    return entry;
  }

  // args는 buildAgentPrompt에 넘길 값 그대로다. 대상이 아닌 차례는 null(지금과 같은 새 실행).
  // 결과: { prompt(전체), resume: { sessionId, prompt(차이) } | null, lastMessageId, fingerprint }. lastMessageId가 null이면 이 차례는 저장하지 않는다(이어받는 차례에만 있을 수 있다).
  function plan(args, { rawMessages = [], workspace = null } = {}) {
    const { agent } = args;
    if (!isOn() || !RESUMABLE_PROVIDERS.has(agent.id)) return null;
    if (args.discussion || args.discussionSummary || args.simplifyMeta || args.orchestration || args.handoff) return null;
    const list = args.messages;
    // 자동 승인은 프롬프트 머리에 안 보이지만 실행 인자를 바꾸므로 지문에 넣는다. 쓰기 모드에서만 실제로 닿는 값(run-agent의 effectiveAutoApprove)만 센다.
    const autoApprove = args.permissionMode === "workspace-write" && Boolean(agent.autoApprove);
    const fingerprint = hashOf([
      buildAgentPrompt({ ...args, messages: [], memoryBlock: "", broadcast: null }), agent.model, agent.effort, workspace, autoApprove,
    ].map(String).join("\0"));
    let entry = null;
    try {
      entry = take(agent.id);
    } catch {
      // 저장소를 못 읽으면 이어받지 않고 새로 시작한다.
    }
    let resume = null;
    if (entry && entry.fingerprint === fingerprint && SESSION_ID_PATTERN.test(String(entry.sessionId))) {
      const at = list.findIndex((message) => message.id === entry.lastMessageId);
      // 자기 답(그 실행의 runId)은 세션이 이미 알고, 그 앞에 기록된 다른 참가자의 발언은 아직 모른다.
      const delta = at < 0 ? [] : list.slice(at + 1).filter((message) => !(entry.runId && message.runId === entry.runId));
      if (delta.length > 0 && delta.length <= (args.maxMessages || DEFAULT_MAX_MESSAGES)) {
        resume = { sessionId: entry.sessionId, prompt: resumePrompt(args, list, delta) };
      }
    }
    // 저장 기준(lastMessageId)은 프롬프트가 방 기록의 앞부분 전체일 때만 정한다. 중간에 못 본 메시지가 있으면 그 뒤 기준으로는 다음 차이에서 빠진다.
    const last = list.at(-1);
    const upto = last ? rawMessages.findIndex((message) => message.id === last.id) : -1;
    const prefix = upto >= 0 && rawMessages.slice(0, upto + 1).filter(isPromptVisible).length === list.length;
    // 이어받을 세션도, 저장할 기준도 없으면 쓸모없는 세션 기록만 남으므로 지금처럼 기록 없는 새 실행으로 둔다.
    if (!resume && !prefix) return null;
    return { prompt: buildAgentPrompt(args), resume, lastMessageId: prefix ? last.id : null, fingerprint };
  }

  // 답이 방 기록에 들어간 뒤에만 부른다. runId는 그 답 메시지의 runId다.
  function save(agentId, { sessionId, lastMessageId, fingerprint, runId }) {
    if (!SESSION_ID_PATTERN.test(String(sessionId)) || !lastMessageId || !fingerprint || !runId) return;
    try {
      store.updateMeta(roomId, { cliSessions: { ...readAll(), [agentId]: { sessionId, lastMessageId, fingerprint, runId } } });
    } catch {
      // 저장하지 못하면 다음 차례가 전체를 보낼 뿐이다.
    }
  }

  return { plan, save };
}

// 실행기를 감싼다. 계획(request.cliSession)이 없는 요청은 그대로 지나간다.
// 이어받기가 실패하면(세션 없음, 오류 종료) 사용자에게 오류를 보이지 않고 그 자리에서 전체 프롬프트로 새 세션을 한 번 만든다.
// 성공하면 결과에 cliSession({ sessionId, lastMessageId, fingerprint })을 실어 방이 답을 기록한 뒤 저장하게 한다.
function withResumeFallback(runOnce) {
  return (request) => {
    const plan = request.cliSession;
    if (!plan) return runOnce(request);
    let current = null;
    let cancelled = false;
    const start = (resume) => {
      current = runOnce({ ...request, prompt: resume ? resume.prompt : request.prompt, cliSession: { resumeId: resume ? resume.sessionId : null } });
      return current.promise;
    };
    const withSession = (result) => (result.ok && result.cliSessionId
      ? { ...result, cliSession: { sessionId: result.cliSessionId, lastMessageId: plan.lastMessageId, fingerprint: plan.fingerprint } }
      : result);
    const promise = start(plan.resume).then((first) => {
      if (first.ok || !plan.resume || cancelled || NO_RERUN.some((key) => first[key]) || didWork(first)) return withSession(first);
      return start(null).then(withSession);
    });
    return {
      promise,
      cancel: () => {
        cancelled = true;
        current.cancel();
      },
      setWaitingUser: (value) => current.setWaitingUser?.(value),
    };
  };
}

module.exports = { createCliSessions, withResumeFallback };
