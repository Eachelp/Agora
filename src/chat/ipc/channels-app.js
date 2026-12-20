"use strict";

// 앱 전체 채널: 처음 상태, 화면 설정, CLI 다시 찾기, 외부 주소·답 속 링크와 실행 로그 폴더 열기, 창 단추.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const fs = require("node:fs");
const { createChatLinks } = require("../chat-links");

function registerAppChannels(ctx) {
  ctx.ipcMain.handle("chat:state", ctx.wrap(async (input) => ctx.fullState(input)));
  ctx.ipcMain.handle(
    "chat:appearance:get",
    ctx.wrap(async () => ({ appearance: typeof ctx.options.getAppearance === "function" ? ctx.options.getAppearance() : null }))
  );

  ctx.ipcMain.handle(
    "chat:providers:refresh",
    ctx.wrap(async () => {
      const records = await ctx.ensureCapabilityService().discover({ force: true });
      for (const sessionId of ctx.rooms.keys()) ctx.refreshRoomAgents(sessionId);
      return ctx.providersPayload(records);
    })
  );

  // Gemini 팝오버의 "API 모드" 토글. 저장 → 다시 탐지 → 방 참가자 갱신·화면 알림까지 끝낸 목록을 돌려준다.
  ctx.ipcMain.handle(
    "chat:gemini-api-mode:set",
    ctx.wrap(async ({ enabled }) => ctx.setApiMode(enabled === true))
  );

  ctx.ipcMain.handle(
    "chat:open-external",
    ctx.wrap(async ({ url }) => {
      // 정확히 같은 주소만 연다. CLI 정의의 설치 주소와, 지금 탐지된 레코드의 주소(API 참여자의 키 발급 주소 등).
      // defs에는 CLI 정의만 있어서 그것만 보면 진단의 [키 발급 안내]가 거절된다.
      const service = ctx.ensureCapabilityService();
      const records = await service.discover();
      const allowedUrls = new Set(
        [...service.defs, ...(records || [])].map((entry) => entry?.installUrl).filter(Boolean)
      );
      if (!allowedUrls.has(url)) throw new Error("허용되지 않은 외부 주소입니다.");
      await ctx.shell.openExternal(url);
      return {};
    })
  );

  // 답 속 링크 열기. 주소·경로가 무엇인지 판정은 chat-links.js(main)가 한다.
  const links = createChatLinks({ shell: ctx.shell });
  ctx.ipcMain.handle("chat:link:open-web", ctx.wrap(async ({ url }) => { await links.openWeb(url); return {}; }));
  ctx.ipcMain.handle("chat:link:open-file", ctx.wrap(async ({ href }) => { await links.openFile(href); return {}; }));

  // 실패한 실행의 원본 로그가 있는 폴더를 OS 파일 탐색기로 엽니다.
  // 화면에는 파일 이름만 보여 주고 경로는 내보내지 않으므로, 경로를 renderer로
  // 건네는 대신 여기서 직접 엽니다. 대상은 세션 저장소가 관리하는 로그 폴더
  // 하나뿐이라 임의 경로 열기가 되지 않습니다.
  ctx.ipcMain.handle(
    "chat:run-log:open-folder",
    ctx.wrap(async ({ sessionId }) => {
      const store = ctx.ensureStore();
      if (!store) throw new Error(ctx.storeError || "저장소를 사용할 수 없습니다.");
      const id = String(sessionId || "");
      if (!store.getSession(id)) throw new Error("세션을 찾을 수 없습니다.");
      const dir = store.runLogsDir(id);
      if (!fs.existsSync(dir)) throw new Error("이 대화에는 아직 보관된 실행 로그가 없습니다.");
      const error = await ctx.shell.openPath(dir);
      if (error) throw new Error(error);
      return {};
    })
  );

  ctx.ipcMain.on("chat:minimize", () => {
    if (ctx.chatWindow && !ctx.chatWindow.isDestroyed()) ctx.chatWindow.minimize();
  });
  ctx.ipcMain.on("chat:maximize", () => {
    if (ctx.chatWindow && !ctx.chatWindow.isDestroyed()) {
      if (ctx.chatWindow.isMaximized()) ctx.chatWindow.unmaximize();
      else ctx.chatWindow.maximize();
    }
  });
  ctx.ipcMain.on("chat:close", () => {
    if (ctx.chatWindow && !ctx.chatWindow.isDestroyed()) ctx.chatWindow.close();
  });
}

module.exports = { registerAppChannels };
