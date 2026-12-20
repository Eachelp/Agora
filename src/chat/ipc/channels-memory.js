"use strict";

// 내장 기억 탭 채널(chat:memories:*, 설계 11.2): 목록·추가·고치기·지우기·완전히 지우기. AI 기억 정리(선택 기능)의 채널도 여기서 등록한다.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const { TYPE_WEIGHT, isDormant } = require("../../agora/memory/weight");
const { textKey } = require("../../agora/memory/store");
const { registerConsolidateChannels } = require("./channels-consolidate");

// 기억 탭 목록의 상한(설계 11.1). 더 보려면 검색으로 좁힌다.
const MEMORY_LIST_LIMIT = 300;
// 출처로 저장하는 대화·메시지 id의 길이 상한(workflow-store의 chatId와 같다).
const MEMORY_ID_LIMIT = 160;
// 사람이 고르는 기억 유형. 요약은 기록 담당만 남긴다.
const MEMORY_INPUT_TYPES = Object.keys(TYPE_WEIGHT).filter((type) => type !== "summary");
const MEMORY_REFUSED = {
  read_only: "이 기억은 더 새로운 버전이 만든 것이라 읽기 전용입니다.",
  empty: "기억 내용을 입력해 주세요.",
};

function registerMemoryChannels(ctx) {
  // 기억 탭 채널(설계 11.2). 렌더러가 보낸 범위·유형·글·id는 믿지 않고 먼저 거른다. store는 거절을 던지지 않고 돌려주므로 여기서 던진다.
  function memoryTarget({ projectId, scope }, write) {
    if (scope !== "project" && scope !== "user") throw new Error("올바르지 않은 기억 범위입니다.");
    const project = ctx.requireProject(projectId || ctx.getActiveProjectId(), { forRead: !write });
    const target = ctx.builtinScopeOf(project.id, scope);
    if (!target) throw new Error("이 범위의 기억을 쓸 수 없습니다. 분류되지 않음에는 내 기억만 있습니다.");
    if (write && target.store.isReadOnly(target.scope)) throw new Error(MEMORY_REFUSED.read_only);
    return { ...target, project };
  }
  const memoryChecked = (result) => {
    if (result.action === "refused") throw new Error(MEMORY_REFUSED[result.code] || "기억을 찾을 수 없습니다.");
    return result;
  };
  const memoryInput = (value, valid, message) => {
    if (!valid(value)) throw new Error(message);
    return value;
  };
  const isMemoryType = (type) => MEMORY_INPUT_TYPES.includes(type);

  // 읽기는 아무것도 쓰지 않는다(쓰임 기록도 없다). 그래서 내장을 쓰지 않는 프로젝트에서 열어도 memory/builtin에 파일이 생기지 않는다.
  ctx.ipcMain.handle(
    "chat:memories:list",
    ctx.wrap(async (input) => {
      const { store, scope, project } = memoryTarget(input, false);
      // 검색은 접은 글(store의 같은 글 판정과 같은 textKey)의 부분 문자열로 찾는다.
      const query = typeof input.query === "string" ? textKey(input.query) : "";
      const all = store.list(scope);
      const active = all.filter((record) => record.status === "active");
      const now = Date.now();
      const listed = active
        .filter((record) => !query || textKey(record.text).includes(query))
        .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt)
        .slice(0, MEMORY_LIST_LIMIT)
        .map((record) => {
          const use = store.usage(scope, record.id);
          return {
            ...record,
            dormant: isDormant(record, use, now),
            uses: use.count,
            history: store.history(scope, record.id).slice(1).map(({ text, trust, createdAt }) => ({ text, trust, createdAt })),
          };
        });
      // 작업 증거(6-2b): 관련 파일이 그 뒤 바뀐 프로젝트 기억에 표시를 단다(선택 기능이 꺼져 있으면 모두 빈 집합).
      const changed = input.scope === "project" ? await ctx.workChangedIds(project.workspace, listed) : new Set();
      const records = listed.map((record) => (changed.has(record.id) ? { ...record, workChanged: true } : record));
      return {
        mode: ctx.memoryModeOf(project.id),
        readOnly: Boolean(ctx.store?.readOnly || project.readOnly || store.isReadOnly(scope)),
        // AI 기억 정리(선택 기능)가 켜져 있으면 기억 탭이 [지금 정리]를 만든다. 꺼져 있으면 그 화면 코드도 싣지 않는다.
        consolidate: Boolean(ctx.options.memoryConsolidateConfig?.()),
        // 기억 동기화(선택 기능)가 켜져 있으면 { status }(마지막 동기화 결과 한 줄), 꺼져 있으면 null이다. 기억 탭이 [지금 동기화] 줄을 만들지 정한다.
        sync: ctx.memorySyncStatus(),
        records,
        deletedCount: all.filter((record) => record.status === "deleted").length,
        pinnedCount: active.filter((record) => record.pinned).length,
      };
    })
  );

  ctx.ipcMain.handle(
    "chat:memories:add",
    ctx.wrap(async (input) => {
      const { store, scope } = memoryTarget(input, true);
      const type = memoryInput(input.type, isMemoryType, "올바르지 않은 기억 유형입니다.");
      const text = memoryInput(input.text, (value) => typeof value === "string", MEMORY_REFUSED.empty);
      const idOrNull = (value) => (typeof value === "string" ? value.slice(0, MEMORY_ID_LIMIT) : null);
      // 손으로 넣는 개인 선호는 고정으로 들어간다(6.4): 질문과 낱말이 겹치지 않아도 늘 실려야 하기 때문이다.
      return memoryChecked(store.add(scope, {
        type, text, trust: "user", pinned: scope === "user" && type === "preference",
        source: { sessionId: idOrNull(input.sessionId), messageId: idOrNull(input.messageId), author: "user" },
      }));
    })
  );

  ctx.ipcMain.handle(
    "chat:memories:update",
    ctx.wrap(async (input) => {
      const { store, scope } = memoryTarget(input, true);
      const id = memoryInput(input.id, (value) => typeof value === "string", "기억을 찾을 수 없습니다.");
      const { type, text, pinned } = input;
      memoryInput(type, (value) => value === undefined || isMemoryType(value), "올바르지 않은 기억 유형입니다.");
      memoryInput(text, (value) => value === undefined || typeof value === "string", MEMORY_REFUSED.empty);
      memoryInput(pinned, (value) => value === undefined || typeof value === "boolean", "올바르지 않은 고정 값입니다.");
      if (type === undefined && text === undefined && pinned === undefined) throw new Error("바꿀 내용이 없습니다.");
      if (type !== undefined && store.get(scope, id)?.type === "summary") throw new Error("요약의 유형은 바꿀 수 없습니다.");
      // 글이나 유형을 고치면 새 id의 대체 레코드가 되므로, 고정은 그 새 레코드에 건다.
      const replaced = type === undefined && text === undefined ? null
        : memoryChecked(store.replace(scope, id, { type, text, trust: "user", source: { author: "user" } }));
      const target = replaced ? replaced.record.id : id;
      if (pinned !== undefined && !store.setPinned(scope, target, pinned)) throw new Error("기억을 찾을 수 없습니다.");
      return { record: store.get(scope, target) };
    })
  );

  ctx.ipcMain.handle(
    "chat:memories:delete",
    ctx.wrap(async (input) => {
      const { store, scope } = memoryTarget(input, true);
      if (typeof input.id !== "string" || !store.markDeleted(scope, input.id)) throw new Error("기억을 찾을 수 없습니다.");
      return {};
    })
  );

  ctx.ipcMain.handle(
    "chat:memories:purge",
    ctx.wrap(async (input) => {
      const { store, scope } = memoryTarget(input, true);
      return { purged: store.purge(scope) };
    })
  );

  registerConsolidateChannels(ctx, memoryTarget);
}

module.exports = { registerMemoryChannels };
