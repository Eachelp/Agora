const test = require("node:test");
const assert = require("node:assert/strict");

const { windowsAutoLaunchEnabled } = require("../src/windows-auto-launch");

// app.getLoginItemSettings()가 Windows에서 주는 모양. 시작 앱 설정에서 끄면 Run 항목은 남고 enabled만 false가 된다.
const item = (over = {}) => ({ scope: "user", enabled: true, args: [], ...over });

test("Run 항목이 없으면 꺼진 것이다", () => {
  assert.equal(windowsAutoLaunchEnabled({ openAtLogin: false, launchItems: [] }), false);
});

test("Run 항목이 있고 사용자 범위 항목이 켜져 있으면 켜진 것이다", () => {
  assert.equal(windowsAutoLaunchEnabled({ openAtLogin: true, executableWillLaunchAtLogin: true, launchItems: [item()] }), true);
});

test("시작 앱 설정에서 꺼 항목이 enabled:false로 남아도 켜진 것으로 보지 않는다", () => {
  const settings = { openAtLogin: true, executableWillLaunchAtLogin: false, launchItems: [item({ enabled: false })] };
  assert.equal(windowsAutoLaunchEnabled(settings), false);
  assert.equal(windowsAutoLaunchEnabled({ ...settings, executableWillLaunchAtLogin: true }), false);
});

test("등록한 인자와 같은 항목만 센다(개발 모드는 앱 경로를 인자로 등록한다)", () => {
  const settings = { openAtLogin: true, executableWillLaunchAtLogin: true, launchItems: [item({ args: ["D:/other"] })] };
  assert.equal(windowsAutoLaunchEnabled(settings, ["D:/app"]), false);
  assert.equal(windowsAutoLaunchEnabled({ ...settings, launchItems: [item({ args: ["D:/app"] })] }, ["D:/app"]), true);
});

test("사용자 범위가 아닌 항목만 있으면 켜진 것이 아니다", () => {
  const settings = { openAtLogin: true, executableWillLaunchAtLogin: true, launchItems: [item({ scope: "machine" })] };
  assert.equal(windowsAutoLaunchEnabled(settings), false);
});
