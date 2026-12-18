const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const {
  buildAgentInvocation,
  assertSafeArgv,
  INLINE_TEXT_LIMIT,
  minPermissionMode,
  agentRunEnv,
} = require("../src/chat/chat-argv");

// Claude -p는 stdin이 닫힌 채 마지막 턴이 끝나면 남은 백그라운드 작업을 10분까지만 기다리고 멈춘다. Agora는 늘 stdin을
// 닫으므로, 서브에이전트에 일을 맡긴 실행이 10분 뒤 끊겼다(2026-11-20 확인). Claude 실행에는 끝날 때까지 기다리게 한다.
test("Claude 실행만 백그라운드 작업 대기 상한을 풀고, 사용자가 정한 값은 덮지 않는다", () => {
  assert.deepEqual(agentRunEnv({ providerId: "claude", env: {} }), { CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" });
  assert.deepEqual(agentRunEnv({ providerId: "claude", questionToolAttached: true, env: {} }), {
    MCP_TOOL_TIMEOUT: "2100000",
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0",
  });
  // 사용자가 직접 정한 값(대소문자가 달라도 Windows에서는 같은 변수)은 상위 환경 그대로 간다.
  assert.equal(agentRunEnv({ providerId: "claude", env: { CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "1800000" } }), null);
  assert.equal(agentRunEnv({ providerId: "claude", env: { claude_code_print_bg_wait_ceiling_ms: "60000" } }), null);
  assert.deepEqual(agentRunEnv({ providerId: "claude", questionToolAttached: true, env: { CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0" } }), {
    MCP_TOOL_TIMEOUT: "2100000",
  });
  // 빈 값은 CLI가 설정하지 않은 것으로 읽으므로(기본 10분) 없는 것으로 보고 채운다.
  assert.deepEqual(agentRunEnv({ providerId: "claude", env: { CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: " " } }), {
    CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: "0",
  });
  // 다른 CLI에는 더하지 않는다.
  assert.equal(agentRunEnv({ providerId: "codex", questionToolAttached: true, env: {} }), null);
  assert.equal(agentRunEnv({ providerId: "agy", env: {}, platform: "linux" }), null);
});

// Windows의 agy는 자동 업데이트 확인이 숨겨 띄운 실행에서도 자기 콘솔 창을 연다(CodePet 4d63ced).
test("Windows의 AGY 실행만 자동 업데이트 확인을 끄고, 사용자가 켜 둔 값도 덮는다", () => {
  const update = { AGY_CLI_DISABLE_AUTO_UPDATE: "true" };
  assert.deepEqual(agentRunEnv({ providerId: "agy", env: {}, platform: "win32" }), update);
  assert.deepEqual(agentRunEnv({ providerId: "agy", env: { AGY_CLI_DISABLE_AUTO_UPDATE: "false" }, platform: "win32" }), update);
  assert.equal(agentRunEnv({ providerId: "agy", env: {}, platform: "darwin" }), null);
  assert.equal(agentRunEnv({ providerId: "codex", env: {}, platform: "win32" }), null);
  assert.equal(agentRunEnv({ providerId: "claude", env: {}, platform: "win32" }).AGY_CLI_DISABLE_AUTO_UPDATE, undefined);
});

const CHAT_CWD = "C:\\Users\\u\\.agora\\runtime\\chat";
const WORKSPACE = "D:\\work\\my project";
const ATTACH_DIR = "C:\\Users\\u\\.agora\\sessions\\s1\\attachments";

function provider(id, overrides = {}) {
  const permissions = {
    claude: {
      chat: { supported: true, enforcement: "tool-policy" },
      "workspace-read": { supported: true, enforcement: "tool-policy" },
      "workspace-write": { supported: true, enforcement: "tool-policy" },
    },
    codex: {
      chat: { supported: true, enforcement: "sandbox" },
      "workspace-read": { supported: true, enforcement: "sandbox" },
      "workspace-write": { supported: true, enforcement: "sandbox" },
    },
    agy: {
      chat: { supported: true, enforcement: "sandbox" },
      "workspace-read": { supported: true, enforcement: "sandbox" },
      "workspace-write": { supported: true, enforcement: "sandbox" },
    },
  }[id];
  return { id, name: id, status: "cli", permissions, ...overrides };
}

function build(id, input = {}) {
  return buildAgentInvocation({
    provider: provider(id),
    chatCwd: CHAT_CWD,
    ...input,
  });
}

test("권한 상한은 낮은 쪽으로 정해진다", () => {
  assert.equal(minPermissionMode("workspace-write", "workspace-read"), "workspace-read");
  assert.equal(minPermissionMode("chat", "workspace-write"), "chat");
});

// 대화 모드는 파일·셸 도구를 전부 막되, 스킬 지시문을 불러오는 Skill 도구만 연다.
// grill-me처럼 대화만으로 도는 스킬을 "X 스킬 써 줘"로 부를 수 있어야 한다.
test("claude chat 모드: Skill 외 도구 차단 + strict mcp + stream-json", () => {
  const result = build("claude");
  assert.equal(result.ok, true);
  assert.equal(result.cwd, CHAT_CWD);
  const argv = result.argv;
  const toolsIndex = argv.indexOf("--tools");
  assert.ok(toolsIndex >= 0);
  assert.equal(argv[toolsIndex + 1], "Skill");
  assert.ok(argv.includes("--strict-mcp-config"));
  assert.ok(argv.includes("--no-session-persistence"));
  assert.deepEqual(argv.slice(argv.indexOf("--output-format"), argv.indexOf("--output-format") + 2), [
    "--output-format",
    "stream-json",
  ]);
  assert.equal(result.enforcement, "tool-policy");
});

test("일반 채팅 provider invocation은 Professional 단계 cap 없이 기존 chat 계약을 사용한다", () => {
  const result = build("codex", { permissionMode: "chat" });
  assert.equal(result.ok, true);
  assert.equal(result.argv[result.argv.indexOf("--sandbox") + 1], "read-only");
  assert.ok(result.argv.includes("--ephemeral"));
  assert.ok(!result.argv.some((arg) => /dangerously|bypass|full-access|full-auto/i.test(arg)));
});

test("claude workspace-read: 읽기 도구 + Skill만 + add-dir", () => {
  const result = build("claude", { permissionMode: "workspace-read", workspace: WORKSPACE });
  assert.equal(result.ok, true);
  assert.equal(result.cwd, WORKSPACE);
  const argv = result.argv;
  const toolsIndex = argv.indexOf("--tools");
  assert.equal(argv[toolsIndex + 1], "Read,Grep,Glob,Skill");
  assert.ok(!argv.includes("--permission-mode"));
  const addDirIndex = argv.indexOf("--add-dir");
  assert.equal(argv[addDirIndex + 1], WORKSPACE);
});

test("claude workspace-write: acceptEdits까지만", () => {
  const result = build("claude", { permissionMode: "workspace-write", workspace: WORKSPACE });
  assert.equal(result.ok, true);
  const argv = result.argv;
  const modeIndex = argv.indexOf("--permission-mode");
  assert.equal(argv[modeIndex + 1], "acceptEdits");
});

test("claude 모델/노력 플래그", () => {
  const result = build("claude", { model: "fable", effort: "high" });
  const argv = result.argv;
  assert.equal(argv[argv.indexOf("--model") + 1], "fable");
  assert.equal(argv[argv.indexOf("--effort") + 1], "high");
});

test("default 모델/노력은 플래그를 생략한다", () => {
  const result = build("claude", { model: "default", effort: "default" });
  assert.ok(!result.argv.includes("--model"));
  assert.ok(!result.argv.includes("--effort"));
});

test("codex chat 모드: read-only 샌드박스 + 빈 채팅 cwd + json + ephemeral", () => {
  const result = build("codex", { outputFile: "C:\\tmp\\out.txt" });
  assert.equal(result.ok, true);
  assert.equal(result.cwd, CHAT_CWD);
  const argv = result.argv;
  assert.equal(argv[argv.indexOf("--sandbox") + 1], "read-only");
  assert.ok(argv.includes("--json"));
  assert.ok(argv.includes("--ephemeral"));
  assert.equal(argv[argv.indexOf("-o") + 1], "C:\\tmp\\out.txt");
  assert.ok(!argv.includes("--cd"));
  assert.equal(result.enforcement, "sandbox");
});

test("codex workspace-read/write 매핑", () => {
  const read = build("codex", { permissionMode: "workspace-read", workspace: WORKSPACE });
  assert.equal(read.argv[read.argv.indexOf("--sandbox") + 1], "read-only");
  assert.equal(read.argv[read.argv.indexOf("--cd") + 1], WORKSPACE);

  const write = build("codex", { permissionMode: "workspace-write", workspace: WORKSPACE });
  assert.equal(write.argv[write.argv.indexOf("--sandbox") + 1], "workspace-write");
  assert.equal(write.argv[write.argv.indexOf("--cd") + 1], WORKSPACE);
});

test("codex 모델/노력: --model과 config override", () => {
  const result = build("codex", { model: "gpt-5.3-codex", effort: "high" });
  const argv = result.argv;
  assert.equal(argv[argv.indexOf("--model") + 1], "gpt-5.3-codex");
  assert.equal(argv[argv.indexOf("-c") + 1], "model_reasoning_effort=high");
});

test("어떤 조합에서도 위험 플래그는 생성되지 않는다", () => {
  const providers = ["claude", "codex", "agy"];
  const modes = ["chat", "workspace-read", "workspace-write"];
  for (const id of providers) {
    for (const permissionMode of modes) {
      const result = build(id, {
        permissionMode,
        workspace: WORKSPACE,
        model: "x",
        effort: "high",
      });
      assert.equal(result.ok, true);
      for (const arg of result.argv) {
        assert.ok(!/dangerously|bypass|full-access|full-auto/i.test(arg), `${id}/${permissionMode}: ${arg}`);
      }
    }
  }
  assert.throws(() => assertSafeArgv(["--dangerously-bypass-approvals-and-sandbox"]));
});

test("자동 승인은 workspace-write에서만 프로바이더별 명시 플래그를 쓴다", () => {
  const expected = {
    claude: "--dangerously-skip-permissions",
    codex: "--dangerously-bypass-approvals-and-sandbox",
    agy: "--dangerously-skip-permissions",
  };
  for (const id of Object.keys(expected)) {
    const result = build(id, { permissionMode: "workspace-write", workspace: WORKSPACE, autoApprove: true });
    assert.equal(result.ok, true);
    assert.ok(result.argv.includes(expected[id]));
  }
  assert.equal(build("claude", { autoApprove: true }).ok, false);
});

test("모델 문자열 검증: 셸 특수문자는 거부", () => {
  const bad = build("codex", { model: 'x" & del *' });
  assert.equal(bad.ok, false);
  const badEffort = build("claude", { effort: "high; rm -rf" });
  assert.equal(badEffort.ok, false);
});

test("워크스페이스 없이 workspace 모드를 요구하면 실패", () => {
  const result = build("claude", { permissionMode: "workspace-read" });
  assert.equal(result.ok, false);
  assert.ok(result.error.includes("워크스페이스"));
});

test("agy: cli 상태가 아니면 실행 불가", () => {
  const absent = buildAgentInvocation({
    provider: { id: "agy", name: "Antigravity", status: "gui-only", reason: "설치 안내" },
    chatCwd: CHAT_CWD,
  });
  assert.equal(absent.ok, false);
});

test("agy chat 모드: 대화 전용 설정(--settings) + sandbox + 슬래시 명령 차단", () => {
  const result = build("agy", { model: "gemini-3.1-pro-high", effort: "high" });
  assert.equal(result.ok, true);
  assert.equal(result.cwd, CHAT_CWD);
  const argv = result.argv;
  assert.ok(!argv.includes("-p"));
  assert.equal(result.promptTransport, "argv");
  assert.ok(argv.includes("--sandbox"));
  assert.ok(argv.includes("--disable-slash-commands"));
  // agy 1.5.21에서 읽기·쓰기가 거부 규칙으로 막히고 명령은 묻기 규칙으로 거절되는 것을 확인한 인자 그대로다(providers/agy.js).
  assert.deepEqual(argv, [
    "--sandbox", "--disable-slash-commands", "--output-format", "stream-json", "--print-timeout", "10h",
    "--model", "gemini-3.1-pro-high", "--effort", "high",
    "--settings",
    "{\"agentMode\":\"\",\"toolPermission\":\"request-review\",\"allowNonWorkspaceAccess\":false,\"permissions\":{\"deny\":[\"read_file(*)\",\"write_file(*)\",\"command(*)\"]}}",
  ]);
  assert.ok(!argv.includes("--mode") && !argv.includes("--add-dir"));
  assert.equal(argv[argv.indexOf("--model") + 1], "gemini-3.1-pro-high");
  assert.equal(argv[argv.indexOf("--effort") + 1], "high");
  assert.equal(result.enforcement, "sandbox");
});

test("agy Claude/GPT 고정 모델에는 --effort를 붙이지 않는다", () => {
  const agy = provider("agy", {
    modelOptions: [
      // 이전 capability cache처럼 잘못된 effort 목록이 들어와도 실행하지 않는다.
      { id: "claude-sonnet-4-6", efforts: ["default", "low", "medium", "high"] },
      { id: "claude-opus-4-6-thinking", efforts: ["default", "low", "medium", "high"] },
      { id: "gpt-oss-120b-medium", efforts: ["default", "low", "medium", "high"] },
      { id: "gemini-3.6-flash-high", efforts: ["high"] },
    ],
  });
  for (const model of ["claude-sonnet-4-6", "claude-opus-4-6-thinking", "gpt-oss-120b-medium"]) {
    const result = buildAgentInvocation({
      provider: agy,
      chatCwd: CHAT_CWD,
      model,
      effort: "medium",
    });
    assert.equal(result.ok, true);
    assert.ok(!result.argv.includes("--effort"), model);
  }
  const gemini = buildAgentInvocation({
    provider: agy,
    chatCwd: CHAT_CWD,
    model: "gemini-3.6-flash-high",
    effort: "high",
  });
  assert.equal(gemini.argv[gemini.argv.indexOf("--effort") + 1], "high");
});

test("agy workspace 모드 매핑: read는 읽기 전용 설정(--settings), write는 accept-edits까지만", () => {
  const read = build("agy", { permissionMode: "workspace-read", workspace: WORKSPACE });
  assert.equal(read.ok, true);
  assert.equal(read.cwd, WORKSPACE);
  // agy 1.5.21에서 실제로 쓰기·고치기·명령이 막히고 읽기는 되는 것을 확인한 인자 그대로다(providers/agy.js의 기록).
  // --mode plan은 막는 장치가 아니라 붙이지 않는다.
  assert.deepEqual(read.argv, [
    "--sandbox", "--disable-slash-commands", "--output-format", "stream-json", "--print-timeout", "10h",
    "--add-dir", WORKSPACE,
    "--settings",
    "{\"agentMode\":\"\",\"toolPermission\":\"request-review\",\"allowNonWorkspaceAccess\":false,\"permissions\":{\"deny\":[\"write_file(*)\",\"command(*)\"]}}",
  ]);
  assert.ok(!read.argv.includes("--mode"));
  assert.equal(read.promptTransport, "argv", "설정 JSON과 프롬프트는 셸을 거치지 않는 인자 배열로 간다");

  const write = build("agy", { permissionMode: "workspace-write", workspace: WORKSPACE });
  assert.equal(write.argv[write.argv.indexOf("--mode") + 1], "accept-edits");
  assert.ok(write.argv.includes("--sandbox"));
  assert.ok(!write.argv.some((arg) => /dangerously/.test(arg)));
});

test("agy 첨부 전달: 이미지는 항상 불가, 파일은 workspace 모드에서만 경로", () => {
  const image = { id: "a1", name: "shot.png", mime: "image/png", size: 100, path: "C:\\p\\a1.png", kind: "image" };
  const doc = { id: "a2", name: "big.bin", mime: "application/octet-stream", size: 500000, path: "C:\\p\\a2.bin", kind: "binary" };

  const chat = build("agy", { attachments: [image, doc] });
  assert.deepEqual(chat.deliveries.map((d) => d.method), ["unsupported", "unsupported"]);

  const ws = build("agy", {
    permissionMode: "workspace-read",
    workspace: WORKSPACE,
    attachmentsDir: ATTACH_DIR,
    attachments: [image, doc],
  });
  assert.deepEqual(ws.deliveries.map((d) => d.method), ["unsupported", "path"]);
  const addDirs = ws.argv
    .map((arg, index) => (arg === "--add-dir" ? ws.argv[index + 1] : null))
    .filter(Boolean);
  assert.ok(addDirs.includes(ATTACH_DIR));
});

test("첨부 전달 방식: codex 이미지 native, claude chat 모드 이미지는 unsupported", () => {
  const image = { id: "a1", name: "shot.png", mime: "image/png", size: 1000, path: "C:\\p\\a1.png", kind: "image" };
  const bigBinary = { id: "a2", name: "data.bin", mime: "application/octet-stream", size: 500000, path: "C:\\p\\a2.bin", kind: "binary" };
  const smallText = { id: "a3", name: "note.txt", mime: "text/plain", size: 100, path: "C:\\p\\a3.txt", kind: "text" };

  const codexResult = build("codex", { attachments: [image, bigBinary, smallText] });
  assert.deepEqual(
    codexResult.deliveries.map((d) => d.method),
    ["native-image", "path", "inline"]
  );
  assert.equal(codexResult.argv[codexResult.argv.indexOf("--image") + 1], "C:\\p\\a1.png");

  const claudeChat = build("claude", { attachments: [image, bigBinary, smallText] });
  assert.deepEqual(
    claudeChat.deliveries.map((d) => d.method),
    ["unsupported", "unsupported", "inline"]
  );

  const claudeRead = build("claude", {
    permissionMode: "workspace-read",
    workspace: WORKSPACE,
    attachmentsDir: ATTACH_DIR,
    attachments: [image, bigBinary],
  });
  assert.deepEqual(
    claudeRead.deliveries.map((d) => d.method),
    ["path", "path"]
  );
  // 경로 전달이 있을 때만 첨부 디렉터리가 add-dir에 포함된다.
  const addDirs = claudeRead.argv
    .map((arg, index) => (arg === "--add-dir" ? claudeRead.argv[index + 1] : null))
    .filter(Boolean);
  assert.ok(addDirs.includes(ATTACH_DIR));
});

test("인라인 한도보다 큰 텍스트는 인라인되지 않는다", () => {
  const bigText = {
    id: "t1",
    name: "big.txt",
    mime: "text/plain",
    size: INLINE_TEXT_LIMIT + 1,
    path: "C:\\p\\t1.txt",
    kind: "text",
  };
  const result = build("claude", { attachments: [bigText] });
  assert.equal(result.deliveries[0].method, "unsupported");
});

// AGY는 gemini 모델을 노력 단계마다 다른 id로 받습니다. 화면에서는 한 줄로 접어
// 보여 주므로, 실제 호출 때 CLI가 아는 변형 id로 되돌아가는지 확인합니다.
test("AGY 접힌 gemini 모델은 노력에 맞는 변형 id로 호출된다", () => {
  const modelOptions = [
    {
      id: "gemini-3.7-flash",
      label: "Gemini 3.7 Flash",
      efforts: ["low", "medium", "high"],
      effortModels: {
        low: "gemini-3.7-flash-low",
        medium: "gemini-3.7-flash-medium",
        high: "gemini-3.7-flash-high",
      },
    },
    { id: "gemini-3.1-pro", label: "Gemini 3.1 Pro", efforts: ["low", "high"],
      effortModels: { low: "gemini-3.1-pro-low", high: "gemini-3.1-pro-high" } },
    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6 (Thinking)", efforts: [] },
  ];

  const call = (model, effort) => buildAgentInvocation({
    provider: { ...provider("agy"), modelOptions },
    chatCwd: CHAT_CWD,
    permissionMode: "chat",
    model,
    effort,
  });

  const high = call("gemini-3.7-flash", "high");
  assert.equal(high.ok, true);
  assert.equal(high.argv[high.argv.indexOf("--model") + 1], "gemini-3.7-flash-high");
  assert.equal(high.argv[high.argv.indexOf("--effort") + 1], "high");

  const low = call("gemini-3.7-flash", "low");
  assert.equal(low.argv[low.argv.indexOf("--model") + 1], "gemini-3.7-flash-low");
  assert.equal(low.argv[low.argv.indexOf("--effort") + 1], "low");

  // 그 모델에 없는 단계를 받아도 CLI가 모르는 접힌 id를 넘기지 않습니다.
  const noMedium = call("gemini-3.1-pro", "medium");
  assert.match(noMedium.argv[noMedium.argv.indexOf("--model") + 1], /^gemini-3\.1-pro-(low|high)$/);

  // 고정 변형 모델은 접히지 않고 --effort도 붙지 않습니다.
  const fixed = call("claude-sonnet-4-6", "high");
  assert.equal(fixed.argv[fixed.argv.indexOf("--model") + 1], "claude-sonnet-4-6");
  assert.equal(fixed.argv.includes("--effort"), false);
});

// agy 1.5.11의 Gemini 4 Neon은 -xhigh 변형도 받는다. CLI는 변형 id와 같은 단계의 --effort만
// 함께 받으므로(--model gemini-4-neon-high --effort xhigh는 오류) 둘이 늘 같은 단계여야 한다.
test("AGY 접힌 Neon 모델은 xhigh를 고르면 -xhigh 변형 id와 --effort xhigh로 호출된다", () => {
  const variants = (base, efforts) => Object.fromEntries(efforts.map((effort) => [effort, `${base}-${effort}`]));
  const modelOptions = [
    { id: "gemini-4-neon", label: "gemini-4-neon", efforts: ["low", "medium", "high", "xhigh"],
      effortModels: variants("gemini-4-neon", ["low", "medium", "high", "xhigh"]) },
    { id: "gemini-4-argon", label: "gemini-4-argon", efforts: ["low", "medium", "high"],
      effortModels: variants("gemini-4-argon", ["low", "medium", "high"]) },
  ];
  const call = (model, effort) => buildAgentInvocation({
    provider: { ...provider("agy"), modelOptions },
    chatCwd: CHAT_CWD,
    permissionMode: "chat",
    model,
    effort,
  });
  const option = (result, flag) => result.argv[result.argv.indexOf(flag) + 1];

  const xhigh = call("gemini-4-neon", "xhigh");
  assert.equal(xhigh.ok, true);
  assert.equal(option(xhigh, "--model"), "gemini-4-neon-xhigh");
  assert.equal(option(xhigh, "--effort"), "xhigh");

  // xhigh가 없는 모델은 있는 단계의 변형으로 떨어지고, 어긋나는 --effort xhigh는 붙지 않는다.
  const argon = call("gemini-4-argon", "xhigh");
  assert.equal(option(argon, "--model"), "gemini-4-argon-medium");
  assert.equal(argon.argv.includes("--effort"), false);
});

// agy 1.2.x의 Claude 5.5도 노력마다 변형 id(claude-opus-5-5-high)를 따로 보고한다.
// 단계는 변형 id가 정하므로 --effort를 따로 붙이지 않는다. 변형 id와 다른 --effort를
// 함께 주면 CLI가 오류로 끝난다(agy 1.2.16: claude-opus-5-5-low + --effort high).
test("AGY 접힌 Claude 5.5 모델은 고른 노력의 변형 id로 호출되고 --effort는 붙지 않는다", () => {
  const variants = (base) => ({
    low: `${base}-low`,
    medium: `${base}-medium`,
    high: `${base}-high`,
  });
  const modelOptions = [
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", efforts: ["low", "medium", "high"], effortModels: variants("claude-opus-5-5") },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"], effortModels: variants("claude-sonnet-5-5") },
    { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (중간)", efforts: [] },
  ];
  const call = (model, effort) => buildAgentInvocation({
    provider: { ...provider("agy"), modelOptions },
    chatCwd: CHAT_CWD,
    permissionMode: "chat",
    model,
    effort,
  });
  const modelArg = (result) => result.argv[result.argv.indexOf("--model") + 1];

  for (const base of ["claude-opus-5-5", "claude-sonnet-5-5"]) {
    for (const effort of ["low", "medium", "high"]) {
      const result = call(base, effort);
      assert.equal(result.ok, true);
      assert.equal(modelArg(result), `${base}-${effort}`);
      assert.equal(result.argv.includes("--effort"), false, `${base} ${effort}`);
    }
    // 노력을 고르지 않았거나 그 모델에 없는 단계는 변형 id가 중간으로 정한다.
    assert.equal(modelArg(call(base, "default")), `${base}-medium`);
    assert.equal(modelArg(call(base, "xhigh")), `${base}-medium`);
  }

  // 고정 모델은 노력을 골라도 그대로 호출된다.
  const fixed = call("gpt-oss-120b-medium", "high");
  assert.equal(modelArg(fixed), "gpt-oss-120b-medium");
  assert.equal(fixed.argv.includes("--effort"), false);
});

// 아래는 AIG 아틀리에 21ab9e68에서 옮긴 시험이다(handoff 2026-10-15 A1).
// 승인 카드에서 폴더 요청을 승인하면 모든 확인을 끄지 않고 그 폴더만 더 연다(승인 범위 A안).
test("승인한 폴더는 쓰기 권한에서만 --add-dir로 더 열고, 위험 플래그를 붙이지 않는다", () => {
  // 어느 OS에서 돌려도 절대 경로가 되게 만든다.
  const granted = path.resolve("outside", "notes");
  for (const id of ["claude", "codex", "agy"]) {
    const result = build(id, { permissionMode: "workspace-write", workspace: WORKSPACE, extraDirs: [granted] });
    assert.equal(result.ok, true, result.error);
    const index = result.argv.lastIndexOf("--add-dir");
    assert.equal(result.argv[index + 1], granted, `${id}는 승인한 폴더를 연다`);
    assert.ok(!result.argv.some((arg) => /dangerously|bypass/.test(arg)), `${id}는 모든 확인을 끄지 않는다`);
  }
  assert.equal(build("claude", { permissionMode: "workspace-read", workspace: WORKSPACE, extraDirs: [granted] }).ok, false);
  assert.equal(build("agy", { permissionMode: "workspace-write", workspace: WORKSPACE, extraDirs: ["relative/dir"] }).ok, false);
});

test("만든 명령 인자에 권한 우회 값이 들어가면 안전 검사가 실행 전에 막는다", () => {
  // 모델·노력 이름은 허용 문자 검사를 지나도, 인자 자리에서 권한 우회 값이 되면 던진다(fail-closed).
  for (const id of ["claude", "codex", "agy"]) {
    assert.throws(() => build(id, { model: "bypassPermissions" }), /금지된/, id);
  }
  // 노력이 --effort 값 자리에 놓이는 공급자도 같다(Codex는 -c 설정값 안에 들어가 우회 값이 아니다).
  for (const id of ["claude", "agy"]) {
    assert.throws(() => build(id, { effort: "dangerouslyHigh" }), /금지된/, id);
  }
});

