"use strict";

// 실행 원본 로그와 실행 지표 파일: 로그 쓰기와 오래된 로그 정리, 지표 저장, 이어 매길 실행 번호.

const fs = require("node:fs");
const path = require("node:path");
const { persistRunMetrics, appendRunSummary } = require("../chat-run-metrics-store");

// 세션별로 남겨두는 실행 원본 로그 개수. 진단에는 최근 실행만 필요하므로
// 무한히 쌓이지 않게 오래된 파일부터 지웁니다.
const MAX_RUN_LOG_FILES = 20;

// end() 이후 파일 핸들이 실제로 닫힐 때까지의 Promise. 세션 삭제가 기다린다(Windows는 열린 파일이 있으면
// 폴더를 옮기거나 지울 수 없다).
const closingRunLogs = new Set();

// 지금 닫히는 중인 원본 로그가 모두 닫힐 때까지 기다린다(세션 삭제가 쓴다).
function waitForClosingRunLogs() {
  return Promise.all([...closingRunLogs]);
}

// 실행 원본 stdout을 파일로 흘려보내는 writer.
// 메모리에 전체를 들고 있지 않으므로 출력이 아무리 길어도 진단 정보를 남길 수 있습니다.
// 파일을 만들 수 없는 환경에서는 조용히 비활성화되고 실행에는 영향을 주지 않습니다.
function createRunLogWriter(store, sessionId, runId) {
  if (!store || !sessionId || !runId) return { write: null, close: () => null };
  let stream = null;
  let filePath = null;
  let failed = false;

  const ensureStream = () => {
    if (stream || failed) return stream;
    try {
      const dir = store.runLogsDir(sessionId);
      fs.mkdirSync(dir, { recursive: true });
      filePath = path.join(dir, `${String(runId).replace(/[^\w.-]/g, "_")}.log`);
      stream = fs.createWriteStream(filePath, { flags: "a", encoding: "utf8" });
      stream.on("error", () => {
        failed = true;
        stream = null;
      });
    } catch {
      failed = true;
      stream = null;
      filePath = null;
    }
    return stream;
  };

  return {
    write(chunk) {
      if (!chunk) return;
      const target = ensureStream();
      if (!target) return;
      try {
        target.write(chunk);
      } catch (error) {
        failed = true;
        console.error("[Agora] 실행 원본 로그 기록 실패:", error && (error.message || error));
      }
    },
    close() {
      const closedPath = filePath;
      if (stream) {
        try {
          // 정리는 flush 이후에 합니다. 그렇지 않으면 방금 만든 로그의 mtime이
          // 아직 갱신되지 않아 스스로 삭제 대상이 될 수 있습니다.
          const closed = new Promise((resolve) => (stream.closed ? resolve() : stream.once("close", resolve)));
          stream.end(() => pruneRunLogs(store, sessionId, closedPath));
          closingRunLogs.add(closed);
          closed.then(() => closingRunLogs.delete(closed));
        } catch {
          // 로그를 닫고 정리하다 실패해도 실행 결과에는 영향이 없다.
        }
      } else if (closedPath) {
        pruneRunLogs(store, sessionId, closedPath);
      }
      return failed ? null : filePath;
    },
  };
}

// 지표 파일의 stage 칸. 오케스트레이션 차례만 채운다: "lead r2", "worker r2 1/3".
function stageLabel(orchestration) {
  const { role, round, stage, stageTotal } = orchestration || {};
  if (role === "lead") return `lead r${round}`;
  if (role === "worker") return `worker r${round} ${stage}/${stageTotal}`;
  return null;
}

// 실행 지표 파일(최근 100개만 남김)을 저장하고, 지우지 않는 실행 요약(runs.jsonl)에 한 줄을 더한다.
// orchestration은 방이 지휘·작업자 차례에만 싣는 { id, role, round, stage, stageTotal }이다.
// retryOf는 승인 뒤 다시 실행한 실행에만 방이 싣는 앞 실행의 runId다.
function persistInvocationMetrics({ store, sessionId, runId, agent, result, orchestration = null, retryOf = null }) {
  if (!result?.runMetrics) return false;
  const saved = persistRunMetrics({
    store,
    sessionId,
    runId,
    provider: agent?.id || null,
    model: agent?.model || null,
    effort: agent?.effort || null,
    stage: stageLabel(orchestration),
    metrics: result.runMetrics,
  });
  if (saved?.metrics) {
    appendRunSummary({
      store,
      sessionId,
      metrics: saved.metrics,
      agentId: agent?.id || null,
      resolvedModel: result.resolvedModel,
      orchestration,
      retryOf,
    });
  }
  return Boolean(saved?.ok);
}

// 이 세션이 지금까지 쓴 가장 큰 runId 번호. 디스크의 로그·지표·증거 파일 이름과
// 대화 기록의 runId를 함께 본다(로그만 정리돼도 말풍선이 가리키는 번호는 남는다).
// 앱을 다시 켜면 방이 새로 만들어지므로, 여기서 이어 매기지 않으면 번호가 겹쳐
// 이전 실행의 원본 로그에 덧붙고 지표·증거 파일을 덮어쓴다.
function maxRunSeq(store, sessionId, messages = []) {
  // 파일 이름은 runId를 [^\w.-] → "_"로 바꾼 것이라 같은 규칙으로 맞춰 비교한다.
  const safe = (value) => String(value || "").replace(/[^\w.-]/g, "_");
  const prefix = safe(`r${sessionId}-`);
  const seqOf = (name) => {
    const text = safe(name);
    if (!text.startsWith(prefix)) return 0;
    const match = /^(\d+)(?:\.|$)/.exec(text.slice(prefix.length));
    return match ? Number(match[1]) : 0;
  };
  let max = 0;
  for (const message of messages) max = Math.max(max, seqOf(message?.runId));
  try {
    for (const name of fs.readdirSync(store.runLogsDir(sessionId))) max = Math.max(max, seqOf(name));
  } catch {
    // 로그 폴더가 아직 없으면 메시지에서 찾은 번호만 쓴다.
  }
  return max;
}

// 오래된 실행 로그를 정리합니다. 실패해도 실행에는 영향을 주지 않습니다.
// keepPath로 지정한 파일(방금 기록한 로그)은 항상 보존합니다.
function pruneRunLogs(store, sessionId, keepPath = null) {
  try {
    const dir = store.runLogsDir(sessionId);
    // 옛 전문 모드가 남긴 *.evidence.json은 보존 대상이라 정리하지 않는다.
    for (const suffix of [".log"]) {
      const entries = fs
        .readdirSync(dir)
        .filter((name) => name.endsWith(suffix))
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
      // keepPath가 이미 한 자리를 차지하므로 남길 개수에서 제외합니다.
      const keepCount = keepPath && keepPath.endsWith(suffix)
        ? Math.max(0, MAX_RUN_LOG_FILES - 1)
        : MAX_RUN_LOG_FILES;
      for (const entry of entries.slice(keepCount)) {
        try {
          fs.rmSync(entry.full, { force: true });
        } catch {
          // 못 지운 로그는 다음 정리 때 다시 지운다.
        }
      }
    }
  } catch {
    // 로그 폴더가 없으면 정리할 것이 없다.
  }
}

module.exports = {
  MAX_RUN_LOG_FILES,
  waitForClosingRunLogs,
  createRunLogWriter,
  persistInvocationMetrics,
  maxRunSeq,
};
