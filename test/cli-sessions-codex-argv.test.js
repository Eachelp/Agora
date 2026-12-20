"use strict";

// CLI 세션 이어받기(4단계 G)의 Codex 인자. codex exec resume에는 --sandbox·--cd·--add-dir·--color가 없다: 권한은 -c sandbox_mode로 매 차례 다시 걸고, 작업 폴더는 프로세스 cwd가 정한다.

const test = require("node:test");
const assert = require("node:assert/strict");

const { codexArgv, definition } = require("../src/providers/codex");
const { buildAgentInvocation } = require("../src/chat/chat-argv");
const { quoteArgForShell } = require("../src/chat/chat-agent-runner");
const { SERVER_KEY, TOOL_NAME } = require("../src/chat/user-question-run");

const SESSION = "6b33e44c-41a4-4692-a633-2f52c6b99a41";

// ---- 인자: 세 경우(없음/새 기록/이어받기) x 권한 네 경우 ----

const base = { model: "gpt-6-luna", effort: "high", outputFile: "O.txt", imagePaths: ["I.png"], workspace: "W" };
const head = ["-o", "O.txt", "--model", "gpt-6-luna", "-c", "model_reasoning_effort=high", "--image", "I.png"];
const CASES = [
  ["chat", { permissionMode: "chat" }, ["--sandbox", "read-only"], ["-c", 'sandbox_mode="read-only"']],
  ["workspace-read", { permissionMode: "workspace-read" }, ["--sandbox", "read-only", "--cd", "W"], ["-c", 'sandbox_mode="read-only"']],
  ["write", { permissionMode: "workspace-write" }, ["--sandbox", "workspace-write", "--cd", "W"], ["-c", 'sandbox_mode="workspace-write"']],
  ["write+autoApprove", { permissionMode: "workspace-write", autoApprove: true }, ["--dangerously-bypass-approvals-and-sandbox", "--cd", "W"], ["--dangerously-bypass-approvals-and-sandbox"]],
];

test("Codex 인자 세 경우: 없음은 지금과 같은 --ephemeral 새 실행, 새 기록은 --ephemeral만 빠지고, 이어받기는 resume 인자다", () => {
  for (const [label, input, newPermission, resumePermission] of CASES) {
    const none = ["exec", "-", "--skip-git-repo-check", "--ephemeral", "--color", "never", "--json", ...head, ...newPermission];
    assert.deepEqual(codexArgv({ ...base, ...input }), none, `${label}: 없음`);
    assert.deepEqual(codexArgv({ ...base, ...input, cliSession: null }), none, `${label}: null`);

    const fresh = none.filter((arg) => arg !== "--ephemeral");
    assert.deepEqual(codexArgv({ ...base, ...input, cliSession: { resumeId: null } }), fresh, `${label}: 새 기록`);

    const resumed = codexArgv({ ...base, ...input, cliSession: { resumeId: SESSION } });
    assert.deepEqual(resumed, ["exec", "resume", "--skip-git-repo-check", "--json", ...head, ...resumePermission, SESSION, "-"], `${label}: 이어받기`);
    for (const forbidden of ["--sandbox", "--cd", "--add-dir", "--color", "--ephemeral"]) {
      assert.ok(!resumed.includes(forbidden), `${label}: 이어받기 인자에 ${forbidden}이 없다`);
    }
  }
});

test("Codex 이어받기 인자: 모델·노력·이미지·출력 파일이 없으면 그만큼 빠지고, 권한은 늘 매 차례 다시 건다", () => {
  assert.deepEqual(
    codexArgv({ permissionMode: "chat", workspace: null, imagePaths: [], cliSession: { resumeId: SESSION } }),
    ["exec", "resume", "--skip-git-repo-check", "--json", "-c", 'sandbox_mode="read-only"', SESSION, "-"],
  );
  // 승인한 폴더(--add-dir)는 이어받기로 열 수 없어 싣지 않는다(그런 차례는 이어받지 않는다: cli-sessions-codex.test.js).
  const write = { ...base, permissionMode: "workspace-write", cliSession: { resumeId: SESSION } };
  assert.deepEqual(codexArgv({ ...write, extraDirs: ["D:/granted"] }), codexArgv(write));
  // 권한 모드가 같아도 이어받을 때마다 인자에 권한이 든다(지문이 권한을 담아도 이중으로 거는 것이 규칙이다).
  const twice = [1, 2].map(() => codexArgv({ ...base, permissionMode: "workspace-write", cliSession: { resumeId: SESSION } }));
  assert.deepEqual(twice[0], twice[1]);
  assert.ok(twice[0].includes('sandbox_mode="workspace-write"'));
});

