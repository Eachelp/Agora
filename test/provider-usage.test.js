const test = require("node:test");
const assert = require("node:assert/strict");
const {
  agyUserAgent,
  classifyWindow,
  clearUsageCache,
  createProviderSnapshots,
  fetchAntigravityUsage,
  normalizeAgyQuota,
  tierLabel,
} = require("../src/provider-usage");

function jsonResponse(value, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => value,
  };
}

test("창 이름은 표기가 달라도 5시간대와 주간대로만 분류한다", () => {
  for (const text of ["5시간", "5h", "5 Hours", "five_hour", "FIVE_HOURS"]) {
    assert.equal(classifyWindow(text), "5시간", text);
  }
  for (const text of ["주간", "일주일", "7일", "seven_day", "Weekly"]) {
    assert.equal(classifyWindow(text), "주간", text);
  }
  // 5가 다른 수의 일부이거나 다른 구간이면 잘못 분류하지 않습니다.
  for (const text of ["15시간", "24h", "월간", "1개월", ""]) {
    assert.equal(classifyWindow(text), null, text);
  }
});

test("AGY 한도는 gemini 계열 기본 5시간·주간과 함께 Claude/GPT-OSS 할당량을 간결한 라벨로 정규화한다", () => {
  const gauges = normalizeAgyQuota({
    groups: [
      {
        displayName: "Gemini 3 Pro",
        buckets: [
          { displayName: "5시간", remainingFraction: 0.62, resetTime: "soon" },
          { displayName: "일주일", remainingFraction: 0.3 },
          { displayName: "누락" },
        ],
      },
      // 같은 구간이 여러 gemini 그룹에 있으면 가장 많이 쓴 쪽을 대표로 씁니다.
      {
        displayName: "Gemini 3 Flash",
        buckets: [{ displayName: "5시간", remainingFraction: 0.9 }],
      },
      // 풀텍스트(예: "Claude and GPT models · Weekly Limit Remaining")를 간결하게 축약합니다.
      { displayName: "Claude and GPT models", buckets: [{ displayName: "Weekly Limit Remaining", remainingFraction: 0.1 }] },
      { displayName: "Claude and GPT models", buckets: [{ displayName: "Five Hour Limit Remaining", remainingFraction: 0.05 }] },
      { displayName: "GPT-OSS 120B models", buckets: [{ displayName: "5시간", remainingFraction: 0.2 }] },
    ],
  });
  assert.deepEqual(gauges, [
    { label: "5시간", usedPercent: 38, resetText: "soon" },
    { label: "주간", usedPercent: 70, resetText: "" },
    { label: "Claude / GPT · 주간", usedPercent: 90, resetText: "" },
    { label: "Claude / GPT · 5시간", usedPercent: 95, resetText: "" },
    { label: "GPT-OSS 120B · 5시간", usedPercent: 80, resetText: "" },
  ]);
});

test("AGY 구간은 표시 문구보다 window·bucketId 필드로 먼저 가린다", () => {
  // 2026-10 무료 계정 실제 응답 형태: Gemini는 주간 버킷 하나뿐입니다.
  assert.deepEqual(
    normalizeAgyQuota({
      groups: [
        {
          displayName: "Gemini Models",
          buckets: [{
            bucketId: "gemini-weekly",
            displayName: "Weekly Limit Remaining",
            window: "weekly",
            resetTime: "2026-10-08T22:54:03Z",
            remainingFraction: 0.9599408,
          }],
        },
        {
          displayName: "Claude and GPT models",
          buckets: [{ bucketId: "3p-weekly", displayName: "Weekly Limit Remaining", window: "weekly", remainingFraction: 1 }],
        },
      ],
    }),
    [
      { label: "주간", usedPercent: 4, resetText: "2026-10-08T22:54:03Z" },
      { label: "Claude / GPT · 주간", usedPercent: 0, resetText: "" },
    ]
  );

  // 구독 계정의 5시간 버킷 문구가 바뀌어도 window 필드나 bucketId로 분류합니다.
  const gauges = normalizeAgyQuota({
    groups: [{
      displayName: "Gemini Models",
      buckets: [
        { bucketId: "gemini-5h", displayName: "Short-term Limit Remaining", window: "five_hour", remainingFraction: 0.5 },
        { bucketId: "gemini-5h-alt", displayName: "Refreshing Limit", remainingFraction: 0.7 },
        { bucketId: "gemini-weekly", displayName: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.8 },
      ],
    }],
  });
  assert.deepEqual(gauges.map((gauge) => [gauge.label, gauge.usedPercent]), [["5시간", 50], ["주간", 20]]);
  assert.equal(classifyWindow("5-Hour Limit Remaining"), "5시간");
});

