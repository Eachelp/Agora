// 설정 창과 채팅 사이드바의 공급자별 계정·사용량 묶음, 그리고 agy `/usage` 응답을 막대로 바꾸는 계산.
// 사용량은 모두 공식 CLI가 자기 로그인으로 읽는다(official-usage.js). 이 파일은 로그인 토큰을 읽지도, 사용량 서버를 부르지도 않는다.

function clampPercent(value) {
  return Math.min(100, Math.max(0, Math.round(value)));
}

// 공식 CLI 사용량 캐시(official-usage.js)를 비운다. 계정 모듈(account-switching.js)은 이 함수만 부른다.
const extraCacheClears = new Set();

function clearUsageCache(provider = null) {
  for (const clear of extraCacheClears) clear(provider);
}

// 화면에 쓰는 두 구간입니다. 공급자가 몇 개를 주든 여기로 줄여서 보여 줍니다.
const WINDOW_5H = "5시간";
const WINDOW_WEEK = "주간";

// 공급자마다 창 이름 표기가 제각각이라(5시간 / 5h / five_hour / 일주일 / seven_day …)
// 넓게 받아들여 두 구간으로만 분류합니다. 어디에도 해당하지 않으면 null입니다.
function formatAgyGroupLabel(name) {
  let text = String(name || "").trim();
  if (/claude\s*(?:and|&)\s*gpt(?:\s*models)?/i.test(text)) {
    return "Claude / GPT";
  }
  return text.replace(/\s+models$/i, "").trim();
}

function formatAgyBucketLabel({ window, bucketName }) {
  if (window) return window;
  let text = String(bucketName || "").trim();
  text = text.replace(/\s*(?:limit|remaining|한도|남음)\b/gi, "").trim();
  return text || "기타";
}

function classifyWindow(text) {
  const value = String(text || "").trim().toLowerCase();
  if (!value) return null;
  if (/(?:^|[^0-9])5[\s-]*(?:시간|h(?![a-z])|hours?)|five[_\s-]?hours?/.test(value)) return WINDOW_5H;
  if (/주간|일주일|주\s*단위|1\s*주|7\s*일|weekly|week|seven[_\s-]?days?/.test(value)) return WINDOW_WEEK;
  return null;
}

// 5시간대 1개 + 주간대 1개만 남깁니다. 같은 구간이 여러 개면 가장 빡빡한(많이 쓴) 것을 씁니다.
// 어느 쪽도 분류되지 않으면 공급자가 이름을 바꾼 경우이므로 원래 목록을 그대로 돌려줍니다.
function pickPrimaryWindows(gauges) {
  const strip = ({ window, ...rest }) => rest;
  const tightest = (target) =>
    gauges
      .filter((gauge) => gauge.window === target)
      .sort((a, b) => b.usedPercent - a.usedPercent)[0] || null;

  const picked = [tightest(WINDOW_5H), tightest(WINDOW_WEEK)].filter(Boolean);
  if (picked.length === 0) return gauges.map(strip);
  return picked.map((gauge) => ({ ...strip(gauge), label: gauge.window }));
}

