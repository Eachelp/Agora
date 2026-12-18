"use strict";
// 사용량 막대(설정 창·채팅 사이드바)를 공식 CLI에게 물어 채운다. Claude는 `claude -p /usage`, Codex는 App Server의
// account/rateLimits/read, AGY는 `agy -p /usage`다. 세 CLI가 자기 로그인으로 조회하므로 Agora는 로그인 토큰을 읽지도,
// 사용량 서버를 직접 부르지도 않는다(Anthropic 약관은 Claude Code 밖의 도구가 OAuth 토큰을 다루는 것을 막고, Antigravity
// 약관 6조 (a)는 Antigravity의 토큰을 외부 소프트웨어에서 쓰는 것을 막는다). 공식 경로가 실패해도 직접 호출로 되돌아가지 않고
// 까닭을 보인다.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { rateWindowLabel } = require("./codex-usage-label");
const { readCodexRateLimits } = require("./providers/codex");
const { killTree } = require("./chat/chat-agent-runner");
const { normalizeAgyQuota } = require("./provider-usage");
const { agentRunEnv } = require("./chat/chat-argv");

// 사용량 막대를 다시 묻는 최소 간격. 예전 직접 조회의 캐시와 같다(설정 창의 [새로고침]은 force로 건너뛴다).
const USAGE_TTL_MS = 60000;
// `/usage`는 모델을 부르지 않는 로컬 명령이다(약 1초). 세션을 디스크에 남기지 않는다.
const CLAUDE_USAGE_ARGS = Object.freeze(["-p", "/usage", "--output-format", "json", "--no-session-persistence"]);
const CLAUDE_USAGE_TIMEOUT_MS = 20000;
// agy 자신의 `/usage` 명령(agy 1.5.20에서 확인). 모델을 부르지 않고 num_turns 0으로 답한다.
// --disable-slash-commands는 붙이지 않는다. 붙이면 `/usage`가 명령이 아니라 모델에게 가는 글이 된다.
const AGY_USAGE_ARGS = Object.freeze(["-p", "/usage", "--output-format", "json"]);
const AGY_USAGE_TIMEOUT_MS = 20000;
// 시간 초과로 끝난 뒤 다시 띄우지 않는 시간(Claude·AGY 같다). /usage를 모델로 보내는 CLI가 20초를 넘기면 버전 기억이 남지
// 않으므로, 새로고침마다 다시 띄워 한도를 쓰지 않게 막는다. 느린 PC일 수 있어 "지원하지 않음"으로 기억하지는 않는다.
const CLAUDE_TIMEOUT_BACKOFF_MS = 10 * 60 * 1000;
const MAX_OUTPUT_BYTES = 1024 * 1024;

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

// Claude가 문장으로 주는 초기화 시각("Dec 6, 12pm (Asia/Seoul)", "3:30pm (Asia/Seoul)")을 읽는다.
// 이 PC의 시간대이면 ISO 시각으로 바꿔 화면이 "12/6 12:00 (3일 후 초기화)"처럼 보이게 하고, 다른 시간대이면 한국어 문장으로 옮긴다.
// 읽지 못하면 원문 그대로 둔다.
function claudeResetText(raw, now = new Date(), localZone = Intl.DateTimeFormat().resolvedOptions().timeZone) {
  const text = String(raw || "").trim();
  const match = /^(?:([A-Za-z]{3,9})\.?\s+(\d{1,2}),?\s+(?:at\s+)?)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)\s*(?:\(([^)]+)\))?$/i.exec(text);
  if (!match) return text;
  const [, monthName, dayText, hourText, minuteText, meridiem, zone] = match;
  const month = monthName ? MONTHS.indexOf(monthName.slice(0, 3).toLowerCase()) : -1;
  if (monthName && month < 0) return text;
  let hour = Number(hourText) % 12;
  if (meridiem.toLowerCase() === "pm") hour += 12;
  const minute = Number(minuteText || 0);
  if (hour > 23 || minute > 59) return text;
  if (zone && zone !== localZone) {
    const date = monthName ? `${month + 1}월 ${Number(dayText)}일 ` : "";
    const clock = `${hour < 12 ? "오전" : "오후"} ${hour % 12 || 12}시${minute ? ` ${minute}분` : ""}`;
    return `${date}${clock} (${zone})`;
  }
  const at = new Date(now);
  at.setSeconds(0, 0);
  at.setHours(hour, minute);
  if (monthName) {
    at.setMonth(month, Number(dayText));
    // 연도가 없다. 이미 하루 넘게 지난 날짜면 내년이다(12월에 받은 "Jan 2").
    if (at.getTime() < now.getTime() - 24 * 60 * 60 * 1000) at.setFullYear(at.getFullYear() + 1);
  } else if (at.getTime() <= now.getTime()) {
    at.setDate(at.getDate() + 1);
  }
  return at.toISOString();
}

