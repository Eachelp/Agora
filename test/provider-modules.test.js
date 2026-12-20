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
const { PROVIDERS, providerModule } = require("../src/providers/registry");
const { createLineParser } = require("../src/chat/chat-events");
const { jsFilesUnder, readSource } = require("./source-helpers.cjs");

const MODULES = { claude, codex, agy };
const WIN_HOME = "C:\\Users\\u";
const WIN_ENV = { LOCALAPPDATA: "C:\\Users\\u\\AppData\\Local", ProgramFiles: "C:\\Program Files" };
const UNIX_HOME = "/home/u";

test("공급자 목록은 claude·codex·agy 순서이고 각 공급자 파일의 정의를 그대로 쓴다", () => {
  assert.deepEqual(PROVIDER_DEFS.map((def) => def.id), ["claude", "codex", "agy"]);
  assert.ok(Object.isFrozen(PROVIDER_DEFS));
  assert.deepEqual(PROVIDERS, [claude, codex, agy]);
  for (const def of PROVIDER_DEFS) {
    assert.equal(def, MODULES[def.id].definition, def.id);
    assert.ok(Object.isFrozen(def), def.id + " 정의는 얼려 둔다");
    assert.equal(typeof MODULES[def.id].cliCandidates, "function", def.id);
    assert.equal(providerModule(def.id), MODULES[def.id], def.id);
  }
});

test("출력 해석기는 공급자 파일의 outputParser로 만들고, native id는 공급자마다 정해진 콜백으로만 알린다", () => {
  for (const def of PROVIDER_DEFS) {
    const output = MODULES[def.id].outputParser;
    assert.ok(Object.isFrozen(output), def.id);
    assert.equal(typeof output.create, "function", def.id);
    // 추출기와 알릴 콜백 이름은 함께 있거나 함께 없다.
    assert.equal(Boolean(output.extractNativeId), Boolean(output.nativeIdOption), def.id);
    const parser = createLineParser(def.id);
    assert.equal(typeof parser, "function", def.id);
    assert.equal(typeof parser.getTelemetry, "function", def.id);
  }
  for (const id of ["", "other", "constructor", "__proto__", undefined, null]) assert.equal(createLineParser(id), null, String(id));

  const seen = [];
  const callbacks = {
    onSessionId: (id) => seen.push(["session", id]),
    onConversationId: (id) => seen.push(["conversation", id]),
  };
  createLineParser("claude", callbacks)(JSON.stringify({ type: "system", subtype: "init", session_id: "s-1", model: "opus" }));
  createLineParser("agy", callbacks)(JSON.stringify({ event: "init", conversation_id: "c-1" }));
  createLineParser("codex", callbacks)(JSON.stringify({ type: "thread.started", thread_id: "t-1", session_id: "s-2" }));
  // Codex는 thread.started의 thread_id만 읽는다(이어받기 세션 id). 다른 줄의 session_id는 읽지 않는다.
  createLineParser("codex", callbacks)(JSON.stringify({ type: "turn.started", session_id: "s-3" }));
  assert.deepEqual(seen, [["session", "s-1"], ["conversation", "c-1"], ["session", "t-1"]]);
});

