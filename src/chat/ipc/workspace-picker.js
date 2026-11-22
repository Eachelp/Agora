"use strict";

// 작업 폴더 고르기 대화 상자. 프로젝트·대화 설정 채널과 설정 창(AnchorMind 폴더 고르기)이 쓴다.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const fs = require("node:fs");

function createWorkspacePicker(ctx) {
  async function chooseWorkspace(title, parent = ctx.chatWindow) {
    const result = await ctx.dialog.showOpenDialog(parent || undefined, {
      properties: ["openDirectory"],
      title,
    });
    if (result.canceled || !result.filePaths?.[0]) return null;
    try {
      const workspace = fs.realpathSync(result.filePaths[0]);
      if (!fs.statSync(workspace).isDirectory()) throw new Error("not a directory");
      return workspace;
    } catch {
      throw new Error("선택한 폴더를 확인할 수 없습니다.");
    }
  }

  return { chooseWorkspace };
}

module.exports = { createWorkspacePicker };