test("AGY 응답에 Gemini 그룹이 없으면 Claude/GPT 한도를 대표 칸에 올리지 않는다", () => {
  // daily 호스트가 실제로 돌려준 형태(2026-10-16): Claude/GPT 그룹 하나뿐입니다.
  assert.deepEqual(
    normalizeAgyQuota({
      groups: [{
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-weekly", displayName: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.8585932 },
          { bucketId: "3p-5h", displayName: "Five Hour Limit Remaining", window: "5h", remainingFraction: 1 },
        ],
      }],
    }),
    [
      { label: "Claude / GPT · 주간", usedPercent: 14, resetText: "" },
      { label: "Claude / GPT · 5시간", usedPercent: 0, resetText: "" },
    ]
  );
});

test("AGY 한도는 agy CLI와 같은 daily 호스트에서 설치된 CLI 버전을 밝혀 받는다", async (t) => {
  const originalFetch = global.fetch;
  const calls = [];
  t.after(() => {
    global.fetch = originalFetch;
    clearUsageCache();
  });
  global.fetch = async (url, options) => {
    calls.push({ url: String(url), userAgent: options?.headers?.["user-agent"] });
    if (String(url).includes("loadCodeAssist")) return jsonResponse({ cloudaicompanionProject: "projects/test" });
    if (String(url).includes("userinfo")) return jsonResponse({});
    return jsonResponse({ groups: [] });
  };
  await fetchAntigravityUsage({
    credential: { token: { access_token: "a", refresh_token: "host-test" } },
    force: true,
    cliVersion: "1.5.2",
  });
  const quota = calls.find((call) => call.url.includes("retrieveUserQuotaSummary"));
  assert.equal(quota.url, "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary");
  // 예전에 고정한 1.0.11로 보내면 daily 호스트가 Gemini·Argon 그룹을 빼고 돌려줬습니다.
  assert.match(quota.userAgent, /^antigravity\/cli\/1\.5\.2 /);
});

test("AGY user-agent는 버전 문자열에서 숫자만 뽑고, 모르면 확인된 버전을 쓴다", () => {
  assert.equal(agyUserAgent("1.4.0", "win32", "x64"), "antigravity/cli/1.4.0 windows/amd64");
  assert.equal(agyUserAgent("agy 1.6.3 (build abc)", "darwin", "arm64"), "antigravity/cli/1.6.3 darwin/arm64");
  assert.equal(agyUserAgent(null, "linux", "x64"), "antigravity/cli/1.4.0 linux/amd64");
  assert.equal(agyUserAgent("unknown", "win32", "x64"), "antigravity/cli/1.4.0 windows/amd64");
});

