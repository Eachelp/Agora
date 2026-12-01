const test = require("node:test");
const assert = require("node:assert/strict");
const { buildAccountSubmenu } = require("../src/account-submenu");

test("계정 메뉴는 지금 계정 하나, 구분선, '계정 변경' 순서다(저장 계정 전환 없음)", () => {
  const menu = buildAccountSubmenu({
    account: { key: "current", label: "alpha@example.com", email: "alpha@example.com", plan: "max", active: true },
    onLogin: () => {},
  });
  assert.deepEqual(menu.map((item) => item.type || item.label), ["alpha@example.com (max)", "separator", "계정 변경"]);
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

test("Codex 계정 줄은 요금제를 planType으로 받아도 보인다", () => {
  const menu = buildAccountSubmenu({
    account: { key: "current", label: "codex@example.com (plus)", email: "codex@example.com", planType: "plus", active: true },
    onLogin: () => {},
  });
  assert.equal(menu[0].label, "codex@example.com (plus)");
});

test("이메일 없는 Codex 프로필은 label에 이미 있는 요금제를 두 번 붙이지 않는다", () => {
  const menu = buildAccountSubmenu({ account: { label: "abcd1234 (plus)", planType: "plus" }, onLogin: () => {} });
  assert.equal(menu[0].label, "abcd1234 (plus)");
});
