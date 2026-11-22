"use strict";

// 첨부 채널: 파일 고르기와 끌어 놓기, 붙여 넣은 그림, 보류 첨부 빼기, 미리보기.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const fs = require("node:fs");
const path = require("node:path");
const { readImagePreview } = require("../chat-attachments");
const { publicAttachment } = require("./attachments");

function registerAttachmentChannels(ctx) {
  ctx.ipcMain.handle(
    "chat:attachments:add",
    ctx.wrap(async ({ sessionId }) => {
      ctx.requireWritableSession(sessionId);
      const result = await ctx.dialog.showOpenDialog(ctx.chatWindow || undefined, {
        properties: ["openFile", "multiSelections"],
        title: "첨부할 파일 선택",
      });
      if (result.canceled) return { attachments: [], errors: [] };
      return ctx.importPaths(sessionId, result.filePaths || []);
    })
  );

  ctx.ipcMain.handle(
    "chat:attachments:add-dropped",
    ctx.wrap(async ({ sessionId, paths }) => {
      ctx.requireWritableSession(sessionId);
      // 10개 제한은 importPaths 한 곳에서 걸러 '몇 개 제외' 안내가 드롭에서도 나온다.
      const cleanPaths = (Array.isArray(paths) ? paths : []).filter(
        (entry) => typeof entry === "string" && entry.trim()
      );
      return ctx.importPaths(sessionId, cleanPaths);
    })
  );

  // 입력창에 붙여 넣은 그림(캡처처럼 파일 경로가 없는 그림). 탐색기에서 복사한 파일은 경로가 있어 add-dropped로 온다.
  ctx.ipcMain.handle(
    "chat:attachments:add-pasted",
    ctx.wrap(async ({ sessionId, images }) => {
      ctx.requireWritableSession(sessionId);
      return ctx.importPastedImages(sessionId, Array.isArray(images) ? images : []);
    })
  );

  ctx.ipcMain.handle(
    "chat:attachments:remove",
    ctx.wrap(async ({ sessionId, attachmentId }) => {
      ctx.requireSession(sessionId);
      const pending = ctx.pendingFor(sessionId);
      const record = pending.get(String(attachmentId || ""));
      pending.delete(String(attachmentId || ""));
      // 미전송 첨부만 취소한 경우에만 복사본을 함께 삭제해 디스크 낭비를 막습니다.
      // 전송이 완료돼 대화에 저장된 첨부(같은 내용을 다시 붙인 경우 포함)는 여기서 지우지 않습니다.
      if (record?.fileName && !ctx.isAttachmentCopyInUse(sessionId, record.fileName)) {
        try {
          const filePath = path.join(ctx.store.attachmentsDir(sessionId), record.fileName);
          if (path.dirname(filePath) === path.normalize(ctx.store.attachmentsDir(sessionId))) {
            fs.unlinkSync(filePath);
          }
        } catch {
          // 파일이 이미 없거나 삭제할 수 없어도 첨부 목록에서는 제거합니다.
        }
      }
      return { pendingAttachments: [...pending.values()].map(publicAttachment) };
    })
  );

  ctx.ipcMain.handle(
    "chat:attachments:preview",
    ctx.wrap(async ({ sessionId, attachmentId }) => {
      ctx.requireSession(sessionId);
      const record = ctx.findAttachmentRecord(sessionId, String(attachmentId || ""));
      if (!record || !record.fileName) throw new Error("첨부를 찾을 수 없습니다.");
      const preview = readImagePreview({
        attachmentsDir: ctx.store.attachmentsDir(sessionId),
        fileName: record.fileName,
      });
      if (!preview.ok) throw new Error(preview.error);
      return { dataUrl: preview.dataUrl };
    })
  );
}

module.exports = { registerAttachmentChannels };