function normalizeAgyQuota(data) {
  const groups = data?.groups || [];
  if (groups.length === 0) return [];
  // 예전 서버 응답은 bucketId·displayName, agy `/usage --output-format json`(1.5.20)은 id·name을 쓴다. 둘 다 받는다.
  const bucketIdOf = (bucket) => String(bucket?.bucketId || bucket?.id || "");

  const parseBucket = (group, bucket) => {
    // Number("")·Number(false)·Number([])는 0이라 빈 값이 "100% 사용"으로 보인다. 수와 빈칸이 아닌 문자열만 받고,
    // 앞 키가 빈 값이면 뒤 키를 쓴다.
    const toNumber = (raw) => (typeof raw === "number" || (typeof raw === "string" && raw.trim()) ? Number(raw) : Number.NaN);
    const remaining = [bucket.remainingFraction, bucket.remaining_fraction].map(toNumber).find(Number.isFinite);
    if (remaining === undefined) return null;
    const bucketName = bucket.displayName || bucket.name || bucket.window || "";
    // 구간은 화면용 문구(displayName·name)보다 기계용 필드(window: "weekly", id: "gemini-weekly")로
    // 먼저 가립니다. 문구는 Google이 언제든 바꿀 수 있습니다.
    const window = classifyWindow(bucket.window) || classifyWindow(bucketIdOf(bucket)) || classifyWindow(bucketName);
    return {
      groupName: group.displayName || group.name || "",
      bucketName,
      window,
      usedPercent: clampPercent((1 - remaining) * 100),
      resetText: bucket.resetTime || bucket.reset_time || "",
    };
  };

  // 한도 그룹은 세 갈래입니다(2026-10, agy 1.4.0의 /usage와 같은 응답. agy 1.5.20은 Argon 그룹 없이 두 갈래를 준다).
  //   일반 Gemini 그룹 "Gemini Models"(bucketId gemini-weekly·gemini-5h) → AGY 줄의 5시간·주간 칸
  //   모델 전용 그룹 "Gemini 4 Argon"(bucketId gemini-argon-…) → 그 모델만의 한도, 사이드바 아래 줄
  //   외부 모델 그룹 "Claude and GPT models"(bucketId 3p-…) → 상세 보기에만
  // 모델 전용 그룹도 이름에 Gemini가 들어 있어, 가려내지 않으면 가장 많이 쓴 Argon 주간이
  // AGY 주간 칸을 차지합니다.
  const groupName = (group) => String(group?.displayName || group?.name || "").trim();
  const isThirdParty = (group) =>
    /claude|gpt/i.test(groupName(group)) ||
    (group?.buckets || []).some((bucket) => /^3p[-_]/i.test(bucketIdOf(bucket)));
  const isGeneralGemini = (group) =>
    /^gemini(?:\s+models?)?$/i.test(groupName(group)) ||
    (group?.buckets || []).some((bucket) => /^gemini-[a-z0-9]+$/i.test(bucketIdOf(bucket)));
  const geminiGroups = groups.filter((group) => /gemini/i.test(groupName(group)));
  const generalGroups = geminiGroups.filter(isGeneralGemini);

  // 일반 그룹을 알아보지 못하면(옛 응답·이름 변경) 예전처럼 Gemini 그룹 전체에서 가장 빡빡한
  // 창을 씁니다. Gemini가 아예 없으면 첫 그룹을 쓰되, Claude/GPT 그룹은 대표로 올리지 않습니다.
  // 응답에서 Gemini 그룹이 빠졌을 때 Claude/GPT 한도가 AGY 한도처럼 보이면 안 됩니다.
  const primaryGroups = generalGroups.length > 0
    ? generalGroups
    : geminiGroups.length > 0
      ? geminiGroups
      : [groups.find((group) => !isThirdParty(group))].filter(Boolean);
  const scopedGroups = generalGroups.length > 0
    ? geminiGroups.filter((group) => !generalGroups.includes(group))
    : [];
  const secondaryGroups = groups.filter((group) => !primaryGroups.includes(group) && !scopedGroups.includes(group));

  const primaryBuckets = primaryGroups.flatMap((group) =>
    (group.buckets || []).map((b) => parseBucket(group, b)).filter(Boolean)
  );
  const primaryGauges = pickPrimaryWindows(
    primaryBuckets.map((b) => ({
      label: [b.groupName, b.bucketName].filter(Boolean).join(" · "),
      window: b.window,
      usedPercent: b.usedPercent,
      resetText: b.resetText,
    }))
  );

  // 모델 전용 한도에는 scope(사이드바 아래 줄 이름)와 window(5시간·주간)를 붙입니다.
  // 상세 보기 라벨은 전체 이름("Gemini 4 Argon · 주간"), 사이드바는 짧은 이름("Argon")을 씁니다.
  const scopedGauges = scopedGroups.flatMap((group) => {
    const fullName = formatAgyGroupLabel(groupName(group));
    const scope = fullName.replace(/^gemini\s+\d+(?:\.\d+)?\s+/i, "").trim() || fullName;
    return (group.buckets || []).flatMap((bucket) => {
      const parsed = parseBucket(group, bucket);
      if (!parsed) return [];
      return [{
        label: [fullName, formatAgyBucketLabel(parsed)].filter(Boolean).join(" · "),
        usedPercent: parsed.usedPercent,
        resetText: parsed.resetText,
        ...(parsed.window ? { scope, window: parsed.window } : {}),
      }];
    });
  });

  // 비 Gemini 그룹(Claude, GPT-OSS 등 AGY 별도 할당량 모델)도 상세 보기에서 확인할 수 있게 보존합니다.
  const otherGauges = secondaryGroups.flatMap((group) =>
    (group.buckets || []).flatMap((bucket) => {
      const parsed = parseBucket(group, bucket);
      if (!parsed) return [];
      const groupLabel = formatAgyGroupLabel(parsed.groupName);
      const bucketLabel = formatAgyBucketLabel(parsed);
      const label = [groupLabel, bucketLabel].filter(Boolean).join(" · ");
      return [{
        label,
        usedPercent: parsed.usedPercent,
        resetText: parsed.resetText,
      }];
    })
  );

  if (primaryGauges.length === 0 && scopedGauges.length === 0 && otherGauges.length === 0) {
    return groups.flatMap((group) =>
      (group.buckets || []).flatMap((bucket) => {
        const parsed = parseBucket(group, bucket);
        if (!parsed) return [];
        return [{
          label: [parsed.groupName, parsed.bucketName].filter(Boolean).join(" · "),
          usedPercent: parsed.usedPercent,
          resetText: parsed.resetText,
        }];
      })
    );
  }

  return [...primaryGauges, ...scopedGauges, ...otherGauges];
}

