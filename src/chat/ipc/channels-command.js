"use strict";

// 명령 실행기(6-3a, 선택 기능)의 채널: 사용자가 패널의 입력 칸에서 [실행]한 명령 한 줄을 이 방 프로젝트의 작업 폴더에서 실행하고, 중지한다.
// 여기에는 채널 등록과 중지 손잡이만 있고, 실행기(command-runner.js)는 켜져 있을 때 처음 실행하는 순간에만 불러온다.
// 명령을 받는 길은 chat:command:run 하나이고 부르는 곳은 패널의 입력 칸뿐이다. 에이전트 답이나 메시지에서 명령을 실행하는 길은 없다.
// 명령과 출력은 화면에 보내기만 한다. 대화 기록·기억·로그에는 남기지 않는다(그래서 console도 쓰지 않는다).
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다.

const UPDATE_CHANNEL = "chat:command:update";
// 출력이 쏟아져도 화면에는 이 간격으로만 보낸다(끝났을 때는 바로 보낸다). 한 번에 최대 1MB 전체를 보내고 화면이 다시 그리므로, 로그로 읽기에 충분한 선에서 드물게 한다.
const UPDATE_MS = 250;

// 마지막으로 시작한 명령(앱에 하나). 중지 단추, 방을 옮길 때, 설정을 끌 때, 창을 닫을 때, 앱 종료(chat-ipc.js)가 끊는다.
// 모듈 변수로 두어, 꺼져 있어 실행기를 불러온 적이 없으면 끌 것도 없다.
let current = null;

function stopCommand() {
  current?.stop();
}

function registerCommandChannels(ctx) {
  let timer = null;
  const send = () => {
    clearTimeout(timer);
    timer = null;
    ctx.broadcast(UPDATE_CHANNEL, current.snapshot());
  };
  const onUpdate = (final) => {
    if (final) return send();
    timer ||= setTimeout(send, UPDATE_MS);
    timer.unref();
  };

  ctx.ipcMain.handle(
    "chat:command:run",
    ctx.wrap(async ({ sessionId, command }) => {
      if (ctx.options.commandRunnerOn?.() !== true) throw new Error("명령 실행기가 꺼져 있습니다. 설정 > 일반 > 선택 기능에서 켤 수 있습니다.");
      ctx.requireSession(sessionId);
      if (typeof command !== "string" || !command.trim()) throw new Error("실행할 명령을 입력하세요.");
      if (current?.snapshot().running) throw new Error("이미 실행 중인 명령이 있습니다. [중지]한 뒤 실행하세요.");
      const cwd = ctx.canonicalWorkspaceForMeta(ctx.store.readMeta(sessionId));
      if (!cwd) throw new Error("이 프로젝트에는 작업 폴더가 없어 명령을 실행하지 않습니다. 프로젝트 설정에서 폴더를 고르세요.");
      current = require("../command-runner").startCommand({ sessionId, cwd, command, onUpdate, spawn: ctx.options.commandSpawn });
      send();
    })
  );

  // 중지는 스위치를 보지 않는다: 도는 중에 기능을 꺼도 끝낼 수 있어야 한다.
  ctx.ipcMain.handle("chat:command:stop", ctx.wrap(async () => stopCommand()));
}

module.exports = { registerCommandChannels, stopCommand };