// 막대 이름은 아는 것만 한국어로 옮긴다. 모르는 이름은 원문 그대로 둔다.
// "Current session"은 5시간 구간으로 본다(2026-12-01 출력에는 그 줄이 없어 문구는 확인하지 못했다).
function claudeGaugeName(name) {
  const value = String(name || "").trim();
  if (/^current session$/i.test(value)) return { label: "5시간" };
  if (/^current week \(all models\)$/i.test(value)) return { label: "주간" };
  const scoped = /^current week \((.+)\)$/i.exec(value);
  if (scoped) return { label: `${scoped[1]} · 주간`, scope: scoped[1], window: "주간" };
  return { label: value };
}

// `/usage`의 result 문장에서 "이름: N% used · resets …" 줄만 막대로 읽는다. 아래의 기여도 줄("83%  Start fresh …")은
// "이름:" 꼴이 아니라 읽지 않는다.
function parseClaudeUsageText(text, now = new Date()) {
  const gauges = [];
  for (const line of String(text || "").split(/\r?\n/)) {
    const match = /^\s*([^:\n]{1,80}?):\s*(\d{1,3}(?:\.\d+)?)%\s+used\b(?:\s*[·•|-]\s*resets?\s+(.+?))?\s*$/i.exec(line);
    if (!match) continue;
    const percent = Math.min(100, Math.max(0, Math.round(Number(match[2]))));
    gauges.push({ ...claudeGaugeName(match[1]), usedPercent: percent, resetText: match[3] ? claudeResetText(match[3], now) : "" });
  }
  return gauges;
}

// 출력 전체가 JSON 하나이면 그것을, 아니면 끝에서부터 처음 읽히는 JSON 줄을 돌려준다(앞에 경고 줄이 붙는 경우).
function lastJsonObject(stdout) {
  const text = String(stdout || "").trim();
  for (const candidate of [text, ...text.split(/\r?\n/).reverse()]) {
    if (!candidate.startsWith("{")) continue;
    try {
      const data = JSON.parse(candidate);
      if (data && typeof data === "object") return data;
    } catch {
      // 다음 줄을 본다.
    }
  }
  return null;
}

// `claude -p /usage --output-format json`의 응답을 받아들일지 정한다. 로컬 명령으로 답한 것(local_command "usage",
// num_turns 0)만 받는다. 모델이 실제로 불린 응답(num_turns > 0 또는 total_cost_usd > 0)은 이 CLI 버전이 명령을 모르고
// 모델에 보내 사용자의 한도를 쓴 것이다. 그때만 unsupported로 알려 같은 버전에서는 다시 부르지 않게 한다.
// 모델을 부르지 않고 끝난 비정상 응답(로그인 풀림, 일시적 오류 등)은 이번 조회만 실패로 알리고 다음에 다시 부른다.
function readClaudeUsageResponse(stdout, now = new Date()) {
  const data = lastJsonObject(stdout);
  if (!data) return { ok: false, reason: "응답을 해석하지 못했습니다" };
  const modelCalled = Number(data.num_turns) > 0 || Number(data.total_cost_usd) > 0;
  if (modelCalled) {
    return { ok: false, unsupported: true, reason: "이 Claude CLI는 /usage를 모델에 보냈습니다(사용량 조회를 지원하지 않음)" };
  }
  if (data.is_error) return { ok: false, reason: "Claude CLI가 오류를 알렸습니다" };
  if (data.local_command !== "usage") return { ok: false, reason: "Claude CLI가 사용량을 돌려주지 않았습니다" };
  const gauges = parseClaudeUsageText(data.result, now);
  if (gauges.length === 0) return { ok: false, reason: "사용량 문구를 해석하지 못했습니다" };
  return { ok: true, gauges };
}

// 1970년(유닉스 기준 시각) 근처나 읽을 수 없는 초기화 시각은 모르는 것으로 둔다. agy 1.5.20은 쓰지 않은 Claude/GPT 한도에
// "1970-01-01T00:00:00Z"를 준다. 그대로 두면 화면이 "이미 초기화됨"이나 56년 전 날짜를 보인다.
const RESET_TIME_FLOOR_MS = Date.UTC(2000, 0, 1);