test("AGY의 모델 전용 그룹(Argon)은 Gemini 대표 칸을 차지하지 않고 따로 표시된다", () => {
  // 2026-10-16 agy 1.4.0 `/usage`와 같은 daily 응답입니다.
  const gauges = normalizeAgyQuota({
    groups: [
      {
        displayName: "Gemini Models",
        buckets: [
          { bucketId: "gemini-weekly", displayName: "Weekly Limit Remaining", window: "weekly", remainingFraction: 1, resetTime: "w" },
          { bucketId: "gemini-5h", displayName: "Five Hour Limit Remaining", window: "5h", remainingFraction: 1, resetTime: "h" },
        ],
      },
      {
        displayName: "Claude and GPT models",
        buckets: [
          { bucketId: "3p-weekly", displayName: "Weekly Limit Remaining", window: "weekly", remainingFraction: 0.858593225479126 },
          { bucketId: "3p-5h", displayName: "Five Hour Limit Remaining", window: "5h", remainingFraction: 1 },
        ],
      },
      {
        displayName: "Gemini 4 Argon",
        buckets: [{
          bucketId: "gemini-argon-wtu-weekly",
          displayName: "Gemini 4 Argon Weekly Limit",
          window: "weekly",
          remainingFraction: 0.641541600227356,
          resetTime: "a",
        }],
      },
    ],
  });
  assert.deepEqual(gauges, [
    { label: "5시간", usedPercent: 0, resetText: "h" },
    { label: "주간", usedPercent: 0, resetText: "w" },
    { label: "Gemini 4 Argon · 주간", usedPercent: 36, resetText: "a", scope: "Argon", window: "주간" },
    { label: "Claude / GPT · 주간", usedPercent: 14, resetText: "" },
    { label: "Claude / GPT · 5시간", usedPercent: 0, resetText: "" },
  ]);
});

test("AGY 그룹 이름이 바뀌어 gemini를 못 찾으면 전체를 그대로 쓴다", () => {
  assert.deepEqual(
    normalizeAgyQuota({
      groups: [
        {
          displayName: "모델",
          buckets: [
            { displayName: "주간", remainingFraction: 0.25, resetTime: "soon" },
            { displayName: "누락" },
          ],
        },
      ],
    }),
    [{ label: "주간", usedPercent: 75, resetText: "soon" }]
  );
});

test("구간을 하나도 분류하지 못하면 원래 목록을 잃지 않는다", () => {
  assert.deepEqual(
    normalizeAgyQuota({
      groups: [{ displayName: "Gemini", buckets: [{ displayName: "특수 구간", remainingFraction: 0.4 }] }],
    }),
    [{ label: "Gemini · 특수 구간", usedPercent: 60, resetText: "" }]
  );
});

test("AGY 응답에서 계정, 플랜, 한도만 정규화한다", async (t) => {
  const originalFetch = global.fetch;
  t.after(() => {
    global.fetch = originalFetch;
    clearUsageCache();
  });
  global.fetch = async (url) => {
    if (String(url).includes("loadCodeAssist")) {
      return jsonResponse({
        cloudaicompanionProject: "projects/test",
        currentTier: { displayName: "Google AI Pro" },
      });
    }
    if (String(url).includes("userinfo")) return jsonResponse({ email: "agy@example.com" });
    return jsonResponse({
      groups: [{ displayName: "Gemini 3 Pro", buckets: [{ displayName: "5시간", remainingFraction: 0.8 }] }],
    });
  };

  const result = await fetchAntigravityUsage({
    credential: { token: { access_token: "access", refresh_token: "refresh" } },
    force: true,
  });
  assert.equal(result.email, "agy@example.com");
  assert.equal(result.plan, "Google AI Pro");
  assert.equal(result.gauges[0].usedPercent, 20);
  assert.equal(tierLabel({ currentTier: { name: "free-tier" } }), "free-tier");
});

// --- createProviderSnapshots(구조 개선 4-3에서 main.js에서 옮김) ---
// 설정 창과 채팅 사이드바가 함께 쓰는 공급자별 계정·사용량 묶음이다. 계정 전환기·로그인 확인·CLI 버전·공식 CLI 사용량 조회는
// 가짜로 넘기고, 네트워크는 global.fetch를 주소별 가짜 서버로 바꿔 막는다(Claude·Codex 주소는 없다. 직접 부르면 실패한다).

