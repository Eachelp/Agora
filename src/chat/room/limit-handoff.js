"use strict";

// 4단계 H6 한도 넘기기 제안. 사용자가 이름으로 부른 참가자가 사용 한도에 걸리면 방이 "@△△에게 넘길까요?"를 한 줄로 묻는다.
// 자동으로 다른 참가자를 부르지 않는다. 사용자가 단추를 누르면 같은 요청을 사용자가 직접 보낸 것과 같은 길(sendUserMessage)로 보낸다.
// ChatRoom(chat-room.js)에 attachMethods로 붙는다. 제안은 시스템 메시지의 limitHandoff 칸({ fromAgentId, toAgentId, requestId })이고,
// 화면은 그 칸이 있는 메시지에 단추를 단다(renderer/chat/limit-handoff.js).

const { GROUP_ALIASES } = require("../chat-agents");
const { parseMentions, retargetMention } = require("../chat-mention");

// 한도에 걸린 참가자를 이만큼은 다시 권하지 않는다. 한도 풀리는 때를 CLI 문구에서 읽지 않으므로(없는 문구도 많다) 대략의 값이다:
// 너무 짧으면 서로를 권하다 한도에 연달아 걸리고, 너무 길면 풀린 참가자를 권하지 못할 뿐이라 한 시간으로 둔다.
const LIMIT_MEMORY_MS = 60 * 60 * 1000;

class LimitHandoffMethods {
  // 한도로 끝난 차례의 실패 말풍선을 남긴 직후에 부른다. 어느 차례든 한도에 걸렸다는 사실은 기억하고, 제안은 좁은 경우에만 한다:
  // 자유 대화에서 사용자가 이름 하나로 직접 부른 차례(연쇄 호출·지휘·토론·결론 종합이 아니다). 그래야 "같은 요청"이 분명하다.
  proposeLimitHandoff(agent, context) {
    this.limitedAt.set(agent.id, Date.now());
    if (!this.isFreeChatContext(context) || context.mentionDepth || context.orchestration || context.orchestrationStart) return;
    const request = this.messages.find((message) => message.id === context.turnRootId && message.authorType === "user");
    if (!request) return;
    // 멘션이 없거나 여럿이면 다른 참가자도 이미 받은 요청이라 넘길 곳이 없다.
    const called = parseMentions(request.text, this.agents, GROUP_ALIASES);
    if (called.length !== 1 || called[0] !== agent.id) return;
    const now = Date.now();
    // 지휘 AI가 켜진 방에서는 지휘 AI가 첫 후보일 수 있다. 누르면 사용자가 @지휘AI를 직접 쓴 것과 같아 지휘가 시작된다.
    const target = this.agents.find((candidate) => candidate.id !== agent.id
      && candidate.available && candidate.enabled !== false
      && now - (this.limitedAt.get(candidate.id) ?? -Infinity) > LIMIT_MEMORY_MS);
    if (!target) return;
    // 이름은 채팅 머리의 참가자 칩(renderer/chat/agents.js)과 같은 @id다. 별칭 첫 번째를 쓰면 Codex가 @gpt로 나온다.
    this.appendMessage({
      authorType: "system",
      author: "system",
      text: `${agent.name}가 한도에 걸렸습니다. @${target.id}에게 넘길까요?`,
      limitHandoff: { fromAgentId: agent.id, toAgentId: target.id, requestId: request.id },
    });
  }

  // 제안의 단추. 화면이 보낸 것은 제안 메시지 id뿐이고, 원 요청·대상은 여기서 방의 기록으로 다시 찾는다.
  sendLimitHandoff(noticeId) {
    const notice = this.messages.find((message) => message.id === noticeId && message.limitHandoff);
    const request = notice && this.messages.find((message) => message.id === notice.limitHandoff.requestId && message.authorType === "user");
    if (!request) return { ok: false, error: "넘길 요청을 찾을 수 없습니다." };
    const { fromAgentId, toAgentId } = notice.limitHandoff;
    const text = retargetMention(request.text, this.agents, fromAgentId, toAgentId);
    // 보냈는지는 제안 뒤의 기록으로 안다. 메모리에만 적어 두면 앱을 다시 켜거나 방을 옮겼다 돌아왔을 때 같은 요청이 한 번 더 간다.
    if (this.messages.slice(this.messages.indexOf(notice) + 1).some((message) => message.authorType === "user" && message.text === text)) {
      return { ok: false, error: "이미 넘긴 요청입니다." };
    }
    const target = this.findAgent(toAgentId);
    if (!target || !target.available || target.enabled === false) {
      return { ok: false, error: "넘길 참가자를 사용할 수 없습니다." };
    }
    this.sendUserMessage({
      text,
      attachments: request.attachments || [],
      skills: request.skills || [],
    });
    return { ok: true };
  }
}

module.exports = { LimitHandoffMethods };
