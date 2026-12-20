"use strict";

// 4단계 G(CLI 세션 이어받기)의 실행 인자: Claude 인자는 세 상태다. 늘 새 실행(지금과 같다), 새 세션을 남기는 실행, 세션을 이어받는 실행.
// 이어받기 대상이 아닌 차례(토론·지휘·작업자·기록 담당·승인 뒤 재실행)와 끈 설정은 늘 첫째 상태라 사용자 CLI 기록에 아무것도 남지 않는다.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { claudeArgv } = require("../src/providers/claude");
const { buildAgentInvocation } = require("../src/chat/chat-argv");
const { ChatStore } = require("../src/chat/chat-store");
const { createRunAgent } = require("../src/chat/ipc/run-agent");

const SESSION = "6b33e44c-41a4-4692-a633-2f52c6b99a41";

test("Claude 인자 세 상태: 새 실행은 지금과 같고, 새 세션은 기록을 남기고, 이어받기는 --resume을 더한다", () => {
  const base = { permissionMode: "chat", workspace: null, model: "haiku", effort: "low" };
  const ephemeral = claudeArgv(base);
  assert.equal(ephemeral[1], "--no-session-persistence", "아무것도 안 주면 지금과 같은 인자");
  assert.deepEqual(claudeArgv({ ...base, cliSession: null }), ephemeral);

  const fresh = claudeArgv({ ...base, cliSession: { resumeId: null } });
  assert.ok(!fresh.includes("--no-session-persistence"), "새 세션은 기록을 남긴다");
  assert.ok(!fresh.includes("--resume"));
  assert.deepEqual(fresh, ephemeral.filter((arg) => arg !== "--no-session-persistence"), "나머지 인자는 그대로");

  const resumed = claudeArgv({ ...base, cliSession: { resumeId: SESSION } });
  assert.deepEqual(resumed.slice(0, 3), ["-p", "--resume", SESSION]);
  assert.ok(!resumed.includes("--no-session-persistence"));
  assert.deepEqual(resumed.filter((arg, index) => index < 1 || index > 2), fresh, "이어받아도 권한·도구 인자는 매번 다시 건다");
});

test("이어받을 세션 id는 UUID 모양만 인자로 간다", () => {
  const record = {
    id: "claude",
    name: "Claude",
    status: "cli",
    commandPath: "claude",
    needsShell: false,
    modelOptions: [],
    permissions: { chat: { supported: true, enforcement: "tool-policy" } },
  };
  const build = (cliSession) => buildAgentInvocation({ provider: record, permissionMode: "chat", chatCwd: "C:/chat", cliSession });
  assert.ok(build({ resumeId: SESSION }).argv.includes(SESSION));
  assert.ok(build({ resumeId: null }).ok);
  assert.ok(build().argv.includes("--no-session-persistence"));
  for (const bad of ["abc", `${SESSION}; calc`, "--dangerously-skip-permissions", `${SESSION}\n`, 42]) {
    const built = build({ resumeId: bad });
    assert.equal(built.ok, false, String(bad));
  }
  // 세션 인자를 모르는 공급자(AGY)는 계획이 와도 늘 지금과 같다. Codex는 test/cli-sessions-codex.test.js가 맡는다.
  const agy = { ...record, id: "agy", name: "AGY", permissions: { "workspace-read": { supported: true, enforcement: "sandbox" } } };
  const plain = buildAgentInvocation({ provider: agy, permissionMode: "workspace-read", workspace: "C:/work", chatCwd: "C:/chat" }).argv;
  const withPlan = buildAgentInvocation({ provider: agy, permissionMode: "workspace-read", workspace: "C:/work", chatCwd: "C:/chat", cliSession: { resumeId: SESSION } }).argv;
  assert.deepEqual(withPlan, plain);
  assert.ok(!withPlan.includes("--resume") && !withPlan.includes(SESSION));
});

function runAgentWith({ root, lines, runResult = { ok: true, text: "완료" } }) {
  const store = new ChatStore({ root }).init();
  const session = store.createSession({ title: "이어받기" });
  const record = {
    id: "claude",
    name: "Claude",
    status: "cli",
    commandPath: "claude",
    needsShell: false,
    modelOptions: [],
    permissions: { chat: { supported: true, enforcement: "tool-policy" } },
  };
  const seen = [];
  const ctx = {
    store,
    ensureCapabilityService: () => ({ getRecord: () => record }),
    canonicalWorkspaceForMeta: () => null,
    resolveHardOutputLimit: () => null,
    options: {},
    harnessAdapter: {
      runTurn: ({ invocation }) => {
        seen.push(invocation);
        for (const line of lines) invocation.parseLine(line);
        return { promise: Promise.resolve(runResult), cancel() {} };
      },
    },
  };
  const runAgent = createRunAgent(ctx).makeRunAgent(session.id);
  const request = (extra = {}) => runAgent({
    agent: { id: "claude", model: "haiku", effort: "low" },
    prompt: "질문",
    runId: "r-1",
    attachments: [],
    emitEvent() {},
    permissionMode: "chat",
    ...extra,
  });
  return { seen, request };
}

test("run-agent: cliSession이 있을 때만 세션 인자를 걸고 출력에서 읽은 id를 결과에 싣는다", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-cli-sessions-"));
  try {
    const lines = [
      JSON.stringify({ type: "system", subtype: "hook_started", session_id: SESSION }),
      JSON.stringify({ type: "system", subtype: "init", session_id: SESSION, model: "claude-haiku-5-5" }),
      JSON.stringify({ type: "result", subtype: "success", session_id: SESSION, result: "완료", is_error: false }),
    ];
    const { seen, request } = runAgentWith({ root, lines });

    const plain = await request().promise;
    assert.ok(seen[0].argv.includes("--no-session-persistence"), "이어받기 대상이 아니면 지금과 같다");
    assert.equal(plain.cliSessionId, undefined);

    const plan = { resume: null, lastMessageId: "m1", fingerprint: "fp" };
    const fresh = await request({ cliSession: plan }).promise;
    assert.ok(!seen[1].argv.includes("--no-session-persistence"));
    assert.equal(fresh.cliSessionId, SESSION);
    assert.deepEqual(fresh.cliSession, { sessionId: SESSION, lastMessageId: "m1", fingerprint: "fp" }, "방이 답을 기록한 뒤 저장할 값");

    const resumed = await request({ cliSession: { ...plan, resume: { sessionId: SESSION, prompt: "차이만" } }, prompt: "전체" }).promise;
    assert.deepEqual(seen[2].argv.slice(0, 3), ["-p", "--resume", SESSION]);
    assert.equal(seen[2].prompt, "차이만");
    assert.equal(resumed.cliSessionId, SESSION);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("run-agent: 출력에 세션 id가 없으면 결과에도 싣지 않는다", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-cli-sessions-"));
  try {
    const { request } = runAgentWith({ root, lines: [JSON.stringify({ type: "result", subtype: "success", result: "완료" })] });
    const result = await request({ cliSession: { resume: null, lastMessageId: "m1", fingerprint: "fp" } }).promise;
    assert.equal(result.cliSessionId, undefined);
    assert.equal(result.cliSession, undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
