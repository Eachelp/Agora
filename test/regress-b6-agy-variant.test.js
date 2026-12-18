"use strict";

// F161 — 접히기 전 AGY 변형 id가 방 참가자를 거치지 않는 저장값(지휘 모델 등)으로 실리면, 방의 다른 모델 기준 노력이 함께 실려
// '--model gemini-3.8-flash-high --effort medium'처럼 서로 다른 단계가 나갔다. 변형 id가 담은 노력을 따라야 한다.
// 처음에는 기록 담당 차례로 재현했지만, 기록 차례는 대화만(chat)으로 돌고 CLI 모드 agy는 대화만 차례를 부르지 않는다
// (providers/agy.js). 그래서 고친 자리(실행 직전, ipc/run-agent.js)를 CLI가 실제로 도는 읽기 방에서 직접 본다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createRunAgent } = require("../src/chat/ipc/run-agent");
const { definition: agyDefinition } = require("../src/providers/agy");

const flash = (version) => ({
  id: `gemini-${version}-flash`,
  label: `Gemini ${version} Flash`,
  efforts: ["low", "medium", "high"],
  effortModels: Object.fromEntries(["low", "medium", "high"].map((effort) => [effort, `gemini-${version}-flash-${effort}`])),
});
const agyRecord = {
  id: "agy", name: "agy", color: "#333", aliases: ["agy"], status: "cli", reason: "", commandPath: "C:\\fake\\agy.exe",
  needsShell: false, version: "1.0.0", models: ["gemini-3.7-flash", "gemini-3.8-flash"],
  modelOptions: [flash("3.7"), flash("3.8")], efforts: ["low", "medium", "high"], allowCustomModel: false,
  supportsImages: false, permissions: agyDefinition.permissions, guiInstalled: false, authStatus: "authenticated", authReason: "",
  installUrl: null, loginCommand: null,
};

test("F161: 변형 id로 실린 저장값은 변형이 정한 노력으로 실행되고, 방의 다른 노력과 섞이지 않는다", async () => {
  const argvs = [];
  const run = createRunAgent({
    options: {},
    ensureCapabilityService: () => ({ getRecord: (id) => (id === "agy" ? agyRecord : null) }),
    store: { readMeta: () => ({ permissionMode: "workspace-read", workspace: "C:\\ws", agents: {} }), attachmentsDir: () => "C:\\none", runtimeChatDir: () => "C:\\none" },
    canonicalWorkspaceForMeta: (meta) => meta.workspace,
    resolveHardOutputLimit: () => null,
    harnessAdapter: {
      runTurn: ({ invocation }) => {
        argvs.push(invocation.argv);
        return { promise: Promise.resolve({ ok: true, text: "네" }), cancel() {} };
      },
    },
  }).makeRunAgent("s1");

  const result = await run({ agent: { id: "agy", model: "gemini-3.8-flash-high", effort: "medium" }, prompt: "안녕", runId: 1, attachments: [] }).promise;
  assert.equal(result.ok, true, result.error);
  assert.equal(argvs.length, 1);
  const argv = argvs[0];
  assert.equal(argv[argv.indexOf("--model") + 1], "gemini-3.8-flash-high");
  assert.equal(argv[argv.indexOf("--effort") + 1], "high", "모델 변형의 노력(high)과 같은 단계가 나가야 한다");
});