function agyResetText(raw) {
  const ms = Date.parse(String(raw || ""));
  if (!Number.isFinite(ms) || ms < RESET_TIME_FLOOR_MS) return "";
  return new Date(ms).toISOString();
}

// `agy -p /usage --output-format json`의 응답을 받아들일지 정한다. agy가 명령으로 답한 것(command.name "usage", num_turns 0)만
// 받는다. 모델이 실제로 불린 응답(num_turns > 0 또는 토큰 수 > 0)은 이 agy 버전이 명령을 모르고 모델에 보내 한도를 쓴 것이다.
// 그때만 unsupported로 알려 같은 버전에서는 다시 부르지 않게 한다. 모델을 부르지 않고 끝난 비정상 응답(로그인 풀림, 일시적
// 오류 등)은 이번 조회만 실패로 알린다. 그룹 목록은 버전마다 달라(Argon 그룹이 있다가 없어졌다) 고정하지 않는다.
function readAgyUsageResponse(stdout) {
  const data = lastJsonObject(stdout);
  if (!data) return { ok: false, reason: "응답을 해석하지 못했습니다" };
  const tokensUsed = Object.values(data.usage && typeof data.usage === "object" ? data.usage : {})
    .some((value) => Number(value) > 0);
  if (Number(data.num_turns) > 0 || tokensUsed) {
    return { ok: false, unsupported: true, reason: "이 agy는 /usage를 모델에 보냈습니다(사용량 조회를 지원하지 않음)" };
  }
  if (data.status && data.status !== "SUCCESS") return { ok: false, reason: "agy가 오류를 알렸습니다" };
  if (data.num_turns !== 0 || data.command?.name !== "usage") return { ok: false, reason: "agy가 사용량을 돌려주지 않았습니다" };
  const groups = data.command.data?.groups;
  if (!Array.isArray(groups) || groups.length === 0) return { ok: false, reason: "응답에 한도 정보가 없습니다" };
  const gauges = normalizeAgyQuota({
    groups: groups.map((group) => ({
      ...group,
      buckets: (Array.isArray(group?.buckets) ? group.buckets : []).map((bucket) => ({
        ...bucket,
        resetTime: undefined,
        reset_time: agyResetText(bucket?.reset_time ?? bucket?.resetTime),
      })),
    })),
  });
  if (gauges.length === 0) return { ok: false, reason: "응답에 한도 정보가 없습니다" };
  return { ok: true, gauges };
}

// stdin은 닫고(입력을 기다리지 않게) 인자는 배열 그대로 넘긴다. .cmd 셸을 거칠 때도 인자에 셸 특수문자가 없다.
// 시간 초과면 프로세스 트리를 끝낸다(.cmd 셸만 끝내면 그 아래의 CLI가 남는다).
function runUsageCommand({
  args, cliName, commandPath, needsShell, cwd, env, timeoutMs = CLAUDE_USAGE_TIMEOUT_MS, spawnFn = spawn, killTreeFn = killTree,
}) {
  return new Promise((resolve) => {
    let child;
    let stdout = "";
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      try { if (child) killTreeFn(child); } catch { /* 이미 끝났으면 끌 것이 없다. */ }
      finish({ ok: false, timedOut: true, reason: "응답 시간 초과" });
    }, timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    try {
      child = spawnFn(needsShell ? `"${commandPath}"` : commandPath, [...args], {
        cwd, env, shell: Boolean(needsShell), windowsHide: true, stdio: ["ignore", "pipe", "pipe"],
      });
    } catch {
      finish({ ok: false, reason: `${cliName}를 실행하지 못했습니다` });
      return;
    }
    child.on("error", () => finish({ ok: false, reason: `${cliName}를 실행하지 못했습니다` }));
    child.stdout.on("data", (chunk) => {
      if (stdout.length < MAX_OUTPUT_BYTES) stdout += String(chunk);
    });
    child.stderr?.on("data", () => {});
    child.on("close", () => finish({ ok: true, stdout }));
  });
}

function runClaudeUsageCommand(options) {
  return runUsageCommand({ ...options, args: CLAUDE_USAGE_ARGS, cliName: "Claude CLI" });
}

