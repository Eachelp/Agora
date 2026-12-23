"use strict";

// 대화 차례 하나를 실제 CLI 실행으로 바꾼다: 권한과 작업 폴더 계산, 명령 인자, 첨부 안내,
// 실행 로그와 지표 저장. 프로세스 실행 자체는 harnessAdapter가 맡는다.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const os = require("node:os");
const path = require("node:path");
const { resolveEffortVariant } = require("../../providers/provider-capabilities");
const {
  minPermissionMode,
  buildAgentInvocation,
  agentRunEnv,
  SESSION_ID_PATTERN,
} = require("../chat-argv");
const { createLineParser } = require("../chat-events");
const { withResumeFallback } = require("../cli-sessions");
const { attachmentContextLines, earlierAttachmentLines } = require("./attachments");
const { createRunLogWriter, persistInvocationMetrics } = require("./run-logs");
const { runGeminiTurn } = require("../gemini-api-turn");
const { resolvedEffort, resolvedModel } = require("../chat-agents");
const { API_MODE_PROVIDER_ID } = require("../../providers/gemini-api");

// API 모드를 두는 참여자(Gemini)는 두 모드의 모델 이름이 다르다. 방 참가자는 방을 만들 때 지금 레코드로 풀리지만, 차례에 덧씌우는
// 저장값(지휘 모델, 기록 담당의 프로젝트 설정, 쉽게 설명의 원문 모델)은 다른 모드에서 고른 값일 수 있다. 실행 직전에 지금 레코드에서
// 유효한 값으로 푼다. 저장값은 바꾸지 않는다. CLI 모드의 노력 변형 id(gemini-3.8-flash-high)는 아래 CLI 경로가 따로 옮긴다.
// 다른 공급자는 건드리지 않는다(Claude 별칭처럼 목록 밖 값을 그대로 넘기는 규칙이 있다).
function fitModelToMode(record, agent) {
  if (record.id !== API_MODE_PROVIDER_ID) return agent;
  const known = (record.modelOptions || []).some((option) => option.id === agent.model);
  if (record.status === "api") {
    const model = known && agent.model !== "default" ? agent.model : resolvedModel(record, agent.model);
    return { ...agent, model, effort: resolvedEffort(record, model, agent.effort) };
  }
  if (!agent.model || agent.model === "default" || known || resolveEffortVariant(record.modelOptions, agent.model)) return agent;
  const model = resolvedModel(record, agent.model);
  return { ...agent, model, effort: resolvedEffort(record, model, agent.effort) };
}

