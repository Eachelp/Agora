"use strict";

// Memory Bank 들여오기(설계 10절, 2-E). import.js는 임시 폴더의 실제 store로, 배선(builtinScopeOf의 한 번 들여오기)은
// 실제 프로젝트 저장소·Memory Bank와 진짜 createProjectMemory(방은 가짜 ctx)로 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createMemoryStore } = require("../src/agora/memory/store");
const { importMemoryBank } = require("../src/agora/memory/import");
const { isDormant } = require("../src/agora/memory/weight");
const { MemoryStore } = require("../src/agora/memory-store");
const { ProjectStore } = require("../src/agora/project-store");
const { createProjectMemory } = require("../src/chat/ipc/project-memory");

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 19);
const SCOPE = "project-p1";
const FILE = { projectId: "p1", file: "p1.md" };
const HEAD = "<!-- Agora Memory Bank v1 -->\n# 프로젝트 Memory Bank\n\n";

const tmp = (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-bank-import-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
};
const anchor = (id, human, iso = "2026-03-01T00:00:00.000Z") => `<!-- agora-memory-entry: ${id} | ${human ? "사람이 추가 | 검증됨" : "기록관 초안 | 검토 필요"} | ${iso} -->`;
const entry = (title, id, human, body, iso) => `## ${title}\n${anchor(id, human, iso)}\n\n${body}\n\n`;
const texts = (store) => store.list(SCOPE).map((record) => record.text);
const openStore = (dir) => createMemoryStore({ dir, now: () => NOW });

test("닻마다 들여오고 기본 제목은 뺀다", (t) => {
  const store = openStore(tmp(t));
  const markdown = HEAD + entry("사용자 결정", "e1", true, "토론 제어 태그는 유지한다.")
    + entry("사람이 추가한 기록", "e2", true, "배포는 금요일에 한다.")
    + entry("토론 요약 초안", "e3", false, "롤백은 바로 한다.")
    + entry("기록관 요약 초안", "e4", false, "승인 뒤에만 배포한다.");
  assert.deepEqual(importMemoryBank(store, { ...FILE, markdown }), { imported: 4 });
  assert.deepEqual(texts(store), ["사용자 결정: 토론 제어 태그는 유지한다.", "배포는 금요일에 한다.", "롤백은 바로 한다.", "승인 뒤에만 배포한다."]);
  // 프로젝트 범위가 없는 호출(미분류)은 개인 범위에 넣지 않는다.
  assert.deepEqual(importMemoryBank(store, { projectId: null, file: "x.md", markdown: entry("t", "n1", true, "개인으로 새면 안 된다.") }), { imported: 0 });
  assert.deepEqual(store.list("user"), []);
});

test("줄 전체가 닻 모양이고 위 줄이 ## 일 때만 닻이다", (t) => {
  const store = openStore(tmp(t));
  const markdown = [
    "앞머리 글은 들여오지 않는다", "",
    "## 닻 아님 1", `앞에 글이 붙었다 ${anchor("x1", true)}`, "본문1", "",
    "제목 줄이 아님", anchor("x2", true), "본문2", "",
    "## 닻 아님 3", "<!-- agora-memory-entry: x3 | 누군가 | 검증됨 | 2026-03-01T00:00:00.000Z -->", "본문3", "",
    "## 닻 아님 4", `${anchor("x4", true)} 뒤에 글`, "본문4", "",
    "## 진짜", `  ${anchor("ok", true)}  `, "본문 ok",
  ].join("\r\n");
  assert.deepEqual(importMemoryBank(store, { ...FILE, markdown }), { imported: 1 });
  assert.deepEqual(texts(store), ["진짜: 본문 ok"]);
});

