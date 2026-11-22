"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { buildRunMetrics } = require("./chat-run-metrics");

const MAX_RUN_METRIC_FILES = 100;

function safeRunId(value) {
  return String(value || "run").replace(/[^\w.-]/g, "_").slice(0, 120) || "run";
}

function pruneMetricFiles(store, sessionId, keepPath = null) {
  try {
    const dir = store.runLogsDir(sessionId);
    const entries = fs.readdirSync(dir)
      .filter((name) => name.endsWith(".metrics.json"))
      .map((name) => {
        const full = path.join(dir, name);
        let mtimeMs = 0;
        try {
          mtimeMs = fs.statSync(full).mtimeMs;
        } catch {
          // 사이에 지워진 파일은 가장 오래된 것으로 본다.
        }
        return { full, mtimeMs };
      })
      .filter((entry) => entry.full !== keepPath)
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    const keepCount = keepPath ? Math.max(0, MAX_RUN_METRIC_FILES - 1) : MAX_RUN_METRIC_FILES;
    for (const entry of entries.slice(keepCount)) {
      try {
        fs.rmSync(entry.full, { force: true });
      } catch {
        // 못 지운 지표 파일은 다음 저장 때 다시 지운다.
      }
    }
  } catch {
    // 지표 폴더가 없으면 정리할 것이 없다.
  }
}

function persistRunMetrics({
  store,
  sessionId,
  runId,
  provider = null,
  model = null,
  effort = null,
  stage = null,
  metrics = null,
} = {}) {
  if (!store || !sessionId || !runId || !metrics) return { ok: false, reason: "missing-input" };
  // 정규화한 값은 파일 쓰기에 실패해도 돌려준다. 실행 요약(appendRunSummary)이 같은 값을 쓴다.
  let normalized = null;
  try {
    // 저장 경계에서도 같은 normalizer를 한 번 더 통과시킵니다. 성공 실행의
    // stopReason은 buildRunMetrics 계약에 따라 항상 COMPLETED이고, 실패 실행만
    // 구체적인 종료 사유를 보존합니다.
    normalized = buildRunMetrics({
      invocationId: runId,
      provider,
      model,
      effort,
      stage,
      startedAt: metrics.startedAt,
      finishedAt: metrics.finishedAt,
      promptChars: metrics.promptChars,
      userWaitingMs: metrics.userWaitingMs,
      tokens: metrics.tokens,
      result: {
        ok: metrics.ok,
        stopReason: metrics.stopReason,
        output: {
          stdoutBytes: metrics.stdoutBytes,
          captureTruncated: metrics.captureTruncated,
        },
        approvalRequired: metrics.approvalRequired,
        evidence: {
          commandSummary: metrics.commands,
          toolSummary: metrics.tools,
          exploration: metrics.exploration,
        },
      },
    });

    const dir = store.runLogsDir(sessionId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${safeRunId(runId)}.metrics.json`);
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), "utf8");
    fs.renameSync(tmp, file);
    pruneMetricFiles(store, sessionId, file);
    return { ok: true, file, metrics: normalized };
  } catch (error) {
    return { ok: false, reason: error?.message || "metrics-write-failed", metrics: normalized };
  }
}

// CLI를 띄운 실행 1건당 한 줄 요약(runs.jsonl). 원본 로그는 최근 20개, 지표 파일은 최근 100개만 남기지만 이 파일은 정리하지 않아
// 방이 남아 있는 동안의 실행을 나중에 견줄 수 있다. 승인 뒤 다시 실행하면 실행마다 한 줄이라 한 차례가 두 줄이 된다.
// 한 줄은 JSON 하나다: 참가자·모델, 오케스트레이션 역할·라운드·단계,
// 걸린 시간·사용자 대기, 토큰, 종료 사유. 값은 지표 파일과 같은 정규화(buildRunMetrics)를 거친 것을 쓴다.
const RUN_SUMMARY_SCHEMA_VERSION = 1;

function positiveInteger(value) {
  return Number.isInteger(value) && value > 0 ? value : null;
}

function runSummaryLine({ metrics, agentId = null, resolvedModel = null, orchestration = null, retryOf = null }) {
  const role = orchestration?.role === "lead" || orchestration?.role === "worker" ? orchestration.role : null;
  const stageIndex = positiveInteger(orchestration?.stage);
  const stageTotal = positiveInteger(orchestration?.stageTotal);
  return {
    schemaVersion: RUN_SUMMARY_SCHEMA_VERSION,
    runId: metrics.invocationId,
    // 승인 뒤 다시 실행한 실행이면 승인을 요청한 앞 실행의 runId. 한 차례가 남긴 두 줄을 잇는다(아니면 null).
    // runId(invocationId)와 같은 길이에서 자른다. 이 칸이 생기기 전에 쌓인 줄에는 칸이 없으니 읽는 쪽은 없으면 null로 본다.
    retryOf: typeof retryOf === "string" && retryOf ? retryOf.slice(0, 128) : null,
    agentId: agentId ? String(agentId).slice(0, 80) : null,
    model: metrics.model,
    effort: metrics.effort,
    // 별칭(opus 등)으로 실행했을 때 CLI가 보고한 실제 모델.
    resolvedModel: typeof resolvedModel === "string" && resolvedModel ? resolvedModel.slice(0, 128) : null,
    orchestration: role
      ? {
          id: orchestration.id ? String(orchestration.id).slice(0, 80) : null,
          role,
          round: positiveInteger(orchestration.round),
          stage: role === "worker" && stageIndex && stageTotal ? { index: stageIndex, total: stageTotal } : null,
        }
      : null,
    startedAt: metrics.startedAt,
    finishedAt: metrics.finishedAt,
    durationMs: metrics.durationMs,
    // 질문 도구로 사용자 답을 기다린 시간과 그것을 뺀 실행 시간. 질문 도구를 쓴 실행에만 있다(지표 파일과 같다).
    userWaitingMs: metrics.userWaitingMs ?? null,
    modelDurationMs: metrics.modelDurationMs ?? null,
    tokens: metrics.tokens || null,
    ok: metrics.ok,
    stopReason: metrics.stopReason,
  };
}

// 실패해도 던지지 않는다. 실행 결과에는 영향이 없다.
function appendRunSummary({ store, sessionId, metrics, agentId = null, resolvedModel = null, orchestration = null, retryOf = null } = {}) {
  if (!store || typeof store.runSummaryPath !== "function" || !sessionId || !metrics) return { ok: false, reason: "missing-input" };
  try {
    const file = store.runSummaryPath(sessionId);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(runSummaryLine({ metrics, agentId, resolvedModel, orchestration, retryOf }))}\n`, "utf8");
    return { ok: true, file };
  } catch (error) {
    return { ok: false, reason: error?.message || "run-summary-write-failed" };
  }
}

module.exports = {
  MAX_RUN_METRIC_FILES,
  appendRunSummary,
  persistRunMetrics,
  pruneMetricFiles,
  runSummaryLine,
};
