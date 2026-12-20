"use strict";

// 4단계 A의 사이드바: 방 행의 주의 표시(끝남·실패·승인 대기·질문 대기)와 접힌 프로젝트 행의 활동 점.
// 실제 sidebar.js 선언을 격리된 컨텍스트에서 돌리고 DOM만 대체한다(question-ui.test.js와 같은 방식).
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { FakeNode, makeDocument } = require("./question-fake-dom.cjs");
const { rendererDeclarations } = require("./source-helpers.cjs");

function loadSidebar({ closed = [], byProject = {} } = {}) {
  const context = {
    document: makeDocument(),
    projectListEl: new FakeNode("ul"),
    projects: Object.keys(byProject).map((id) => ({ id, name: id })),
    activeProjectId: null,
    activeSessionId: null,
    closedProjects: new Set(closed),
    sessionsByProject: byProject,
    renamingSessionId: null,
    renderSessionsPending: false,
    formatRelativeTime: () => "방금",
    revealActiveSession() {}, setProjectOpen() {}, selectSession() {}, startSessionRename() {}, openSessionMenu() {},
    selectProject() {}, createChatIn() {}, openProjectSettings() {}, pointRect: () => ({}), sessionMoreAnchor: () => null,
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("attentionLabel", "rowDotClass", "attentionOf", "projectActivity", "buildSessionItem", "baseName", "renderProjects", "appendRoomRows", "attachSessionDrag"), context);
  return context;
}

const row = (ui, extra) => ui.buildSessionItem({ id: "room-b", title: "다른 방", updatedAt: 1, status: "idle", ...extra });

test("방 행: 끝남·실패·승인 대기·질문 대기는 점과 표지가 붙고 시각은 빠진다", () => {
  const ui = loadSidebar();
  const cases = [["done", "끝남", "is-done"], ["failed", "실패", "is-failed"], ["approval", "승인 대기", "is-waiting"], ["question", "질문 대기", "is-waiting"]];
  for (const [attention, label, dot] of cases) {
    const item = row(ui, { attention });
    assert.equal(item.byClass("session-wait")[0].textContent, label, attention);
    assert.equal(item.byClass("session-status")[0].className.includes(dot), true, attention);
    assert.equal(item.byClass("session-meta").length, 0, attention + ": 점·표지·시각·⋯이 다 있으면 제목이 대여섯 글자만 남는다");
    assert.equal(item.byClass("session-name")[0].textContent, "다른 방");
  }
});

test("방 행: 표시가 없거나 모르는 값이면 평소 모습이고, 질문 대기·실행 중과 겹치지 않는다", () => {
  const ui = loadSidebar();
  for (const extra of [{}, { attention: "bogus" }, { attention: "constructor" }]) {
    const item = row(ui, extra);
    assert.equal(item.byClass("session-wait").length, 0);
    assert.equal(item.byClass("session-meta").length, 1);
  }
  const waiting = row(ui, { attention: "done", waitingQuestion: true });
  assert.deepEqual(waiting.byClass("session-wait").map((node) => node.textContent), ["질문 대기"], "방이 들고 있는 질문 대기가 먼저다");
  assert.equal(waiting.byClass("is-waiting").length, 1);
  const approving = row(ui, { attention: "approval", status: "running" });
  assert.equal(approving.byClass("is-running").length, 0, "승인을 기다리는 방은 '실행 중' 점이 아니다");
  assert.equal(approving.byClass("session-wait")[0].textContent, "승인 대기");
  assert.equal(row(ui, { status: "running" }).byClass("is-running").length, 1);
});

test("접힌 프로젝트의 활동 점: 가장 급한 표시가 이기고, 없으면 실행 중, 그것도 없으면 점이 없다", () => {
  const ui = loadSidebar();
  const kinds = (entries) => vm.runInContext(`projectActivity(${JSON.stringify(entries)})`, ui);
  assert.equal(kinds([]), null);
  assert.equal(kinds([{ status: "idle" }]), null);
  assert.equal(kinds([{ status: "idle" }, { status: "running" }]), "running");
  assert.equal(kinds([{ status: "running" }, { attention: "done" }]), "done");
  assert.equal(kinds([{ attention: "done" }, { attention: "failed" }]), "failed");
  assert.equal(kinds([{ attention: "failed" }, { attention: "approval" }]), "approval");
  assert.equal(kinds([{ attention: "done" }, { waitingQuestion: true }]), "question");
});

test("프로젝트 행: 접혔을 때만 활동 점이 붙고, 펼쳐 있으면 방 행이 대신 보여 준다", () => {
  const rooms = { a: [{ id: "a1", title: "하나", updatedAt: 1, status: "idle", attention: "done" }], b: [{ id: "b1", title: "둘", updatedAt: 1, status: "running" }], c: [{ id: "c1", title: "셋", updatedAt: 1, status: "idle" }] };
  const ui = loadSidebar({ closed: ["a", "b", "c"], byProject: rooms });
  ui.renderProjects();
  // 점은 이름 칸 안, 글자 앞에 있다(이름이 줄어도 점은 남는다).
  const dots = (projectId) => ui.projectListEl.children.find((item) => item.byClass("project-name")[0].textContent === projectId).byClass("project-name")[0].byClass("project-activity");
  assert.equal(dots("a")[0].className.includes("is-done"), true);
  assert.equal(dots("a")[0].title, "이 프로젝트의 채팅: 끝남");
  assert.equal(dots("b")[0].className.includes("is-running"), true);
  assert.equal(dots("b")[0].title, "이 프로젝트의 채팅: 실행 중");
  assert.equal(dots("c").length, 0);

  const open = loadSidebar({ closed: [], byProject: rooms });
  open.renderProjects();
  assert.equal(open.projectListEl.byClass("project-activity").length, 0);
  assert.equal(open.projectListEl.byClass("session-status").length, 2, "펼친 프로젝트는 방 행의 점뿐이다(끝남 1, 실행 중 1)");
});
