"use strict";

// AI 기억 정리(6-1b, 선택 기능)의 채널: [지금 정리] 실행·중지와 제안 적용. 정리 코어(agora/memory/consolidate.js)는 켜져 있을 때
// 처음 정리를 누른 순간에만 불러온다. 기억 탭 채널의 범위·읽기 전용 검사(memoryTarget)는 channels-workflow.js의 것을 넘겨받아 쓴다.
// 정리는 방 없이 정리 담당 CLI를 한 번 부른다: 권한은 대화만(도구 없음), 작업 폴더 없음, 180초 상한, 중지 가능.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildAgentInvocation, agentRunEnv } = require("../chat-argv");
const { createLineParser } = require("../chat-events");

const TIMEOUT_MS = 180 * 1000;
const OFF = "AI 기억 정리가 꺼져 있습니다. 설정의 선택 기능에서 켜 주세요.";

// 지금 도는 정리(앱에 하나). 중지 단추와 앱 종료(chat-ipc.js의 shutdown)가 끊는다.
let running = null;

function stopConsolidation() {
  running?.cancel();
}

// 정리 담당 CLI를 한 번 부른다. 중지하면 { cancelled: true }, 끝나면 { text }, 실행이 실패하면 던진다.
async function runConsolidator(ctx, { agent }, prompt) {
  const job = { cancelled: false, run: null, cancel() { this.cancelled = true; this.run?.cancel(); } };
  running = job;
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
    if (running === job) running = null;
    if (outputFile) fs.rmSync(outputFile, { force: true });
  }
}

function registerConsolidateChannels(ctx, memoryTarget) {
  // 이번 정리가 낸 제안(id → { scope, proposal }). 화면에는 id와 보일 글만 보내고, 적용은 id만 받아 여기서 찾는다.
  const pending = new Map();
  const requireOn = () => {
    const config = ctx.options.memoryConsolidateConfig?.();
    if (!config) throw new Error(OFF);
    return config;
  };

  ctx.ipcMain.handle(
    "chat:memories:consolidate",
    ctx.wrap(async (input) => {
      const config = requireOn();
      if (running) throw new Error("이미 정리가 진행 중입니다.");
      const { store, scope } = memoryTarget(input, true);
      const core = require("../../agora/memory/consolidate");
      const groups = core.findGroups(store.list(scope).filter((record) => record.status === "active"));
      pending.clear();
      // 후보가 없으면 CLI를 부르지 않는다.
      if (!groups.length) return { groups: 0, proposals: [], rejected: 0 };
      const done = await runConsolidator(ctx, config, core.buildPrompt(groups));
      if (done.cancelled) return { cancelled: true, groups: groups.length, proposals: [], rejected: 0 };
      const { proposals, rejected } = core.reviewProposals(store, scope, groups, done.text);
      if (rejected) console.warn(`[agora] AI 기억 정리 제안 ${rejected}건이 검증을 통과하지 못해 보이지 않습니다.`);
      return {
        groups: groups.length,
        rejected,
        proposals: proposals.map((proposal) => {
          const id = crypto.randomUUID();
          pending.set(id, { scope, proposal });
          return { id, op: proposal.op, text: proposal.text, from: proposal.ids.map((recordId) => store.get(scope, recordId).text) };
        }),
      };
    })
  );

  ctx.ipcMain.handle(
    "chat:memories:consolidate-apply",
    ctx.wrap(async (input) => {
      requireOn();
      const { store, scope } = memoryTarget(input, true);
      const entry = typeof input.proposalId === "string" ? pending.get(input.proposalId) : null;
      if (!entry || entry.scope !== scope) throw new Error("이 제안은 더 쓸 수 없습니다. 다시 정리해 주세요.");
      // 제안을 받은 뒤 기억이 바뀌었을 수 있다. 저장소가 대상마다 지금도 활성인지 다시 본다.
      const result = require("../../agora/memory/consolidate").applyProposal(store, scope, entry.proposal);
      if (result.action === "refused") throw new Error("그 사이 기억이 바뀌어 적용하지 못했습니다. 다시 정리해 주세요.");
      pending.delete(input.proposalId);
      return {};
    })
  );

  ctx.ipcMain.handle(
    "chat:memories:consolidate-stop",
    ctx.wrap(async () => {
      stopConsolidation();
      return {};
    })
  );
}

module.exports = { registerConsolidateChannels, stopConsolidation };
