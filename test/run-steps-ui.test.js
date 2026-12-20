"use strict";

// 작업 단계 표시(4-D) 화면: 실행 중에는 최근 3단계만 보이고 펼칠 수 있으며, 답이 오면 닫힌 "N단계 작업함"으로 접힌다.
// 실제 화면 선언을 격리된 컨텍스트에서 돌리고 DOM만 대체한다(composer-paste-fold.test.js와 같은 방식).
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { rendererDeclarations } = require("./source-helpers.cjs");
const { makeDocument } = require("./question-fake-dom.cjs");

function load() {
  const context = { document: makeDocument() };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("stepVerb", "makeStepRow", "makeStepsPanel", "addRunStep", "renderLiveSteps", "makeDoneSteps", "formatWorkTime"), context);
  const live = { steps: [], stepsOpen: false, startedAt: 0, endedAt: null, ok: true };
  const panel = context.makeStepsPanel(live);
  return { context, live, panel };
}

const step = (id, patch = {}) => ({ id, type: "read", tool: "Read", target: `${id}.md`, detail: null, status: "done", ...patch });
const rowsOf = (live) => live.stepsList.children;
const textOf = (node) => node.textContent;

test("처음에는 숨겨져 있고, 단계가 오면 나타나 종류·대상·상태를 한 줄로 보인다", () => {
  const { context, live, panel } = load();
  assert.equal(panel.hidden, true);
  context.addRunStep(live, step("a", { type: "command", target: "npm test", status: "running" }));
  assert.equal(panel.hidden, false);
  const [row] = rowsOf(live);
  assert.equal(textOf(row), "실행npm test");
  assert.equal(row.byClass("run-step-status")[0].title, "실행 중");
  assert.match(row.className, /is-running/);
});

test("같은 id가 다시 오면 그 줄이 갱신되고 실패는 까닭을 보인다", () => {
  const { context, live } = load();
  context.addRunStep(live, step("a", { type: "command", target: "npm test", status: "running" }));
  context.addRunStep(live, step("a", { type: "command", target: "npm test", status: "failed", detail: "종료 코드 1" }));
  assert.equal(live.steps.length, 1);
  const [row] = rowsOf(live);
  assert.equal(textOf(row), "실행npm test종료 코드 1");
  assert.match(row.className, /is-failed/);
});

test("대상이 없는 단계는 도구 이름을 보인다", () => {
  const { context, live } = load();
  context.addRunStep(live, step("a", { type: "tool", tool: "list_files", target: "" }));
  assert.equal(textOf(rowsOf(live)[0]), "도구list_files");
});

test("네 단계부터는 최근 3개만 보이고, 전체 보기 단추로 펼치고 접는다", () => {
  const { context, live } = load();
  for (const id of ["a", "b", "c"]) context.addRunStep(live, step(id));
  assert.equal(live.stepsToggle.hidden, true, "셋까지는 단추가 없다");
  context.addRunStep(live, step("d"));
  context.addRunStep(live, step("e"));
  assert.deepEqual(rowsOf(live).map((row) => row.dataset.stepId), ["c", "d", "e"]);
  assert.equal(live.stepsToggle.hidden, false);
  assert.equal(live.stepsToggle.textContent, "전체 보기 (5단계)");
  live.stepsToggle.click();
  assert.deepEqual(rowsOf(live).map((row) => row.dataset.stepId), ["a", "b", "c", "d", "e"]);
  assert.equal(live.stepsToggle.textContent, "접기");
  assert.equal(live.stepsToggle.getAttribute("aria-expanded"), "true");
  live.stepsToggle.click();
  assert.equal(rowsOf(live).length, 3);
});

test("한 실행의 단계는 400개까지만 두고 오래된 것부터 버린다", () => {
  const { context, live } = load();
  for (let i = 0; i < 405; i += 1) context.addRunStep(live, step(`s${i}`));
  assert.equal(live.steps.length, 400);
  assert.equal(live.steps[0].id, "s5");
});

test("답이 오면 닫힌 'N단계 작업함 · 시간'으로 접히고, 펼치면 모든 단계가 있다. 단계가 없으면 아무것도 만들지 않는다", () => {
  const { context, live } = load();
  assert.equal(context.makeDoneSteps(live), null);
  for (const id of ["a", "b", "c", "d"]) context.addRunStep(live, step(id));
  live.endedAt = 72_000;
  const done = context.makeDoneSteps(live);
  assert.equal(done.tagName, "DETAILS");
  assert.notEqual(done.open, true, "닫혀 있다");
  assert.equal(done.byClass("run-steps-done-summary")[0].textContent, "4단계 작업함 · 1분 12초");
  assert.equal(done.byClass("run-step-item").length, 4);
});

test("접을 때 실패한 단계 수를 알리고, 끝나지 않은 단계는 실행 결과대로 닫는다", () => {
  const { context, live } = load();
  context.addRunStep(live, step("a", { status: "failed", detail: "No such file" }));
  context.addRunStep(live, step("b", { status: "running" }));
  live.endedAt = 4_000;
  live.ok = false;
  const done = context.makeDoneSteps(live);
  assert.equal(done.byClass("run-steps-fail-pill")[0].textContent, "실패 2건", "끝나지 않은 단계도 실패 실행이면 실패로 닫힌다");
  assert.deepEqual(done.byClass("run-step-item").map((row) => row.dataset.stepStatus), ["failed", "failed"]);
  live.ok = true;
  assert.deepEqual(context.makeDoneSteps(live).byClass("run-step-item").map((row) => row.dataset.stepStatus), ["failed", "done"]);
});

test("작업 시간은 초·분·시간으로 읽힌다", () => {
  const { context } = load();
  assert.deepEqual([0, 800, 59_000, 72_000, 3_600_000 + 5 * 60_000].map(context.formatWorkTime), ["0초", "0초", "59초", "1분 12초", "1시간 5분"]);
});
