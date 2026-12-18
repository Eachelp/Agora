"use strict";
// AGY 사용량은 agy 자신의 `/usage` 명령(`agy -p /usage --output-format json`)으로 읽는다(official-usage.js).
// Agora는 agy의 로그인 토큰을 읽지 않고 Google 서버를 직접 부르지 않는다(Antigravity 약관 6조 (a), agy-policy.js).
// 실행기는 가짜만 쓴다(실제 agy·네트워크에 닿지 않는다). 표본 응답은 2026-12-02 이 PC의 agy 1.5.20 출력이다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { EventEmitter } = require("node:events");

const {
  AGY_USAGE_ARGS, agyResetText, createOfficialUsage, readAgyUsageResponse,
} = require("../src/official-usage");
const { clearUsageCache, createProviderSnapshots } = require("../src/provider-usage");

const AGY_SAMPLE = {
  conversation_id: "",
  status: "SUCCESS",
  response: "Usage limits",
  duration_seconds: 0,
  num_turns: 0,
  usage: { input_tokens: 0, output_tokens: 0, cached_input_tokens: 0, total_tokens: 0 },
  command: {
    name: "usage",
    data: {
      description: "Usage limits for your account",
      groups: [
        {
          name: "Gemini Models",
          description: "Gemini 모델 한도",
          buckets: [
            {
              id: "gemini-weekly", name: "Weekly Limit Remaining", description: "주간", window: "weekly",
              remaining_fraction: 0.9543036222457886, reset_time: "2026-12-08T06:57:17Z",
            },
            {
              id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h",
              remaining_fraction: 1, reset_time: "2026-12-02T03:43:46Z",
            },
          ],
        },
        {
          name: "Claude and GPT models",
          buckets: [
            { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
            { id: "3p-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
          ],
        },
      ],
    },
  },
};

const agyReply = (overrides = {}) => JSON.stringify({ ...AGY_SAMPLE, ...overrides });

// 가짜 실행기: 받은 인자·옵션을 적고 stdout으로 reply를 낸다. reply가 null이면 답하지 않는다(시간 초과 흉내).
function fakeSpawn(reply, { delayMs = 0, onStart = () => {}, onEnd = () => {} } = {}) {
  const calls = [];
  const spawnFn = (file, args, options) => {
    calls.push({ file, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    onStart(args);
    // 답하지 않는 자식은 실제 프로세스처럼 끝낼 때까지 이벤트 루프를 붙잡는다.
    // 시간 초과 타이머는 unref라서, 이것이 없으면 Node 22는 시험이 끝나기 전에 루프를 닫는다.
    if (reply === null) child.alive = setInterval(() => {}, 60_000);
    if (reply !== null) {
      setTimeout(() => {
        child.stdout.emit("data", Buffer.from(typeof reply === "function" ? reply(args) : reply));
        onEnd(args);
        child.emit("close", 0);
      }, delayMs);
    }
    return child;
  };
  return { calls, spawnFn };
}

function memoryStore() {
  let value = null;
  return { get: () => value, set: (next) => { value = next; } };
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-agy-usage-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function agyService(t, { reply = agyReply(), version = "1.5.20", needsShell = false, memory = memoryStore(), clock, ...rest } = {}) {
  const spawn = fakeSpawn(reply);
  const commands = [];
  const usage = createOfficialUsage({
    providerCommand: async (id) => {
      commands.push(id);
      return { commandPath: `/fake/${id}`, needsShell, version };
    },
    memory,
    spawnFn: spawn.spawnFn,
    cwd: tempDir(t),
    ...(clock ? { now: clock } : {}),
    ...rest,
  });
  return { usage, spawn, memory, commands };
}

test("agy /usage 표본을 예전과 같은 이름의 막대로 읽는다(남은 비율을 쓴 비율로 바꾸고, 1970년 초기화 시각은 모름으로 둔다)", () => {
  const read = readAgyUsageResponse(agyReply());
  assert.equal(read.ok, true);
  assert.deepEqual(read.gauges, [
    { label: "5시간", usedPercent: 0, resetText: "2026-12-02T03:43:46.000Z" },
    { label: "주간", usedPercent: 5, resetText: "2026-12-08T06:57:17.000Z" },
    { label: "Claude / GPT · 주간", usedPercent: 0, resetText: "" },
    { label: "Claude / GPT · 5시간", usedPercent: 0, resetText: "" },
  ]);
});

test("예전 버전처럼 모델 전용 그룹(Argon)이 함께 오면 그룹 목록을 고정하지 않고 따로 보인다", () => {
  const groups = [
    ...AGY_SAMPLE.command.data.groups,
    {
      name: "Gemini 4 Argon",
      buckets: [{ id: "gemini-argon-wtu-weekly", name: "Gemini 4 Argon Weekly Limit", window: "weekly", remaining_fraction: 0.64, reset_time: "2026-12-09T00:00:00Z" }],
    },
  ];
  const read = readAgyUsageResponse(agyReply({ command: { name: "usage", data: { groups } } }));
  assert.equal(read.ok, true);
  assert.deepEqual(read.gauges.find((gauge) => gauge.scope === "Argon"), {
    label: "Gemini 4 Argon · 주간", usedPercent: 36, resetText: "2026-12-09T00:00:00.000Z", scope: "Argon", window: "주간",
  });
  assert.equal(read.gauges.find((gauge) => gauge.label === "주간").usedPercent, 5, "Argon이 AGY 주간 칸을 차지하지 않는다");
});

test("쓴 비율은 0~100으로 자르고, 초기화 시각은 1970년 근처·빈 값·읽을 수 없는 값이면 모름으로 둔다", () => {
  for (const raw of ["1970-01-01T00:00:00Z", "1970-01-02T00:00:00Z", "", null, undefined, "곧", "not-a-date"]) {
    assert.equal(agyResetText(raw), "", String(raw));
  }
  assert.equal(agyResetText("2026-12-08T06:57:17Z"), "2026-12-08T06:57:17.000Z");
  const groups = [{
    name: "Gemini Models",
    buckets: [
      { id: "gemini-weekly", window: "weekly", remaining_fraction: -0.5, reset_time: "x" },
      { id: "gemini-5h", window: "5h", remaining_fraction: 1.7, reset_time: "1970-01-01T00:00:00Z" },
    ],
  }];
  const read = readAgyUsageResponse(agyReply({ command: { name: "usage", data: { groups } } }));
  assert.deepEqual(read.gauges.map((gauge) => [gauge.label, gauge.usedPercent, gauge.resetText]), [["5시간", 0, ""], ["주간", 100, ""]]);
});

test("명령으로 답한 응답(command.name usage, num_turns 0)만 받고, 모델이 불린 응답만 지원 안 함으로 본다", () => {
  for (const reply of [
    agyReply({ num_turns: 1, command: undefined }),
    agyReply({ num_turns: 2 }),
    agyReply({ num_turns: 0, usage: { input_tokens: 812, output_tokens: 3 }, command: undefined }),
  ]) {
    const read = readAgyUsageResponse(reply);
    assert.equal(read.ok, false);
    assert.equal(read.unsupported, true, reply);
  }
  // 모델을 부르지 않고 끝난 비정상 응답은 이번만 실패다(로그인 풀림·오류·다른 명령).
  for (const reply of [
    agyReply({ command: { name: "help", data: {} } }),
    agyReply({ command: undefined }),
    agyReply({ num_turns: undefined }),
    agyReply({ status: "ERROR" }),
    agyReply({ command: { name: "usage", data: { groups: [] } } }),
  ]) {
    const read = readAgyUsageResponse(reply);
    assert.equal(read.ok, false, reply);
    assert.equal(read.unsupported, undefined, reply);
  }
  // JSON이 아닌 출력은 해석 실패다. 앞에 경고 줄이 붙은 JSON은 읽는다.
  assert.deepEqual(readAgyUsageResponse("Error: not logged in\n"), { ok: false, reason: "응답을 해석하지 못했습니다" });
  assert.equal(readAgyUsageResponse(`warning: update available\n${agyReply()}`).ok, true);
});

test("agy는 인자 배열 [-p, /usage, --output-format, json]으로, 입력을 닫고 빈 폴더에서 띄운다(--disable-slash-commands는 붙이지 않는다)", async (t) => {
  const { usage, spawn } = agyService(t, { needsShell: true });
  const gauges = await usage.agy();
  assert.equal(gauges.length, 4);
  const [call] = spawn.calls;
  assert.deepEqual(call.args, ["-p", "/usage", "--output-format", "json"]);
  assert.deepEqual([...AGY_USAGE_ARGS], call.args);
  assert.ok(!call.args.includes("--disable-slash-commands"), "붙이면 /usage가 모델에게 가는 글이 된다");
  assert.equal(call.file, "\"/fake/agy\"", ".cmd 셸이면 경로를 따옴표로 감싼다");
  assert.equal(call.options.shell, true);
  assert.equal(call.options.windowsHide, true);
  assert.deepEqual(call.options.stdio, ["ignore", "pipe", "pipe"]);
  assert.ok(fs.existsSync(call.options.cwd));
});

// agy 1.5.x는 로그인이 풀려 있으면 print 모드에서도 브라우저를 여는 도우미를 띄울 수 있다(CodePet c0de98b).
test("Windows에서 agy /usage는 PATH·BROWSER를 비우고 현재 폴더 검색과 자동 업데이트 확인을 끈 환경으로 띄우며, 받은 환경은 바꾸지 않는다", async (t) => {
  const env = Object.freeze({
    Path: "C:\\Windows\\System32", browser: "firefox", SystemRoot: "C:\\Windows", AGY_CLI_DISABLE_AUTO_UPDATE: "false",
  });
  const { usage, spawn } = agyService(t, { env, platform: "win32" });
  await usage.agy();
  assert.deepEqual(spawn.calls[0].options.env, {
    SystemRoot: "C:\\Windows", PATH: "", NoDefaultCurrentDirectoryInExePath: "1", AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  });
  await usage.claude().catch(() => {});
  assert.equal(spawn.calls[1].options.env, env, "Claude 조회는 받은 환경 그대로 띄운다");
});

test("macOS·Linux에서 agy /usage는 BROWSER를 빼고 PATH에 자격 증명 도구 말고는 두지 않으며, 그 임시 폴더는 조회 뒤 지운다", async (t) => {
  const env = Object.freeze({ PATH: "/usr/bin:/bin", BROWSER: "firefox", HOME: "/home/u" });
  for (const platform of ["darwin", "linux"]) {
    const { usage, spawn } = agyService(t, { env, platform });
    await usage.agy();
    const { PATH, ...rest } = spawn.calls[0].options.env;
    assert.deepEqual(rest, { HOME: "/home/u" }, platform);
    assert.ok(PATH === "" || (PATH.startsWith(os.tmpdir()) && !fs.existsSync(PATH)), `${platform}: ${PATH}`);
  }
});

test("60초 안에는 다시 띄우지 않고, 새로 고침·계정 변경(clearUsageCache('agy'))이면 다시 읽는다", async (t) => {
  let clock = 1000;
  const { usage, spawn } = agyService(t, { clock: () => clock });
  createProviderSnapshots({
    claudeAccountSwitcher: { refresh: async () => [] },
    antigravityAccountSwitcher: { listProfiles: () => [] },
    officialUsage: usage,
  });
  t.after(() => clearUsageCache());
  await usage.agy();
  await usage.agy();
  assert.equal(spawn.calls.length, 1, "60초 캐시");
  await usage.agy({ force: true });
  assert.equal(spawn.calls.length, 2, "새로 고침은 캐시를 건너뛴다");
  clearUsageCache("agy");
  await usage.agy();
  assert.equal(spawn.calls.length, 3, "로그인을 바꾸면 이전 계정 막대를 버린다");
  clock += 61000;
  await usage.agy();
  assert.equal(spawn.calls.length, 4, "60초가 지나면 다시 읽는다");
});

test("모델이 불린 응답이면 그 agy 버전을 기억해 다시 띄우지 않고(한도를 쓰지 않게), 버전이 바뀌면 다시 부른다", async (t) => {
  const memory = memoryStore();
  const first = agyService(t, { reply: agyReply({ num_turns: 1, command: undefined }), memory });
  await assert.rejects(first.usage.agy(), /모델에 보냈습니다/);
  assert.deepEqual(memory.get(), { agyUnsupportedVersion: "1.5.20" });
  await assert.rejects(first.usage.agy({ force: true }), /이 agy 버전은 사용량 조회\(\/usage\)를 지원하지 않습니다/);
  assert.equal(first.spawn.calls.length, 1, "같은 버전은 다시 띄우지 않는다");

  // 앱을 다시 켜도(새 서비스, 같은 기억) 같은 버전은 띄우지 않는다. Claude 기억과 섞이지 않는다.
  memory.set({ ...memory.get(), claudeUnsupportedVersion: "2.0.0" });
  const again = agyService(t, { memory });
  await assert.rejects(again.usage.agy(), /지원하지 않습니다/);
  assert.equal(again.spawn.calls.length, 0);

  const upgraded = agyService(t, { memory, version: "1.5.21" });
  assert.equal((await upgraded.usage.agy()).length, 4);
  assert.equal(upgraded.spawn.calls.length, 1);
});

test("모델을 부르지 않은 실패(다른 명령·JSON 아님)는 이번만 실패로 보이고 버전을 기억하지 않는다", async (t) => {
  for (const reply of [agyReply({ command: { name: "status", data: {} } }), "not json at all"]) {
    const memory = memoryStore();
    const { usage, spawn } = agyService(t, { reply, memory });
    await assert.rejects(usage.agy(), /agy가 사용량을 돌려주지 않았습니다|응답을 해석하지 못했습니다/);
    assert.equal(memory.get(), null, reply);
    await assert.rejects(usage.agy({ force: true }));
    assert.equal(spawn.calls.length, 2, "다음 조회에서 다시 부른다");
  }
});

test("시간 초과면 프로세스 트리를 끝내고 10분 동안 다시 띄우지 않으며 '지원하지 않음'으로 기억하지 않는다", async (t) => {
  let clock = 1000;
  const killed = [];
  const memory = memoryStore();
  const { usage, spawn } = agyService(t, {
    reply: null, memory, clock: () => clock, agyTimeoutMs: 20, killTreeFn: (child) => { clearInterval(child.alive); killed.push(child); },
  });
  await assert.rejects(usage.agy(), /시간 초과/);
  assert.equal(spawn.calls.length, 1);
  assert.equal(killed.length, 1, "셸만이 아니라 프로세스 트리를 끝낸다");
  clock += 5 * 60 * 1000;
  await assert.rejects(usage.agy({ force: true }), /시간 초과.*분 뒤/);
  assert.equal(spawn.calls.length, 1);
  assert.equal(memory.get(), null);
  clock += 6 * 60 * 1000;
  await assert.rejects(usage.agy({ force: true }), /시간 초과/);
  assert.equal(spawn.calls.length, 2, "10분이 지나면 다시 부른다");
});

test("실패하면 '사용량을 읽지 못했습니다: <까닭>'으로 보이고, 서버를 직접 부르는 길로 돌아가지 않는다", async (t) => {
  const originalFetch = global.fetch;
  const requests = [];
  t.after(() => { global.fetch = originalFetch; });
  global.fetch = async (url) => { requests.push(String(url)); throw new Error("막힘"); };
  const { usage } = agyService(t, { reply: agyReply({ command: { name: "status" } }) });
  const snapshots = createProviderSnapshots({
    claudeAccountSwitcher: { refresh: async () => [] },
    antigravityAccountSwitcher: { listProfiles: () => [{ id: "agy-profile" }] },
    officialUsage: { ...usage, codex: async () => [] },
  });
  const agy = (await snapshots.getUsageData()).find((entry) => entry.id === "agy");
  assert.deepEqual([agy.error, agy.gauges], ["사용량을 읽지 못했습니다: agy가 사용량을 돌려주지 않았습니다", []]);
  assert.deepEqual(requests, []);
});

test("Gemini API 모드가 켜져 있으면 사용량 조회도 agy를 찾거나 띄우지 않는다", async (t) => {
  const { usage, spawn, commands } = agyService(t);
  const snapshots = createProviderSnapshots({
    claudeAccountSwitcher: { refresh: async () => [] },
    antigravityAccountSwitcher: { listProfiles: () => [] },
    officialUsage: { ...usage, codex: async () => [] },
    geminiApiMode: () => true,
  });
  const agy = (await snapshots.getUsageData({ forceUsage: true })).find((entry) => entry.id === "agy");
  // 고장이 아니라 사용자가 고른 상태라 오류가 아닌 안내(note)로 보낸다.
  assert.deepEqual([agy.error, agy.note, agy.gauges], [undefined, "API 모드", []]);
  assert.deepEqual(spawn.calls, []);
  assert.equal(commands.includes("agy"), false, "탐지 기록도 묻지 않는다");
});

test("정책 스위치가 켜져 있으면(주입) API 모드와 상관없이 agy를 띄우지 않고 '조회 중지(약관)'로 보인다", async (t) => {
  for (const apiMode of [false, true]) {
    const { usage, spawn, commands } = agyService(t);
    const snapshots = createProviderSnapshots({
      claudeAccountSwitcher: { refresh: async () => [] },
      antigravityAccountSwitcher: { listProfiles: () => [] },
      officialUsage: { ...usage, codex: async () => [] },
      agyAccessPaused: true,
      geminiApiMode: () => apiMode,
    });
    const agy = (await snapshots.getUsageData()).find((entry) => entry.id === "agy");
    assert.equal(agy.error, "조회 중지(약관)");
    assert.deepEqual(spawn.calls, []);
    assert.equal(commands.includes("agy"), false);
  }
});

test("실제 조회기로 묶어도 Claude·AGY CLI가 동시에 뜨지 않는다", async (t) => {
  let running = 0;
  let overlap = false;
  const order = [];
  const claudeReply = JSON.stringify({
    type: "result", is_error: false, num_turns: 0, total_cost_usd: 0, local_command: "usage",
    result: "Current week (all models): 7% used · resets Dec 6, 12pm (Asia/Seoul)",
  });
  const spawn = fakeSpawn((args) => (args.includes("--no-session-persistence") ? claudeReply : agyReply()), {
    delayMs: 15,
    onStart: (args) => {
      order.push(args.includes("--no-session-persistence") ? "claude" : "agy");
      running += 1;
      if (running > 1) overlap = true;
    },
    onEnd: () => { running -= 1; },
  });
  const usage = createOfficialUsage({
    providerCommand: async (id) => ({ commandPath: `/fake/${id}`, needsShell: false, version: "1" }),
    spawnFn: spawn.spawnFn,
    cwd: tempDir(t),
    codexRequest: async () => {
      order.push("codex");
      if (running > 0) overlap = true;
      return { ok: true, result: { rateLimits: { limitId: "codex", primary: { usedPercent: 1, windowDurationMins: 300 } } } };
    },
  });
  const snapshots = createProviderSnapshots({
    claudeAccountSwitcher: { refresh: async () => [{ id: "c" }] },
    antigravityAccountSwitcher: { listProfiles: () => [] },
    officialUsage: usage,
  });
  const result = await snapshots.getUsageData({ forceUsage: true });
  assert.deepEqual(result.map((item) => [item.id, item.error]), [["claude", undefined], ["codex", undefined], ["agy", undefined]]);
  assert.deepEqual(order, ["claude", "codex", "agy"]);
  assert.equal(overlap, false);
});