// 기본은 세 공급자 모두 로그인돼 있고 조회가 되는 상태다. 시험마다 바꿀 의존성만 overrides로 넘긴다.
function snapshotDeps(overrides = {}) {
  const calls = [];
  const deps = {
    officialUsage: {
      async claude(options) {
        calls.push(["claude.usage", options]);
        return [{ label: "5시간", usedPercent: 30, resetText: "" }];
      },
      async codex(options) {
        calls.push(["codex.usage", options]);
        return [{ label: "5시간", usedPercent: 40, resetText: "" }];
      },
    },
    claudeAccountSwitcher: {
      listProfiles(hint) { calls.push(["claude.listProfiles", hint]); return [{ id: "claude-profile" }]; },
    },
    antigravityAccountSwitcher: {
      async read() { return { token: { access_token: "agy-access", refresh_token: "agy-refresh" } }; },
      listProfiles: () => [{ id: "agy-profile" }],
    },
    getClaudeAuthStatus: async () => ({ email: "me@example.com", subscriptionType: "max" }),
    providerVersion: () => "1.4.2",
    ...overrides,
  };
  return { deps, calls };
}

// 공급자 서버를 주소별로 흉내 낸다. 상태 코드를 바꾸면 그 서버만 실패한다. 시험이 끝나면 fetch와 60초 캐시를 되돌린다.
function stubUsageServers(t, { agyStatus = 200 } = {}) {
  const originalFetch = global.fetch;
  const requests = [];
  clearUsageCache();
  t.after(() => {
    global.fetch = originalFetch;
    clearUsageCache();
  });
  global.fetch = async (url) => {
    requests.push(url);
    if (url.endsWith("/oauth2/v2/userinfo")) return jsonResponse({ email: "agy@example.com" });
    if (url.endsWith(":loadCodeAssist")) {
      return jsonResponse({ cloudaicompanionProject: "project-1", currentTier: { name: "pro-tier" } }, agyStatus);
    }
    if (url.endsWith(":retrieveUserQuotaSummary")) {
      return jsonResponse({ groups: [{ displayName: "Gemini", buckets: [{ displayName: "5시간", remainingFraction: 0.75 }] }] }, agyStatus);
    }
    throw new Error(`예상하지 못한 주소: ${url}`);
  };
  return requests;
}

test("사용량 묶음은 Claude → Codex → AGY 순서로 공급자마다 게이지를 돌려준다", async (t) => {
  stubUsageServers(t);
  const { deps } = snapshotDeps();
  const snapshots = createProviderSnapshots(deps);
  const usage = await snapshots.getUsageData();
  assert.deepEqual(usage.map((entry) => [entry.id, entry.label]), [["claude", "Claude"], ["codex", "Codex"], ["agy", "AGY"]]);
  assert.deepEqual(usage.map((entry) => entry.error), [undefined, undefined, undefined]);
  assert.deepEqual(usage.map((entry) => entry.gauges[0].usedPercent), [30, 40, 25]);
  // 설정 창은 같은 조회에서 저장된 계정 목록도 받는다.
  const { claude, agy, codexUsage } = await snapshots.loadProviderSnapshots(false);
  assert.deepEqual(claude.accounts, [{ id: "claude-profile" }]);
  assert.deepEqual(agy.accounts, [{ id: "agy-profile" }]);
  assert.equal(codexUsage.id, "codex");
});

