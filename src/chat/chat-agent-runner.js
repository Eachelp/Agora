const { spawn, spawnSync } = require("node:child_process");
const fs = require("node:fs");
const { StringDecoder } = require("node:string_decoder");
const { buildRunMetrics } = require("./chat-run-metrics");
const { isInternalToolError, isAgyDenyRuleError } = require("../providers/agy");
const { detectRateLimit, rateLimitMessage, RATE_LIMITED_STOP_REASON } = require("./rate-limit-signal");

// 에이전트 작업은 며칠간 이어질 수도 있으므로 기본 실행 시간 제한을 두지 않습니다.
// timeoutMs는 테스트나 명시적인 호출자가 양수를 전달한 경우에만 적용됩니다.
const DEFAULT_TIMEOUT_MS = null;

// 출력 한도는 서로 다른 세 가지 목적을 가지며 절대 하나로 합치지 않습니다.
//
//   1) captureBytes  — 메모리 보호용 stdout 보존량. 초과해도 실행을 죽이지 않고
//                      앞/뒤만 남기는 tail buffer로 잘라냅니다.
//   2) hardLimitBytes — 명시적으로 요청했을 때만 동작하는 안전 상한. 초과 시
//                      실행을 중단하되 outputLimited 상태로 구분해 보고합니다.
//   3) 표시 한도      — renderer가 담당하며 이 파일에서 다루지 않습니다.
//
// hard limit 기본값이 null인 이유: stdout이 길다는 사실만으로는 실패가 아니고,
// 정상 완료 직전의 run을 죽이면 최종 답변 자체를 잃기 때문입니다.
const DEFAULT_CAPTURE_OUTPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_HARD_OUTPUT_LIMIT_BYTES = null;
const MAX_STDERR_BYTES = 256 * 1024;
const MAX_ARGV_PROMPT_CHARS = 24 * 1024;

// 줄 파서가 미완성 줄로 들고 있을 최대 길이입니다.
// 프로바이더가 줄바꿈 없이 거대한 텍스트를 쏟아내면 이 버퍼가 무한정 커지고,
// 뒤이어 붙는 이벤트 JSON까지 같은 미완성 줄에 묻혀 final을 놓칩니다.
// 한도를 넘으면 앞부분을 버리고 최근 구간만 유지합니다. 이벤트 JSON은 한 줄
// 기준으로 이 길이보다 훨씬 짧으므로 최근 구간만 있어도 복구할 수 있습니다.
const MAX_LINE_BUFFER_CHARS = 256 * 1024;
// 다만 '{'로 시작하는 줄은 이벤트 한 줄일 가능성이 높다. Claude가 이미지를 Read하면 tool_result 한 줄이
// 수백 KB(실제 관찰 최대 800KB)라서, 위 한도로 앞부분을 버리면 줄이 통째로 파싱 불가능해져 이벤트를
// 잃는다. 이런 줄은 캡처 버퍼 크기(8MB)까지는 그대로 모은다.
const MAX_EVENT_LINE_CHARS = 8 * 1024 * 1024;

// 화면에 실시간으로 보이던 중간 답변(deltaText)도 무한정 쌓이지 않도록 상한을 둡니다.
// 초과 시 앞부분은 버리고 최근 구간만 유지해, 오류 진단과 부분 출력 보존에 씁니다.
const MAX_DELTA_TEXT_CHARS = 2 * 1024 * 1024;

// 무음(정체) 감지: 실행 시간 제한은 없지만(위 DEFAULT_TIMEOUT_MS 참고), CLI가
// 크래시 없이 조용히 멈추면 사용자에게는 "입력 중" 표시만 남고 아무 신호가 없습니다.
// 여기서는 실행을 죽이지 않고, stdout/stderr가 이 시간만큼 조용하면 상태 이벤트만
// 남겨 사용자가 판단할 근거를 줍니다. 침묵이 계속되면 같은 간격으로 반복 알립니다.
const DEFAULT_SILENCE_WARNING_MS = 5 * 60 * 1000;
// 마지막 이벤트(terminal final)를 받은 뒤 CLI가 스스로 끝나기를 기다리는 시간입니다.
// AGY CLI는 결과를 낸 뒤 종료 단계(언어 서버 정리)에서 멈출 때가 있어(2026-10 확인),
// 그대로 두면 답은 다 보였는데 "입력 중"이 사라지지 않습니다. 정상 종료는 1초 안팎입니다.
const DEFAULT_FINAL_EXIT_GRACE_MS = 10 * 1000;
// 위 간격보다 촘촘하게 확인해, 경고가 실제 무음 시각에서 너무 늦게 뜨지 않게 합니다.
const SILENCE_CHECK_INTERVAL_MS = 30 * 1000;

// tail buffer가 유지하는 머리 부분 비율. 초반 지시/헤더와 최신 출력이 모두
// 진단에 필요하므로 양쪽을 남기고 중간만 버립니다.
const CAPTURE_HEAD_RATIO = 0.25;
const CAPTURE_ELLIPSIS = "\n[...중략: 출력이 길어 중간 일부를 보존하지 않았습니다...]\n";

