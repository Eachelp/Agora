"use strict";

// 작업 기록 채널: 프로젝트 기억(Memory Bank)과 규칙, 결정, 작업 카드, 내장 기억 탭(chat:memories:*).
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const fs = require("node:fs");
const path = require("node:path");
const { ROLE_DEFS } = require("../../agora/workflow-store");
const { TYPE_WEIGHT, isDormant } = require("../../agora/memory/weight");
const { textKey } = require("../../agora/memory/store");
const { registerConsolidateChannels } = require("./channels-consolidate");

const MAX_TASK_FILE_BYTES = 256 * 1024;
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

// 파일 기반 작업 카드(contentSource "file")의 본문을 읽기 전용으로 읽는다.
// 허용: <워크스페이스>/.project-memory/tasks/<이름>.md 일반 파일, 256KB 이하,
// realpath가 그 폴더 안에 있을 것(심볼릭 링크로 밖을 가리키면 거절).
function readTaskFileText(workspace, taskPath) {
  const fail = (message) => { throw new Error(message); };
  if (!workspace) fail("프로젝트 폴더가 연결되어 있지 않습니다.");
  const match = /^(?:\.\/)?\.project-memory\/tasks\/([A-Za-z0-9._-]+\.md)$/.exec(
    String(taskPath || "").replace(/\\/g, "/")
  );
  if (!match) fail("올바르지 않은 TASK 파일 경로입니다.");
  const same = (a, b) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
  let real;
  try {
    const expectedDir = path.join(fs.realpathSync(workspace), ".project-memory", "tasks");
    const dir = fs.realpathSync(expectedDir);
    if (!same(dir, expectedDir)) fail("프로젝트 폴더 밖을 가리키는 TASK 폴더는 열 수 없습니다.");
    real = fs.realpathSync(path.join(dir, match[1]));
    if (!same(path.dirname(real), dir)) fail("TASK 폴더 밖을 가리키는 파일은 열 수 없습니다.");
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") fail("TASK 파일을 찾을 수 없습니다.");
    throw error;
  }
  const stat = fs.statSync(real);
  if (!stat.isFile()) fail("TASK 파일을 찾을 수 없습니다.");
  if (stat.size > MAX_TASK_FILE_BYTES) fail("TASK 파일이 너무 커서 열 수 없습니다.");
  return fs.readFileSync(real, "utf8");
}

