"use strict";

// 키보드로 ⋯ 같은 메뉴 단추를 열면 초점이 메뉴 첫 항목으로 가고, Esc로 닫으면 그 단추로 돌아온다.
// #popover는 body 끝에 있어 초점이 단추에 남으면 Tab이 메시지·입력창을 다 지나야 메뉴에 닿는다(프로젝트 기록은 이제 ⋯ 메뉴 안에 있다).
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { rendererDeclarations } = require("./source-helpers.cjs");

function setup() {
  const document = { activeElement: null, body: { name: "body" } };
  const node = (name) => ({ name, isConnected: true, focus() { document.activeElement = this; } });
  const children = [];
  const classes = new Set();
  const popover = {
    style: {},
    hidden: true,
    classList: { add: (name) => classes.add(name), remove: (...names) => names.forEach((name) => classes.delete(name)), contains: (name) => classes.has(name) },
    set textContent(value) { children.length = 0; },
    contains: (el) => children.includes(el),
    querySelector: () => children[0] || null,
    append: (el) => children.push(el),
    getBoundingClientRect: () => ({ width: 200, height: 80 }),
  };
  const context = {
    document,
    popover,
    popoverBackdrop: { classList: { remove() {} }, hidden: true },
    POPOVER_VARIANTS: ["is-menu"],
    window: { innerWidth: 1000, innerHeight: 760 },
    usagePopoverOpen: false,
    popoverOpener: null,
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("openPopoverAt", "openPopover", "closePopover"), context);
  const opener = node("opener");
  opener.getBoundingClientRect = () => ({ left: 300, right: 330, top: 60, bottom: 90 });
  document.activeElement = opener;
  // buildPopoverMenu처럼 is-menu 표시를 달고 항목을 넣는 것과, 메뉴가 아닌 팝오버(프로젝트 기록 같은 것)
  const menu = (target) => { target.classList.add("is-menu"); target.append(node("item")); };
  const plain = (target) => target.append(node("field"));
  return { context, document, popover, children, opener, menu, plain };
}

test("메뉴를 열면 초점이 첫 항목으로 가고, 닫으면 연 단추로 돌아온다", () => {
  const { context, document, popover, children, opener, menu } = setup();
  context.openPopover(opener, menu);
  assert.equal(popover.hidden, false);
  assert.equal(document.activeElement, children[0], "열린 뒤 첫 항목에 초점");
  context.closePopover();
  assert.equal(popover.hidden, true);
  assert.equal(document.activeElement, opener, "닫은 뒤 연 단추로 되돌아옴");
});

test("메뉴 항목이 다른 팝오버로 바뀌며 초점을 잃은 뒤 닫아도 처음 연 단추로 돌아온다", () => {
  const { context, document, opener, menu, plain } = setup();
  context.openPopover(opener, menu);
  // 프로젝트 기록처럼 같은 자리에서 다른 팝오버로 다시 그린다. 초점을 가졌던 메뉴 항목이 사라져 초점은 body로 간다.
  document.activeElement = document.body;
  context.openPopover(opener, plain);
  assert.equal(document.activeElement, document.body, "메뉴가 아닌 팝오버는 초점을 옮기지 않는다");
  context.closePopover();
  assert.equal(document.activeElement, opener);
});

test("초점이 이미 다른 곳(입력창 등)에 있으면 닫아도 빼앗지 않는다", () => {
  const { context, document, opener, menu } = setup();
  context.openPopover(opener, menu);
  const elsewhere = { isConnected: true, focus() { document.activeElement = this; } };
  document.activeElement = elsewhere;
  context.closePopover();
  assert.equal(document.activeElement, elsewhere);
});
