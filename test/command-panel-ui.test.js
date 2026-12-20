"use strict";

// 6-3a 명령 탭의 화면(src/renderer/command-panel.js): 가짜 DOM에서 입력·실행·중지·출력·끝 줄, 방을 옮기거나 끌 때 명령을 끝내는 것, main·preload·설정·CSS 배선.
// 켜진 동안에만 스크립트를 싣는 것은 side-panel-ui.test.js, 실제 그림은 scripts/smoke.js가 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { readSource } = require("./source-helpers.cjs");
const { loadSidePanel } = require("./fake-dom.cjs");

const tick = () => new Promise((resolve) => setImmediate(resolve));

function loadCommand({ run = async () => ({ ok: true }) } = {}) {
  const handlers = [];
  const calls = [];
  const app = loadSidePanel({
    chatApi: {
      commandRun: async (sessionId, command) => { calls.push(["run", sessionId, command]); return run(sessionId, command); },
      commandStop: async () => { calls.push(["stop"]); return { ok: true }; },
      onCommandUpdate: (handler) => { handlers.push(handler); return () => handlers.splice(handlers.indexOf(handler), 1); },
    },
  });
  app.load("src/renderer/command-panel.js");
  const api = app.context.window.commandPanel;
  const part = (className) => app.panel().querySelector(`.${className}`);
  const snap = (over = {}) => ({ sessionId: "r1", command: "npm test", running: false, text: "", omitted: false, exit: null, ...over });
  return { ...app, api, handlers, calls, part, snap, push: (value) => handlers[0](value) };
}
const submit = async (app, command) => {
  app.part("command-input").value = command;
  await app.part("command-form").fire("submit");
  await tick();
};

test("꺼짐: 켜지 않으면 아무것도 만들지 않고, 파일을 싣는 순간 하는 일은 window.commandPanel을 두는 것뿐이다", () => {
  const app = loadCommand();
  assert.deepEqual(Object.keys(app.api), ["setEnabled"]);
  assert.equal(app.panel(), undefined);
  assert.equal(app.button(), undefined);
  assert.equal(app.handlers.length, 0);
});

test("켬: 명령 탭이 서고(탭이 하나라 탭 줄은 숨고), 처음에는 안내와 [실행]만 눌린다. 끄면 걷히고 구독도 끝난다", () => {
  const app = loadCommand();
  app.api.setEnabled(true);
  assert.equal(app.panel().hidden, true);
  assert.equal(app.panel().querySelector(".side-panel-tabs").hidden, true);
  assert.match(app.part("side-panel-note").textContent, /명령을 입력하고/);
  assert.deepEqual([app.part("command-output").hidden, app.part("side-panel-note").hidden], [true, false]);
  const buttons = app.part("command-form").children.filter((node) => node.tag === "button");
  assert.deepEqual(buttons.map((node) => [node.textContent, node.type, node.disabled]), [["실행", "submit", false], ["중지", "button", true]]);
  assert.equal(app.part("command-input").attrs["aria-label"], "실행할 명령");
  app.api.setEnabled(false);
  assert.equal(app.panel(), undefined);
  assert.equal(app.handlers.length, 0);
});

test("실행: 입력 칸의 명령만 이 방으로 보내고(빈 칸·실행 중에는 보내지 않는다), 출력과 끝 줄을 main이 보낸 상태대로 그린다", async () => {
  const app = loadCommand();
  app.api.setEnabled(true);
  await submit(app, "   ");
  assert.deepEqual(app.calls, []);
  await submit(app, "  npm test  ");
  assert.deepEqual(app.calls, [["run", "r1", "npm test"]], "앞뒤 공백은 뗀다");

  app.push(app.snap({ running: true, text: "시작\n" }));
  assert.equal(app.part("command-output").textContent, "시작\n");
  assert.equal(app.part("command-output").hidden, false);
  assert.equal(app.part("command-exit").textContent, "실행 중…");
  const [run, stop] = app.part("command-form").children.filter((node) => node.tag === "button");
  assert.deepEqual([run.disabled, stop.disabled], [true, false]);
  await submit(app, "ls");
  assert.equal(app.calls.length, 1, "실행 중에는 새 명령을 보내지 않는다");
  await stop.fire("click");
  assert.deepEqual(app.calls.at(-1), ["stop"]);

  app.push(app.snap({ text: "시작\n끝\n", exit: { code: 0, signal: null, stopped: false, ms: 420 } }));
  assert.equal(app.part("command-exit").textContent, "종료 코드 0 · 420ms");
  assert.equal(app.part("command-exit").classList.contains("is-error"), false);
  assert.deepEqual([run.disabled, stop.disabled], [false, true]);
  app.push(app.snap({ exit: { code: 2, signal: null, stopped: false, ms: 12500 } }));
  assert.equal(app.part("command-exit").textContent, "종료 코드 2 · 12.5초");
  assert.equal(app.part("command-exit").classList.contains("is-error"), true);
  app.push(app.snap({ exit: { code: 1, signal: null, stopped: true, ms: 3000 } }));
  assert.equal(app.part("command-exit").textContent, "중지됨 · 3.0초");
  app.push(app.snap({ exit: { code: null, signal: null, error: "spawn ENOENT", stopped: false, ms: 1 } }));
  assert.equal(app.part("command-exit").textContent, "실행하지 못했습니다: spawn ENOENT");
  app.push(app.snap({ exit: { code: null, signal: "SIGKILL", stopped: false, ms: 5 } }));
  assert.equal(app.part("command-exit").textContent, "신호 SIGKILL로 끝남 · 5ms");
});