function registerWorkflowChannels(ctx) {
  ctx.ipcMain.handle(
    "chat:memory:read",
    ctx.wrap(async ({ projectId }) => {
      const project = ctx.requireProject(projectId || ctx.getActiveProjectId(), { forRead: true });
      const memory = ctx.ensureMemoryStore();
      if (!memory) throw new Error(ctx.memoryStoreError || "Memory Bank를 사용할 수 없습니다.");
      return { projectId: project.id, content: memory.read(project.id) };
    })
  );

  ctx.ipcMain.handle(
    "chat:memory:append",
    ctx.wrap(async ({ projectId, content, title }) => {
      const project = ctx.requireProject(projectId || ctx.getActiveProjectId());
      const memory = ctx.ensureMemoryStore();
      if (!memory) throw new Error(ctx.memoryStoreError || "Memory Bank를 사용할 수 없습니다.");
      const entry = memory.append(project.id, { source: "human", title, content });
      if (!entry) throw new Error("추가할 기억을 입력해 주세요.");
      ctx.refreshMemoryForProject(project.id);
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      return { ...payload, memory: memory.read(project.id), entry };
    })
  );

  ctx.ipcMain.handle(
    "chat:memory:rules:read",
    ctx.wrap(async ({ projectId }) => {
      const project = ctx.requireProject(projectId || ctx.getActiveProjectId(), { forRead: true });
      const memory = ctx.ensureMemoryStore();
      if (!memory) throw new Error(ctx.memoryStoreError || "Memory Bank를 사용할 수 없습니다.");
      return { rules: memory.readRules(project.id), history: memory.readRulesHistory(project.id) };
    })
  );

  ctx.ipcMain.handle(
    "chat:memory:rules:save",
    ctx.wrap(async ({ projectId, content }) => {
      const project = ctx.requireProject(projectId || ctx.getActiveProjectId());
      const memory = ctx.ensureMemoryStore();
      if (!memory) throw new Error(ctx.memoryStoreError || "Memory Bank를 사용할 수 없습니다.");
      const result = memory.saveRules(project.id, content);
      if (result.changed) ctx.refreshMemoryForProject(project.id);
      return { rules: result.rules, history: memory.readRulesHistory(project.id), changed: result.changed };
    })
  );

  ctx.ipcMain.handle(
    "chat:decisions:create",
    ctx.wrap(async ({ projectId, title, content, chatId, messageIds }) => {
      const project = ctx.requireProject(projectId || ctx.getActiveProjectId());
      const sourceChatId = ctx.requireSessionForProject(chatId || ctx.getActiveSessionId(project.id), project.id);
      const decision = ctx.ensureWorkflowStore().createDecision({
        projectId: project.id,
        title,
        content,
        chatId: sourceChatId,
        messageIds,
      });
      // 사람이 만든 결정은 확정으로 저장된다. 같은 내용의 기록관 후보가 이미 있으면 그 후보가 돌아오므로 상태를 본다.
      if (decision.status === "confirmed") ctx.rememberDecision(project.id, decision);
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      ctx.broadcast("chat:workflow-changed", { projectId: project.id, workflow: ctx.workflowForProject(project.id) });
      ctx.refreshWorkflowForProject(project.id);
      return { ...payload, decision };
    })
  );

  ctx.ipcMain.handle(
    "chat:decisions:update",
    ctx.wrap(async ({ projectId, decisionId, patch }) => {
      const project = ctx.requireProject(projectId || ctx.getActiveProjectId());
      const workflow = ctx.ensureWorkflowStore();
      const current = workflow.getDecision(decisionId);
      if (!current || current.projectId !== project.id) throw new Error("결정을 찾을 수 없습니다.");
      const next = {};
      if (typeof patch?.title === "string") next.title = patch.title;
      if (typeof patch?.content === "string") next.content = patch.content;
      if (Array.isArray(patch?.messageIds)) next.messageIds = patch.messageIds;
      if (typeof patch?.chatId === "string" || patch?.chatId === null) {
        next.chatId = ctx.requireSessionForProject(patch.chatId, project.id);
      }
      const decision = workflow.updateDecision(decisionId, next);
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      ctx.broadcast("chat:workflow-changed", { projectId: project.id, workflow: ctx.workflowForProject(project.id) });
      ctx.refreshWorkflowForProject(project.id);
      return { ...payload, decision };
    })
  );

  ctx.ipcMain.handle(
    "chat:decisions:delete",
    ctx.wrap(async ({ projectId, decisionId }) => {
      const project = ctx.requireProject(projectId || ctx.getActiveProjectId());
      const workflow = ctx.ensureWorkflowStore();
      const current = workflow.getDecision(decisionId);
      if (!current || current.projectId !== project.id) throw new Error("결정을 찾을 수 없습니다.");
      // 파일이 없어졌거나 새 버전으로 바뀐 '숨겨진' 작업도 이 결정을 가리킬 수 있으므로 모두 확인합니다.
      const linkedMessage = "연결된 작업이 있어 결정을 삭제할 수 없습니다. 파일이 없어지거나 새 버전으로 바뀐 작업이 이 결정에 연결되어 있을 수 있습니다.";
      if (workflow.listTasks(project.id, { includeAll: true }).some((task) => task.decisionId === decisionId)) {
        throw new Error(linkedMessage);
      }
      if (!workflow.deleteDecision(decisionId)) throw new Error(linkedMessage);
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      ctx.broadcast("chat:workflow-changed", { projectId: project.id, workflow: ctx.workflowForProject(project.id) });
      ctx.refreshWorkflowForProject(project.id);
      return payload;
    })
  );

  ctx.ipcMain.handle(
    "chat:decisions:resolve",
    ctx.wrap(async ({ projectId, ids, action }) => {
      const project = ctx.requireProject(projectId || ctx.getActiveProjectId());
      const workflow = ctx.ensureWorkflowStore();
      if (action !== "approve" && action !== "reject" && action !== "restore") {
        throw new Error("올바르지 않은 승인 동작입니다.");
      }
      const list = Array.isArray(ids) ? ids : [ids];
      for (const id of list) {
        const current = workflow.getDecision(id);
        if (!current || current.projectId !== project.id) continue;
        if (action === "restore") {
          if (current.status === "rejected") workflow.updateDecision(id, { status: "proposed" });
        } else if (current.status === "proposed") {
          workflow.updateDecision(id, { status: action === "reject" ? "rejected" : "confirmed" });
          // 사람이 확정한 결정만 AnchorMind에 남긴다(거부한 후보는 남기지 않는다).
          if (action === "approve") ctx.rememberDecision(project.id, current);
        }
      }
      ctx.refreshMemoryForProject(project.id);
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      ctx.broadcast("chat:workflow-changed", { projectId: project.id, workflow: ctx.workflowForProject(project.id) });
      ctx.refreshWorkflowForProject(project.id);
      return payload;
    })
  );

  ctx.ipcMain.handle(
    "chat:tasks:create",
    ctx.wrap(async ({ projectId, title, description, status, role, agentId, decisionId, chatId }) => {
      const project = ctx.requireProject(projectId || ctx.getActiveProjectId());
      const workflow = ctx.ensureWorkflowStore();
      const sourceChatId = ctx.requireSessionForProject(chatId || ctx.getActiveSessionId(project.id), project.id);
      if (decisionId) {
        const decision = workflow.getDecision(decisionId);
        if (!decision || decision.projectId !== project.id) throw new Error("연결할 결정을 찾을 수 없습니다.");
      }
      const selectedRole = ROLE_DEFS.some((entry) => entry.id === role) ? role : "implementation";
      const task = workflow.createTask({
        projectId: project.id,
        title,
        description,
        status,
        role: selectedRole,
        agentId: agentId || null,
        decisionId,
        chatId: sourceChatId,
      });
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      ctx.broadcast("chat:workflow-changed", { projectId: project.id, workflow: ctx.workflowForProject(project.id) });
      ctx.refreshWorkflowForProject(project.id);
      return { ...payload, task };
    })
  );

  // 파일 기반 작업 카드의 본문 읽기(읽기 전용). 저장소가 읽기 전용이어도 열어 볼 수 있다.
  ctx.ipcMain.handle(
    "chat:tasks:read-file",
    ctx.wrap(async ({ projectId, taskPath }) => {
      const projects = ctx.ensureProjectStore();
      if (!projects) throw new Error(ctx.projectStoreError || "프로젝트 저장소를 사용할 수 없습니다.");
      const project = projects.getProject(projectId || ctx.getActiveProjectId());
      if (!project) throw new Error("프로젝트를 찾을 수 없습니다.");
      return { content: readTaskFileText(project.workspace, taskPath), taskPath: String(taskPath || "") };
    })
  );

  ctx.ipcMain.handle(
    "chat:tasks:update",
    ctx.wrap(async ({ projectId, taskId, patch }) => {
      const project = ctx.requireProject(projectId || ctx.getActiveProjectId());
      const workflow = ctx.ensureWorkflowStore();
      const current = workflow.getTask(taskId);
      if (!current || current.projectId !== project.id) throw new Error("작업을 찾을 수 없습니다.");
      if (patch?.decisionId) {
        const decision = workflow.getDecision(patch.decisionId);
        if (!decision || decision.projectId !== project.id) throw new Error("연결할 결정을 찾을 수 없습니다.");
      }
      const next = {};
      for (const field of ["title", "description", "status", "role", "agentId", "decisionId", "chatId"]) {
        if (Object.hasOwn(patch || {}, field)) next[field] = patch[field];
      }
      if (Object.hasOwn(next, "chatId")) next.chatId = ctx.requireSessionForProject(next.chatId, project.id);
      const task = workflow.updateTask(taskId, next);
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      ctx.broadcast("chat:workflow-changed", { projectId: project.id, workflow: ctx.workflowForProject(project.id) });
      ctx.refreshWorkflowForProject(project.id);
      return { ...payload, task };
    })
  );

  ctx.ipcMain.handle(
    "chat:tasks:delete",
    ctx.wrap(async ({ projectId, taskId }) => {
      const project = ctx.requireProject(projectId || ctx.getActiveProjectId());
      const workflow = ctx.ensureWorkflowStore();
      const current = workflow.getTask(taskId);
      if (!current || current.projectId !== project.id) throw new Error("작업을 찾을 수 없습니다.");
      workflow.deleteTask(taskId);
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      ctx.broadcast("chat:workflow-changed", { projectId: project.id, workflow: ctx.workflowForProject(project.id) });
      ctx.refreshWorkflowForProject(project.id);
      return payload;
    })
  );

  ctx.ipcMain.handle(
    "chat:tasks:resolve",
    ctx.wrap(async ({ projectId, ids, action }) => {
      const project = ctx.requireProject(projectId || ctx.getActiveProjectId());
      const workflow = ctx.ensureWorkflowStore();
      if (action !== "approve" && action !== "reject") throw new Error("올바르지 않은 승인 동작입니다.");
      const nextStatus = action === "reject" ? "rejected" : "todo";
      const list = Array.isArray(ids) ? ids : [ids];
      for (const id of list) {
        const current = workflow.getTask(id);
        if (current && current.projectId === project.id && current.status === "proposed") {
          workflow.updateTask(id, { status: nextStatus });
        }
      }
      const payload = ctx.sessionsPayload();
      ctx.broadcast("chat:sessions-changed", payload);
      ctx.broadcast("chat:workflow-changed", { projectId: project.id, workflow: ctx.workflowForProject(project.id) });
      ctx.refreshWorkflowForProject(project.id);
      return payload;
    })
  );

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

module.exports = { registerWorkflowChannels };
