"use strict";

// AI 기억 정리(6-1b)가 정리 담당 CLI를 방 없이 한 번 부르는 실행기. 켜져 있을 때 처음 정리를 누른 순간에만 channels-consolidate.js가 불러온다.
// 권한은 대화만("chat")·작업 폴더 없음·180초 상한이고, 방 실행(run-agent.js)과 같은 부품(buildAgentInvocation, 가짜로 바꿀 수 있는 harnessAdapter)을 쓴다.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildAgentInvocation, agentRunEnv } = require("../chat-argv");
const { createLineParser } = require("../chat-events");

const TIMEOUT_MS = 180 * 1000;

// job은 channels-consolidate.js가 만든 중지 손잡이({ cancelled, run, cancel })다. 중지하면 { cancelled: true }, 끝나면 { text }, 실행이 실패하면 던진다.
async function runConsolidator(ctx, { agent }, prompt, job) {
  const outputFile = agent === "codex" ? path.join(os.tmpdir(), `agora-consolidate-${process.pid}-${Date.now()}.txt`) : null;
  try {
    const service = ctx.ensureCapabilityService();
    await service.discover();
    if (job.cancelled) return { cancelled: true };
    const record = service.getRecord(agent);
    // 권한은 대화만("chat")이고 작업 폴더(workspace)는 넘기지 않는다.
    const request = { provider: record, permissionMode: "chat", chatCwd: ctx.store.runtimeChatDir(), outputFile };
    const invocation = buildAgentInvocation(request);
    if (!invocation.ok) throw new Error(invocation.error);
    const extraEnv = agentRunEnv({ providerId: agent });
    job.run = ctx.harnessAdapter.runTurn({
      invocation: {
        commandPath: record.commandPath, needsShell: record.needsShell, argv: invocation.argv, prompt, promptTransport: invocation.promptTransport,
        cwd: invocation.cwd, outputFile, parseLine: createLineParser(agent), timeoutMs: TIMEOUT_MS, ...(extraEnv ? { extraEnv } : {}),
      },
    });
    const result = await job.run.promise;
    if (result.cancelled || job.cancelled) return { cancelled: true };
    if (!result.ok) throw new Error(`정리 담당(${agent})이 답하지 못했습니다. (${result.error || "알 수 없는 오류"})`);
    return { text: result.text };
  } finally {
    if (outputFile) fs.rmSync(outputFile, { force: true });
  }
}

module.exports = { runConsolidator };
