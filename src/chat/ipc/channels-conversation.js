"use strict";

// 대화 진행 채널: 보내기, 멈추기, 끼어들기, 답변 대기, 토론, 넘기기, 승인, 질문 답.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const os = require("node:os");
const { GROUP_ALIASES } = require("../chat-agents");
const { hasLegacyRoleMention, parseMentions } = require("../chat-mention");
const { clampDiscussionTurnBudget } = require("../chat-room");
const { attachSkills, discoverSkills, publicSkill } = require("../chat-skills");
const { DISCUSSION_PRESETS } = require("../../agora/discussion-protocol");
const { publicMeta } = require("./rooms");

// 옛 역할 호출(@기획자 등)을 받았을 때 chat:send가 돌려주는 안내.
const LEGACY_ROLE_NOTICE =
  "역할 호출·팀 실행은 없어졌습니다. @claude / @gpt / @gemini로 직접 부르거나 @모두를 쓰세요.";

// 스킬을 찾는 곳: 사용자 폴더와 이 방 프로젝트의 작업 폴더. env·home은 시험이 임시 폴더로 바꾼다.
function skillOptions(ctx, sessionId) {
  return {
    env: ctx.options.env || process.env,
    home: ctx.options.home || os.homedir(),
    workspace: ctx.canonicalWorkspaceForMeta(ctx.store.readMeta(sessionId)),
  };
}

