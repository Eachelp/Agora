"use strict";
// 사용량 막대는 공식 CLI가 자기 로그인으로 읽는다(official-usage.js). Claude는 `claude -p /usage`, Codex는 App Server의
// account/rateLimits/read. 실행기는 가짜만 쓴다(실제 CLI·네트워크에 닿지 않는다). 표본 응답은 2026-12-01 이 PC의 출력이다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const {
  CLAUDE_USAGE_ARGS, claudeResetText, codexRateLimitGauges, createOfficialUsage, parseClaudeUsageText, readClaudeUsageResponse,
} = require("../src/official-usage");
const { readCodexRateLimits } = require("../src/providers/codex");
const usageView = require("../src/usage-view");
const { jsFilesUnder, readSource } = require("./source-helpers.cjs");

const CLAUDE_RESULT = [
  "You are currently using your subscription to power your Claude Code usage",
  "",
  "Current week (all models): 7% used · resets Dec 6, 12pm (Asia/Seoul)",
  "Current week (Fable): 2% used · resets Dec 6, 12pm (Asia/Seoul)",
  "",
  "What's contributing to your usage?",
  "Approximate · sessions on this machine only · shares overlap",
  "",
  "Last 24h · 445 requests · 4 sessions",
  "  83%  Start fresh when you switch tasks · run /clear",
].join("\n");

const claudeReply = (overrides = {}) => JSON.stringify({
  type: "result", subtype: "success", is_error: false, num_turns: 0, total_cost_usd: 0, local_command: "usage",
  result: CLAUDE_RESULT, ...overrides,
});

const CODEX_RESULT = {
  rateLimits: {
    limitId: "codex",
    primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1796097411 },
    secondary: { usedPercent: 47, windowDurationMins: 10080, resetsAt: 1796351102 },
    credits: { hasCredits: false, unlimited: false, balance: "0" },
    planType: "plus",
  },
  rateLimitsByLimitId: {
    codex: { limitId: "codex", primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1796097411 } },
    "gpt-spark": { limitId: "gpt-spark", limitName: "GPT-Spark", primary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1796351102 } },
  },
  rateLimitResetCredits: { available: 3 },
};

