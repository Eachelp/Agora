"use strict";

// 지휘 AI(와 다음 단계 참가자)에게 가는 작업자 보고에 Agora가 관찰한 변경 파일 목록을 붙인다.
// 러너는 가짜이고, 실행 결과의 evidence.toolSummary.changedFiles(러너가 실행 끝에 싣는 값)만 흉내 낸다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { settle, makeRoom, makeRunner } = require("./reply-now-helpers.cjs");

function roomWithEvidence(changedFilesByAgent, droppedByAgent = {}) {
  const base = makeRunner();
  const runAgent = (args) => {
    const run = base.runAgent(args);
    const changedFiles = changedFilesByAgent[args.agent.id];
    const changedFilesDropped = droppedByAgent[args.agent.id] || 0;
    const withEvidence = (result) => (changedFiles ? { ...result, evidence: { toolSummary: { changedFiles, changedFilesDropped } } } : result);
    return { cancel: run.cancel, promise: run.promise.then(withEvidence) };
  };
  const { room } = makeRoom({
    ids: ["claude", "codex", "agy"],
    meta: { orchestrator: { enabled: true, leadId: "claude" } },
    runAgent,
  });
  return { room, calls: base.calls };
}

const resultBlock = (prompt) => prompt.split("=== 작업자 결과(라운드 1) ===")[1].split("=== 작업자 결과 끝 ===")[0];

async function startWorkers(room, calls) {
  room.sendUserMessage("claude에게 맡겨줘");
  await settle();
  calls[0].finish("@codex @agy 각자 맡아줘");
  await settle();
}

test("완료한 작업자의 보고 뒤에 관찰된 변경 파일이 붙고, 파일이 없는 작업자에게는 붙지 않는다", async () => {
  const { room, calls } = roomWithEvidence({ codex: ["D:/work/보고서.md", "D:/work/표.csv"] });
  await startWorkers(room, calls);
  calls[1].finish("codex 완료");
  calls[2].finish("agy 완료");
  await settle();
  const block = resultBlock(calls[3].prompt);
  assert.match(block, /\[@codex\] 완료\ncodex 완료\n관찰된 변경 파일\(Edit·Write 도구 호출 기준\): D:\/work\/보고서\.md, D:\/work\/표\.csv\n---/);
  assert.match(block, /\[@agy\] 완료\nagy 완료\n---/, "파일을 안 바꾼 작업자 보고는 그대로다");
});

test("실패한 작업자도 실패 전에 바꾼 파일을 알린다", async () => {
  const { room, calls } = roomWithEvidence({ codex: ["D:/work/반쯤.md"] });
  await startWorkers(room, calls);
  calls[1].fail("중간에 죽음", { stopReason: "TRANSPORT_FAILED" });
  calls[2].finish("agy 완료");
  await settle();
  const block = resultBlock(calls[3].prompt);
  assert.match(block, /\[@codex\] 실패\(TRANSPORT_FAILED\)\n중간에 죽음\n관찰된 변경 파일\(Edit·Write 도구 호출 기준\): D:\/work\/반쯤\.md\n---/);
});

test("다음 단계 참가자가 받는 앞 단계 결과에도 변경 파일이 실린다", async () => {
  const { room, calls } = roomWithEvidence({ codex: ["D:/work/초안.md"] });
  room.sendUserMessage("claude에게 맡겨줘");
  await settle();
  calls[0].finish("차례로 진행합니다.\nSTAGE: @codex\nSTAGE: @agy");
  await settle();
  calls[1].finish("초안 완료");
  await settle();
  assert.equal(calls[2]?.agentId, "agy", "2단계 검수자가 시작됐다");
  assert.match(calls[2].prompt, /\[@codex\] 완료\n초안 완료\n관찰된 변경 파일\(Edit·Write 도구 호출 기준\): D:\/work\/초안\.md/);
});

test("30개를 넘어 버린 변경 파일이 있으면 목록 끝에 ' 외 N개'가 붙는다", async () => {
  const files = Array.from({ length: 30 }, (_, i) => `D:/work/f${i}.md`);
  const { room, calls } = roomWithEvidence({ codex: files }, { codex: 7 });
  await startWorkers(room, calls);
  calls[1].finish("codex 완료");
  calls[2].finish("agy 완료");
  await settle();
  assert.match(resultBlock(calls[3].prompt), /D:\/work\/f29\.md 외 7개\n---/);
});