// 앞/뒤를 남기고 중간을 버리는 누적 버퍼입니다.
// stdout 전체를 메모리에 들고 있지 않으면서도 최종 답변(보통 마지막에 옵니다)과
// 초반 컨텍스트를 함께 보존합니다.
function createTailBuffer(limitBytes) {
  const limit = Number.isFinite(limitBytes) && limitBytes > 0 ? limitBytes : null;
  const headLimit = limit ? Math.max(1, Math.floor(limit * CAPTURE_HEAD_RATIO)) : null;
  const tailLimit = limit ? Math.max(1, limit - headLimit) : null;
  let head = "";
  let tail = "";
  let totalChars = 0;
  let dropped = false;

  return {
    push(text) {
      if (!text) return;
      totalChars += text.length;
      if (!limit) {
        head += text;
        return;
      }
      if (head.length < headLimit) {
        const room = headLimit - head.length;
        head += text.slice(0, room);
        text = text.slice(room);
        if (!text) return;
      }
      tail += text;
      if (tail.length > tailLimit) {
        tail = tail.slice(tail.length - tailLimit);
        dropped = true;
      }
    },
    get truncated() {
      return dropped;
    },
    get totalChars() {
      return totalChars;
    },
    toString() {
      if (!limit) return head;
      if (!dropped) return head + tail;
      return head + CAPTURE_ELLIPSIS + tail;
    },
  };
}

function quoteForShell(commandPath) {
  return /\s/.test(commandPath) ? `"${commandPath}"` : commandPath;
}