test("본문 속 ## 제목에서 끊지 않는다", (t) => {
  const store = openStore(tmp(t));
  const markdown = HEAD + entry("토론 요약 초안", "a1", false, "## 정한 것\n- 첫째.\n\n## 남은 일\n- 둘째.") + entry("기록관 요약 초안", "a2", false, "셋째.");
  assert.deepEqual(importMemoryBank(store, { ...FILE, markdown }), { imported: 2 });
  assert.deepEqual(texts(store), ["## 정한 것 - 첫째. ## 남은 일 - 둘째.", "셋째."]);
});

test("사람이 추가는 fact/user, 기록관 초안은 summary/agent로 깨어 있게 들어온다", (t) => {
  const store = openStore(tmp(t));
  const old = new Date(NOW - 200 * DAY).toISOString();
  importMemoryBank(store, { ...FILE, markdown: entry("사람이 추가한 기록", "h1", true, "사람이 쓴 사실이다.", old) + entry("기록관 요약 초안", "r1", false, "요약이다.", old) });
  const [human, recorder] = store.list(SCOPE);
  assert.deepEqual([human.type, human.trust, recorder.type, recorder.trust], ["fact", "user", "summary", "agent"]);
  assert.deepEqual(recorder.source, { sessionId: null, messageId: null, author: "import", file: "p1.md", entryId: "r1" });
  assert.deepEqual([recorder.createdAt, recorder.updatedAt], [NOW - 200 * DAY, NOW]);
  // 원래 시각만 쓰면 요약(잠드는 날 96일)이 200일 전 것이라 바로 잠든다. 그래서 updatedAt이 들여온 시각이다.
  assert.equal(isDormant(recorder, store.usage(SCOPE, recorder.id), NOW), false);
});

// 배선: 실제 프로젝트 저장소·Memory Bank·내장 store를 열고, 방 대신 가짜 ctx로 진짜 createProjectMemory를 만든다.
function wired(t) {
  const root = tmp(t);
  const projects = new ProjectStore({ root }).init();
  const { id } = projects.createProject({ name: "배포" });
  const bank = new MemoryStore({ root }).init();
  bank.append(id, { source: "human", title: "사용자 결정", content: "배포는 금요일 오후에만 한다.", id: "e1" });
  bank.append(id, { source: "agent", title: "토론 요약 초안", content: "롤백은 바로 한다.", id: "e2" });
  const state = { builtin: true, anchorMind: false };
  const builtinDir = path.join(root, "memory", "builtin");
  // 다시 열면 새 프로세스처럼 이 프로세스의 "들여옴" 표시가 비어 있다.
  const open = () => {
    const store = createMemoryStore({ dir: builtinDir });
    const memory = createProjectMemory({
      store: { readOnly: false, readMeta: () => ({ projectId: id }) }, projectIdForMeta: (meta) => meta.projectId,
      options: { builtinMemoryOn: () => state.builtin }, anchorMind: { status: () => ({ enabled: state.anchorMind }) },
      ensureProjectStore: () => projects, ensureMemoryStore: () => bank, ensureBuiltinMemory: () => store,
    });
    return { store, memory };
  };
  return { id, scope: `project-${id}`, projects, bank, state, open, builtinDir };
}

test("원래 .md 바이트가 그대로다", (t) => {
  const app = wired(t);
  const file = app.bank.projectPath(app.id);
  const before = fs.readFileSync(file);
  const { store, memory } = app.open();
  assert.deepEqual(memory.builtinScopeOf(app.id), { store, scope: app.scope });
  assert.equal(store.list(app.scope).length, 2);
  assert.ok(fs.readFileSync(file).equals(before));
});

