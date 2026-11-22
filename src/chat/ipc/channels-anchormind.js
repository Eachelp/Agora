"use strict";

// AnchorMind 기억 애드온 채널: 상태, 남기기, 목록, 지우기, 고치기.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

function registerAnchorMindChannels(ctx) {
  // AnchorMind 기억 애드온. 기억을 쓰는 프로젝트에서만 받고, 값 검사와 꺼진 서버 켜기는 입구가 한다. 실패는 다시 보내지 않는다.
  ctx.ipcMain.handle(
    "chat:anchormind:status",
    ctx.wrap(async () => ({ status: ctx.anchorMind?.status() ?? { enabled: false, state: "off" } }))
  );

  ctx.ipcMain.handle(
    "chat:anchormind:remember",
    ctx.wrap(async ({ sessionId, messageId, type, content }) => {
      ctx.requireWritableSession(sessionId);
      const project = ctx.requireAnchorMindProject(ctx.store.readMeta(sessionId)?.projectId);
      const message = ctx.getRoom(sessionId).messages.find((entry) => entry.id === messageId);
      if (!message || message.authorType === "system" || message.error) throw new Error("기억할 메시지를 찾을 수 없습니다.");
      // 기록관 요약(episode)은 기록할 때만 만들어진다. 화면에서 온 요청으로는 만들 수 없다.
      if (type === "episode") throw new Error("기록관 요약은 직접 저장할 수 없습니다.");
      await ctx.anchorMind.remember(project.id, { type, content });
      return {};
    })
  );

  ctx.ipcMain.handle(
    "chat:anchormind:list",
    ctx.wrap(async ({ projectId }) => ({ items: await ctx.anchorMind.list(ctx.requireAnchorMindProject(projectId).id) }))
  );

  ctx.ipcMain.handle(
    "chat:anchormind:forget",
    ctx.wrap(async ({ projectId, id }) => {
      await ctx.anchorMind.forget(ctx.requireAnchorMindProject(projectId).id, id);
      return {};
    })
  );

  ctx.ipcMain.handle(
    "chat:anchormind:amend",
    ctx.wrap(async ({ projectId, id, type, content }) => {
      const project = ctx.requireAnchorMindProject(projectId);
      // 기록관 요약(episode)은 AnchorMind의 amend 유형에 없고, 서버는 기본 설정(warn)에서 그 유형 검사를 강제하지 않는다. 화면도 요약에는 고치기를 두지 않는다.
      if (type === "episode") throw new Error("기록관 요약은 직접 고칠 수 없습니다.");
      await ctx.anchorMind.amend(project.id, id, { type, content });
      return {};
    })
  );
}

module.exports = { registerAnchorMindChannels };