// agy 1.5.x는 로그인이 풀려 있으면 print 모드에서도 브라우저를 여는 도우미를 띄울 수 있다(CodePet c0de98b). 이 실행에서는
// PATH·BROWSER를 비워 그 도우미를 찾지 못하게 한다. 자격 증명은 그대로 읽게 둔다: Windows는 API로 읽고, macOS·Linux는
// 자격 증명 도구 하나만 둔 임시 폴더를 PATH로 준다. 받은 env는 Claude·Codex 조회와 같은 객체라 고치지 않고 복사한다.
async function runAgyUsageCommand({ env = process.env, platform = process.platform, ...options }) {
  const agyEnv = { ...env, ...agentRunEnv({ providerId: "agy", env, platform }) };
  for (const key of Object.keys(agyEnv)) {
    if (/^(path|browser)$/i.test(key)) delete agyEnv[key];
  }
  agyEnv.PATH = "";
  let helperDir = null;
  try {
    if (platform === "win32") {
      agyEnv.NoDefaultCurrentDirectoryInExePath = "1";
    } else {
      const credentialTool = platform === "darwin" ? "/usr/bin/security" : "/usr/bin/secret-tool";
      if (fs.existsSync(credentialTool)) {
        helperDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "agora-agy-"));
        await fs.promises.symlink(credentialTool, path.join(helperDir, path.basename(credentialTool)));
        agyEnv.PATH = helperDir;
      }
    }
    return await runUsageCommand({ timeoutMs: AGY_USAGE_TIMEOUT_MS, ...options, env: agyEnv, args: AGY_USAGE_ARGS, cliName: "agy" });
  } finally {
    if (helperDir) await fs.promises.rm(helperDir, { recursive: true, force: true });
  }
}

// App Server의 rateLimits를 막대로 바꾼다. 기본 한도(rateLimits)의 두 구간과, 따로 오는 한도(rateLimitsByLimitId)의 구간.
// rateLimitResetCredits와 credits는 쓰지 않는다.
function codexRateLimitGauges(result, nowMs = Date.now()) {
  const limits = result?.rateLimits;
  if (!limits || typeof limits !== "object") return [];
  const gauges = [];
  const add = (snapshot, scope) => {
    for (const key of ["primary", "secondary"]) {
      const window = snapshot?.[key];
      if (!window || typeof window !== "object") continue;
      // null·undefined·0 이하는 초기화 시각을 모르는 것이다(Number(null)은 0이라 지난 시각으로 읽히면 사용률을 버리게 된다).
      const resetsAt = window.resetsAt == null ? NaN : Number(window.resetsAt);
      const knownReset = Number.isFinite(resetsAt) && resetsAt > 0;
      const resetPassed = knownReset && resetsAt * 1000 <= nowMs;
      gauges.push({
        label: rateWindowLabel({ window_minutes: Number(window.windowDurationMins), scope }),
        usedPercent: resetPassed ? 0 : Math.min(100, Math.max(0, Number(window.usedPercent) || 0)),
        resetText: resetPassed ? "이미 초기화됨" : knownReset ? new Date(resetsAt * 1000).toISOString() : "",
      });
    }
  };
  add(limits, null);
  for (const [id, snapshot] of Object.entries(result.rateLimitsByLimitId || {})) {
    // 기본 한도와 같은 항목만 뺀다. 기본 한도에 limitId가 없으면 비교하지 않는다(undefined === undefined로 다 빠지지 않게).
    if (!snapshot || (limits.limitId != null && (id === limits.limitId || snapshot.limitId === limits.limitId))) continue;
    add(snapshot, String(snapshot.limitName || snapshot.limitId || id));
  }
  return gauges;
}

