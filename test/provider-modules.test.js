"use strict";

// 공급자 파일(src/providers/claude·codex·agy.js)의 약속과, 탐지 서비스가 그 파일들로 조립·분배하는 부분(구조 개선 4-2).
// 공급자를 더하거나 고칠 때 목록 순서·CLI 후보 경로·위험 우회 플래그가 조용히 바뀌지 않게 지킨다.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const claude = require("../src/providers/claude");
const codex = require("../src/providers/codex");
const agy = require("../src/providers/agy");
const { PROVIDER_DEFS, cliCandidates, guiEvidencePaths } = require("../src/providers/provider-capabilities");

const MODULES = { claude, codex, agy };
const WIN_HOME = "C:\\Users\\u";
const WIN_ENV = { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", ProgramFiles: "C:\\Program Files" };
const UNIX_HOME = "/home/u";

test("공급자 목록은 claude·codex·agy 순서이고 각 공급자 파일의 정의를 그대로 쓴다", () => {
  assert.deepEqual(PROVIDER_DEFS.map((def) => def.id), ["claude", "codex", "agy"]);
  assert.ok(Object.isFrozen(PROVIDER_DEFS));
  for (const def of PROVIDER_DEFS) {
    assert.equal(def, MODULES[def.id].definition, def.id);
    assert.ok(Object.isFrozen(def), def.id + " 정의는 얼려 둔다");
    assert.equal(typeof MODULES[def.id].cliCandidates, "function", def.id);
  }
});

test("CLI 후보 경로는 공급자 파일이 정하고, 모르는 공급자는 후보가 없다", () => {
  assert.deepEqual(cliCandidates("claude", "win32", WIN_ENV, WIN_HOME), [path.win32.join(WIN_HOME, ".local", "bin", "claude.exe")]);
  assert.deepEqual(cliCandidates("codex", "win32", WIN_ENV, WIN_HOME), []);
  assert.deepEqual(cliCandidates("agy", "win32", WIN_ENV, WIN_HOME), [
    path.win32.join(WIN_ENV.LOCALAPPDATA, "agy", "bin", "agy.exe"),
    path.win32.join(WIN_ENV.LOCALAPPDATA, "Antigravity", "agy.exe"),
  ]);
  for (const platform of ["darwin", "linux"]) {
    for (const id of ["claude", "codex", "agy"]) {
      assert.deepEqual(cliCandidates(id, platform, {}, UNIX_HOME), [
        path.posix.join(UNIX_HOME, ".local", "bin", id),
        "/opt/homebrew/bin/" + id,
        "/usr/local/bin/" + id,
      ], id + " " + platform);
    }
  }
  for (const id of ["", "other", "constructor", "__proto__", undefined, null]) {
    assert.deepEqual(cliCandidates(id, "win32", WIN_ENV, WIN_HOME), [], String(id));
    assert.deepEqual(guiEvidencePaths(id, "win32", WIN_ENV), [], String(id));
  }
});

test("GUI 설치 흔적은 AGY만 알고, 플랫폼마다 정해진 자리를 본다", () => {
  assert.deepEqual(guiEvidencePaths("agy", "darwin", {}), ["/Applications/Antigravity.app"]);
  assert.deepEqual(guiEvidencePaths("agy", "linux", {}), ["/opt/Antigravity/antigravity", "/usr/share/antigravity"]);
  assert.deepEqual(guiEvidencePaths("agy", "win32", WIN_ENV), [
    path.win32.join(WIN_ENV.LOCALAPPDATA, "Programs", "antigravity", "Antigravity.exe"),
    path.win32.join(WIN_ENV.ProgramFiles, "Antigravity", "Antigravity.exe"),
  ]);
  for (const id of ["claude", "codex"]) {
    for (const platform of ["win32", "darwin", "linux"]) assert.deepEqual(guiEvidencePaths(id, platform, WIN_ENV), [], id + " " + platform);
  }
});

// 공급자 파일의 명령 인자 함수는 chat-argv.js의 검사(assertSafeArgv)를 거치지 않고도 부를 수 있다.
// 함수 자체가 workspace-write에서만 위험 우회 플래그를 붙이는지 본다.
test("공급자 명령 인자는 autoApprove여도 workspace-write가 아니면 위험 우회 플래그를 붙이지 않는다", () => {
  const builders = { claude: claude.claudeArgv, codex: codex.codexArgv, agy: agy.agyArgv };
  for (const [id, build] of Object.entries(builders)) {
    for (const permissionMode of ["chat", "workspace-read", "workspace-write"]) {
      const argv = build({ permissionMode, workspace: "D:\\work", autoApprove: true, imagePaths: [], attachmentsDir: null, hasPathDeliveries: false });
      const flags = argv.filter((arg) => /dangerously/i.test(arg));
      assert.equal(flags.length, permissionMode === "workspace-write" ? 1 : 0, id + " " + permissionMode + ": " + flags.join(" "));
    }
  }
});
