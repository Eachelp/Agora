"use strict";

// 기억 동기화 폴더(6-4a, 선택 기능)의 시점과 채널: 켤 때, 앱을 켤 때(읽고 쓰기), 기억이 바뀐 30초 뒤(쓰기만), 기억 탭의 [지금 동기화](읽고 쓰기).
// 주기 타이머와 파일 감시는 없다. 합치기 코어(agora/memory/sync.js)는 켜져 있을 때 처음 동기화하는 순간에만 불러온다. 원격 git(sync-git.js)도 그 설정이
// 켜져 있을 때만 불러온다.
// 실패는 상태 줄 한 줄로만 알리고 기억과 대화를 막지 않는다.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. 팩토리는 만들어지는 동안 ctx를 읽지 않는다.

const { UNCATEGORIZED_PROJECT_ID } = require("../../agora/project-store");

const WRITE_DELAY_MS = 30000;
const OFF = "기억 동기화가 꺼져 있습니다. 설정의 선택 기능에서 켜 주세요.";
const REASONS = {
  ENOENT: "동기화 폴더를 찾을 수 없습니다.",
  EACCES: "동기화 폴더에 접근할 권한이 없습니다.",
  EPERM: "동기화 폴더에 접근할 권한이 없습니다.",
};

function createMemorySync(ctx) {
  let status = "";
  let timer = null;
  let chain = Promise.resolve();
  let lastKey;
  const config = () => ctx.options.memorySyncConfig?.() ?? null;

  // 동기화는 앱에 하나씩 차례로 돈다(겹치면 줄을 선다). 켜져 있지 않으면 null, 아니면 상태 줄을 돌려주고 던지지 않는다.
  async function sync(mode) {
    try {
      const on = config();
      if (!on || ctx.shuttingDown) return null;
      const store = ctx.ensureBuiltinMemory();
      if (!store) throw new Error("기억 저장소를 열 수 없습니다.");
      // 기억 탭처럼, 더 새로운 앱이 만든 저장소와 프로젝트는 읽지도 쓰지도 않는다(백업도 만들지 않는다).
      if (ctx.store?.readOnly) throw new Error("이 저장소는 더 새로운 버전에서 만들어져 읽기 전용입니다.");
      const projects = ctx.ensureProjectStore()?.listProjects().filter((project) => project.id !== UNCATEGORIZED_PROJECT_ID && !project.readOnly) || [];
      const core = require("../../agora/memory/sync");
      // 원격 git(6-4b)은 그 설정이 켜져 있을 때만 불러온다.
      const git = on.git ? require("../../agora/memory/sync-git").createSyncGit() : undefined;
      status = core.describeSync(await core.syncMemory({ store, projects, folder: on.folder, device: on.device, mode, git }), mode, Date.now());
    } catch (error) {
      status = `동기화하지 못했습니다: ${REASONS[error.code] || error.message}`;
    }
    return status;
  }

  function enqueue(mode) {
    chain = chain.then(() => sync(mode));
    return chain;
  }

  return {
    runMemorySync: () => enqueue("all"),
    // null이면 꺼져 있다. 기억 탭이 [지금 동기화] 줄을 만들지와 상태 줄로 쓴다.
    memorySyncStatus: () => (config() ? { status } : null),
    // 기억을 쓸 때마다 불린다(저장소의 onChange). 처음 바뀐 때부터 30초 동안의 변경을 모아 한 번 쓴다.
    touchMemorySync() {
      if (timer || !config()) return;
      timer = setTimeout(() => {
        timer = null;
        enqueue("write");
      }, WRITE_DELAY_MS);
      timer.unref();
    },
    // 설정을 저장한 뒤와 앱을 켤 때 부른다. 켜졌거나 폴더가 바뀐 때만 한 번 읽고 쓴다.
    memorySyncChanged() {
      const on = config();
      const key = JSON.stringify(on);
      if (key === lastKey) return;
      lastKey = key;
      if (on) enqueue("all");
    },
    stopMemorySync() {
      clearTimeout(timer);
      timer = null;
    },
  };
}

function registerMemorySyncChannels(ctx) {
  ctx.ipcMain.handle(
    "chat:memories:sync",
    ctx.wrap(async () => {
      const status = await ctx.runMemorySync();
      if (status === null) throw new Error(OFF);
      return { status };
    })
  );
  // 앱을 켤 때: 부팅이 끝난 뒤 한 번 읽고 쓴다(꺼져 있으면 아무것도 예약하지 않는다).
  if (ctx.options.memorySyncConfig?.()) setImmediate(ctx.memorySyncChanged);
}

module.exports = { createMemorySync, registerMemorySyncChannels };