test("명령 조립을 지나도 같다: 이어받는 Codex 인자도 안전 검사를 통과하고, 자동 승인 플래그는 자동 승인일 때만 간다", () => {
  const record = { id: "codex", name: "Codex", status: "cli", commandPath: "codex", needsShell: false, modelOptions: [], permissions: definition.permissions };
  const build = (permissionMode, autoApprove = false) => buildAgentInvocation({
    provider: record, permissionMode, workspace: "W:/work", chatCwd: "C:/chat", autoApprove, cliSession: { resumeId: SESSION },
  });
  assert.ok(build("workspace-write", true).argv.includes("--dangerously-bypass-approvals-and-sandbox"));
  assert.ok(!build("workspace-write").argv.some((arg) => /dangerously/.test(arg)));
  assert.ok(build("chat").argv.includes('sandbox_mode="read-only"'));
  assert.equal(build("chat").stdinPrompt, true, "프롬프트는 이어받아도 표준 입력으로 간다");
  assert.equal(buildAgentInvocation({ provider: record, permissionMode: "chat", chatCwd: "C:/chat", cliSession: { resumeId: `${SESSION}; calc` } }).ok, false);
});

test("이어받는 실행의 cwd는 처음 실행과 같다(chat은 채팅 작업 폴더, 읽기·쓰기는 프로젝트 작업 폴더)", () => {
  const record = { id: "codex", name: "Codex", status: "cli", commandPath: "codex", needsShell: false, modelOptions: [], permissions: definition.permissions };
  for (const [permissionMode, expected] of [["chat", "C:/chat"], ["workspace-read", "W:/work"], ["workspace-write", "W:/work"]]) {
    const run = (cliSession) => buildAgentInvocation({ provider: record, permissionMode, workspace: "W:/work", chatCwd: "C:/chat", cliSession });
    const first = run({ resumeId: null });
    assert.equal(first.cwd, expected, `${permissionMode}: 처음 실행`);
    assert.equal(run({ resumeId: SESSION }).cwd, first.cwd, `${permissionMode}: 이어받기`);
    assert.equal(run(undefined).cwd, first.cwd, `${permissionMode}: 지금의 새 실행`);
    // --cd를 쓰는 처음 실행은 프로세스 cwd와 같은 폴더를 가리킨다. 이어받기는 --cd를 줄 수 없어 프로세스 cwd가 그 일을 한다.
    if (permissionMode !== "chat") assert.equal(first.argv[first.argv.indexOf("--cd") + 1], first.cwd);
  }
});

test("질문 도구가 붙는 이어받기는 -c mcp_servers 인자가 위치 인자(세션 id, -) 뒤에 온다. 셸 래퍼(.cmd)는 따옴표를 벗겨 sandbox_mode=read-only로 넘긴다", () => {
  const record = { id: "codex", name: "Codex", status: "cli", commandPath: "codex", needsShell: false, modelOptions: [], permissions: definition.permissions };
  const question = { server: { command: "node", args: ["q.js"] }, serverKey: SERVER_KEY, toolName: TOOL_NAME };
  const input = { provider: record, permissionMode: "chat", chatCwd: "C:/chat", cliSession: { resumeId: SESSION } };
  const plain = buildAgentInvocation(input);
  const asked = buildAgentInvocation({ ...input, userQuestion: question });
  assert.equal(asked.questionToolAttached, true);
  assert.deepEqual(asked.argv.slice(0, plain.argv.length), plain.argv);
  assert.deepEqual(plain.argv.slice(-2), [SESSION, "-"]);
  assert.equal(asked.argv[plain.argv.length], "-c", "질문 도구 인자는 위치 인자 뒤에 붙는다");
  // 셸 래퍼 경로에는 질문 도구가 붙지 않고, 권한 인자는 따옴표가 벗겨진 채 하나의 인자로 간다.
  const shell = buildAgentInvocation({ ...input, provider: { ...record, needsShell: true }, userQuestion: question });
  assert.equal(shell.questionToolAttached, false);
  assert.deepEqual(shell.argv, plain.argv);
  assert.equal(quoteArgForShell('sandbox_mode="read-only"'), '"sandbox_mode=read-only"');
});
