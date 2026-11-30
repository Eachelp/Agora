const test = require("node:test");
const assert = require("node:assert/strict");
const { buildAccountSubmenu } = require("../src/account-submenu");

test("계정 메뉴는 지금 계정 하나, 구분선, '다른 계정으로 로그인' 순서다(저장 계정 전환 없음)", () => {
  const menu = buildAccountSubmenu({
    account: { key: "current", label: "alpha@example.com", email: "alpha@example.com", plan: "max", active: true },
    onLogin: () => {},
  });
  assert.deepEqual(menu.map((item) => item.type || item.label), ["alpha@example.com (max)", "separator", "다른 계정으로 로그인"]);
  assert.equal(menu[0].enabled, false, "지금 계정 줄은 누를 수 없다");
  assert.ok(!menu.some((item) => item.type === "radio"), "계정 사이를 오가는 라디오 항목이 없다");
  assert.equal(menu[2].click instanceof Function, true);
});

test("로그인되어 있지 않으면 '로그인'만, 멈춘 공급자는 로그인도 막는다", () => {
  const none = buildAccountSubmenu({ account: null, onLogin: () => {} });
  assert.deepEqual(none.map((item) => item.type || item.label), ["로그인되어 있지 않음", "separator", "로그인"]);
  const paused = buildAccountSubmenu({ account: null, loginDisabledReason: "일시 중지(약관)", onLogin: () => {} });
  assert.equal(paused[2].enabled, false);
  assert.equal(paused[2].click, undefined);
});
