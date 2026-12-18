"use strict";
// Codex Desktop 셸에서 켠 Agora가 그 앱 전용 표지를 자기가 띄우는 Codex CLI에 물려주지 않는지 본다(main.js 맨 위).
// main.js가 electron을 싣는 순간(첫 require) 환경을 적어 두고 거기서 멈춘다. 앱은 띄우지 않는다.
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

const MARKERS = ["CODEX_WINDOWS_REGISTERED_CORE", "CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY"];

test("Codex Desktop 표지 두 개는 다른 모듈을 싣기 전에 지운다", (t) => {
  const stop = new Error("electron에서 멈춘다");
  const load = Module._load;
  let seen = null;
  Module._load = function loadWithoutElectron(request, ...rest) {
    if (request === "electron") {
      seen = Object.fromEntries(MARKERS.map((name) => [name, process.env[name]]));
      throw stop;
    }
    return load.call(this, request, ...rest);
  };
  t.after(() => {
    Module._load = load;
    for (const name of MARKERS) delete process.env[name];
  });
  process.env.CODEX_WINDOWS_REGISTERED_CORE = "1";
  process.env.CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY = "OpenAI.Codex_x";
  assert.throws(() => require(path.join(__dirname, "..", "src", "main.js")), (error) => error === stop);
  assert.deepEqual(seen, { CODEX_WINDOWS_REGISTERED_CORE: undefined, CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY: undefined });
});