test("두 번째 들여오기는 0건이고, 새 항목만 더 들여온다", (t) => {
  const dir = tmp(t);
  const markdown = entry("기록", "e1", true, "하나.") + entry("기록", "e2", true, "둘.");
  assert.deepEqual(importMemoryBank(openStore(dir), { ...FILE, markdown }), { imported: 2 });
  const reopened = openStore(dir);
  assert.deepEqual(importMemoryBank(reopened, { ...FILE, markdown }), { imported: 0 });
  assert.deepEqual(importMemoryBank(reopened, { ...FILE, markdown: markdown + entry("기록", "e3", true, "셋.") }), { imported: 1 });
  assert.deepEqual(texts(reopened), ["기록: 하나.", "기록: 둘.", "기록: 셋."]);
  // 새 것이 없을 때(위 둘째 호출)는 import 줄도 쓰지 않는다: 첫 호출과 셋째 호출의 둘뿐이다.
  assert.equal(fs.readFileSync(path.join(dir, `${SCOPE}.jsonl`), "utf8").split('"op":"import"').length - 1, 2);
});

test("완전히 지운 뒤에도 다시 들여오지 않는다", (t) => {
  const dir = tmp(t);
  const markdown = entry("사람이 추가한 기록", "e1", true, "지울 기억.") + entry("기록관 요약 초안", "e2", false, "지울 요약.");
  const store = openStore(dir);
  importMemoryBank(store, { ...FILE, markdown });
  for (const record of store.list(SCOPE)) store.markDeleted(SCOPE, record.id);
  assert.equal(store.purge(SCOPE), 2);
  const reopened = openStore(dir);
  assert.deepEqual(importMemoryBank(reopened, { ...FILE, markdown }), { imported: 0 });
  assert.deepEqual(reopened.list(SCOPE), []);
});

test("내장 프로젝트의 첫 recall이 .md를 들여오고 다시 열어도 늘지 않는다", async (t) => {
  const app = wired(t);
  const first = app.open();
  const recalled = await first.memory.recallMemoryFor("s1", "배포 일정은 어떻게 돼?");
  assert.match(recalled.block, /사용자 결정: 배포는 금요일 오후에만 한다\./);
  assert.deepEqual(first.store.list(app.scope).map((record) => [record.type, record.trust]), [["fact", "user"], ["summary", "agent"]]);
  assert.equal(first.store.list(app.scope)[0].source.file, `${app.id}.md`);
  const again = app.open();
  await again.memory.recallMemoryFor("s1", "배포 일정은 어떻게 돼?");
  assert.equal(again.store.list(app.scope).length, 2);
});

test("AnchorMind·끔 프로젝트는 들여오지 않고 폴더도 만들지 않으며, 내장이 되면 그때 들여온다", (t) => {
  const app = wired(t);
  const { store, memory } = app.open();
  // AnchorMind, 끔, 내장 전역 꺼짐 순이다.
  for (const [patch, builtin] of [[{ anchorMindEnabled: true }, true], [{ anchorMindEnabled: false, memoryOff: true }, true], [{ memoryOff: false }, false]]) {
    app.projects.updateProject(app.id, patch);
    Object.assign(app.state, { anchorMind: true, builtin });
    assert.deepEqual(memory.builtinScopeOf(app.id), { store, scope: app.scope });
    assert.deepEqual(store.list(app.scope), []);
    assert.equal(fs.existsSync(app.builtinDir), false);
  }
  app.state.builtin = true;
  memory.builtinScopeOf(app.id);
  assert.equal(store.list(app.scope).length, 2);
});

test("이 프로세스에서 프로젝트마다 한 번만 읽고, 읽기가 던져도 경고만 남기고 다시 하지 않는다", (t) => {
  const app = wired(t);
  const read = t.mock.method(app.bank, "read");
  const ok = app.open();
  ok.memory.builtinScopeOf(app.id);
  ok.memory.builtinScopeOf(app.id);
  assert.equal(read.mock.callCount(), 1);
  const warn = t.mock.method(console, "warn", () => {});
  read.mock.mockImplementation(() => { throw new Error("읽기 실패"); });
  const bad = app.open();
  for (let i = 0; i < 2; i += 1) assert.deepEqual(bad.memory.builtinScopeOf(app.id), { store: bad.store, scope: app.scope });
  assert.equal(read.mock.callCount(), 2);
  assert.equal(warn.mock.callCount(), 1);
});