test("거절된 실행은 끝 줄에 이유를 오류 색으로 보이고, 앞부분 생략은 알리며, 다른 방의 알림은 버린다", async () => {
  const app = loadCommand({ run: async () => ({ ok: false, error: "이 프로젝트에는 작업 폴더가 없어 명령을 실행하지 않습니다." }) });
  app.api.setEnabled(true);
  await submit(app, "dir");
  assert.match(app.part("command-exit").textContent, /작업 폴더가 없어/);
  assert.equal(app.part("command-exit").classList.contains("is-error"), true);
  app.push(app.snap({ sessionId: "다른-방", text: "남의 출력" }));
  assert.equal(app.part("command-output").hidden, true, "다른 방의 것은 그리지 않는다");
  app.push(app.snap({ text: "끝부분", omitted: true, running: true }));
  assert.equal(app.part("command-exit").textContent, "실행 중…", "새 상태가 오면 이전 거절 이유는 지운다");
  assert.deepEqual(app.panel().all("side-panel-note").map((node) => [node.hidden, /생략/.test(node.textContent)]), [[true, false], [false, true]]);
});

test("패널을 닫았다 열어도 마지막 출력은 그대로이고, 방을 옮기면 도는 명령을 끝내고 출력을 비우며 이전 방의 늦은 알림은 버린다", async () => {
  const app = loadCommand();
  app.api.setEnabled(true);
  await app.button().fire("click");
  assert.equal(app.part("command-input").focused, 1, "열면 입력 칸에 초점이 간다");
  app.push(app.snap({ running: true, text: "출력" }));
  await app.button().fire("click");
  await app.button().fire("click");
  assert.equal(app.part("command-output").textContent, "출력");

  app.setSession("r2");
  app.side.sync();
  assert.deepEqual(app.calls.at(-1), ["stop"], "도는 명령은 끝낸다");
  assert.deepEqual([app.part("command-output").hidden, app.part("command-exit").textContent], [true, ""]);
  app.push(app.snap({ text: "r1의 마지막 출력", exit: { code: 1, signal: null, stopped: true, ms: 1 } }));
  assert.equal(app.part("command-output").hidden, true, "이전 방의 끝나는 알림은 그리지 않는다");
  app.side.sync();
  assert.equal(app.calls.filter(([kind]) => kind === "stop").length, 1, "같은 방이면 다시 끝내지 않는다");
  app.setSession("r3");
  app.side.sync();
  assert.equal(app.calls.filter(([kind]) => kind === "stop").length, 2, "첫 갱신이 오기 전에 옮겨 snapshot이 없어도 끝내라고 보낸다");
});

test("도는 중에 기능을 끄면 명령을 끝낸다", () => {
  const app = loadCommand();
  app.api.setEnabled(true);
  app.push(app.snap({ running: true }));
  app.api.setEnabled(false);
  assert.deepEqual(app.calls, [["stop"]]);
});

test("배선: main은 스위치와 화면 신호만 이어 주고, preload 채널이 채널 모듈과 맞고, 설정 표·CSS에 이 기능이 있다", () => {
  const main = readSource("src/main.js");
  assert.match(main, /commandRunnerOn: \(\) => optionalState\(readSettings\(\)\)\.commandRunner,/);
  assert.match(main, /gitPanel: optionalState\(settings\)\.gitPanel,\n\s+commandRunner: optionalState\(settings\)\.commandRunner,/);
  assert.doesNotMatch(main, /command-runner/, "main.js는 실행기를 직접 불러오지 않는다");
  assert.doesNotMatch(readSource("src/chat/chat-ipc.js"), /command-runner/, "채널 모듈만 켜졌을 때 지연 require한다");
  assert.match(readSource("src/chat/ipc/channels-command.js"), /require\("\.\.\/command-runner"\)/);
  const host = readSource("src/chat/chat-ipc.js");
  assert.match(host, /registerCommandChannels\(ctx\);/);
  assert.match(host, /stopConsolidation\(\);\n\s+stopCommand\(\);/, "앱을 끌 때 끝낸다");
  assert.match(host, /chatWindow = null;\n(?:.*\n)?\s+stopCommand\(\);/, "창을 닫을 때 끝낸다");
  const preload = readSource("src/chat-preload.js");
  assert.match(preload, /COMMAND_RUN: "chat:command:run"/);
  assert.match(preload, /COMMAND_STOP: "chat:command:stop"/);
  assert.match(preload, /commandRun: \(sessionId, command\) => ipcRenderer\.invoke\(INVOKE\.COMMAND_RUN, \{ sessionId, command \}\)/);
  assert.match(preload, /commandStop: \(\) => ipcRenderer\.invoke\(INVOKE\.COMMAND_STOP, \{\}\)/);
  assert.match(preload, /onCommandUpdate: \(handler\) => subscribe\("chat:command:update", handler\)/);
  for (const channel of ["chat:command:run", "chat:command:stop"]) assert.ok(readSource("src/chat/ipc/channels-command.js").includes(`"${channel}"`), channel);
  assert.match(readSource("src/chat/ipc/channels-command.js"), /UPDATE_CHANNEL = "chat:command:update"/);
  const css = readSource("src/chat.css");
  for (const selector of [".command-form", ".command-input", ".command-output", ".command-exit", ".command-exit.is-error"]) assert.ok(css.includes(`${selector} {`), selector);
});