test("조회가 실패하면 공급자마다 화면에 보일 이유를 단다(로그인 필요·공식 조회 실패의 까닭)", async (t) => {
  const failing = (provider, message) => ({
    officialUsage: {
      claude: async () => (provider === "claude" ? Promise.reject(new Error(message)) : [{ label: "5시간", usedPercent: 30 }]),
      codex: async () => (provider === "codex" ? Promise.reject(new Error(message)) : [{ label: "5시간", usedPercent: 40 }]),
    },
  });
  const cases = [
    {
      name: "Codex 사용량을 못 읽음",
      overrides: failing("codex", "응답 시간 초과"),
      expected: { codex: "사용량을 읽지 못했습니다: 응답 시간 초과" },
    },
    {
      name: "Claude 로그인 정보가 없음",
      overrides: { claudeAccountSwitcher: { listProfiles: () => [] } },
      expected: { claude: "로그인 필요" },
      // 로그인이 없으면 계정도 없다(저장해 둔 계정 목록은 없앴다).
      check: async (snapshots) => assert.deepEqual((await snapshots.loadProviderSnapshots(false)).claude.accounts, []),
    },
    {
      name: "Claude CLI가 /usage를 모름",
      overrides: failing("claude", "이 Claude CLI는 사용량 조회(/usage)를 지원하지 않습니다"),
      expected: { claude: "사용량을 읽지 못했습니다: 이 Claude CLI는 사용량 조회(/usage)를 지원하지 않습니다" },
    },
    {
      name: "AGY 로그인 정보가 없음",
      overrides: {
        antigravityAccountSwitcher: {
          read: async () => { throw new Error("no login"); },
          listProfiles: () => [{ id: "saved-agy" }],
        },
      },
      expected: { agy: "로그인 필요" },
      check: async (snapshots) => assert.deepEqual((await snapshots.loadProviderSnapshots(false)).agy.accounts, [{ id: "saved-agy" }]),
    },
    {
      name: "AGY 서버 오류(500)",
      servers: { agyStatus: 500 },
      expected: { agy: "조회 불가" },
    },
  ];
  for (const entry of cases) {
    await t.test(entry.name, async (st) => {
      stubUsageServers(st, entry.servers);
      const { deps, calls } = snapshotDeps(entry.overrides);
      const snapshots = createProviderSnapshots(deps);
      const usage = await snapshots.getUsageData();
      // 실패한 공급자만 이유가 붙고, 나머지는 그대로 읽힌다.
      assert.deepEqual(
        Object.fromEntries(usage.map((item) => [item.id, item.error])),
        { claude: undefined, codex: undefined, agy: undefined, ...entry.expected }
      );
      for (const item of usage) {
        if (item.error) assert.deepEqual(item.gauges, [], item.id);
        else assert.ok(item.gauges.length > 0, item.id);
      }
      if (entry.check) await entry.check(snapshots, calls);
    });
  }
});

test("새로 고침은 AGY의 60초 캐시(계정 조회 포함)를 건너뛰고, Claude·Codex 공식 조회에는 새로 고침 여부를 넘긴다", async (t) => {
  const requests = stubUsageServers(t);
  const { deps, calls } = snapshotDeps();
  const snapshots = createProviderSnapshots(deps);
  const count = (suffix) => requests.filter((url) => url.endsWith(suffix)).length;
  await snapshots.getUsageData();
  await snapshots.getUsageData();
  assert.equal(count(":retrieveUserQuotaSummary"), 1);
  await snapshots.getUsageData({ forceUsage: true });
  assert.equal(count(":retrieveUserQuotaSummary"), 2);
  // 공식 조회의 60초 캐시는 official-usage.js가 맡으므로 새로 고침 여부를 그대로 넘긴다.
  for (const name of ["claude.usage", "codex.usage"]) {
    assert.deepEqual(
      calls.filter(([entry]) => entry === name).map(([, options]) => options),
      [{ force: false }, { force: false }, { force: true }],
      name
    );
  }
  assert.ok(requests.every((url) => !/anthropic\.com|chatgpt\.com/.test(url)), "Claude·Codex 사용량 서버를 직접 부르지 않는다");
});

test("계정 표시는 상태 조회의 이메일·플랜을 넘겨 만들고, 로그인 정보는 저장하지 않는다", async (t) => {
  stubUsageServers(t);
  const { deps, calls } = snapshotDeps();
  await createProviderSnapshots(deps).loadProviderSnapshots(false);
  const hints = (name) => calls.filter(([entry]) => entry === name).map(([, hint]) => hint);
  assert.deepEqual(hints("claude.listProfiles"), [{ email: "me@example.com", plan: "max" }]);
  assert.equal(calls.some(([name]) => /snapshot|save/i.test(name)), false);
});
