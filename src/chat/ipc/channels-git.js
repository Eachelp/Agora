"use strict";

// 변경 파일 패널(6-2a) 채널: 이 방 프로젝트 작업 폴더의 git 변경 파일 목록과 파일 하나의 diff(읽기 전용).
// 선택 기능 스위치(options.gitPanelOn)가 꺼져 있으면 git 코드(workspace-git.js)를 불러오지 않고 거절한다.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

function registerGitChannels(ctx) {
  let reader = null;

  // 스위치는 부를 때마다 읽는다(설정 저장이 바로 반영된다). 켜진 뒤 처음 부를 때 git 코드를 불러온다.
  function prepare(sessionId) {
    if (ctx.options.gitPanelOn?.() !== true) throw new Error("변경 파일 패널이 꺼져 있습니다. 설정 > 일반 > 선택 기능에서 켤 수 있습니다.");
    ctx.requireSession(sessionId);
    reader ||= require("../workspace-git").createWorkspaceGit(ctx.options.gitExecFile);
    return ctx.canonicalWorkspaceForMeta(ctx.store.readMeta(sessionId));
  }

  ctx.ipcMain.handle(
    "chat:git:status",
    ctx.wrap(async ({ sessionId }) => {
      const workspace = prepare(sessionId);
      return workspace ? reader.status(workspace) : { kind: "no-workspace" };
    })
  );

  ctx.ipcMain.handle(
    "chat:git:diff",
    ctx.wrap(async ({ sessionId, path }) => {
      const workspace = prepare(sessionId);
      if (!workspace) throw new Error("이 프로젝트에는 작업 폴더가 없습니다.");
      return reader.diff(workspace, path);
    })
  );
}

module.exports = { registerGitChannels };