// providerCommand(id): 탐지 서비스가 찾은 실행 파일 { commandPath, needsShell, version } 또는 null(main.js가 넘긴다).
// memory: { get(), set(value) } — /usage를 모르는 Claude·agy 버전을 기억한다(앱을 다시 켜도 같은 버전은 부르지 않는다).
function createOfficialUsage({
  providerCommand,
  memory = { get: () => null, set() {} },
  spawnFn = spawn,
  codexRequest = readCodexRateLimits,
  cwd = null,
  env = process.env,
  platform = process.platform,
  now = () => Date.now(),
  claudeTimeoutMs = CLAUDE_USAGE_TIMEOUT_MS,
  agyTimeoutMs = AGY_USAGE_TIMEOUT_MS,
  killTreeFn = killTree,
} = {}) {
  const cache = new Map();
  // CLI 조회가 시간 초과로 끝난 시각(공급자별). CLAUDE_TIMEOUT_BACKOFF_MS 동안은 새로고침해도 다시 띄우지 않는다.
  const timedOutAt = new Map();

  async function cached(key, force, load) {
    const old = cache.get(key);
    if (!force && old && now() - old.at < USAGE_TTL_MS) return old.value;
    const value = Promise.resolve().then(load);
    cache.set(key, { at: now(), value });
    try {
      return await value;
    } catch (error) {
      if (cache.get(key)?.value === value) cache.delete(key);
      throw error;
    }
  }

  // 사용자의 프로젝트가 아닌 빈 폴더에서 돈다.
  function neutralDir() {
    const dir = cwd || path.join(os.tmpdir(), "agora-usage");
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  // `<cli> -p /usage`로 읽는 공급자(Claude·AGY)의 공통 흐름: 실행 파일 확인 → 지원하지 않는 버전이면 띄우지 않음 →
  // 시간 초과 뒤 기다리는 중이면 띄우지 않음 → 60초 캐시 → 실행·해석. 모델이 불린 응답이면 그 버전을 기억한다.
  async function cliUsage({ id, cliName, memoryKey, run, read, timeoutMs }, force) {
    const command = await providerCommand(id);
    if (!command?.commandPath) throw new Error(`${cliName}를 찾지 못했습니다`);
    const unsupported = memory.get()?.[memoryKey];
    if (unsupported && unsupported === (command.version || "unknown")) {
      throw new Error(`이 ${cliName} 버전은 사용량 조회(/usage)를 지원하지 않습니다`);
    }
    const lastTimeout = timedOutAt.get(id);
    if (lastTimeout !== undefined && now() - lastTimeout < CLAUDE_TIMEOUT_BACKOFF_MS) {
      const minutes = Math.max(1, Math.ceil((CLAUDE_TIMEOUT_BACKOFF_MS - (now() - lastTimeout)) / 60000));
      throw new Error(`직전 조회가 응답 시간 초과로 끝나 ${minutes}분 뒤에 다시 조회합니다`);
    }
    return cached(id, force, async () => {
      const result = await run({ ...command, cwd: neutralDir(), env, platform, spawnFn, timeoutMs, killTreeFn });
      if (result.timedOut) {
        timedOutAt.set(id, now());
        throw new Error(`응답 시간 초과(${Math.round(CLAUDE_TIMEOUT_BACKOFF_MS / 60000)}분 뒤에 다시 조회합니다)`);
      }
      if (!result.ok) throw new Error(result.reason);
      const reply = read(result.stdout, new Date(now()));
      if (!reply.ok) {
        if (reply.unsupported) memory.set({ ...(memory.get() || {}), [memoryKey]: command.version || "unknown" });
        throw new Error(reply.reason);
      }
      return reply.gauges;
    });
  }

  function claude({ force = false } = {}) {
    return cliUsage({
      id: "claude", cliName: "Claude CLI", memoryKey: "claudeUnsupportedVersion",
      run: runClaudeUsageCommand, read: readClaudeUsageResponse, timeoutMs: claudeTimeoutMs,
    }, force);
  }

  // AGY는 Gemini API 모드나 정책 스위치가 켜져 있으면 부르지 않는다. 그 판단은 호출자(provider-usage.js)가 먼저 한다.
  function agy({ force = false } = {}) {
    return cliUsage({
      id: "agy", cliName: "agy", memoryKey: "agyUnsupportedVersion",
      run: runAgyUsageCommand, read: readAgyUsageResponse, timeoutMs: agyTimeoutMs,
    }, force);
  }

  async function codex({ force = false } = {}) {
    const command = await providerCommand("codex");
    if (!command?.commandPath) throw new Error("Codex CLI를 찾지 못했습니다");
    return cached("codex", force, async () => {
      const reply = await codexRequest(command.commandPath, command.needsShell, undefined, { env });
      if (!reply?.ok) throw new Error(reply?.reason || "응답이 없습니다");
      const gauges = codexRateLimitGauges(reply.result, now());
      if (gauges.length === 0) throw new Error("응답에 한도 정보가 없습니다");
      return gauges;
    });
  }

  // 계정이 바뀌면(로그인 종료·로그아웃·전체 지우기) 이전 계정의 막대를 지운다. provider-usage.js의 clearUsageCache가 부른다.
  function clear(provider = null) {
    for (const key of [...cache.keys()]) {
      if (!provider || key === provider) cache.delete(key);
    }
  }

  return { claude, codex, agy, clear };
}

module.exports = {
  AGY_USAGE_ARGS,
  CLAUDE_USAGE_ARGS,
  agyResetText,
  claudeResetText,
  codexRateLimitGauges,
  createOfficialUsage,
  parseClaudeUsageText,
  readAgyUsageResponse,
  readClaudeUsageResponse,
  runAgyUsageCommand,
  runClaudeUsageCommand,
};
