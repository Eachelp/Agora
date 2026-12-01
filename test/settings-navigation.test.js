"use strict";
// 설정 창을 처음 열 때 탭 요청(settings:navigate)이 renderer가 듣기 전에 가서 사라지던 문제(2026-12-01 스모크).
// ready-to-show는 문서가 다 실리기 전에 올 수 있다. 로딩 중이면 다 실린 뒤에 보내고, 그 사이 다른 요청이 오면 마지막이 이긴다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { sendWhenLoaded } = require("../src/window-navigation");
const { readSource } = require("./source-helpers.cjs");

function fakeContents(loading) {
  const contents = new EventEmitter();
  contents.sent = [];
  contents.loading = loading;
  contents.isLoading = () => contents.loading;
  contents.isDestroyed = () => false;
  contents.send = (channel, value) => contents.sent.push([channel, value]);
  return contents;
}

test("로딩 중이면 다 실린 뒤(did-finish-load)에 보내고, 그 사이 바뀐 마지막 요청을 보낸다", () => {
  const contents = fakeContents(true);
  let section = "accounts";
  sendWhenLoaded(contents, "settings:navigate", () => section);
  assert.deepEqual(contents.sent, [], "로딩 중에는 보내지 않는다");
  section = "usage";
  contents.loading = false;
  contents.emit("did-finish-load");
  assert.deepEqual(contents.sent, [["settings:navigate", "usage"]]);
  contents.emit("did-finish-load");
  assert.equal(contents.sent.length, 1, "한 번만 보낸다");
});

test("이미 다 실렸으면 바로 보낸다", () => {
  const contents = fakeContents(false);
  sendWhenLoaded(contents, "settings:navigate", () => "accounts");
  assert.deepEqual(contents.sent, [["settings:navigate", "accounts"]]);
});

test("main.js는 새 설정 창의 탭 요청을 sendWhenLoaded로 보내고, 열려 있는 창에도 마지막 요청을 기억시킨다", () => {
  const main = readSource("src/main.js");
  const open = main.slice(main.indexOf("function openSettingsWindow"), main.indexOf("function openChatWindow"));
  assert.match(open, /settingsSectionRequest = requestedSection;\s*\n\s*if \(settingsWindow && !settingsWindow\.isDestroyed\(\)\) \{/);
  assert.match(open, /sendWhenLoaded\(settingsWindow\.webContents, "settings:navigate", \(\) => settingsSectionRequest\);/);
  // 창이 뜨는 시점(ready-to-show에서 보이기)은 그대로다.
  assert.match(open, /settingsWindow\.once\("ready-to-show", \(\) => \{\s*\n\s*settingsWindow\.show\(\);/);
});