test("출력 해석기는 부를 때마다 새로 만들어, 앞 실행이 시작한 도구를 다음 실행이 이어 받지 않는다", () => {
  const toolUse = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu1", name: "Bash", input: { command: "ls" } }] } });
  const toolResult = JSON.stringify({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu1", content: "ok" }] } });
  const run = createLineParser("claude");
  assert.equal(run(toolUse).kind, "command-started");
  // 다음 실행의 새 해석기는 앞 실행의 진행 중 도구를 모른다.
  assert.equal(createLineParser("claude")(toolResult).kind, "tool-finished");
  // 같은 실행(같은 해석기) 안에서는 시작한 명령에 결과가 이어진다.
  assert.equal(run(toolResult).kind, "command-finished");
});

test("명령 조립 설명(invocation)은 공급자 파일마다 있고, 질문 도구 인자는 Claude·Codex만, argv 프롬프트는 AGY만 쓴다", () => {
  for (const def of PROVIDER_DEFS) {
    const invocation = MODULES[def.id].invocation;
    assert.ok(Object.isFrozen(invocation), def.id);
    assert.equal(typeof invocation.argv, "function", def.id);
    assert.equal(typeof invocation.attachmentMethod, "function", def.id);
    assert.ok(["stdin", "argv"].includes(invocation.promptTransport), def.id);
  }
  const ids = (pick) => PROVIDER_DEFS.filter((def) => pick(MODULES[def.id].invocation)).map((def) => def.id);
  assert.deepEqual(ids((invocation) => typeof invocation.questionToolArgs === "function"), ["claude", "codex"]);
  assert.deepEqual(ids((invocation) => invocation.promptTransport === "argv"), ["agy"]);
  assert.deepEqual(ids((invocation) => typeof invocation.modelAndEffort === "function"), ["agy"]);
});

test("탐지 설명(detection)은 Claude가 로그인 확인 출력·별칭 표시명을, AGY가 노력 변형 접기·목록 규칙 버전을 준다", () => {
  for (const name of ["readAuthStatus", "recordFields", "publicModelLabel"]) assert.equal(typeof claude.detection[name], "function", name);
  assert.equal(agy.detection.collapseModelOptions, agy.collapseEffortVariants);
  assert.equal(agy.detection.catalogVersion, agy.AGY_MODEL_OPTIONS_VERSION);
  assert.equal(codex.detection, undefined);
  for (const module of [claude, agy]) assert.ok(Object.isFrozen(module.detection));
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

test("Windows 환경 변수가 비었거나 상대 경로면 AGY 후보 경로를 만들지 않는다(앱 작업 폴더 기준으로 찾지 않게)", () => {
  for (const env of [{}, { LOCALAPPDATA: "", ProgramFiles: "" }, { LOCALAPPDATA: "AppData\\Local", ProgramFiles: "Program Files" }]) {
    assert.deepEqual(cliCandidates("agy", "win32", env, WIN_HOME), [], JSON.stringify(env));
    assert.deepEqual(guiEvidencePaths("agy", "win32", env), [], JSON.stringify(env));
  }
  // 하나만 비면 남은 자리는 그대로 본다.
  assert.deepEqual(guiEvidencePaths("agy", "win32", { ProgramFiles: WIN_ENV.ProgramFiles }), [
    path.win32.join(WIN_ENV.ProgramFiles, "Antigravity", "Antigravity.exe"),
  ]);
  // 절대 경로면 UNC 경로도 그대로 후보가 된다(옛 거르기는 Windows에서 이를 버렸다).
  const unc = "\\\\server\\share\\Local";
  assert.deepEqual(cliCandidates("agy", "win32", { LOCALAPPDATA: unc }, WIN_HOME), [
    path.win32.join(unc, "agy", "bin", "agy.exe"),
    path.win32.join(unc, "Antigravity", "agy.exe"),
  ]);
});

// 공급자 파일의 명령 인자 함수는 chat-argv.js의 검사(assertSafeArgv)를 거치지 않고도 부를 수 있다.
// 함수 자체가 workspace-write에서 autoApprove일 때만 위험 우회 플래그를 붙이는지 본다.
test("공급자 명령 인자는 workspace-write에서 autoApprove일 때만 위험 우회 플래그를 붙인다", () => {
  const builders = { claude: claude.claudeArgv, codex: codex.codexArgv, agy: agy.agyArgv };
  for (const [id, build] of Object.entries(builders)) {
    for (const permissionMode of ["chat", "workspace-read", "workspace-write"]) {
      for (const autoApprove of [false, true]) {
        // CLI 모드 agy는 대화만 방에서 부르지 않으므로 인자를 만들지 않고 막는다(providers/agy.js).
        if (id === "agy" && permissionMode === "chat") {
          assert.throws(() => build({ permissionMode, workspace: "D:\\work", autoApprove }), /API 모드에서만/);
          continue;
        }
        const argv = build({ permissionMode, workspace: "D:\\work", autoApprove, imagePaths: [], attachmentsDir: null, hasPathDeliveries: false });
        const flags = argv.filter((arg) => /dangerously/i.test(arg));
        const expected = permissionMode === "workspace-write" && autoApprove ? 1 : 0;
        assert.equal(flags.length, expected, id + " " + permissionMode + " autoApprove=" + autoApprove + ": " + flags.join(" "));
      }
    }
  }
});

// 탐지 서비스와 AGY 모델 조회가 같은 시간 제한을 쓰도록 한 곳(probe-limits.js)에서만 정한다(4-2 검수).
test("탐지 시간 제한은 probe-limits.js 한 곳에서만 정한다", () => {
  const declared = jsFilesUnder("src").filter((file) => /\b(?:const|let|var)\s+(?:MODEL_)?PROBE_TIMEOUT_MS\s*=\s*\d/.test(readSource(file)));
  assert.deepEqual(declared, ["src/providers/probe-limits.js"]);
});
