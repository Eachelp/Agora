"use strict";
// 설정 창의 앱 안 확인 창(app-dialog.js). 가두기·Esc·포커스 복귀는 네이티브 <dialog>가 하므로, 여기서는 우리가 쓴 부분만 본다:
// 확인 단추만 "ok"로 닫아 true, 취소 단추와 Esc(닫힌 값 없음)는 false, 닫으면 DOM에서 빠진다. 실제 모습은 스모크의 settings-confirm 장면이 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readSource } = require("./source-helpers.cjs");

function fakeElement(tag) {
  const listeners = {};
  return {
    tag, children: [], attrs: {}, text: "", removed: false, opened: false, returnValue: "",
    setAttribute(name, value) { this.attrs[name] = value; },
    append(...nodes) { this.children.push(...nodes); },
    remove() { this.removed = true; },
    addEventListener(type, handler) { listeners[type] = handler; },
    click() { listeners.click(); },
    set textContent(value) { this.text = value; },
    showModal() { this.opened = true; },
    // 네이티브 close(value): 값이 있으면 returnValue로 두고 close 이벤트를 낸다. Esc는 값 없이 같은 이벤트를 낸다.
    close(value) { if (value !== undefined) this.returnValue = value; listeners.close(); },
  };
}

function load() {
  const created = [];
  const body = fakeElement("body");
  const document = { body, createElement: (tag) => { const el = fakeElement(tag); created.push(el); return el; } };
  const context = vm.createContext({ window: { document } });
  vm.runInContext(readSource("src/app-dialog.js"), context);
  const find = (tag, text) => created.find((el) => el.tag === tag && (text === undefined || el.text === text));
  return { confirm: (message) => context.window.appDialog.confirm(message), body, dialog: () => find("dialog"), button: (text) => find("button", text), find };
}

test("확인 단추는 true로 닫히고 창을 DOM에서 뺀다", async () => {
  const ui = load();
  const answer = ui.confirm("지울까요?\n되돌릴 수 없습니다.");
  const dialog = ui.dialog();
  assert.equal(dialog.opened, true);
  assert.deepEqual(ui.body.children, [dialog]);
  assert.equal(ui.find("p").text, "지울까요?\n되돌릴 수 없습니다.");
  ui.button("확인").click();
  assert.equal(await answer, true);
  assert.equal(dialog.removed, true);
});

test("취소 단추는 false로 닫힌다", async () => {
  const ui = load();
  const answer = ui.confirm("지울까요?");
  ui.button("취소").click();
  assert.equal(await answer, false);
  assert.equal(ui.dialog().removed, true);
});

test("Esc는 닫힌 값 없이 닫히므로 false다", async () => {
  const ui = load();
  const answer = ui.confirm("지울까요?");
  ui.dialog().close();
  assert.equal(await answer, false);
});

test("취소 단추가 확인 단추보다 먼저 와 처음 포커스를 받는다", () => {
  const ui = load();
  ui.confirm("지울까요?");
  const actions = ui.find("div").children;
  assert.deepEqual(actions.map((button) => button.text), ["취소", "확인"]);
});
