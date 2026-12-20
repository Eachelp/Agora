"use strict";

// 팝오버 자리 잡기(openPopoverAt): 입력창 아래 도구 줄의 칩처럼 창 아래쪽 단추는 팝오버가 위로 열린다.
// 위로 열 때는 아래 끝을 단추에 붙여, 열린 뒤 내용이 자라도(알림 등) 단추를 덮거나 창 아래로 나가지 않게 한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { rendererDeclarations } = require("./source-helpers.cjs");

const WINDOW = { innerWidth: 1000, innerHeight: 760 };

function open(rect, height) {
  const classList = { remove() {}, add() {}, contains: () => false };
  const popover = {
    style: {},
    classList,
    hidden: true,
    textContent: "",
    getBoundingClientRect: () => ({ width: 260, height }),
  };
  const context = {
    popover,
    popoverBackdrop: { classList, hidden: true },
    POPOVER_VARIANTS: [],
    popoverOpener: null,
    document: { activeElement: null },
    window: WINDOW,
  };
  vm.createContext(context);
  vm.runInContext(rendererDeclarations("openPopoverAt"), context);
  context.openPopoverAt({ left: 300, right: 380, ...rect }, () => {});
  return popover.style;
}

test("단추 아래에 자리가 있으면 아래로 열고, 아래 끝 기준 위치는 쓰지 않는다", () => {
  const style = open({ top: 60, bottom: 90 }, 300);
  assert.equal(style.top, "96px");
  assert.equal(style.bottom, "auto");
  assert.equal(style.maxHeight, "");
});

test("창 아래쪽 단추는 위로 열고, 아래 끝을 단추 위에 붙여 위쪽 빈자리만큼만 자란다", () => {
  const style = open({ top: 660, bottom: 692 }, 300);
  assert.equal(style.top, "auto");
  assert.equal(style.bottom, `${760 - 660 + 6}px`);
  assert.equal(style.maxHeight, `${660 - 8 - 6}px`);
});

test("위아래 어디에도 안 들어가면 창 위쪽에 붙이고 안에서 스크롤한다", () => {
  const style = open({ top: 300, bottom: 330 }, 740);
  assert.equal(style.top, "12px");
  assert.equal(style.bottom, "auto");
});
