"use strict";

// 방 고정·보관·순서 채널(4단계 H4). 방의 칸은 chat-room-layout.js의 규칙대로 저장소가 쓰고,
// 같은 목록인지(같은 프로젝트·같은 고정 여부·보관 아님)는 화면이 보낸 값을 믿지 않고 여기서 가른다.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const { orderRooms, reorderIds } = require("../chat-room-layout");

function registerLayoutChannels(ctx) {
  // 바뀐 목록을 화면에 밀고(chat:sessions-changed가 사이드바를 다시 그린다) 돌려준다.
  function changed() {
    const payload = ctx.sessionsPayload();
    ctx.broadcast("chat:sessions-changed", payload);
    return payload;
  }

  // 더 새로운 버전의 Agora가 만든 방은 저장소가 칸을 쓰지 않으므로, 성공한 척하지 말고 알린다.
  function requireLayoutWritable(sessionId) {
    ctx.requireWritableSession(sessionId);
    if (ctx.store.isSessionReadOnly(sessionId)) throw new Error("이 방은 더 새로운 버전의 Agora가 만든 것이라 읽기 전용입니다. 고정·보관·순서를 바꿀 수 없습니다.");
  }

  // 칸이 바뀌면 그 목록의 새 방처럼 맨 위에 서도록 손으로 놓은 순서를 함께 지운다. 이미 그 상태면 아무것도 쓰지 않는다.
  function setFlag(sessionId, key, value, alsoCleared = {}) {
    if (Boolean(ctx.store.readMeta(sessionId)[key]) !== value) ctx.store.setSessionLayout(sessionId, { [key]: value, ...alsoCleared, order: null });
  }

  ctx.ipcMain.handle(
    "chat:sessions:pin",
    ctx.wrap(async ({ sessionId, pinned }) => {
      requireLayoutWritable(sessionId);
      if (pinned === true && ctx.store.readMeta(sessionId).archived) throw new Error("보관한 방은 고정할 수 없습니다. 먼저 보관을 풀어 주세요.");
      setFlag(sessionId, "pinned", pinned === true);
      return changed();
    })
  );

  ctx.ipcMain.handle(
    "chat:sessions:archive",
    ctx.wrap(async ({ sessionId, archived }) => {
      requireLayoutWritable(sessionId);
      setFlag(sessionId, "archived", archived === true, { pinned: null });
      return changed();
    })
  );

  ctx.ipcMain.handle(
    "chat:sessions:reorder",
    ctx.wrap(async ({ sessionId, targetId, before }) => {
      requireLayoutWritable(sessionId);
      ctx.requireSession(targetId);
      const entries = ctx.store.listSessions();
      const source = entries.find((entry) => entry.id === sessionId);
      const projectId = ctx.projectIdForMeta(source);
      const list = orderRooms(entries.filter((entry) => !entry.archived && Boolean(entry.pinned) === Boolean(source.pinned) && ctx.projectIdForMeta(entry) === projectId));
      const next = reorderIds(list.map((entry) => entry.id), { id: sessionId, targetId, before });
      if (!next) throw new Error("같은 목록 안에서 순서를 바꿀 방을 골라 주세요.");
      // 목록 전체에 1부터 번호를 매긴다. 번호가 그대로인 방은 저장소가 쓰지 않는다.
      next.forEach((id, index) => ctx.store.setSessionLayout(id, { order: index + 1 }));
      return changed();
    })
  );
}

module.exports = { registerLayoutChannels };