// 설정 창과 채팅 사이드바가 함께 쓰는 공급자별 계정·사용량 묶음. 계정 전환기, Claude 로그인 상태 확인,
// 공식 CLI 사용량 조회, Gemini API 모드 여부는 main.js가 넘깁니다.
function createProviderSnapshots({
  claudeAccountSwitcher,
  antigravityAccountSwitcher,
  // 공식 CLI로 읽는 사용량(official-usage.js의 createOfficialUsage). main.js가 넘긴다.
  officialUsage,
  // 이용 정책 때문에 AGY를 부르지 않는가(agy-policy.js). main.js가 넘긴다.
  agyAccessPaused = false,
  // Gemini API 모드가 켜져 있는가(gemini-api.js). 조회할 때마다 지금 값을 묻는다.
  geminiApiMode = () => false,
}) {
  if (typeof officialUsage?.clear === "function") extraCacheClears.add(officialUsage.clear);
  // 공식 경로가 실패해도 직접 호출로 되돌아가지 않는다. 까닭을 그대로 보인다.
  const usageError = (error) => `사용량을 읽지 못했습니다: ${error?.message || String(error)}`;

  async function loadCodexUsage(forceUsage) {
    try {
      return { id: "codex", label: "Codex", gauges: await officialUsage.codex({ force: forceUsage }) };
    } catch (error) {
      return { id: "codex", label: "Codex", error: usageError(error), gauges: [] };
    }
  }

  function apiModeOn() {
    try {
      return Boolean(geminiApiMode());
    } catch {
      return false;
    }
  }

  // AGY 사용량은 agy가 자기 로그인으로 읽은 `/usage` 결과만 보인다(official-usage.js). Agora는 agy의 로그인 토큰을 읽지 않는다.
  // 계정 목록은 이 PC의 계정 파일에서 이메일만 본다.
  async function loadAntigravityProvider(forceUsage) {
    const accounts = () => antigravityAccountSwitcher.listProfiles();
    // 정책 스위치가 켜져 있으면 agy를 띄우지 않는다.
    if (agyAccessPaused) {
      return { accounts: accounts(), usage: { id: "agy", label: "AGY", error: "조회 중지(약관)", gauges: [] } };
    }
    // API 모드 동안 Agora는 agy 실행 파일을 띄우지 않는다. 사용량 조회도 마찬가지다. 고장이 아니라 사용자가 고른 상태이므로
    // error가 아닌 note로 보낸다(화면은 오류 대신 중립 안내로 보이고 환경 진단 단추를 달지 않는다).
    if (apiModeOn()) {
      return { accounts: accounts(), usage: { id: "agy", label: "AGY", note: "API 모드", gauges: [] } };
    }
    let usage;
    try {
      usage = { id: "agy", label: "AGY", gauges: await officialUsage.agy({ force: forceUsage }) };
    } catch (error) {
      usage = { id: "agy", label: "AGY", error: usageError(error), gauges: [] };
    }
    return { accounts: accounts(), usage };
  }

  async function loadClaudeProvider(forceUsage) {
    // 로그인 여부·계정은 공식 `claude auth status --json`으로 읽는다(로그인 파일은 읽지 않는다).
    const accounts = await claudeAccountSwitcher.refresh();
    if (accounts.length === 0) {
      // 상태 조회 자체가 막혔으면 "로그인 필요"라고 단정하지 않는다.
      const error = claudeAccountSwitcher.statusError ? "로그인 상태를 확인하지 못했습니다" : "로그인 필요";
      return {
        accounts,
        usage: { id: "claude", label: "Claude", error, gauges: [] },
      };
    }

    let usage;
    try {
      usage = { id: "claude", label: "Claude", gauges: await officialUsage.claude({ force: forceUsage }) };
    } catch (error) {
      usage = { id: "claude", label: "Claude", error: usageError(error), gauges: [] };
    }
    return { accounts, usage };
  }

  // 세 공급자의 계정·한도를 한 번에 읽습니다. 설정 창과 채팅 사이드바가 같은 경로를 씁니다.
  // 세 조회 모두 CLI를 띄우므로 Claude → Codex → AGY 차례로 돈다(Windows 일부 환경에서 .cmd를 동시에 띄우면 EPERM,
  // provider-capabilities.js).
  async function loadProviderSnapshots(forceUsage) {
    const claude = await loadClaudeProvider(forceUsage);
    const codexUsage = await loadCodexUsage(forceUsage);
    const agy = await loadAntigravityProvider(forceUsage);
    return { codexUsage, agy, claude };
  }

  // 한도 게이지만 필요한 호출자(채팅 사이드바)를 위한 가벼운 형태입니다.
  // 공식 조회의 60초 캐시(official-usage.js)가 그대로 작동하므로 force가 아니면 재조회하지 않습니다.
  // 순서는 provider-capabilities/레일과 같은 Claude → Codex → AGY로 고정합니다.
  async function getUsageData({ forceUsage = false } = {}) {
    const { codexUsage, agy, claude } = await loadProviderSnapshots(forceUsage);
    return [claude.usage, codexUsage, agy.usage];
  }

  return { loadProviderSnapshots, getUsageData };
}

module.exports = {
  classifyWindow,
  clearUsageCache,
  createProviderSnapshots,
  normalizeAgyQuota,
  pickPrimaryWindows,
};