function registerConversationChannels(ctx) {
  // 입력창 $ 목록. 항목에는 경로가 없다(스킬 파일은 main만 읽는다).
  ctx.ipcMain.handle(
    "chat:skills:list",
    ctx.wrap(async ({ sessionId }) => {
      ctx.requireSession(sessionId);
      return { skills: discoverSkills(skillOptions(ctx, sessionId)).map(publicSkill) };
    })
  );

  ctx.ipcMain.handle(
    "chat:send",
    ctx.wrap(async ({ sessionId, text, attachmentIds, independent }) => {
      ctx.requireWritableSession(sessionId);
      const room = ctx.getRoom(sessionId);
      // 옛 역할 호출(@기획자·@검토자·@구현자·@기록자·@팀, "@팀 실행" 포함)은 없어졌다.
      // 첨부를 꺼내거나 메시지를 저장하기 전에 거절해 입력칸의 글이 그대로 남게 한다.
      // @claude 같은 에이전트 멘션이 함께 있으면 그 호출은 기존대로 간다.
      if (
        hasLegacyRoleMention(text) &&
        parseMentions(String(text || ""), room.agents, GROUP_ALIASES).length === 0
      ) {
        return { ok: false, error: LEGACY_ROLE_NOTICE };
      }
      const pending = ctx.pendingFor(sessionId);
      const attachments = [];
      for (const id of Array.isArray(attachmentIds) ? attachmentIds : []) {
        const record = pending.get(id);
        if (record) {
          attachments.push(record);
          pending.delete(id);
        }
      }
      const entry = room.sendUserMessage({
        text,
        attachments,
        independent,
        // 글의 $이름은 여기서 풀어 읽는다. 화면이 내용·경로를 실어 보내는 길은 없다.
        skills: attachSkills(text, skillOptions(ctx, sessionId)),
      });
      if (!entry) throw new Error("보낼 내용이 없습니다.");
      return {};
    })
  );

  ctx.ipcMain.handle(
    "chat:stop",
    ctx.wrap(async ({ sessionId }) => {
      ctx.requireSession(sessionId);
      ctx.getRoom(sessionId)?.stopAll();
      return {};
    })
  );

  ctx.ipcMain.handle(
    "chat:turn:interject",
    ctx.wrap(async ({ sessionId }) => {
      ctx.requireWritableSession(sessionId);
      const room = ctx.getRoom(sessionId);
      return room.interject();
    })
  );

  ctx.ipcMain.handle(
    "chat:turn:cancel",
    ctx.wrap(async ({ sessionId, turnId }) => {
      ctx.requireSession(sessionId);
      if (!ctx.getRoom(sessionId).cancelTurn(String(turnId || ""))) {
        throw new Error("이미 시작되었거나 존재하지 않는 턴입니다.");
      }
      return {};
    })
  );

  // 답변 대기 ×. 답하지 않고 그 에이전트의 대기만 지운다. 방이 갱신된
  // 에이전트 목록(chat:agents)을 밀어 주므로 렌더러는 그걸로 다시 그린다.
  ctx.ipcMain.handle(
    "chat:awaiting:dismiss",
    ctx.wrap(async ({ sessionId, agentId }) => {
      ctx.requireSession(sessionId);
      ctx.getRoom(sessionId).clearAwaitingUser(String(agentId || ""));
      return {};
    })
  );

  ctx.ipcMain.handle(
    "chat:discussion:start",
    ctx.wrap(async ({ sessionId, agentIds, turnBudget, presetId, cycleBudget, roleAssignments }) => {
      ctx.requireWritableSession(sessionId);
      const room = ctx.getRoom(sessionId);
      const cleanIds = Array.isArray(agentIds)
        ? agentIds.filter((id) => typeof id === "string")
        : undefined;
      // V1.5: 토론 길이는 호출별 옵션이다. 정수가 아니면 넘기지 않아 방
      // 기본값(9) 경로를 그대로 탄다. 범위는 방 계층에서 한 번 더 clamp된다.
      const cleanTurnBudget = Number.isInteger(turnBudget)
        ? clampDiscussionTurnBudget(turnBudget, undefined)
        : undefined;
      // 구조화 토론: preset id는 정의된 것만 통과시키고, 세부 검증(역할
      // 배정 수·cycle clamp)은 resolveProtocol 한 곳에서 한다.
      let protocol;
      if (typeof presetId === "string" && presetId) {
        // 소유 프로퍼티만 인정한다. presetId가 'constructor'/'toString' 같은
        // 상속 키면 DISCUSSION_PRESETS[presetId]가 Object.prototype 멤버라
        // truthy가 되어, IPC의 빠른 실패가 뚫리고 resolveProtocol이
        // 'Object Preset...' 같은 혼란스러운 에러를 던진다.
        if (!Object.prototype.hasOwnProperty.call(DISCUSSION_PRESETS, presetId)) {
          throw new Error(`알 수 없는 토론 Preset입니다: ${presetId}`);
        }
        protocol = {
          presetId,
          participantIds: Array.isArray(roleAssignments)
            ? roleAssignments.filter((id) => typeof id === "string")
            : [],
          cycleBudget: Number.isInteger(cycleBudget) ? cycleBudget : undefined,
        };
      }
      // 토론은 오래 걸리므로 시작 확인만 동기로 반환하고, 진행은 이벤트로 전달됩니다.
      const started = room.startDiscussion({
        agentIds: cleanIds,
        turnBudget: cleanTurnBudget,
        protocol,
      });
      const result = await Promise.race([
        started,
        new Promise((resolve) => setImmediate(() => resolve({ ok: true, pending: true }))),
      ]);
      started
        .then((result) => {
          if (result?.ok && result.concluded) {
            ctx.recordDiscussion(sessionId, result.discussionId).catch(() => {});
          }
        })
        .catch(() => {});
      if (result && result.ok === false) throw new Error(result.error);
      return {};
    })
  );

  ctx.ipcMain.handle(
    "chat:discussion:summarize",
    ctx.wrap(async ({ sessionId, discussionId, agentId }) => {
      ctx.requireWritableSession(sessionId);
      const room = ctx.getRoom(sessionId);
      const result = await room.summarizeDiscussion(discussionId, agentId);
      if (result && result.ok === false) throw new Error(result.error);
      return result || {};
    })
  );

  ctx.ipcMain.handle(
    "chat:message:handoff",
    ctx.wrap(async ({ sessionId, targetAgentId, messageId, intent }) => {
      ctx.requireWritableSession(sessionId);
      const room = ctx.getRoom(sessionId);
      const result = room.handoffMessage(targetAgentId, messageId, intent);
      if (result.ok === false) throw new Error(result.error);
      return { meta: publicMeta(ctx.store.readMeta(sessionId)) };
    })
  );

  // 한도 넘기기 제안의 [넘기기](room/limit-handoff.js). 화면은 제안 메시지 id만 보내고 원 요청·대상은 방의 기록으로 다시 찾는다.
  ctx.ipcMain.handle(
    "chat:limit-handoff",
    ctx.wrap(async ({ sessionId, messageId }) => {
      ctx.requireWritableSession(sessionId);
      const result = ctx.getRoom(sessionId).sendLimitHandoff(String(messageId || ""));
      if (result.ok === false) throw new Error(result.error);
      return {};
    })
  );

  ctx.ipcMain.handle(
    "chat:approval:respond",
    ctx.wrap(async ({ sessionId, approvalId, decision }) => {
      ctx.requireSession(sessionId);
      if (!ctx.getRoom(sessionId)?.resolveApproval(approvalId, decision)) {
        throw new Error("이미 처리되었거나 존재하지 않는 권한 요청입니다.");
      }
      return {};
    })
  );

  // 실행 중 질문(ask_user)에 대한 답 / 답하지 않기. 같은 실행으로 돌아가 작업이 이어진다.
  // 검증: 대화·질문·실행 id, 이미 처리됨, 없는 선택지, 글자 수 상한, 답 개수는 방과 중계소가 거절한다.
  ctx.ipcMain.handle(
    "chat:question:answer",
    ctx.wrap(async ({ sessionId, questionId, runId, answers }) => {
      ctx.requireSession(sessionId);
      const result = ctx.getRoom(sessionId).answerUserQuestion({ questionId, runId, answers });
      if (!result.ok) throw new Error(result.error);
      return {};
    })
  );

  ctx.ipcMain.handle(
    "chat:question:cancel",
    ctx.wrap(async ({ sessionId, questionId, runId }) => {
      ctx.requireSession(sessionId);
      const result = ctx.getRoom(sessionId).cancelUserQuestion({ questionId, runId });
      if (!result.ok) throw new Error(result.error);
      return {};
    })
  );
}

module.exports = { registerConversationChannels };
