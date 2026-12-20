"use strict";

// 지난 대화 검색과 방 내보내기 채널. 찾는 일은 chat-search.js(워커 스레드)가 한다.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const fs = require("node:fs/promises");
const path = require("node:path");
const { searchRooms } = require("../chat-search");
const { formatRoomMarkdown, exportFileName } = require("../chat-export");

function registerSearchChannels(ctx) {
  ctx.ipcMain.handle(
    "chat:sessions:search",
    ctx.wrap(async ({ query }) => {
      const store = ctx.ensureStore();
      if (!store) return { results: [] };
      // listSessions는 최근 갱신 순이다. 워커에는 파일 경로만 넘겨 저장소 객체를 옮기지 않는다.
      const rooms = store.listSessions().map((entry) => ({
        id: entry.id,
        title: entry.title,
        updatedAt: entry.updatedAt,
        file: store.transcriptPath(entry.id),
      }));
      return { results: await searchRooms(typeof query === "string" ? query : "", rooms) };
    })
  );

  // 지금 방을 저장 창으로 고른 곳에 .md로 쓴다. 저장 창을 취소하면 saved가 거짓이다.
  ctx.ipcMain.handle(
    "chat:sessions:export",
    ctx.wrap(async ({ sessionId }) => {
      ctx.requireSession(sessionId);
      const meta = ctx.store.readMeta(sessionId);
      const room = ctx.getRoom(sessionId);
      const now = Date.now();
      const picked = await ctx.dialog.showSaveDialog(ctx.chatWindow || undefined, {
        title: "대화를 Markdown으로 저장",
        defaultPath: exportFileName(meta.title, now),
        filters: [{ name: "Markdown", extensions: ["md"] }],
      });
      if (picked.canceled || !picked.filePath) return { saved: false };
      const markdown = formatRoomMarkdown({
        title: meta.title,
        projectName: ctx.projectForSession(meta)?.name || "",
        agents: room.publicAgents(),
        messages: room.messages,
        exportedAt: now,
      });
      try {
        await fs.writeFile(picked.filePath, markdown, "utf8");
      } catch (error) {
        throw new Error(`저장하지 못했습니다: ${error.message}`);
      }
      return { saved: true, name: path.basename(picked.filePath) };
    })
  );
}

module.exports = { registerSearchChannels };
