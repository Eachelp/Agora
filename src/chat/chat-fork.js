"use strict";

// 스레드 분기(4단계 H5): 방의 한 메시지까지를 복사한 새 방을 만든다.
// 가져오는 것은 메시지 기록·첨부 파일과 방 설정(프로젝트·작업 폴더·권한·참가자 설정·"AI끼리 계속 부르기")뿐이다.
// 지휘(orchestrator), 토론 기록 대기, 주의 표시, 실행 로그, 질문 기록은 가져오지 않는다: 새 방은 조용한 방으로 시작한다.

const fs = require("node:fs");
const path = require("node:path");
const { previewFrom } = require("./chat-store");

const TITLE_SUFFIX = " (분기)";
const TITLE_MAX = 80; // chat-store의 방 제목 상한과 같다(넘으면 (분기)가 잘린다).

// 메시지 id를 모두 새로 만든다. 기억 기록 키(agora-r-<messageId>)가 원본 방의 키와 겹치지 않게 하기 위해서다.
// 메시지끼리 가리키는 id(토론 구간·쉬운 설명 원문·연쇄의 뿌리)는 새 id로 고쳐, 새 방에서도 같은 구간을 가리키게 한다.
function renumber(events, roomId) {
  const ids = new Map(events.map((event, index) => [event.message.id, `${roomId}-m${index}`]));
  const mapId = (id) => ids.get(id) ?? null;
  const finished = new Set(events.map((event) => event.message.discussionMeta?.discussionId).filter(Boolean));
  return events.map((event) => {
    const { discussionStart, discussionMeta, simplifyMeta, turnRootId, limitHandoff, ...rest } = event.message;
    const message = { ...rest, id: ids.get(event.message.id) };
    // 결론이 잘려 나간 토론의 시작 표시는 가져오지 않는다. closeDanglingDiscussions는 앱을 켤 때 실행 중이던 방(status running)에서
    // 결론 없는 시작 표시를 모두 "토론이 끊겼습니다"로 닫는데, 새 방은 idle로 시작하니 복사만으로는 닫히지 않는다. 다만 새 방에서 토론을 돌리다
    // 앱이 꺼지면 이 복사된 표시까지 끊긴 토론으로 함께 닫혀, 새 방에는 없던 토론이 끊겼다는 글이 붙는다.
    if (discussionStart && finished.has(discussionStart.discussionId)) {
      message.discussionStart = { ...discussionStart, startMessageId: mapId(discussionStart.startMessageId) };
    }
    if (discussionMeta) {
      message.discussionMeta = { ...discussionMeta, startMessageId: mapId(discussionMeta.startMessageId), endMessageId: mapId(discussionMeta.endMessageId) };
    }
    if (simplifyMeta) message.simplifyMeta = { ...simplifyMeta, messageId: mapId(simplifyMeta.messageId) };
    if (turnRootId) message.turnRootId = mapId(turnRootId);
    // 한도 넘기기 제안은 원 요청을 찾아야 보낼 수 있다. 요청이 새 방에 없으면 칸을 빼서 눌러도 오류만 뜨는 단추가 그려지지 않게 한다.
    const requestId = limitHandoff && mapId(limitHandoff.requestId);
    if (requestId) message.limitHandoff = { ...limitHandoff, requestId };
    return { ...event, message };
  });
}

function copyAttachments(store, fromId, toId, events) {
  const from = store.attachmentsDir(fromId);
  const to = store.attachmentsDir(toId);
  for (const event of events) {
    for (const { fileName } of event.message.attachments || []) {
      // 대화 기록이 가리키는 이름이라도 폴더 밖으로 나가는 것은 복사하지 않는다.
      if (typeof fileName !== "string" || fileName !== path.basename(fileName) || fileName === "." || fileName === "..") continue;
      if (fs.existsSync(path.join(from, fileName))) fs.copyFileSync(path.join(from, fileName), path.join(to, fileName));
    }
  }
}

// 새 방의 메타를 돌려준다. 원본 방은 건드리지 않는다.
function forkSession(store, sourceId, messageId) {
  const source = store.readMeta(sourceId);
  if (!source) throw new Error("분기할 방을 찾을 수 없습니다.");
  if (store.isSessionReadOnly(sourceId)) throw new Error("읽기 전용 방은 분기할 수 없습니다.");
  const messages = store.readTranscript(sourceId).filter((event) => event?.kind === "message" && event.message);
  const cut = messages.findIndex((event) => event.message.id === messageId);
  if (cut < 0) throw new Error("분기할 메시지를 찾을 수 없습니다.");

  const base = String(source.title || "").slice(0, TITLE_MAX - TITLE_SUFFIX.length).trimEnd();
  const meta = store.createSession({
    title: `${base}${TITLE_SUFFIX}`,
    projectId: source.projectId,
    workspace: source.workspace,
    permissionMode: source.permissionMode,
    agents: source.agents,
  });
  try {
    const copied = renumber(messages.slice(0, cut + 1), meta.id);
    fs.writeFileSync(store.transcriptPath(meta.id), copied.map((event) => JSON.stringify(event)).join("\n") + "\n", "utf8");
    copyAttachments(store, sourceId, meta.id, copied);
    // appendEvent와 같은 기준: 오류 아닌 사용자·AI 메시지 가운데 마지막 것의 글이 목록의 미리보기다.
    const last = copied.map((event) => event.message).filter((message) => message.authorType !== "system" && !message.error).at(-1);
    return store.updateMeta(meta.id, { preview: previewFrom(last?.text), ...(source.keepCalling ? { keepCalling: true } : {}) });
  } catch (error) {
    // 절반만 만들어진 방이 목록에 남지 않게 한다(휴지통에서 되살릴 수 있다).
    store.deleteSession(meta.id);
    throw error;
  }
}

module.exports = { forkSession };
