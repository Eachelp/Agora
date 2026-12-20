"use strict";

// 프로젝트 기억: 열린 방의 기억·작업 기록 문맥 새로 고침, 기억 방식 고르기와 그 방식의 기억 불러오기·남기기
// (내장 기억, AnchorMind), 토론이 끝난 뒤의 기록 담당 차례, 기록 담당 요약 저장.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const { resolveRecordTarget, UNCATEGORIZED_PROJECT_ID } = require("../../agora/project-store");
const { parseRecorderOutput } = require("../../agora/recorder-output");
const { chunkText, scopeOf } = require("../../agora/memory/store");
const { selectForTurn, renderMemoryBlock } = require("../../agora/memory/select");
const { acceptRemembered } = require("../../agora/memory/intake");
const { importMemoryBank } = require("../../agora/memory/import");

function createProjectMemory(ctx) {
  function refreshMemoryForProject(projectId) {
    for (const [sessionId] of ctx.rooms) {
      const meta = ctx.store.readMeta(sessionId);
      if (ctx.projectIdForMeta(meta) === projectId) ctx.refreshRoomAgents(sessionId);
    }
  }

  // Refresh open rooms' workflow context after decision/task changes.
  function refreshWorkflowForProject(projectId) {
    for (const [sessionId] of ctx.rooms) {
      const meta = ctx.store.readMeta(sessionId);
      if (ctx.projectIdForMeta(meta) === projectId) ctx.refreshRoomAgents(sessionId);
    }
  }

  // 기억 방식이 AnchorMind인 프로젝트(아니면 null). 판정은 memoryModeOf 한 곳이다. 방 정보(roomMeta)에 담지 않고 쓸 때마다 읽는다: 설정 창의 켜기·끄기는 방을 다시 만들지 않는다.
  function anchorMindProject(projectId) {
    return memoryModeOf(projectId) === "anchormind" ? ctx.ensureProjectStore().getProject(projectId) : null;
  }

  function requireAnchorMindProject(projectId) {
    const project = ctx.requireProject(projectId);
    if (!anchorMindProject(project.id)) {
      throw new Error("이 프로젝트에서는 AnchorMind 기억을 쓸 수 없습니다. 설정의 기억 애드온과 프로젝트 설정을 확인해 주세요.");
    }
    return project;
  }

  // 프로젝트의 기억 방식(설계 9.2, 위에서부터 처음 맞는 줄). 두 칸(memoryOff·anchorMindEnabled)이 함께 켜지는 일은 쓰기에서 막는다.
  // 목록처럼 프로젝트를 이미 읽었으면 memoryModeOfProject에 객체를 넘기고(다시 읽지 않는다), 설정 창의 내장 스위치 값도 넘겨 한 번만 읽는다.
  function memoryModeOfProject(project, builtinOn) {
    if (!ctx.store || ctx.store.readOnly || !project || project.readOnly || project.memoryOff === true) return "off";
    // AnchorMind 프로젝트는 전역이 꺼져도 내장으로 넘어가지 않는다(두 방식을 서로 옮기지 않는다).
    if (project.anchorMindEnabled === true) return ctx.anchorMind?.status().enabled ? "anchormind" : "off";
    return (builtinOn ?? ctx.options.builtinMemoryOn?.()) ? "builtin" : "off";
  }

  const memoryModeOf = (projectId) => memoryModeOfProject(ctx.store ? ctx.ensureProjectStore()?.getProject(projectId) : null);

  // 이 프로세스에서 Memory Bank(.md)를 들여온 프로젝트(설계 10절). 방식 조건으로 건너뛴 프로젝트는 넣지 않아, 내장으로 바꾼 뒤에 들여온다.
  const bankImported = new Set();

  // 내장 기억 { store, scope } 또는 null(설계 3.6). 기억 탭도 ctx로 부른다. 미분류를 걸러 내는 곳은 이 함수 하나다(코어는 미분류를 모른다).
  function builtinScopeOf(projectId, which = "project") {
    const store = ctx.ensureBuiltinMemory();
    if (!store) return null;
    if (which === "user") return { store, scope: "user" };
    const scope = projectId !== UNCATEGORIZED_PROJECT_ID && ctx.ensureProjectStore()?.hasProject(projectId) ? scopeOf(projectId) : null;
    if (scope && !bankImported.has(projectId) && memoryModeOf(projectId) === "builtin") {
      // 내장 프로젝트에서 처음 풀 때 한 번 들여온다. 던져도 다시 하지 않고(턴마다 같은 경고가 쌓이지 않게) 내장 기억을 막지 않는다.
      bankImported.add(projectId);
      try {
        importMemoryBank(store, { projectId, markdown: ctx.ensureMemoryStore()?.read(projectId) || "", file: `${projectId}.md` });
      } catch (error) {
        console.warn("[agora] Memory Bank 들여오기 실패:", error?.message || error);
      }
    }
    return scope ? { store, scope } : null;
  }

  // 방의 프로젝트(없거나 지워진 프로젝트를 가리키는 옛 방은 미분류)와 그 방식. 내장 코어에는 미분류 대신 null을 넘긴다.
  function roomMemory(sessionId) {
    const projectId = ctx.projectIdForMeta(ctx.store.readMeta(sessionId));
    return { mode: memoryModeOf(projectId), projectId, coreProjectId: builtinScopeOf(projectId) ? projectId : null };
  }

  // 기억 쓰기 실패는 방마다 한 번 알리고, 그 방에서 다시 저장되면 다음 실패를 또 알린다(rememberInBackground와 같은 규칙).
  // AnchorMind 방식의 동기 오류도 rememberMemoryFor를 거쳐 여기로 온다.
  function memorySaved(sessionId, error) {
    const noticeKey = `memory:${sessionId}`;
    if (!error) return ctx.saveFailureNoticed.delete(noticeKey);
    console.warn("[agora] 기억 저장 실패:", error?.message || error);
    if (!ctx.saveFailureNoticed.has(noticeKey) && ctx.showSystemNotice(`기억을 저장하지 못했습니다. (${error?.message || error})`, sessionId)) {
      ctx.saveFailureNoticed.add(noticeKey);
    }
  }

  // 뜻으로 기억 찾기(6-1a)의 검색기. 켜졌을 때 처음 한 번만 만들고, 꺼져 있으면 embed.js를 불러오지 않는다.
  let embedSearch = null;

  // 기억의 작업 증거(6-2b) 도구. 켜졌을 때 처음 한 번만 만들고, 꺼져 있으면(null) work-evidence.js·workspace-git.js를 불러오지 않는다.
  let workEvidenceTool = null;
  function workEvidence() {
    if (ctx.options.memoryWorkEvidenceOn?.() !== true) return null;
    workEvidenceTool ||= require("../work-evidence").createWorkEvidence(require("../workspace-git").createWorkspaceGit(ctx.options.gitExecFile));
    return workEvidenceTool;
  }

  // 기억 탭 카드용: records 가운데 관련 파일이 그 뒤 바뀐 것의 id 집합.
  async function workChangedIds(workspace, records) {
    return (await workEvidence()?.changedIds(workspace, records)) ?? new Set();
  }

  // 방 이음매 recallMemory(설계 8.4). 방식이 AnchorMind면 v1.6.1 그대로, 끔이면 동기로 null, 내장이면 고른 결과를 곧바로 푼 Promise다.
  // 0건이어도 Promise를 돌려 안내문이 붙게 한다. 이음매는 던지거나 reject하면 안 되므로 계산이 던지면 이유를 단 빈 블록을 준다.
  function recallMemoryFor(sessionId, text) {
    const unreadable = (error) => {
      console.warn("[agora] 내장 기억 읽기 실패:", error?.message || error);
      return { block: "", reason: "기억을 읽지 못했습니다.", kind: "builtin" };
    };
    try {
      const { mode, projectId, coreProjectId } = roomMemory(sessionId);
      // 꺼진 서버는 입구(anchorMind.recall)가 켠다.
      if (mode === "anchormind") return String(text || "").trim() ? ctx.anchorMind.recall({ projectId, text }) : null;
      if (mode !== "builtin") return null;
      const store = ctx.ensureBuiltinMemory();
      // semantic은 뜻이 가까운 기억의 id 집합(없으면 낱말 검색만).
      const recall = (semantic) => {
        const picked = selectForTurn(store, { projectId: coreProjectId, query: text, semantic });
        // 쓰임은 고른 직후 범위마다 한 번 적는다(6.7). 고정만으로 실린 것은 세지 않는다(counted).
        // 쓰임은 잃어도 되는 기록이라(2.3) 적지 못해도 고른 기억은 싣는다.
        try {
          for (const scope of new Set(picked.map((p) => p.scope))) {
            store.recordUse(scope, picked.filter((p) => p.counted && p.scope === scope).map((p) => p.record.id));
          }
        } catch (error) {
          console.warn("[agora] 내장 기억 쓰임 기록 실패:", error?.message || error);
        }
        // 작업 증거가 달린 프로젝트 기억이 골라졌을 때만 파일을 읽어 확인한다. 아니면 지금처럼 곧바로 푼다.
        // 뜻 찾기(위)의 0.2초와 이 확인의 0.2초는 따로 재므로, 둘 다 켜졌을 때 한 턴의 시작이 기다리는 시간은 늦어야 0.4초다.
        const render = (changed) => ({ block: renderMemoryBlock(picked, changed), reason: "", kind: "builtin" });
        const withWork = picked.filter((p) => p.scope !== "user" && p.record.source?.work).map((p) => p.record);
        const evidence = withWork.length ? workEvidence() : null;
        return evidence ? evidence.changedIds(workspaceOfRoom(sessionId), withWork).then(render) : render();
      };
      const embedConfig = ctx.options.memoryEmbedConfig?.();
      if (!embedConfig) return Promise.resolve(recall());
      embedSearch ||= require("../../agora/memory/embed").createEmbedSearch();
      const scopes = coreProjectId === null ? ["user"] : [scopeOf(coreProjectId), "user"];
      return embedSearch.pick(store, scopes, text, embedConfig).then(recall).catch(unreadable);
    } catch (error) {
      return Promise.resolve(unreadable(error));
    }
  }

  const workspaceOfRoom = (sessionId) => ctx.canonicalWorkspaceForMeta(ctx.store.readMeta(sessionId));

  // 방 이음매 rememberMemory. AnchorMind는 v1.6.1 그대로, 내장은 이 답 앞의 사용자 메시지 최근 8개를 근거로 받아들인다(설계 5.1).
  // changedFiles는 이 차례에 관찰된 변경 파일이다. 작업 증거(6-2b)가 켜져 있으면 그 파일의 내용 지문을 읽은 뒤 저장하고(최대 1초, 읽지 못하면 칸 없이 저장한다), 꺼져 있으면 바로 저장한다.
  function rememberMemoryFor(sessionId, items, messageId, changedFiles) {
    try {
      const { mode, coreProjectId } = roomMemory(sessionId);
      if (mode === "anchormind") return rememberChosen(sessionId, items, messageId);
      if (mode !== "builtin") return;
      // 근거 메시지와 출처는 지금 읽어 둔다. 작업 증거를 기다리는 동안 방이 닫혀도 같은 기억이 같은 등급으로 저장된다.
      const messages = ctx.getRoom(sessionId)?.messages || [];
      const at = messages.findIndex((message) => message.id === messageId);
      const userMessages = messages.slice(0, at < 0 ? messages.length : at).filter((message) => message.authorType === "user")
        .slice(-8).map((message) => ({ id: message.id, text: message.text }));
      const source = { sessionId, messageId, author: messages[at]?.author || null };
      const save = (work) => {
        try {
          const results = acceptRemembered(ctx.ensureBuiltinMemory(), { projectId: coreProjectId, items, userMessages, source, work });
          memorySaved(sessionId);
          // 사용자 등급은 덮지 못해 옆에 새로 남았다. 사람이 기억 탭에서 고치도록 방마다 한 번만 알린다(5.1의 4).
          const conflict = results.find((result) => result.conflict)?.conflict;
          const noticeKey = `builtin-conflict:${sessionId}`;
          if (conflict && !ctx.saveFailureNoticed.has(noticeKey)
            && ctx.showSystemNotice(`직접 쓰신 기억 #${conflict.slice(0, 8)}와 다른 내용이 대화에서 나왔습니다. 기억 탭에서 고쳐 주세요.`, sessionId)) {
            ctx.saveFailureNoticed.add(noticeKey);
          }
        } catch (error) {
          memorySaved(sessionId, error);
        }
      };
      const evidence = coreProjectId && changedFiles?.length ? workEvidence() : null;
      if (!evidence) return save(null);
      evidence.capture(workspaceOfRoom(sessionId), changedFiles).then(save);
    } catch (error) {
      memorySaved(sessionId, error);
    }
  }

  // 기록관 요약·확정된 결정·AI가 고른 기억을 AnchorMind에도 남긴다. 기다리지 않고, 실패해도 다시 보내지 않는다(같은 기억이 두 번
  // 저장되지 않게). 안내는 방마다 한 번만, 그 방에서 저장이 다시 성공하면 또 알린다.
  function rememberInBackground(projectId, memory, sessionId) {
    if (!anchorMindProject(projectId)) return;
    const roomId = sessionId || ctx.getActiveSessionId(projectId);
    const noticeKey = `anchormind:${roomId}`;
    ctx.anchorMind.remember(projectId, memory).then(() => ctx.saveFailureNoticed.delete(noticeKey), (error) => {
      // AI가 고른 기억(agora-r- 키)이 짧다고 입구가 거절하면(검증 거절에는 실패 종류 kind가 없다) 사람이 할 일이 없어 알리지 않는다.
      const chosen = memory.idempotencyKey.startsWith("agora-r-");
      if (ctx.saveFailureNoticed.has(noticeKey) || (chosen && !error?.kind)) return;
      const what = chosen ? "AI가 고른 기억" : memory.type === "episode" ? "토론 요약" : "확정한 결정";
      const delivered = ctx.showSystemNotice(`AnchorMind에 ${what}을 저장하지 못했습니다. 자동으로 다시 보내지 않습니다. (${error?.message || error})`, roomId);
      if (delivered) ctx.saveFailureNoticed.add(noticeKey);
    });
  }

  // 사람이 확정한 결정만 남긴다(후보를 남기면 거부된 결정이 기억에 남는다). 결정마다 고정 키라 다시 보내도 한 번만 저장된다.
  function rememberDecision(projectId, decision) {
    rememberInBackground(projectId, {
      type: "decision",
      content: decision.title ? `${decision.title}: ${decision.content}` : decision.content,
      idempotencyKey: `agora-d-${decision.id}`,
    });
  }

  // AI가 기억을 쓰는 차례의 답 끝에 고른 기억(방이 REMEMBER 줄을 읽어 넘긴다). 메시지와 줄 순서로 키를 정해 한 번만 저장된다.
  function rememberChosen(sessionId, items, messageId) {
    const projectId = ctx.store.readMeta(sessionId)?.projectId;
    items.forEach((item, index) => rememberInBackground(projectId, { ...item, idempotencyKey: `agora-r-${messageId}-${index}` }, sessionId));
  }

  // 아직 끝나지 않은 토론 기록의 표식. 기록 턴이 앱 종료로 끊기면 표식이 남아, 그 대화를 다음에 열 때 한 번 더 만든다.
  // 대화마다 하나만 둔다(토론이 연달아 끝나도 가장 최근 것만 다시 만든다).
  function setPendingDiscussionRecord(sessionId, discussionId) {
    try {
      const next = discussionId || null;
      if (ctx.store && !ctx.store.readOnly && (ctx.store.readMeta(sessionId)?.pendingDiscussionRecord || null) !== next) {
        ctx.store.updateMeta(sessionId, { pendingDiscussionRecord: next });
      }
    } catch (error) {
      console.warn("[agora] 토론 기록 표식 저장 실패:", error?.message || error);
    }
  }

  async function recordDiscussion(sessionId, discussionId) {
    const room = ctx.getRoom(sessionId);
    const meta = ctx.store.readMeta(sessionId);
    const project = ctx.projectForSession(meta);
    if (!room || !project) return { ok: false, error: "토론 프로젝트를 찾을 수 없습니다." };
    // 기록 담당을 정한 프로젝트에서만 기록한다(recordAgent, 없으면 옛 recorder→review 역할).
    // 기록은 방 권한과 상관없이 대화만으로 돈다. 그 차례를 맡을 수 없는 담당(CLI 모드 Gemini)은 쓸 수 없는 담당처럼 건너뛴다.
    const capabilities = ctx.ensureCapabilityService();
    const candidates = room.enabledAgents().filter((agent) => capabilities.getRecord(agent.id)?.permissions?.chat?.supported !== false);
    const recorder = resolveRecordTarget(project, candidates);
    // 기록할 필요가 없거나 할 수 없는 경우는 표식을 남기지 않는다(다시 시도해도 같다).
    if (!recorder) {
      setPendingDiscussionRecord(sessionId, null);
      return { ok: false, error: "이 프로젝트는 토론 자동 기록을 쓰지 않거나, 담당 에이전트를 사용할 수 없습니다." };
    }
    // 방 전체가 아니라 끝난 그 토론의 구간만 기록 근거로 쓴다.
    const range = room.discussionRecordOf(discussionId);
    if (!range.ok) {
      setPendingDiscussionRecord(sessionId, null);
      return range;
    }
    setPendingDiscussionRecord(sessionId, discussionId);
    // 토론 기록은 대화를 읽는 일반 턴으로 실행하고 출력 형식만 기록 계약을 씁니다.
    const result = await room.scheduleResponse(recorder.agent, {
      discussionSummary: { record: true, discussionId },
      discussionSummaryMessages: range.messages,
      agentConfig: recorder.agentConfig,
    });
    if (result?.ok && result.text) {
      const entry = saveRecorderOutput(project.id, result.text, "토론 요약 초안", {
        chatId: sessionId,
        recorderAgentId: recorder.agent?.id || null,
        messageId: result.messageId,
      });
      if (entry) {
        setPendingDiscussionRecord(sessionId, null);
        // 기록관 요약은 AnchorMind에도 남긴다. 같은 토론을 다시 기록해도 한 번만 저장되게 토론마다 고정 키를 쓴다.
        rememberInBackground(project.id, {
          type: "episode", content: entry.content, idempotencyKey: `agora-e-${discussionId}`,
        }, sessionId);
        return { ok: true, entry };
      }
    }
    // 앱이 끝나는 중이면 표식을 남겨 다음에 다시 만든다. 그 밖의 실패(중지·실행 오류)는 다시 시도하지 않고 알린다.
    if (ctx.shuttingDown) return { ok: false, error: "앱 종료로 토론 기록이 끊겼습니다." };
    setPendingDiscussionRecord(sessionId, null);
    try {
      room.appendSystem("토론 자동 기록을 만들지 못했습니다. 필요하면 토론의 '결론 종합하기'로 요약을 받아 필요한 것을 [기억하기]로 남겨 주세요.");
    } catch {
      // 안내를 남기지 못해도 기록 실패 처리는 그대로 끝낸다.
    }
    return { ok: false, error: "기록관이 요약을 만들지 못했습니다." };
  }

  // 기록 담당 요약은 방식에 따라 간다(설계 5.4): AnchorMind는 v1.6.1처럼 Memory Bank에 덧붙이고, 내장은 조각마다 AI 추정 요약으로
  // 남기고, 끔은 남기지 않는다. 어느 쪽이든 { id, content }를 돌려줘 recordDiscussion의 표식 지우기와 ok 경로가 그대로 돈다.
  function saveRecorderOutput(projectId, content, title, options = {}) {
    // 읽기 전용 저장소에서는 기록관 자동 저장도 Memory Bank·작업 기록에 쓰지 않습니다.
    if (ctx.store && ctx.store.readOnly) return null;
    const mode = memoryModeOf(projectId);
    const memory = mode === "anchormind" ? ctx.ensureMemoryStore() : null;
    if ((mode === "anchormind" && !memory) || !content) return null;
    const { chatId = null, recorderAgentId = null, runId = null, messageId = null } = options;
    const parsed = parseRecorderOutput(content);
    let entry = null;
    if (memory) {
      entry = memory.append(projectId, {
        source: "agent",
        status: "draft",
        title,
        content: parsed.summary,
      });
    } else if (parsed.summary) {
      const source = { sessionId: chatId, messageId, author: "recorder" };
      entry = { id: mode === "builtin" ? saveBuiltinSummary(projectId, parsed.summary, source) : null, content: parsed.summary };
    }
    if (memory && entry) {
      refreshMemoryForProject(projectId);
    }
    const workflow = ctx.ensureWorkflowStore();
    if (workflow) {
      try {
        for (const decision of parsed.decisions) {
          workflow.createDecision({
            projectId,
            title: decision.title,
            content: decision.content,
            chatId,
            messageIds: decision.messageIds,
            status: "proposed",
            origin: "recorder",
            recorderAgentId,
            runId,
          });
        }
        for (const action of parsed.nextActions) {
          workflow.createTask({
            projectId,
            title: action.title,
            description: action.description,
            chatId,
            status: "proposed",
            origin: "recorder",
            recorderAgentId,
            runId,
          });
        }
      } catch (error) {
        // 요약 저장 자체는 유지하되, 후보 등록 실패는 조용히 넘기지 않고 로그로 남깁니다.
        if (entry) console.error("[Agora] 기록관 후보 등록 실패:", error && (error.message || error));
      }
    }
    if (entry) ctx.broadcast("chat:sessions-changed", ctx.sessionsPayload());
    return entry;
  }

  // 내장 프로젝트의 요약 조각을 남기고 첫 조각의 id를 돌려준다(남긴 것이 없으면 null). 미분류에는 프로젝트 범위가 없고, AI 추정 요약은
  // 개인 범위에 들어갈 등급이 아니라 남기지 않는다. 쓰기에 실패해도 요약 처리(결정 후보 만들기)는 그대로 간다.
  function saveBuiltinSummary(projectId, summary, source) {
    const target = builtinScopeOf(projectId);
    if (!target) return null;
    try {
      const saved = chunkText(summary).map((text) => target.store.add(target.scope, { type: "summary", text, trust: "agent", source }));
      memorySaved(source.sessionId);
      return saved.find((result) => result.record)?.record.id || null;
    } catch (error) {
      memorySaved(source.sessionId, error);
      return null;
    }
  }

  return {
    refreshMemoryForProject,
    refreshWorkflowForProject,
    anchorMindProject,
    requireAnchorMindProject,
    memoryModeOf,
    memoryModeOfProject,
    builtinScopeOf,
    recallMemoryFor,
    rememberMemoryFor,
    workChangedIds,
    rememberInBackground,
    rememberDecision,
    recordDiscussion,
    saveRecorderOutput,
  };
}

module.exports = { createProjectMemory };