// 가짜 claude 실행기: 받은 인자·옵션을 적고 stdout으로 reply를 낸다.
function fakeSpawn(reply) {
  const calls = [];
  const spawnFn = (file, args, options) => {
    calls.push({ file, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    setImmediate(() => {
      child.stdout.emit("data", Buffer.from(typeof reply === "function" ? reply() : reply));
      child.emit("close", 0);
    });
    return child;
  };
  return { calls, spawnFn };
}

function memoryStore() {
  let value = null;
  return { get: () => value, set: (next) => { value = next; } };
}

function service({ reply = claudeReply(), version = "2.1.329 (Claude Code)", needsShell = false, memory = memoryStore(), clock, codexRequest } = {}) {
  const spawn = fakeSpawn(reply);
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agora-usage-test-"));
  const usage = createOfficialUsage({
    providerCommand: async (id) => ({ commandPath: `/fake/${id}`, needsShell, version }),
    memory,
    spawnFn: spawn.spawnFn,
    codexRequest: codexRequest || (async () => ({ ok: true, result: CODEX_RESULT })),
    cwd,
    ...(clock ? { now: clock } : {}),
  });
  return { usage, spawn, memory, cwd };
}

test("Claude /usage 문장에서 '이름: N% used · resets …' 줄만 막대로 읽고, 아는 이름만 한국어로 옮긴다", () => {
  const gauges = parseClaudeUsageText(`${CLAUDE_RESULT}\nCurrent session: 31% used · resets 3pm (Asia/Seoul)\nNew thing: 5% used`);
  assert.deepEqual(gauges.map((gauge) => [gauge.label, gauge.usedPercent]), [
    ["주간", 7], ["Fable · 주간", 2], ["5시간", 31], ["New thing", 5],
  ]);
  assert.equal(gauges[1].scope, "Fable");
  assert.equal(gauges[1].window, "주간");
  assert.ok(!gauges.some((gauge) => gauge.usedPercent === 83), "기여도 줄은 사용량이 아니다");
});

test("Claude의 초기화 문장은 이 PC 시간대면 시각으로, 다른 시간대면 한국어 문장으로 옮기고, 모르면 원문 그대로 둔다", () => {
  const now = new Date(2026, 11, 1, 9, 0); // 이 PC 시간 2026-12-01 09:00
  const local = claudeResetText("Dec 6, 12pm (Asia/Seoul)", now, "Asia/Seoul");
  const at = new Date(local);
  assert.deepEqual([at.getFullYear(), at.getMonth(), at.getDate(), at.getHours(), at.getMinutes()], [2026, 11, 6, 12, 0]);
  const nextYear = new Date(claudeResetText("Jan 2, 3:30am", now, "Asia/Seoul"));
  assert.deepEqual([nextYear.getFullYear(), nextYear.getMonth(), nextYear.getHours(), nextYear.getMinutes()], [2027, 0, 3, 30]);
  const timeOnly = new Date(claudeResetText("8am (Asia/Seoul)", now, "Asia/Seoul"));
  assert.equal(timeOnly.getDate(), 2, "이미 지난 시각이면 내일이다");
  assert.equal(claudeResetText("Dec 6, 12pm (America/New_York)", now, "Asia/Seoul"), "12월 6일 오후 12시 (America/New_York)");
  assert.equal(claudeResetText("next Tuesday", now, "Asia/Seoul"), "next Tuesday");
  assert.match(usageView.resetLabel(local), /^12\/6 12:00 \(/, "화면은 시각과 남은 시간을 보인다");
});

test("로컬 명령으로 답한 응답만 받고, 모델이 불린 응답만 지원 안 함으로 본다(모델을 안 부른 실패는 이번만 실패)", () => {
  assert.equal(readClaudeUsageResponse(claudeReply()).ok, true);
  for (const reply of [
    claudeReply({ num_turns: 1, local_command: undefined }),
    claudeReply({ num_turns: 2, total_cost_usd: 0.01 }),
    claudeReply({ num_turns: 0, total_cost_usd: 0.002, local_command: undefined }),
  ]) {
    const read = readClaudeUsageResponse(reply);
    assert.equal(read.ok, false);
    assert.equal(read.unsupported, true, reply);
  }
  for (const [reply, reason] of [
    [claudeReply({ local_command: undefined, result: "Not logged in · Please run /login" }), "Claude CLI가 사용량을 돌려주지 않았습니다"],
    [claudeReply({ is_error: true, subtype: "error" }), "Claude CLI가 오류를 알렸습니다"],
  ]) {
    const read = readClaudeUsageResponse(reply);
    assert.deepEqual(read, { ok: false, reason });
    assert.equal(read.unsupported, undefined, "기억하지 않는다");
  }
  assert.deepEqual(readClaudeUsageResponse(claudeReply({ result: "Usage is not available" })), { ok: false, reason: "사용량 문구를 해석하지 못했습니다" });
  assert.equal(readClaudeUsageResponse("not json").ok, false);
});

test("Claude 사용량은 /usage를 글자 그대로, stdin을 닫고, 중립 폴더에서 세션을 남기지 않고 부르며 60초 안에는 다시 부르지 않는다", async (t) => {
  let clock = 1000;
  const { usage, spawn, cwd } = service({ clock: () => clock });
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const gauges = await usage.claude();
  assert.deepEqual(gauges.map((gauge) => gauge.label), ["주간", "Fable · 주간"]);
  assert.equal(spawn.calls.length, 1);
  const [call] = spawn.calls;
  assert.equal(call.file, "/fake/claude");
  assert.deepEqual(call.args, ["-p", "/usage", "--output-format", "json", "--no-session-persistence"]);
  assert.deepEqual([...CLAUDE_USAGE_ARGS], call.args);
  assert.equal(call.options.stdio[0], "ignore", "stdin을 닫는다");
  assert.equal(call.options.cwd, cwd);
  assert.equal(call.options.shell, false);
  await usage.claude();
  assert.equal(spawn.calls.length, 1, "60초 안에는 캐시");
  clock += 61000;
  await usage.claude();
  assert.equal(spawn.calls.length, 2);
  await usage.claude({ force: true });
  assert.equal(spawn.calls.length, 3, "새로고침은 캐시를 건너뛴다");
  // 사이드바 요약도 예전처럼 주간 칸과 모델 전용 하위 줄을 만든다.
  const summary = usageView.summarizeWindows({ id: "claude", label: "Claude", gauges });
  assert.deepEqual(summary.windows.map((window) => window.label), ["주간"]);
  assert.deepEqual(summary.scopes.map((scope) => scope.label), ["Fable"]);
});

test(".cmd 셸로 설치된 claude도 경로만 따옴표로 감싸고 /usage는 그대로 넘긴다", async (t) => {
  const { usage, spawn, cwd } = service({ needsShell: true });
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await usage.claude();
  assert.equal(spawn.calls[0].file, '"/fake/claude"');
  assert.equal(spawn.calls[0].options.shell, true);
  assert.equal(spawn.calls[0].args[1], "/usage");
});

test("모델로 간 응답이면 실패로 알리고, 같은 CLI 버전에서는 새로고침해도 다시 부르지 않는다(버전이 바뀌면 다시 부른다)", async (t) => {
  const memory = memoryStore();
  const first = service({ reply: claudeReply({ num_turns: 1, local_command: undefined, result: "/usage는..." }), memory });
  t.after(() => fs.rmSync(first.cwd, { recursive: true, force: true }));
  await assert.rejects(first.usage.claude(), /모델에 보냈습니다/);
  assert.deepEqual(memory.get(), { claudeUnsupportedVersion: "2.1.329 (Claude Code)" });
  await assert.rejects(first.usage.claude({ force: true }), /이 Claude CLI 버전은 사용량 조회/);
  assert.equal(first.spawn.calls.length, 1, "같은 버전에서는 다시 부르지 않는다");
  // 앱을 다시 켜도(기억은 settings.json) 같은 버전이면 부르지 않는다.
  const restarted = service({ memory });
  t.after(() => fs.rmSync(restarted.cwd, { recursive: true, force: true }));
  await assert.rejects(restarted.usage.claude());
  assert.equal(restarted.spawn.calls.length, 0);
  const upgraded = service({ memory, version: "2.2.0 (Claude Code)" });
  t.after(() => fs.rmSync(upgraded.cwd, { recursive: true, force: true }));
  assert.equal((await upgraded.usage.claude()).length, 2);
});

test("모델을 부르지 않고 끝난 실패(로그인 풀림·오류)는 기억하지 않고 다음 조회 때 다시 부른다", async (t) => {
  const memory = memoryStore();
  const replies = [
    claudeReply({ local_command: undefined, result: "Not logged in · Please run /login" }),
    claudeReply({ is_error: true, subtype: "error" }),
    claudeReply(),
  ];
  const { usage, spawn, cwd } = service({ reply: () => replies.shift(), memory });
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await assert.rejects(usage.claude(), /사용량을 돌려주지 않았습니다/);
  await assert.rejects(usage.claude(), /오류를 알렸습니다/);
  assert.equal(memory.get(), null, "버전을 기억하지 않는다");
  assert.equal((await usage.claude()).length, 2, "로그인한 뒤에는 다시 읽는다");
  assert.equal(spawn.calls.length, 3);
});

test("Codex 사용량은 App Server의 rateLimits를 막대로 바꾸고 rateLimitResetCredits·credits는 쓰지 않는다", async (t) => {
  const now = 1796000000 * 1000;
  const gauges = codexRateLimitGauges(CODEX_RESULT, now);
  assert.deepEqual(gauges.map((gauge) => [gauge.label, gauge.usedPercent]), [["5시간", 0], ["주간", 47], ["GPT-Spark · 주간", 12]]);
  assert.equal(gauges[1].resetText, new Date(1796351102 * 1000).toISOString());
  assert.ok(!JSON.stringify(gauges).includes("credit"));
  assert.equal(codexRateLimitGauges(CODEX_RESULT, 1796100000 * 1000)[0].resetText, "이미 초기화됨");

  const { usage, cwd } = service({ codexRequest: async () => ({ ok: false, reason: "응답 시간 초과" }) });
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  await assert.rejects(usage.codex(), /응답 시간 초과/);
});

test("Codex 사용량 요청은 App Server 악수 뒤 account/rateLimits/read를 보낸다", async () => {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  const written = [];
  child.stdin = { on() {}, write: (text) => { written.push(JSON.parse(String(text))); return true; } };
  child.kill = () => {};
  const pending = readCodexRateLimits("codex", false, 5000, { spawnFn: () => child });
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: 1, result: {} })}\n`));
  assert.deepEqual(written.map((message) => message.method), ["initialize", "initialized", "account/rateLimits/read"]);
  child.stdout.emit("data", Buffer.from(`${JSON.stringify({ id: 2, result: CODEX_RESULT })}\n`));
  const reply = await pending;
  assert.equal(reply.ok, true);
  assert.equal(reply.result.rateLimits.secondary.usedPercent, 47);
});

test("src에는 사용량 서버를 직접 부르는 주소·흉내 내는 User-Agent가 없다", () => {
  for (const file of jsFilesUnder("src")) {
    const text = readSource(file);
    assert.doesNotMatch(text, /api\.anthropic\.com\/api\/oauth\/usage|backend-api\/wham\/usage|codex_cli_rs/, file);
  }
  assert.doesNotMatch(readSource("src/provider-usage.js"), /claudeAiOauth|accessToken|createClaudeFileStore/);
  assert.doesNotMatch(readSource("src/codex-account-switcher.js"), /fetchCurrentUsage|Authorization/);
});

// --- 독립 검수 의견(2026-12-01)에서 나온 경우 ---

test("계정이 바뀌면(clearUsageCache) 공식 조회의 60초 캐시도 비워 이전 계정 막대를 보이지 않는다", async () => {
  const { clearUsageCache, createProviderSnapshots } = require("../src/provider-usage");
  let calls = 0;
  const usage = createOfficialUsage({
    providerCommand: async (id) => ({ commandPath: `/fake/${id}`, needsShell: false, version: "1" }),
    codexRequest: async () => { calls += 1; return { ok: true, result: CODEX_RESULT }; },
  });
  createProviderSnapshots({
    claudeAccountSwitcher: { refresh: async () => [] },
    antigravityAccountSwitcher: { listProfiles: () => [] },
    officialUsage: usage,
    agyAccessPaused: true,
  });
  await usage.codex();
  await usage.codex();
  assert.equal(calls, 1, "60초 안에는 캐시");
  clearUsageCache("codex");
  await usage.codex();
  assert.equal(calls, 2, "로그인·로그아웃 뒤에는 다시 읽는다");
  clearUsageCache();
  await usage.codex();
  assert.equal(calls, 3, "전체 지우기도 비운다");
});

test("Codex 초기화 시각이 없거나(null·undefined·0 이하) 모르면 사용률을 그대로 보이고 '이미 초기화됨'으로 두지 않는다", () => {
  for (const resetsAt of [null, undefined, 0, -5]) {
    const [gauge] = codexRateLimitGauges({ rateLimits: { limitId: "codex", primary: { usedPercent: 37, windowDurationMins: 300, resetsAt } } });
    assert.equal(gauge.usedPercent, 37, String(resetsAt));
    assert.equal(gauge.resetText, "", String(resetsAt));
  }
});

test("기본 한도에 limitId가 없어도 rateLimitsByLimitId의 추가 한도를 빼지 않는다", () => {
  const gauges = codexRateLimitGauges({
    rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } },
    rateLimitsByLimitId: { spark: { limitName: "GPT-Spark", primary: { usedPercent: 9, windowDurationMins: 10080 } } },
  });
  assert.deepEqual(gauges.map((gauge) => gauge.label), ["5시간", "GPT-Spark · 주간"]);
});

test("시간 초과면 프로세스 트리를 끝내고, 10분 동안은 새로고침해도 다시 띄우지 않으며 '지원하지 않음'으로 기억하지 않는다", async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "agora-usage-test-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  let clock = 1000;
  const spawned = [];
  const killed = [];
  const memory = memoryStore();
  const usage = createOfficialUsage({
    providerCommand: async () => ({ commandPath: "/fake/claude.cmd", needsShell: true, version: "2.1.329" }),
    memory,
    cwd,
    now: () => clock,
    claudeTimeoutMs: 20,
    killTreeFn: (child) => { clearInterval(child.alive); killed.push(child); },
    spawnFn: () => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {};
      // 응답하지 않는 실제 프로세스처럼 끝낼 때까지 이벤트 루프를 붙잡는다.
      // 시간 초과 타이머는 unref라서, 이것이 없으면 Node 22는 시험이 끝나기 전에 루프를 닫는다.
      child.alive = setInterval(() => {}, 60_000);
      spawned.push(child);
      return child; // 응답하지 않는다.
    },
  });
  await assert.rejects(usage.claude(), /시간 초과/);
  assert.equal(spawned.length, 1);
  assert.deepEqual(killed, spawned, "셸만이 아니라 프로세스 트리를 끝낸다");
  clock += 5 * 60 * 1000;
  await assert.rejects(usage.claude({ force: true }), /시간 초과.*분 뒤/);
  assert.equal(spawned.length, 1, "10분 안에는 새로고침해도 다시 띄우지 않는다");
  assert.equal(memory.get(), null, "느린 PC일 수 있어 지원하지 않음으로 기억하지 않는다");
  clock += 6 * 60 * 1000;
  await assert.rejects(usage.claude({ force: true }), /시간 초과/);
  assert.equal(spawned.length, 2, "10분이 지나면 다시 부른다");
});

test("사용량 묶음은 Claude·Codex·AGY CLI 조회를 동시에 띄우지 않고 Claude → Codex → AGY 차례로 돈다(Windows .cmd 동시 실행 EPERM)", async () => {
  const { createProviderSnapshots } = require("../src/provider-usage");
  let running = 0;
  let overlap = false;
  const order = [];
  const slow = (name, gauges) => async () => {
    order.push(name);
    running += 1;
    if (running > 1) overlap = true;
    await new Promise((resolve) => setTimeout(resolve, 20));
    running -= 1;
    return gauges;
  };
  const snapshots = createProviderSnapshots({
    claudeAccountSwitcher: { refresh: async () => [{ id: "c" }] },
    antigravityAccountSwitcher: { listProfiles: () => [] },
    officialUsage: {
      claude: slow("claude", [{ label: "주간", usedPercent: 1 }]),
      codex: slow("codex", [{ label: "주간", usedPercent: 2 }]),
      agy: slow("agy", [{ label: "주간", usedPercent: 3 }]),
    },
  });
  const usage = await snapshots.getUsageData();
  assert.deepEqual(usage.map((item) => item.gauges.length), [1, 1, 1]);
  assert.equal(overlap, false);
  assert.deepEqual(order, ["claude", "codex", "agy"]);
});

test("탐지 서비스의 whenIdle은 도는 탐지(재확인 포함)가 끝난 뒤에 풀린다(사용량 CLI가 탐지 프로브와 겹치지 않게)", async () => {
  const { createCapabilityService } = require("../src/providers/provider-capabilities");
  let finished = false;
  const svc = createCapabilityService({
    platform: "linux", env: { PATH: "" }, home: "/none",
    fs: { existsSync: () => false, statSync: () => { throw new Error("없음"); } },
    runCommand: async () => { await new Promise((resolve) => setTimeout(resolve, 10)); return { ok: false, stdout: "", stderr: "" }; },
    agyModelProbe: async () => null,
  });
  await svc.discover();
  const recheck = svc.discover({ recheck: true }).then(() => { finished = true; });
  await svc.whenIdle();
  assert.equal(finished, true);
  await recheck;
});