function createRunAgent(ctx) {
  function makeRunAgent(sessionId) {
    const runOnce = ({
      agent,
      prompt,
      runId,
      attachments,
      // 이 차례가 보는 앞선 메시지들의 첨부(방이 있을 때만 싣는다). 파일을 읽을 수 있는 권한에서 경로만 알려 준다.
      earlierAttachments = [],
      emitEvent,
      permissionMode: requestedPermission,
      autoApprove = false,
      grantDirs = [],
      userQuestion = null,
      // 이어받기 대상인 일반 대화 차례만 { resumeId }를 싣는다(chat/cli-sessions.js). 없으면 지금처럼 기록을 남기지 않는 새 실행이다.
      cliSession = null,
      // 지휘·작업자 차례면 방이 { id, role, round, stage, stageTotal }을 싣는다. 실행 요약(runs.jsonl)에 남긴다.
      orchestration = null,
      // 승인 뒤 다시 실행하면 방이 승인을 요청한 앞 실행의 runId를 싣는다. 실행 요약에 남겨 한 차례의 두 줄을 잇는다.
      retryOf = null,
    }) => {
      const record = ctx.ensureCapabilityService().getRecord(agent.id);
      const meta = ctx.store?.readMeta(sessionId);
      if (!record || !meta) {
        return {
          promise: Promise.resolve({ ok: false, error: "세션 정보를 읽지 못했습니다." }),
          cancel: () => {},
        };
      }
      const config = meta.agents?.[agent.id] || {};
      const sessionPermission = meta.permissionMode || "chat";
      // 권한은 방 권한과 요청 권한 중 낮은 쪽이다. 방은 결론 종합·쉽게 설명을
      // 대화 전용(chat)으로 요청한다.
      const permissionMode = minPermissionMode(
        sessionPermission,
        requestedPermission || sessionPermission,
        sessionPermission
      );
      if (!permissionMode) {
        return {
          promise: Promise.resolve({ ok: false, error: "실행 권한을 안전하게 계산할 수 없습니다." }),
          cancel: () => {},
        };
      }
      // 실행 authority는 프로젝트 workspace가 canonical이다. 세션 workspace는
      // 마이그레이션 호환 캐시일 뿐이며, 프로젝트 workspace를 덮어쓰지 않는다.
      const canonicalWorkspace = ctx.canonicalWorkspaceForMeta(meta);
      // workspace를 필요로 하는 권한(workspace-read/write)인데 프로젝트 workspace가
      // 없으면 fail-closed로 차단한다. (migration conflict로 프로젝트 workspace가
      // null인 경우가 대표적이며, 이때 세션별 workspace로 실행되면 같은 프로젝트의
      // 다른 채팅이 서로 다른 repo에서 실행될 수 있기 때문.)
      if ((permissionMode === "workspace-read" || permissionMode === "workspace-write") && !canonicalWorkspace) {
        return {
          promise: Promise.resolve({ ok: false, error: "프로젝트 workspace가 설정되어 있지 않아 실행할 수 없습니다. 프로젝트 워크스페이스 폴더를 먼저 선택해 주세요." }),
          cancel: () => {},
        };
      }
      const attachmentsDir = ctx.store.attachmentsDir(sessionId);
      const enriched = (attachments || []).map((attachment) => ({
        ...attachment,
        path: path.join(attachmentsDir, attachment.fileName || ""),
      }));
      agent = fitModelToMode(record, agent);
      // API 모드 참여자는 프로세스를 띄우지 않고 HTTP로 한 차례를 돈다(gemini-api-turn.js). 읽기 도구만 있다.
      // 이 갈래가 CLI 인자 조립보다 앞에 있고, buildAgentInvocation도 status "cli"가 아니면 거절한다(chat-argv.js).
      if (record.status === "api") {
        return runApiTurn({ agent, prompt, permissionMode, workspace: canonicalWorkspace, enriched, emitEvent });
      }

      let outputFile = null;
      if (agent.id === "codex") {
        outputFile = path.join(
          os.tmpdir(),
          `agora-chat-${agent.id}-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`
        );
      }

      // effective auto-approval을 한 번만 계산해 process invocation에 넘긴다.
      const effectiveAutoApprove = permissionMode === "workspace-write" && Boolean(config.autoApprove || autoApprove);
      // 접히기 전에 저장된 AGY 변형 id(gemini-3.8-flash-high)는 목록에서 사라져 있다. 세션 참가자는 방을 만들 때
      // (모델, 노력) 쌍으로 옮겨 오지만, 프로젝트 역할(기록 담당 등)이 싣는 저장값은 그대로 들어온다. 이때 노력이
      // 다른 모델 기준값이면 '--model 변형 --effort 다른 단계'가 함께 나가므로, 변형 id가 담은 노력을 따른다.
      const variant = resolveEffortVariant(record.modelOptions, agent.model);
      // 대화 전용 방은 파일을 읽는 도구가 없어(Codex는 쓰지 말라고 안내한다) 지난 첨부의 경로를 적지 않는다.
      const earlierLines = permissionMode === "chat"
        ? []
        : earlierAttachmentLines({ earlier: earlierAttachments, attachmentsDir });
      const invocation = buildAgentInvocation({
        provider: record,
        permissionMode,
        workspace: canonicalWorkspace,
        model: variant ? variant.model : agent.model,
        effort: variant ? variant.effort : agent.effort,
        attachments: enriched,
        chatCwd: ctx.store.runtimeChatDir(),
        attachmentsDir,
        earlierAttachments: earlierLines.length > 0,
        outputFile,
        autoApprove: effectiveAutoApprove,
        // 승인 카드에서 허락한 폴더. 쓰기 권한에서만 연다(argv가 다시 막는다).
        extraDirs: permissionMode === "workspace-write" ? grantDirs : [],
        userQuestion,
        cliSession,
      });
      if (!invocation.ok) {
        return {
          promise: Promise.resolve({ ok: false, error: invocation.error, ...(invocation.stopReason ? { stopReason: invocation.stopReason } : {}) }),
          cancel: () => {},
        };
      }

      let fullPrompt = prompt;
      const extraLines = [...earlierLines, ...attachmentContextLines({
        attachments: enriched,
        deliveries: invocation.deliveries,
        attachmentsDir,
      })];
      if (extraLines.length > 0) fullPrompt = `${prompt}\n${extraLines.join("\n")}`;
      // 원본 출력은 필요할 때만 파일로 흘려보냅니다. 메모리에 전체를 들고 있지 않으므로
      // 아주 긴 실행에서도 진단 정보를 잃지 않습니다.
      const rawLog = createRunLogWriter(ctx.store, sessionId, runId);

      const hardOutputLimitBytes = ctx.resolveHardOutputLimit();

      // 출력에서 읽은 CLI 세션 id(UUID 모양만). 방이 답을 기록한 뒤 저장한다. Codex는 이어받은 실행도 같은 thread_id를 내고,
      // 없는 스레드를 이어받으면 새 스레드를 열지 않고 오류로 끝난다(codex-cli 0.177.3 "no rollout found for thread id", 종료 코드 1).
      let cliSessionId = null;
      const onSessionId = (id) => {
        if (SESSION_ID_PATTERN.test(id)) cliSessionId = id;
      };
      const harnessInvocation = {
        commandPath: record.commandPath,
        needsShell: record.needsShell,
        argv: invocation.argv,
        prompt: fullPrompt,
        promptTransport: invocation.promptTransport,
        cwd: invocation.cwd,
        outputFile,
        parseLine: createLineParser(agent.id, cliSession ? { onSessionId } : {}),
        onEvent: emitEvent,
        timeoutMs: ctx.options.timeoutMs,
        // 출력이 길다는 이유로 실행을 죽이지 않습니다. hard limit은 사용자가
        // 명시적으로 켜지 않으면 undefined(=상한 없음)로 남습니다.
        ...(Number.isFinite(ctx.options.captureOutputBytes) && ctx.options.captureOutputBytes > 0
          ? { captureOutputBytes: ctx.options.captureOutputBytes }
          : {}),
        ...(hardOutputLimitBytes ? { hardOutputLimitBytes } : {}),
        onRawChunk: rawLog.write,
      };
      // 이 실행에만 더하는 환경 변수(Claude의 MCP 시간 제한·백그라운드 작업 대기 상한 해제, Windows AGY의 자동 업데이트 끄기). → chat-argv.js agentRunEnv
      const extraEnv = agentRunEnv({ providerId: agent.id, questionToolAttached: invocation.questionToolAttached });
      if (extraEnv) harnessInvocation.extraEnv = extraEnv;
      // 프로세스는 턴마다 새로 띄운다. 이어받기 대상 차례만 CLI 세션을 이어 붙인다(cliSession).
      const run = ctx.harnessAdapter.runTurn({ invocation: harnessInvocation });
      return {
        promise: run.promise.then((result) => {
          const logPath = rawLog.close();
          // renderer에는 파일 시스템 경로를 보내지 않습니다(기존 보안 경계 유지).
          // 진단에는 파일 이름만 노출하고, 실제 경로는 main 프로세스에만 둡니다.
          const diagnostics =
            result.output || logPath
              ? {
                  ...(result.output || {}),
                  ...(logPath ? { rawLogName: path.basename(logPath) } : {}),
                }
              : null;
          const enrichedResult = diagnostics ? { ...result, output: diagnostics } : result;
          const metricsPersisted = persistInvocationMetrics({
            store: ctx.store,
            sessionId,
            runId,
            agent,
            result: enrichedResult,
            orchestration,
            retryOf,
          });
          return enrichedResult.ok
            ? { ...enrichedResult, deliveries: invocation.deliveries, metricsPersisted, ...(cliSessionId ? { cliSessionId } : {}) }
            : { ...enrichedResult, metricsPersisted };
        }),
        cancel: run.cancel,
        // 질문 도구로 답을 기다리는 동안 실행 시간 제한·무음 경고를 멈추는 손잡이(러너가 줄 때만).
        ...(typeof run.setWaitingUser === "function" ? { setWaitingUser: (value) => run.setWaitingUser(value) } : {}),
      };
    };
    // 이어받기 대상 차례(요청에 cliSession 계획이 있는 것)만 실패 시 전체 프롬프트 재실행을 더한다. → chat/cli-sessions.js
    return withResumeFallback(runOnce);
  }

  function runApiTurn({ agent, prompt, permissionMode, workspace, enriched, emitEvent }) {
    if (!ctx.geminiApi) {
      return { promise: Promise.resolve({ ok: false, error: "Gemini API 모드가 연결되어 있지 않습니다." }), cancel: () => {} };
    }
    let turn = null;
    let cancelled = false;
    const promise = ctx.geminiApi.readKey().then((key) => {
      if (cancelled) return { ok: false, error: "중지됨", cancelled: true };
      turn = runGeminiTurn({
        key,
        model: agent.model,
        effort: agent.effort,
        prompt,
        permissionMode,
        workspace,
        attachments: enriched,
        emitEvent,
        ...(Number.isFinite(ctx.options.timeoutMs) && ctx.options.timeoutMs > 0 ? { timeoutMs: ctx.options.timeoutMs } : {}),
      });
      return turn.promise;
    }).then((result) => ({ ...result, metricsPersisted: false }));
    return {
      promise,
      cancel: () => {
        cancelled = true;
        turn?.cancel();
      },
    };
  }

  return { makeRunAgent };
}

module.exports = { createRunAgent };
