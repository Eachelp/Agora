"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { persistInvocationMetrics } = require("../src/chat/chat-ipc");
const { MAX_RUN_METRIC_FILES, runSummaryLine } = require("../src/chat/chat-run-metrics-store");
const { ChatStore } = require("../src/chat/chat-store");
const { createRunAgent } = require("../src/chat/ipc/run-agent");

function tempStore() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-ipc-metrics-"));
  return {
    root,
    store: {
      runLogsDir(sessionId) {
        return path.join(root, sessionId, "runs");
      },
      runSummaryPath(sessionId) {
        return path.join(root, sessionId, "runs.jsonl");
      },
    },
  };
}

function readSummary(store, sessionId) {
  return fs.readFileSync(store.runSummaryPath(sessionId), "utf8").trim().split("\n").map((line) => JSON.parse(line));
}

test("IPC 실행 경계는 runner의 runMetrics를 세션 metrics 파일로 저장한다", () => {
  const { root, store } = tempStore();
  try {
    const persisted = persistInvocationMetrics({
      store,
      sessionId: "session-1",
      runId: "run-1",
      agent: { id: "claude", model: "claude-model", effort: "high" },
      result: {
        runMetrics: {
          startedAt: 100,
          finishedAt: 400,
          promptChars: 1200,
          stdoutBytes: 300,
          captureTruncated: false,
          approvalRequired: false,
          ok: true,
          stopReason: "COMPLETED",
          commands: { total: 2, failed: 0, truncated: 0 },
          tools: {
            started: 5,
            finished: 5,
            failed: 0,
            truncated: 0,
            outputBytes: 900,
            uniqueTargets: 2,
            repeatedCalls: 3,
            maxRepeatCount: 2,
          },
          exploration: { status: "NORMAL", reason: null },
        },
      },
    });

    assert.equal(persisted, true);
    const file = path.join(store.runLogsDir("session-1"), "run-1.metrics.json");
    assert.equal(fs.existsSync(file), true);
    const metrics = JSON.parse(fs.readFileSync(file, "utf8"));
    assert.equal(metrics.invocationId, "run-1");
    assert.equal(metrics.provider, "claude");
    assert.equal(metrics.model, "claude-model");
    assert.equal(metrics.effort, "high");
    assert.equal(metrics.stage, null);
    assert.equal(metrics.durationMs, 300);
    assert.equal(metrics.commands.total, 2);
    assert.equal(metrics.tools.started, 5);
    // 지우지 않는 실행 요약(runs.jsonl)에도 한 줄이 남는다. 보통 차례라 오케스트레이션 칸은 비어 있다.
    assert.deepEqual(readSummary(store, "session-1"), [{
      schemaVersion: 1,
      runId: "run-1",
      retryOf: null,
      agentId: "claude",
      model: "claude-model",
      effort: "high",
      resolvedModel: null,
      orchestration: null,
      startedAt: 100,
      finishedAt: 400,
      durationMs: 300,
      userWaitingMs: null,
      modelDurationMs: null,
      tokens: null,
      ok: true,
      stopReason: "COMPLETED",
    }]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("실행 요약은 지휘·작업자 차례의 역할·라운드·단계와 토큰, 사용자 대기, 실제 모델을 남긴다", () => {
  const { root, store } = tempStore();
  try {
    const tokens = { inputTokens: 10, cacheReadTokens: 200, cacheWriteTokens: 30, outputTokens: 40, reasoningTokens: 5, costUsd: 0.12 };
    persistInvocationMetrics({
      store,
      sessionId: "s",
      runId: "r1",
      agent: { id: "codex", model: "gpt-x", effort: "xhigh" },
      orchestration: { id: "o-1", role: "worker", round: 2, stage: 1, stageTotal: 3 },
      result: {
        resolvedModel: "gpt-x-2026",
        runMetrics: { startedAt: 1000, finishedAt: 61000, userWaitingMs: 20000, ok: false, stopReason: "TIMED_OUT", tokens },
      },
    });
    persistInvocationMetrics({
      store,
      sessionId: "s",
      runId: "r2",
      agent: { id: "claude", model: "opus", effort: "high" },
      orchestration: { id: "o-1", role: "lead", round: 3 },
      result: { runMetrics: { startedAt: 61000, finishedAt: 70000, ok: true, stopReason: "COMPLETED" } },
    });
    const [worker, lead] = readSummary(store, "s");
    assert.deepEqual(worker.orchestration, { id: "o-1", role: "worker", round: 2, stage: { index: 1, total: 3 } });
    assert.equal(worker.resolvedModel, "gpt-x-2026");
    assert.equal(worker.durationMs, 60000);
    assert.equal(worker.userWaitingMs, 20000);
    assert.equal(worker.modelDurationMs, 40000);
    assert.deepEqual(worker.tokens, tokens);
    assert.equal(worker.ok, false);
    assert.equal(worker.stopReason, "TIMED_OUT");
    assert.deepEqual(lead.orchestration, { id: "o-1", role: "lead", round: 3, stage: null });
    // 지표 파일의 stage 칸도 같은 차례를 적는다(예전에는 늘 null이었다).
    const metricsOf = (runId) => JSON.parse(fs.readFileSync(path.join(store.runLogsDir("s"), `${runId}.metrics.json`), "utf8"));
    assert.equal(metricsOf("r1").stage, "worker r2 1/3");
    assert.equal(metricsOf("r2").stage, "lead r3");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("실행 요약은 지표 파일처럼 정리하지 않아 모든 실행이 남는다", () => {
  const { root, store } = tempStore();
  try {
    const total = MAX_RUN_METRIC_FILES + 5;
    for (let i = 0; i < total; i += 1) {
      persistInvocationMetrics({
        store,
        sessionId: "s",
        runId: `r-${i}`,
        agent: { id: "agy" },
        result: { runMetrics: { startedAt: i, finishedAt: i + 1, ok: true } },
      });
    }
    const metricFiles = fs.readdirSync(store.runLogsDir("s")).filter((name) => name.endsWith(".metrics.json"));
    assert.equal(metricFiles.length, MAX_RUN_METRIC_FILES, "지표 파일은 최근 것만 남는다");
    assert.deepEqual(readSummary(store, "s").map((line) => line.runId), Array.from({ length: total }, (_, i) => `r-${i}`));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("실행 요약을 남기지 못해도 지표 저장 결과는 그대로고 던지지 않는다", () => {
  const { root } = tempStore();
  try {
    const store = {
      runLogsDir: (sessionId) => path.join(root, sessionId, "runs"),
      runSummaryPath: () => {
        throw new Error("쓸 수 없음");
      },
    };
    const persisted = persistInvocationMetrics({
      store,
      sessionId: "s",
      runId: "r1",
      agent: { id: "claude" },
      result: { runMetrics: { startedAt: 1, finishedAt: 2, ok: true } },
    });
    assert.equal(persisted, true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("metrics 저장 실패는 실행 결과를 던지지 않고 false로만 보고한다", () => {
  const persisted = persistInvocationMetrics({
    store: null,
    sessionId: "session-1",
    runId: "run-1",
    agent: { id: "claude" },
    result: { runMetrics: { ok: true } },
  });
  assert.equal(persisted, false);
});

// 실제 연결: 방이 실행 요청에 실은 orchestration이 run-agent를 지나 실제 ChatStore의 runs.jsonl(방 폴더)까지 간다.
test("실행 요약의 retryOf는 문자열 runId만 남기고 runId와 같은 128자에서 자른다", () => {
  const retryOfIn = (retryOf) => runSummaryLine({ metrics: { invocationId: "r-2" }, retryOf }).retryOf;
  assert.equal(retryOfIn("r-1"), "r-1");
  for (const value of [null, undefined, "", 42, {}, ["r-1"]]) assert.equal(retryOfIn(value), null, String(value));
  assert.equal(retryOfIn("x".repeat(200)), "x".repeat(128));
});

// 위의 시험들은 가짜 저장소를 쓰므로, 저장소 경로나 run-agent의 전달이 끊겨도 통과할 수 있다.
test("run-agent는 방이 실은 오케스트레이션 값과 승인 재시도 연결을 실제 저장소의 runs.jsonl까지 넘긴다", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-run-summary-"));
  try {
    const store = new ChatStore({ root }).init();
    const session = store.createSession({ title: "실행 요약" });
    const record = {
      id: "claude",
      name: "Claude",
      status: "cli",
      commandPath: "claude",
      needsShell: false,
      modelOptions: [],
      permissions: { chat: { supported: true, enforcement: "tool-policy" } },
    };
    const runMetrics = { startedAt: 1000, finishedAt: 4000, ok: true, stopReason: "COMPLETED" };
    const ctx = {
      store,
      ensureCapabilityService: () => ({ getRecord: () => record }),
      canonicalWorkspaceForMeta: () => null,
      resolveHardOutputLimit: () => null,
      options: {},
      harnessAdapter: { runTurn: () => ({ promise: Promise.resolve({ ok: true, text: "완료", runMetrics }), cancel() {} }) },
    };
    const runAgent = createRunAgent(ctx).makeRunAgent(session.id);
    const run = runAgent({
      agent: { id: "claude", model: "opus", effort: "high" },
      prompt: "작업",
      runId: "r-1",
      attachments: [],
      emitEvent() {},
      permissionMode: "chat",
      orchestration: { id: "o-9", role: "worker", round: 1, stage: 2, stageTotal: 2 },
      retryOf: "r-0",
    });
    const result = await run.promise;
    assert.equal(result.metricsPersisted, true, result.error || "");
    const file = path.join(store.sessionDir(session.id), "runs.jsonl");
    assert.equal(store.runSummaryPath(session.id), file);
    const lines = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    assert.equal(lines.length, 1);
    assert.equal(lines[0].runId, "r-1");
    assert.equal(lines[0].retryOf, "r-0", "승인을 요청한 앞 실행과 이어진다");
    assert.deepEqual(lines[0].orchestration, { id: "o-9", role: "worker", round: 1, stage: { index: 2, total: 2 } });
    const metrics = JSON.parse(fs.readFileSync(path.join(store.runLogsDir(session.id), "r-1.metrics.json"), "utf8"));
    assert.equal(metrics.stage, "worker r1 2/2");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