// cmd.exe(shell:true) 경유 시 인자를 개별 인용합니다.
// 참고: cmd는 따옴표 안에서도 %VAR% 확장을 수행하지만, 우리 인자는
// 검증된 플래그/경로뿐이라 %를 포함한 사용자 텍스트가 argv에 실릴 일이 없습니다.
function quoteArgForShell(arg) {
  const text = String(arg);
  if (text === "") return '""';
  if (/[\s&|<>^()"]/.test(text)) return `"${text.replace(/"/g, "")}"`;
  return text;
}
// Windows 명령줄 한도(32767자)는 libuv가 인용한 뒤의 길이에 걸린다. 인용하면 "는 \"가 되고,
// 따옴표(또는 끝) 앞의 역슬래시는 두 배가 되므로 이스케이프된 JSON·로그는 글자 수가 거의 두 배로 는다.
// 여기서는 그 늘어나는 만큼(인자를 감싸는 따옴표 2자는 제외 — 24K 아래 여유 8K가 흡수한다)을 센다.
function argvEscapeOverhead(text) {
  let extra = 0;
  let backslashes = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 92) {
      backslashes += 1;
      continue;
    }
    if (code === 34) extra += backslashes + 1;
    backslashes = 0;
  }
  return extra + backslashes;
}

// 인용한 뒤의 길이가 limit 이내가 되도록 줄인다. 이스케이프가 많은 글은 한 번에 맞지 않으므로
// 비율로 줄여 가며 다시 자른다(대부분의 글은 첫 시도에서 끝난다).
function compactArgvPrompt(prompt, limit = MAX_ARGV_PROMPT_CHARS) {
  const text = String(prompt || "");
  let budget = limit;
  let out = compactToLength(text, budget);
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const size = out.length + argvEscapeOverhead(out);
    if (size <= limit || budget <= 0) break;
    budget = Math.min(budget - 1, Math.floor((budget * limit) / size));
    out = compactToLength(text, budget);
  }
  return out;
}

// 줄 앞쪽에 쓰레기 텍스트가 붙은 이벤트 줄에서 이벤트를 찾는다. 앞쪽 '{'부터 시도하므로 중첩된
// 이벤트도 가장 바깥 객체로 읽힌다.
// 시도 횟수는 상한을 둔다(쓰레기 텍스트 안의 '{'가 아주 많아도 한 줄에 드는 비용을 제한).
const MAX_RECOVERY_ATTEMPTS = 256;
function recoverEmbeddedEvent(line, parseLine) {
  let from = 1; // 0번 위치는 줄 전체 파싱에서 이미 시도했다
  for (let attempt = 0; attempt < MAX_RECOVERY_ATTEMPTS; attempt += 1) {
    const jsonStart = line.indexOf("{", from);
    if (jsonStart < 0) return null;
    const candidate = line.slice(jsonStart);
    try {
      JSON.parse(candidate);
    } catch {
      from = jsonStart + 1;
      continue;
    }
    // JSON으로 읽히는 첫 위치가 이벤트의 시작이다. 파서가 관심 없는 이벤트로 보더라도(null)
    // 그 안쪽 객체를 다시 이벤트로 읽지 않는다.
    return parseLine(candidate);
  }
  return null;
}

function compactToLength(text, limit) {
  if (text.length + argvEscapeOverhead(text) <= limit) return text;

  // 규칙·프로젝트 맥락·결정·작업·최근 기록은 우선순위가 높아 보존한다.
  // 자를 부분은 오직 대화 본문 구간뿐이다. 대화 마커 이전은 그대로 둔다.
  const dialogueMarkers = ["=== 대화 ==="];
  let splitIndex = -1;
  for (const candidate of dialogueMarkers) {
    const idx = text.indexOf(candidate);
    if (idx >= 0) { splitIndex = idx; break; }
  }

  const notice = "\nAGY CLI 명령줄 한도로 이전 대화 일부 생략\n";
  if (splitIndex < 0) {
    // 대화 마커를 찾지 못한 경우: 앞부분을 우선 보존하고 생략 공지를 붙인다.
    const headLen = Math.max(0, Math.min(4000, limit - notice.length - 100));
    const tailLen = Math.max(0, limit - notice.length - headLen);
    return text.slice(0, headLen) + notice + text.slice(-tailLen);
  }
  const header = text.slice(0, splitIndex);
  const body = text.slice(splitIndex);
  if (header.length > limit) {
    // 헤더만으로도 한도를 넘는 드문 경우: 앞부분을 보존한다.
    return text.slice(0, limit);
  }
  const bodyBudget = Math.max(0, limit - header.length - notice.length);
  if (body.length <= bodyBudget) return text;
  const headLength = Math.min(4000, Math.floor(bodyBudget / 2));
  const tailLength = bodyBudget - headLength;
  return header + notice + body.slice(0, headLength) + body.slice(-tailLength);
}

// taskkill이 끝나기 전에 같은 자식을 다시 죽이려는 호출(출력 폭주 중 반복 등)은 무시합니다.
const treeKillStarted = new WeakSet();

// taskkill이 이 시간 안에 끝나지 않으면 더 기다리지 않고 직계 프로세스를 직접 끕니다. taskkill이 끝나지 않는
// 환경(Codex 샌드박스 등)에서는 기다리기만 하면 CLI가 남고 실행도 끝나지 않았습니다. 이때 손자 프로세스는 남을 수 있습니다.
const TREE_KILL_TIMEOUT_MS = 5000;

// 앱 종료 경로 전용. 비동기 taskkill은 앱이 먼저 사라지면 함께 죽어(자식 프로세스 묶음) CLI가 남으므로,
// 종료가 시작된 뒤에는 taskkill이 끝날 때까지 기다린다. 앱이 곧 끝나므로 되돌리지 않는다.
let killTreeSynchronously = false;
function useSynchronousTreeKill() {
  killTreeSynchronously = true;
}

// timeoutMs·spawnTaskkill은 시험에서 끝나지 않는 taskkill을 흉내 낼 때만 넘깁니다.
function killTree(child, platform = process.platform, { timeoutMs = TREE_KILL_TIMEOUT_MS, spawnTaskkill = spawn } = {}) {
  if (!child || child.killed || child.exitCode != null) return;
  if (platform === "win32") {
    // 이미 비동기 taskkill이 걸린 자식도 종료 경로에서는 끝까지 기다려 다시 죽인다.
    if (treeKillStarted.has(child) && !killTreeSynchronously) return;
    treeKillStarted.add(child);
    const killSelf = () => {
      try {
        child.kill();
      } catch {
        // 이미 끝난 프로세스면 끌 것이 없다.
      }
    };
    if (!child.pid) {
      killSelf();
      return;
    }
    // shell(cmd.exe) 경유 실행 시 자식까지 함께 종료해야 합니다.
    // taskkill이 트리를 훑기 전에 부모를 먼저 죽이면 자손이 고아로 남으므로,
    // taskkill이 끝난 뒤(또는 실행 자체가 막혔을 때)에만 직계 프로세스를 닫습니다.
    try {
      if (killTreeSynchronously) {
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: timeoutMs });
        killSelf();
        return;
      }
      const killer = spawnTaskkill("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        windowsHide: true,
        stdio: "ignore",
      });
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        clearTimeout(guard);
        killSelf();
      };
      // 시간 안에 끝나지 않은 taskkill은 그대로 두되(늦게라도 끝나면 남은 자손을 정리한다) 앱이나 시험이
      // 끝나는 것을 붙잡지 않게 놓아 준다. 출력을 받지 않으므로(stdio ignore) 열린 파이프도 없다.
      const guard = setTimeout(() => {
        try {
          killer.unref();
        } catch {
          // 놓아 주지 못해도 직계 프로세스는 바로 아래에서 끈다.
        }
        finish();
      }, timeoutMs);
      killer.on("error", finish);
      killer.on("close", finish);
    } catch {
      killSelf();
    }
  } else {
    child.kill("SIGTERM");
  }
}

// 프로바이더 프로세스 1회 실행.
// - argv는 chat-argv가 만든 검증된 배열이며, 프롬프트는 provider transport에 따라 stdin/argv로 전달합니다.
// - parseLine이 있으면 stdout을 줄 단위로 정규화 이벤트로 바꿔 onEvent로 알립니다.
// - 최종 답변 우선순위: outputFile(codex -o) → parser의 final → stdout 원문.
// - requireFinal이면 명시적인 final이 없을 때 delta-only 출력을 성공으로 승격하지 않습니다.
function runAgentProcess({
  commandPath,
  needsShell = false,
  argv = [],
  prompt,
  cwd,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  platform = process.platform,
  outputFile = null,
  parseLine = null,
  onEvent = null,
  captureOutputBytes = DEFAULT_CAPTURE_OUTPUT_BYTES,
  hardOutputLimitBytes = DEFAULT_HARD_OUTPUT_LIMIT_BYTES,
  onRawChunk = null,
  promptTransport = "stdin",
  silenceWarningMs = DEFAULT_SILENCE_WARNING_MS,
  finalExitGraceMs = DEFAULT_FINAL_EXIT_GRACE_MS,
  requireFinal = null,
  // 이 실행에만 더할 환경 변수(없으면 상위 환경 그대로). 질문 도구를 붙인 Claude 실행의 MCP_TOOL_TIMEOUT에 쓴다.
  extraEnv = null,
}) {
  // 호출자가 명시한 경우에만 구조화된 final을 요구한다. 일반 채팅은 CLI 버전
  // 호환을 위해 중간 출력을 최종 결과로 승격하는 fallback을 쓴다.
  const strictFinal = Boolean(requireFinal);
  const runStartedAt = Date.now();
  let child = null;
  let settled = false;
  let cancelled = false;
  let outputLimitHit = false;
  let timer = null;
  let silenceTimer = null;
  let finalExitTimer = null;
  // 질문 도구로 사용자의 답을 기다리는 동안은 실행 시간 제한과 무음 경고를 멈춘다(setWaitingUser).
  // 사용자가 오래 고민했다고 실행이 시간 초과로 죽거나 "N분째 응답 없음"이 뜨면 안 된다.
  let waitingUser = false;
  let waitStartedAt = null;
  let userWaitingMs = null;
  let remainingMs = timeoutMs;
  let timerStartedAt = null;
  let armTimeout = () => {};
  let resetProgress = () => {};
  const setWaitingUser = (value) => {
    if (settled || waitingUser === Boolean(value)) return;
    waitingUser = Boolean(value);
    if (waitingUser) {
      waitStartedAt = Date.now();
      if (timer) clearTimeout(timer);
      if (timerStartedAt !== null) remainingMs = Math.max(1, remainingMs - (Date.now() - timerStartedAt));
      timerStartedAt = null;
    } else {
      userWaitingMs = (userWaitingMs || 0) + (Date.now() - waitStartedAt);
      waitStartedAt = null;
      resetProgress();
      armTimeout();
    }
  };
  let explorationWarningRank = 0;
  const commandEvents = [];
  const pendingCommands = [];

  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (silenceTimer) clearInterval(silenceTimer);
    if (finalExitTimer) clearTimeout(finalExitTimer);
    if (outputFile) {
      try {
        fs.rmSync(outputFile, { force: true });
      } catch {
        // 임시 출력 파일을 못 지워도 실행 결과에는 영향이 없다.
      }
    }
  };

  const promise = new Promise((resolve) => {
    // CLI가 세션 시작 줄에서 보고한 실제 모델 id(별칭 fable → claude-fable-5-1 등).
    // 성공·실패와 무관하게 결과에 실어 응답 헤더가 실제 모델을 보여 줄 수 있게 합니다.
    let resolvedModel = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      cleanup();
      const finishedCommands = commandEvents.filter((event) => event.kind === "command-finished");
      const boundedCommands = (finishedCommands.length > 0 ? finishedCommands : commandEvents).slice(-20);
      const telemetry = typeof parseLine?.getTelemetry === "function"
        ? parseLine.getTelemetry()
        : null;
      const hasTelemetry = Boolean(
        telemetry && (
          telemetry.commands?.total > 0 ||
          telemetry.toolSummary?.started > 0 ||
          telemetry.exploration?.status
        )
      );
      const evidence = boundedCommands.length > 0 || hasTelemetry
        ? {
            commands: boundedCommands,
            ...(telemetry?.commands ? { commandSummary: telemetry.commands } : {}),
            ...(Array.isArray(telemetry?.tools) ? { tools: telemetry.tools } : {}),
            ...(telemetry?.toolSummary ? { toolSummary: telemetry.toolSummary } : {}),
            ...(telemetry?.exploration ? { exploration: telemetry.exploration } : {}),
          }
        : null;
      const baseResult = {
        ...result,
        ...(evidence ? { evidence } : {}),
        ...(resolvedModel ? { resolvedModel } : {}),
      };
      // 답을 기다리던 중에 끝났으면 그 시간까지 더한다. 질문 도구를 쓰지 않은 실행에는 이 값이 없다.
      if (waitStartedAt !== null) userWaitingMs = (userWaitingMs || 0) + (Date.now() - waitStartedAt);
      const runMetrics = buildRunMetrics({
        startedAt: runStartedAt,
        finishedAt: Date.now(),
        promptChars: String(prompt || "").length,
        result: baseResult,
        tokens: typeof parseLine?.getUsage === "function" ? parseLine.getUsage() : null,
        ...(userWaitingMs !== null ? { userWaitingMs } : {}),
      });
      if (typeof onEvent === "function") {
        try {
          onEvent({ kind: "run-metrics", metrics: runMetrics });
        } catch {
          // 화면에 알리는 콜백의 오류가 실행을 멈추게 하지 않는다.
        }
      }
      resolve({ ...baseResult, runMetrics });
    };

    if (promptTransport === "argv" && needsShell) {
      finish({ ok: false, error: "셸 래퍼에는 argv 프롬프트를 안전하게 전달할 수 없습니다." });
      return;
    }
    const executionArgv = [...argv];
    if (promptTransport === "argv") {
      executionArgv.push("--print", compactArgvPrompt(prompt));
    }
    const command = needsShell ? quoteForShell(commandPath) : commandPath;
    const args = needsShell ? executionArgv.map(quoteArgForShell) : executionArgv;
    try {
      child = spawn(command, args, {
        cwd,
        shell: Boolean(needsShell),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
        ...(extraEnv ? { env: { ...process.env, ...extraEnv } } : {}),
      });
    } catch (error) {
      finish({ ok: false, error: `실행 실패: ${error.message}` });
      return;
    }

    const stdoutBuffer = createTailBuffer(captureOutputBytes);
    let stderr = "";
    let stdoutBytes = 0;
    let lineBuffer = "";
    // 미완성 줄이 한도를 넘어 앞부분을 버린 적이 있는지 표시합니다.
    // 이 경우 그 줄은 통째로 파싱할 수 없으므로, JSON 시작 위치를 찾아 복구합니다.
    let lineBufferTrimmed = false;
    let parsedFinal = null;
    let parsedError = null;
    let parsedApproval = null;
    let deltaText = "";
    // 오류 이벤트가 실어 온 본문(예: AGY가 실패 상태로 끝나며 남긴 response). 스트리밍된 조각이 없을 때만 쓴다.
    let errorPartialText = "";
    const partialTextOf = () => deltaText.trim() || errorPartialText.trim();
    const stdoutDecoder = new StringDecoder("utf8");
    const stderrDecoder = new StringDecoder("utf8");

    // 무음 감지: 진전 이벤트(delta·도구·파일·승인)가 silenceWarningMs만큼 없으면
    // 실행은 그대로 두고 상태 이벤트만 알립니다. 침묵이 계속되면 같은 간격으로
    // 반복 알립니다. "바이트가 왔는가"로 재면 한도로 재시도 중인 CLI가 상태 줄만
    // 계속 뿌릴 때 살아 있어 보여 "N분째 응답 없음"이 영영 뜨지 않았습니다.
    let lastProgressAt = Date.now();
    let nextSilenceWarnAt = lastProgressAt + silenceWarningMs;
    const noteProgress = () => {
      lastProgressAt = Date.now();
      nextSilenceWarnAt = lastProgressAt + silenceWarningMs;
    };
    resetProgress = noteProgress;
    let rateLimitInfo = null;

    const notifyExplorationStatus = () => {
      if (typeof parseLine?.getTelemetry !== "function") return;
      const exploration = parseLine.getTelemetry()?.exploration;
      const rank = exploration?.status === "LOOP_DETECTED"
        ? 2
        : exploration?.status === "WARNING"
          ? 1
          : 0;
      if (rank <= explorationWarningRank) return;
      explorationWarningRank = rank;
      if (rank === 0 || typeof onEvent !== "function") return;
      const label = rank === 2
        ? "반복 탐색 루프가 감지되었습니다. 실행은 계속합니다."
        : "반복 탐색이 늘고 있습니다. 실행은 계속합니다.";
      try {
        onEvent({
          kind: "status",
          label,
          exploration: {
            status: exploration.status,
            reason: exploration.reason || null,
          },
        });
      } catch {
        // 화면에 알리는 콜백의 오류가 실행을 멈추게 하지 않는다.
      }
    };

    if (Number.isFinite(silenceWarningMs) && silenceWarningMs > 0) {
      silenceTimer = setInterval(() => {
        if (settled || waitingUser) return;
        const now = Date.now();
        if (now < nextSilenceWarnAt) return;
        const idleMinutes = Math.max(1, Math.round((now - lastProgressAt) / 60000));
        emit({ kind: "status", label: `${idleMinutes}분째 응답 없음` });
        nextSilenceWarnAt = now + silenceWarningMs;
      }, Math.min(silenceWarningMs, SILENCE_CHECK_INTERVAL_MS));
      if (typeof silenceTimer.unref === "function") silenceTimer.unref();
    }

    const PROGRESS_KINDS = new Set([
      "delta", "text", "message", "final", "tool-started", "tool-finished",
      "command-started", "command-finished", "command", "file", "image", "approval-required",
    ]);
    const emit = (event) => {
      if (!event || settled) return;
      if (PROGRESS_KINDS.has(event.kind)) noteProgress();
      if (event.kind === "error" && typeof event.partialText === "string" && event.partialText.trim()) {
        errorPartialText = event.partialText;
      }
      // 한도 문구가 오류로 오면 기다리지 않고 바로 끝낸다. 재시도 루프에 갇힌
      // CLI를 그대로 두면 무음 감지도 큐 경고도 비켜가 "입력 중"이 영원히 남는다.
      if (event.kind === "error" && !rateLimitInfo) {
        const limit = detectRateLimit(event.message);
        if (limit) {
          rateLimitInfo = limit;
          if (typeof onEvent === "function") {
            try { onEvent({ kind: "status", label: "사용 한도 도달 — 실행을 멈춥니다" }); } catch { /* 화면에 알리는 콜백의 오류가 실행을 멈추게 하지 않는다. */ }
          }
          killTree(child, platform);
          finish({
            ok: false,
            rateLimited: true,
            stopReason: RATE_LIMITED_STOP_REASON,
            error: rateLimitMessage(limit, event.message),
            ...(partialTextOf() ? { partialText: partialTextOf() } : {}),
          });
          return;
        }
      }
      if (event.kind === "final") parsedFinal = event.text;
      if (event.kind === "final" && event.terminal && !finalExitTimer && finalExitGraceMs > 0) {
        finalExitTimer = setTimeout(() => {
          if (settled || !String(parsedFinal || "").trim()) return;
          killTree(child, platform);
          finish({
            ok: true,
            text: String(parsedFinal).trim(),
            output: { stdoutBytes, captureTruncated: stdoutBuffer.truncated, exitForcedAfterFinal: true },
          });
        }, finalExitGraceMs);
        if (typeof finalExitTimer.unref === "function") finalExitTimer.unref();
      }
      // 재연결 과정에서는 여러 오류가 연속으로 옵니다. 첫 경고보다 마지막
      // turn.failed 원인이 사용자에게 더 유용하므로 최신 오류를 보존합니다.
      if (event.kind === "error") parsedError = event.message;
      if (event.kind === "approval-required" && !parsedApproval) parsedApproval = event;
      if (event.kind === "session-info" && typeof event.model === "string" && event.model) {
        resolvedModel = event.model;
      }
      if (event.kind === "command-started") {
        pendingCommands.push(event);
        commandEvents.push(event);
        if (commandEvents.length > 80) commandEvents.splice(0, commandEvents.length - 80);
      }
      if (event.kind === "command-finished") {
        const command = event.command || null;
        let index = -1;
        for (let i = pendingCommands.length - 1; i >= 0; i -= 1) {
          if (!command || !pendingCommands[i].command || pendingCommands[i].command === command) {
            index = i;
            break;
          }
        }
        const started = index >= 0 ? pendingCommands.splice(index, 1)[0] : null;
        const normalized = {
          ...event,
          ...(event.command || started?.command ? { command: event.command || started.command } : {}),
          ...(event.startedAt != null || started?.startedAt != null
            ? { startedAt: event.startedAt ?? started.startedAt }
            : {}),
        };
        commandEvents.push(normalized);
        if (commandEvents.length > 80) commandEvents.splice(0, commandEvents.length - 80);
      }
      if (event.kind === "delta") {
        deltaText += event.text;
        if (deltaText.length > MAX_DELTA_TEXT_CHARS) {
          deltaText = deltaText.slice(-MAX_DELTA_TEXT_CHARS);
        }
      }
      if (typeof onEvent === "function") {
        try {
          onEvent(event);
        } catch {
          // 화면에 알리는 콜백의 오류가 실행을 멈추게 하지 않는다.
        }
      }
      if (event.kind === "tool-started" || event.kind === "tool-finished") {
        notifyExplorationStatus();
      }
    };

    const handleLines = (chunk, flush = false) => {
      if (!parseLine) return;
      lineBuffer += chunk;
      const lines = lineBuffer.split(/\r?\n/);
      const pending = flush ? "" : lines.pop() || "";
      const trimmedForThisBatch = lineBufferTrimmed;
      lineBufferTrimmed = false;
      for (const line of lines) {
        emit(parseLine(line));
        // 대량 텍스트 뒤에 이벤트 JSON이 같은 줄로 이어붙는 경우가 있습니다.
        // 줄 전체로는 파싱되지 않으므로 '{' 위치를 앞에서부터 하나씩 시도해, 처음으로 읽히는
        // 위치(= 가장 바깥 이벤트)부터 파싱합니다. 마지막 '{'만 보면 중첩 이벤트의 안쪽 객체만
        // 잡혀 늘 실패합니다.
        if (trimmedForThisBatch || line.length > 8192) emit(recoverEmbeddedEvent(line, parseLine));
      }
      if (flush && lines.length === 0 && chunk) emit(parseLine(chunk));

      // 줄바꿈 없이 계속 커지는 미완성 줄은 앞부분을 버리고 최근 구간만 유지합니다.
      // 프로세스는 그대로 두고, 이후에 도착하는 이벤트 JSON을 계속 인식합니다.
      const lineLimit = !trimmedForThisBatch && pending.startsWith("{") ? MAX_EVENT_LINE_CHARS : MAX_LINE_BUFFER_CHARS;
      if (pending.length > lineLimit) {
        lineBuffer = pending.slice(pending.length - lineLimit);
        lineBufferTrimmed = true;
        return;
      }
      lineBuffer = pending;
    };

    child.stdout.on("data", (chunk) => {
      const text = stdoutDecoder.write(chunk);
      stdoutBytes += chunk.length;

      // 원본 출력은 호출자가 파일 등으로 따로 보존할 수 있게 항상 먼저 넘깁니다.
      if (typeof onRawChunk === "function" && text) {
        try {
          onRawChunk(text);
        } catch {
          // 원본 로그를 못 남겨도 실행은 계속한다.
        }
      }

      // 출력이 길다는 사실만으로 실행을 끝내지 않습니다. 보존량이 넘치면
      // tail buffer가 중간을 버리고, 프로세스는 최종 답변까지 계속 진행합니다.
      stdoutBuffer.push(text);

      // hard limit은 호출자가 명시적으로 요청한 경우에만 적용합니다.
      if (
        Number.isFinite(hardOutputLimitBytes) &&
        hardOutputLimitBytes > 0 &&
        stdoutBytes > hardOutputLimitBytes
      ) {
        outputLimitHit = true;
        handleLines(text);
        emit({
          kind: "status",
          label: "출력 상한에 도달해 실행을 중단합니다",
        });
        killTree(child, platform);
        return;
      }

      handleLines(text);
    });
    child.stderr.on("data", (chunk) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr += stderrDecoder.write(chunk);
    });
    child.on("error", (error) => {
      finish({ ok: false, error: `실행 실패: ${error.message}` });
    });
    child.on("close", (code) => {
      // 사용자 중지/타임아웃과 출력 상한을 구분합니다. 출력 상한은 아래 정상
      // 판정 경로로 내려가서 partial output과 진단 정보를 함께 보고합니다.
      if (cancelled && !outputLimitHit) {
        finish({ ok: false, error: "중지됨", cancelled: true });
        return;
      }
      const stdoutTail = stdoutDecoder.end();
      const stderrTail = stderrDecoder.end();
      if (stdoutTail) {
        stdoutBuffer.push(stdoutTail);
        handleLines(stdoutTail);
      }
      if (stderrTail && stderr.length < MAX_STDERR_BYTES) stderr += stderrTail;
      if (lineBuffer) handleLines("", true);

      const stdout = stdoutBuffer.toString();
      // 출력 관련 진단은 성공/실패와 무관하게 항상 같은 모양으로 보고합니다.
      const outputInfo = {
        stdoutBytes,
        captureTruncated: stdoutBuffer.truncated,
        ...(Number.isFinite(hardOutputLimitBytes) && hardOutputLimitBytes > 0
          ? { hardOutputLimitBytes }
          : {}),
      };

      let text = "";
      if (outputFile) {
        try {
          text = fs.readFileSync(outputFile, "utf8");
        } catch {
          text = "";
        }
      }
      if (!String(text || "").trim() && parsedFinal) text = parsedFinal;
      // 파서가 없는 프로바이더는 stdout 전체가 답변입니다. 다만 출력 상한으로
      // 강제 종료했다면 그 stdout은 중간에 잘린 상태이므로 최종 답변으로 승격하지
      // 않고 아래에서 부분 출력으로 다룹니다.
      if (!String(text || "").trim() && !parseLine && !outputLimitHit) text = stdout;
      // trustedText는 확정된 최종 답변(outputFile/parser의 final/파서 없이 받은 stdout
      // 전체)만 가리킵니다. deltaText(화면에 실시간으로 보이던 조각)는 여기 포함하지
      // 않습니다 — 아직 완성되지 않은 상태라 성공으로 단정할 수 없기 때문입니다.
      const trustedText = String(text || "").trim();

      const permissionText = `${parsedError || ""}\n${stderr || ""}`;
      // 파서가 놓친 승인 요청을 stderr 문구로 마지막에 한 번 더 잡는 휴리스틱입니다.
      // 파서와 같은 배제 조건을 씁니다(providers/agy.js의 isAgyApprovalError): 도구를
      // 잘못 호출했다는 내부 오류 문구에도 "declaring permissions" 같은 권한 단어가
      // 섞여 나오는데, 그걸 승인 요청으로 읽으면 실패 사유가 사라지고 화면에는 뜰 수 없는 승인 카드만 남습니다.
      // 설정의 거부 규칙에 걸린 오류(agy 읽기 방의 deny write_file)도 승인으로 풀리지 않아 승인 요청으로 읽지 않습니다.
      const looksLikePermissionIssue =
        /permission|approval|권한|승인/i.test(permissionText) &&
        /denied|required|prompt|거부|필요/i.test(permissionText) &&
        !isInternalToolError(permissionText) && !isAgyDenyRuleError(permissionText);

      // 신뢰 가능한 최종 답변이 없을 때만 권한 문제 휴리스틱을 적용합니다.
      // trustedText가 있으면(=실제로 정상 완료됐으면) stderr에 섞인 권한 관련
      // 문구(경고, probe 등)로 성공한 턴을 오탐 폐기하지 않습니다.
      if (!trustedText && !parsedApproval && looksLikePermissionIssue) {
        parsedApproval = {
          kind: "approval-required",
          summary: "도구 실행 권한이 필요합니다.",
          detail: permissionText.trim().slice(-2000),
        };
      }
      // 승인 요청은 "답을 못 내고 멈췄다"는 신호다. 확정된 최종 답변이 이미
      // 도착했다면 그 실행은 끝난 것이므로 승인 이벤트로 버리지 않는다.
      //
      // 실제로 이것 때문에 성공한 실행이 통째로 사라졌다: AGY의 내부 오류 문구
      // ("declaring permissions: ... invalid tool call error")를 파서가 승인
      // 요청으로 읽었고, 그 뒤에 정상 final이 도착했는데도 여기서 먼저 끊겼다.
      // 게다가 이 결과에는 사유가 없어 화면에는 "알 수 없는 오류"만 남았다.
      if (parsedApproval && !trustedText) {
        finish({
          ok: false,
          approvalRequired: true,
          approval: parsedApproval,
          // 자동 승인이 켜진 방은 이 결과를 그대로 실패로 그린다. 사유가 없으면
          // "알 수 없는 오류"가 되므로 어떤 경우에도 읽을 수 있는 이유를 싣는다.
          error: parsedApproval.summary || "도구 실행 권한이 필요합니다.",
          // 화면에 흘러가던 중간 출력은 다른 실패 분기와 똑같이 보존한다.
          // 여기만 빠뜨려서, 답변을 다 스트리밍한 실행이 승인 요청으로 끝나면
          // 그 내용이 통째로 사라졌다.
          ...(partialTextOf() ? { partialText: partialTextOf() } : {}),
          output: outputInfo,
        });
        return;
      }

      // hard limit으로 끊었더라도 최종 답변이 이미 도착했다면 성공으로 봅니다.
      // 상한의 목적은 메모리 보호이지, 완성된 답변을 버리는 것이 아닙니다.
      if (trustedText) {
        finish({
          ok: true,
          text: trustedText,
          output: outputLimitHit ? { ...outputInfo, outputLimited: true } : outputInfo,
        });
        return;
      }

      // hard limit 때문에 끊긴 경우는 timeout이나 provider 실패와 구분해서
      // 보고하고, 화면에 보였던 중간 출력을 partialText로 보존합니다.
      if (outputLimitHit) {
        // 파서가 있으면 화면에 보였던 delta가, 없으면 보존된 stdout이 부분 출력입니다.
        const partial = (partialTextOf() || (parseLine ? "" : stdout.trim())).trim();
        finish({
          ok: false,
          outputLimited: true,
          error: "출력이 설정된 상한을 넘어 실행을 중단했습니다.",
          ...(partial ? { partialText: partial } : {}),
          output: { ...outputInfo, outputLimited: true },
        });
        return;
      }

      // 여기부터는 확정된 최종 답변이 없는 경우입니다. 화면에 중간 답변
      // (deltaText)이 떠 있었더라도, 오류로 끝났다면 그걸 성공으로 둔갑시키지
      // 않고 오류로 표시합니다.
      if (code !== 0 || parsedError) {
        const detail =
          parsedError || String(stderr || "").trim().split(/\r?\n/).slice(-3).join(" ");
        // 종료 직전 stderr/오류에 한도 문구가 있으면 원인을 분명히 밝힌다.
        const limit = rateLimitInfo || detectRateLimit(`${parsedError || ""}\n${stderr || ""}`);
        if (limit) {
          finish({
            ok: false,
            rateLimited: true,
            stopReason: RATE_LIMITED_STOP_REASON,
            error: rateLimitMessage(limit, detail),
            ...(partialTextOf() ? { partialText: partialTextOf() } : {}),
            output: outputInfo,
          });
          return;
        }
        finish({
          ok: false,
          error: detail || `종료 코드 ${code}`,
          ...(partialTextOf() ? { partialText: partialTextOf() } : {}),
          output: outputInfo,
        });
        return;
      }

      // requireFinal이면 구조화된 final이 없을 때 중간 delta를 완료 결과로 승격하지 않습니다.
      // 일반 채팅은 CLI 버전 호환을 위해 기존 fallback 동작을 유지합니다.
      if (strictFinal && parseLine) {
        const partial = partialTextOf();
        finish({
          ok: false,
          protocolFailed: true,
          stopReason: "PROTOCOL_FINAL_MISSING",
          error: "구조화된 최종 응답을 확인하지 못했습니다.",
          ...(partial ? { partialText: partial } : {}),
          output: outputInfo,
        });
        return;
      }

      // 정상 종료(code 0, 오류 신호 없음)인데 final 이벤트만 누락된 경우는
      // 중간 답변을 최종 결과로 승격합니다 (일반 채팅 호환성 유지).
      const fallbackText = deltaText.trim();
      if (fallbackText) {
        finish({ ok: true, text: fallbackText, output: outputInfo });
        return;
      }
      finish({ ok: false, error: parsedError || "빈 응답", output: outputInfo });
    });

    child.stdin.on("error", () => {});
    child.stdin.end(promptTransport === "stdin" ? prompt : "", "utf8");

    armTimeout = () => {
      if (settled || waitingUser || !Number.isFinite(timeoutMs) || timeoutMs <= 0) return;
      timerStartedAt = Date.now();
      timer = setTimeout(() => {
        cancelled = true;
        killTree(child, platform);
        finish({
          ok: false,
          timedOut: true,
          error: `시간 초과 (${Math.round(timeoutMs / 1000)}초)`,
          ...(partialTextOf() ? { partialText: partialTextOf() } : {}),
        });
      }, remainingMs);
      if (typeof timer.unref === "function") timer.unref();
    };
    armTimeout();
  });

  const cancel = () => {
    cancelled = true;
    killTree(child, platform);
  };

  return { promise, cancel, setWaitingUser };
}

module.exports = {
  runAgentProcess,
  killTree,
  useSynchronousTreeKill,
  quoteForShell,
  quoteArgForShell,
  compactArgvPrompt,
  createTailBuffer,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_CAPTURE_OUTPUT_BYTES,
  DEFAULT_HARD_OUTPUT_LIMIT_BYTES,
  DEFAULT_SILENCE_WARNING_MS,
  DEFAULT_FINAL_EXIT_GRACE_MS,
  MAX_ARGV_PROMPT_CHARS,
};
