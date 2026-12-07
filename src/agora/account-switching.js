const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync, execFile } = require("node:child_process");
const { CodexAccountSwitcher } = require("../codex-account-switcher");
const { ClaudeAccountSwitcher } = require("../claude-account-switcher");
const { normalizeClaudeAccountMetadata } = require("../claude-account-metadata");
const { AntigravityAccountSwitcher, AGY_SELF_MANAGED_HINT } = require("../antigravity-account-switcher");
const { clearUsageCache } = require("../provider-usage");
const { readCodexAccount } = require("../providers/codex");
// 예전 Codex 자동 전환 프록시가 config.toml에 남긴 주소를 지우는 데만 쓴다(프록시는 없앴다).
const { disableProxyInConfig } = require("../codex-proxy-cleanup");
const { buildAccountSubmenu } = require("../account-submenu");
const { commandNeedsShell, findWindowsPathMatches, selectCommandPath } = require("../command-resolution");
const { cliCandidates } = require("../providers/provider-capabilities");
const { buildWindowsCodexLaunchScript } = require("../codex-desktop-launch");
const { createCliLoginRunner } = require("./cli-login");
const { codexMacStopResult, quitMacApp } = require("./mac-app");
const { removeLegacyAccountCopies } = require("./legacy-copies");

// Codex/Claude/AGY 로그인·로그아웃을 모아 놓은 모듈입니다. 공급자마다 이 PC에 로그인된 계정 하나만 다룹니다.
// 예전의 계정 전환(로그인 정보 복사본을 저장해 두고 바꿔 끼우기)과 Codex 한도 자동 전환 프록시는 약관 위험 때문에
// 없앴습니다(2026-11-30). 다른 계정으로 바꾸려면 공식 로그인을 다시 하고, 그러면 지금 로그인이 그 자리에서 바뀝니다.
// 이 모듈은 트레이·채팅 창 같은 UI를 소유하지 않습니다 — 그 UI들을 다루는
// 함수/상태는 ui 인자로 주입받고, 사용자 안내는 채팅 창 시스템 공지로 전달합니다.

// Codex 로그인으로 auth.json이 바뀐 뒤 Codex Desktop App을 다시 띄우는 설정입니다.
// 떠 있던 앱은 옛 계정을 들고 있어 다시 띄워야 새 계정이 적용됩니다. false면 재시작하지 않습니다.
const CODEX_DESKTOP_RESTART_CONFIG = Object.freeze({
  enabledAfterAccountSwitch: true,
  windowsProcessPathMarker: "\\WindowsApps\\OpenAI.Codex_",
  launchDelayMs: 900,
  timeoutMs: 20000,
});

// ui: main.js가 소유한 UI/설정 계층에 대한 접근을 주입받는 인자입니다.
//   electron: { app, shell }
//   openChatWindow, refreshTrayMenu, readSettings, writeSettings
//   getChatFeature — chat/chat-ipc.js가 만든 chatFeature (showSystemNotice용).
//     chatFeature 생성 시점의 prepareAgent 콜백이 이 모듈의 prepareChatAgent를 먼저
//     참조해야 해서(순환 초기화), main.js는 chatFeature 생성 후에 이 함수를 호출하고
//     getChatFeature는 그 결과를 지연 조회합니다.
function createAccountSwitching(ui) {
  const {
    electron: { app, shell },
    openChatWindow,
    refreshTrayMenu,
    readSettings,
    writeSettings,
    getChatFeature,
  } = ui;

  // Codex Desktop 종료·재실행은 실제 사용자 앱을 건드리는 부작용이다.
  // 테스트가 Codex 로그인을 통과할 때 진짜 Codex가 꺼졌다 켜지지 않도록
  // seam으로 분리한다(주입하지 않으면 운영 구현 그대로).
  const codexDesktop = ui.codexDesktop || {
    stop: () => stopCodexDesktopApp(),
    launch: () => launchCodexDesktopApp(),
  };

  // CLI 로그인은 터미널 창 대신 앱이 자식 프로세스로 돌린다(cli-login). 테스트는
  // 가짜 러너를 주입해 실제 CLI를 띄우지 않는다. 진행 상황은 notifyAccountLogin으로
  // 설정 창에 흘러간다(없으면 조용히 버린다).
  const cliLogin = ui.cliLogin || createCliLoginRunner();
  const notifyAccountLogin = typeof ui.notifyAccountLogin === "function"
    ? (event) => {
      try {
        ui.notifyAccountLogin(event);
      } catch {
        // 설정 창 통지 실패가 로그인 자체를 막으면 안 된다.
      }
    }
    : () => {};

  // userData에 남기는 간단한 디버그 로그입니다.
  // 로그인 터미널처럼 사용자가 "아무 일도 안 일어났다"고 느끼는 작업은 실제 launcher 오류를 남겨야 추적이 됩니다.
  function appendDebugLog(message) {
    try {
      const line = `[${new Date().toISOString()}] ${message}\n`;
      fs.appendFileSync(path.join(app.getPath("userData"), "agora.log"), line, "utf8");
    } catch {
      // 로그 쓰기 실패 때문에 앱 기능 자체를 막지는 않습니다.
    }
  }

  function resolveCommand(command, candidates = []) {
    for (const candidate of candidates) {
      if (candidate && fs.existsSync(candidate)) return candidate;
    }
    // where.exe 출력은 OEM 코드페이지라 한글 경로가 깨지므로 Windows는 PATH를 직접 훑습니다.
    if (process.platform === "win32") {
      const found = selectCommandPath(findWindowsPathMatches(command, process.env, fs.existsSync).join("\n"), "win32");
      if (found) return found;
    }
    try {
      const lookup = process.platform === "win32" ? "where.exe" : "which";
      const result = spawnSync(lookup, [command], {
        encoding: "utf8",
        windowsHide: true,
        timeout: 5000,
      });
      if (result.status !== 0) return null;
      return selectCommandPath(result.stdout, process.platform);
    } catch {
      return null;
    }
  }

  // GUI로 실행된 macOS 앱은 셸 PATH를 물려받지 않으므로 자주 쓰이는 설치 경로를 후보로
  // 함께 넘깁니다. 후보 목록 자체는 provider-capabilities.js의 cliCandidates가 채팅
  // 기능과 공유하는 단일 기준이며, 여기서는 목록만 가져와 동기 조회(resolveCommand,
  // spawnSync 기반)에 씁니다.
  function claudeCommandCandidates() {
    return cliCandidates("claude", process.platform, process.env, os.homedir());
  }

  function codexCommandCandidates() {
    return cliCandidates("codex", process.platform, process.env, os.homedir());
  }

  // PowerShell 명령 문자열에 파일 경로를 안전하게 넣기 위한 작은 helper입니다.
  // 경로 안에 작은따옴표가 있어도 PowerShell single-quoted string 규칙에 맞게 이스케이프합니다.
  function quotePowerShellString(value) {
    return `'${String(value).replace(/'/g, "''")}'`;
  }

  // PowerShell helper를 숨김 창으로 실행합니다.
  // Codex Desktop 재시작처럼 Windows 프로세스 목록을 다뤄야 하는 작업만 이 helper를 사용합니다.
  function runHiddenPowerShell(command, timeoutMs = 15000) {
    return new Promise((resolve) => {
      const child = spawn(
        "powershell.exe",
        ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command],
        {
          windowsHide: true,
          stdio: ["ignore", "pipe", "pipe"],
        }
      );

      let stdout = "";
      let stderr = "";
      let settled = false;

      const finish = (result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(result);
      };

      const timer = setTimeout(() => {
        child.kill();
        finish({
          ok: false,
          code: null,
          stdout,
          stderr: `${stderr}\nTimed out after ${timeoutMs}ms`.trim(),
        });
      }, timeoutMs);

      child.stdout.on("data", (chunk) => {
        stdout += chunk.toString();
      });

      child.stderr.on("data", (chunk) => {
        stderr += chunk.toString();
      });

      child.once("error", (error) => {
        finish({
          ok: false,
          code: null,
          stdout,
          stderr: error.message || String(error),
        });
      });

      child.once("close", (code) => {
        finish({
          ok: code === 0,
          code,
          stdout: stdout.trim(),
          stderr: stderr.trim(),
        });
      });
    });
  }

  // 공식 CLI 명령 하나를 숨김 창으로 돌린다. 로그인 상태·로그아웃처럼 짧게 끝나는 명령만 쓴다.
  // 돌려주는 값: { ok, code, stdout, stderr }. 실행 파일을 못 찾으면 던진다.
  function runOfficialCli(command, args, { timeoutMs = 15000 } = {}) {
    const needsShell = commandNeedsShell(command, process.platform);
    return new Promise((resolve) => {
      execFile(
        needsShell ? `"${command}"` : command,
        args,
        {
          encoding: "utf8",
          windowsHide: true,
          timeout: timeoutMs,
          maxBuffer: 1024 * 1024,
          shell: needsShell,
          env: loginEnv(),
        },
        (error, stdout, stderr) => {
          resolve({
            ok: !error,
            code: error ? (typeof error.code === "number" ? error.code : null) : 0,
            stdout: String(stdout || ""),
            stderr: String(stderr || ""),
            error,
          });
        }
      );
    });
  }

  function lastOutputLine(result) {
    const lines = `${result.stderr}\n${result.stdout}`.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    return lines[lines.length - 1] || result.error?.message || "";
  }

  // 로그인 여부·이메일·요금제를 공식 `claude auth status --json`으로 읽는다. 로그인 파일은 읽지 않는다.
  // 로그아웃 상태에서도 JSON(loggedIn: false)을 내므로 종료 코드보다 출력을 먼저 본다.
  async function getClaudeAuthStatus() {
    const command = resolveCommand("claude", claudeCommandCandidates());
    if (!command) throw new Error("Claude 명령을 찾지 못했습니다.");
    const result = await runOfficialCli(command, ["auth", "status", "--json"], { timeoutMs: 8000 });
    let parsed;
    try {
      parsed = JSON.parse(result.stdout);
    } catch {
      throw new Error(result.ok ? "Claude 로그인 상태 형식이 올바르지 않습니다." : "Claude 로그인 상태를 확인하지 못했습니다.");
    }
    if (!parsed || typeof parsed !== "object" || typeof parsed.loggedIn !== "boolean") {
      throw new Error("Claude 로그인 상태 형식이 올바르지 않습니다.");
    }
    const meta = normalizeClaudeAccountMetadata(parsed);
    return { loggedIn: parsed.loggedIn, email: meta.email || null, plan: meta.plan || null };
  }

  // 공식 `claude auth logout`. 로그인 파일·Keychain을 Agora가 직접 지우지 않는다.
  async function runClaudeLogout() {
    const command = resolveCommand("claude", claudeCommandCandidates());
    if (!command) throw new Error("Claude 명령을 찾지 못했습니다.");
    const result = await runOfficialCli(command, ["auth", "logout"]);
    appendDebugLog(`claude logout exit: ok=${result.ok} code=${result.code}`);
    if (!result.ok) throw new Error(`Claude 로그아웃에 실패했습니다.\n${lastOutputLine(result)}`.trim());
  }

  function resolveCodexCommand() {
    return (process.platform === "win32" && codexAccountSwitcher.resolveCodexCommandForBatch?.())
      || resolveCommand("codex", codexCommandCandidates());
  }

  // 지금 Codex 계정을 Codex CLI(app-server `account/read`)에 묻는다. auth.json은 읽지 않는다.
  async function readCodexAccountOfficial() {
    const command = resolveCodexCommand();
    if (!command) return { ok: false, reason: "Codex 명령을 찾지 못했습니다." };
    return readCodexAccount(command, commandNeedsShell(command, process.platform), 12000, { env: loginEnv() });
  }

  // 공식 `codex logout`. 로그인돼 있지 않아도 0으로 끝난다("Not logged in").
  async function runCodexLogout() {
    const command = resolveCodexCommand();
    if (!command) throw new Error("Codex 명령을 찾지 못했습니다.");
    const result = await runOfficialCli(command, ["logout"]);
    appendDebugLog(`codex logout exit: ok=${result.ok} code=${result.code}`);
    if (!result.ok) throw new Error(`Codex 로그아웃에 실패했습니다.\n${lastOutputLine(result)}`.trim());
  }

  // 계정 표시를 공식 명령으로 다시 읽고 트레이를 갱신한다. 실패해도 던지지 않는다(마지막 상태를 유지).
  async function refreshAccounts() {
    await claudeAccountSwitcher.refresh();
    await codexAccountSwitcher.refresh();
    refreshTrayMenu();
  }

  // 로그인 명령은 PATH에서 CLI를 찾는다. 터미널 스크립트가 PATH에 덧붙이던 경로
  // (사용자 로컬 설치, Homebrew)를 같은 이유로 덧붙인다.
  function loginEnv(extra = {}) {
    const env = { ...process.env, ...extra };
    if (["darwin", "linux"].includes(process.platform)) {
      const prefix = [path.join(os.homedir(), ".local", "bin"), "/opt/homebrew/bin", "/usr/local/bin"];
      env.PATH = [...prefix, env.PATH || ""].filter(Boolean).join(path.delimiter);
    }
    return env;
  }

  function loginFailureText(result) {
    const lines = Array.isArray(result?.tail) ? result.tail.slice(-3) : [];
    if (result?.timedOut) return "시간이 다 되어 로그인을 중단했습니다. 다시 시도해 주세요.";
    return lines.join("\n") || result?.error || "";
  }

  // Codex 로그인. 공식 로그인(codex login)을 기본 ~/.codex에서 돌려, 성공하면 지금 계정이 그 자리에서
  // 새 계정으로 바뀐다. 취소하거나 실패하면 기존 auth.json은 그대로다(미리 로그아웃하지 않는다).
  // auth.json이 바뀌는 동안 진행 중인 Codex 턴이 섞이지 않게 계정 경계를 세우고, 끝나면 Codex Desktop을
  // 다시 띄워 새 계정을 읽게 한다.
  async function startCodexLogin() {
    if (cliLogin.isRunning("codex")) {
      showAccountNotice("이미 Codex 로그인이 진행 중입니다.");
      return false;
    }
    let boundary = null;
    let started = false;
    try {
      const codexCommand = (process.platform === "win32" && codexAccountSwitcher.resolveCodexCommandForBatch?.())
        || resolveCommand("codex", codexCommandCandidates());
      if (!codexCommand) throw new Error("Codex 명령을 찾지 못했습니다.");
      boundary = await installAccountBoundaryOrFail("codex");
      cliLogin.start({
        provider: "codex",
        command: codexCommand,
        args: ["login"],
        env: loginEnv(),
        onEvent: notifyAccountLogin,
        onExit: async (result) => {
          completeAccountBoundary(boundary, "codex");
          appendDebugLog(`codex login exit: ok=${result.ok} code=${result.code}`);
          clearUsageCache("codex");
          await codexAccountSwitcher.refresh();
          refreshTrayMenu();
          if (result.ok) {
            showAccountNotice(`Codex 로그인이 끝났습니다. 지금 계정이 새 계정으로 바뀌었습니다.\n${await restartCodexDesktopText()}`);
          } else if (!result.cancelled) {
            showAccountNotice(`Codex 로그인이 끝나지 않았습니다. 기존 계정은 그대로입니다.\n${loginFailureText(result)}`);
          }
        },
      });
      started = true;
      appendDebugLog(`codex login started: codex=${codexCommand}`);
      return true;
    } catch (error) {
      appendDebugLog(`codex login start failed: ${error?.message || String(error)}`);
      showAccountNotice(`Codex 로그인을 시작하지 못했어요.\n${error?.message || String(error)}`);
      return false;
    } finally {
      if (!started && boundary) completeAccountBoundary(boundary, "codex");
    }
  }

  // 로그인으로 auth.json이 바뀐 뒤 Codex Desktop을 다시 띄운다. 떠 있던 앱은 옛 계정을 들고 있다.
  // 실제로 멈춘 앱이 있을 때만 다시 띄운다(꺼져 있던 앱을 새로 켜지 않는다).
  async function restartCodexDesktopText() {
    try {
      const stopped = await codexDesktop.stop();
      const count = /Stopped (\d+)/.exec(String(stopped?.stdout || ""));
      if (stopped?.skipped || (count && Number(count[1]) === 0)) {
        return "열려 있던 Codex 터미널은 새로 시작해야 새 계정이 적용됩니다.";
      }
      const result = await codexDesktop.launch();
      return result?.skipped
        ? "열려 있던 Codex 앱과 터미널은 새로 시작해야 새 계정이 적용됩니다."
        : "Codex Desktop App을 다시 실행했습니다. 열려 있던 Codex 터미널은 새로 시작해야 적용됩니다.";
    } catch (error) {
      appendDebugLog(`Codex Desktop restart after login failed: ${error?.message || String(error)}`);
      return `Codex Desktop App을 다시 실행하지 못했습니다. 직접 다시 열어 주세요.\n${error?.message || String(error)}`;
    }
  }

  // 설정 창의 로그인 패널이 쓰는 통로. 코드 붙여넣기(Claude), 취소, 주소 열기.
  function submitProviderLoginInput(provider, text) {
    return cliLogin.input(provider, text);
  }

  function cancelProviderLogin(provider) {
    return cliLogin.cancel(provider);
  }

  function isProviderLoginRunning(provider) {
    return cliLogin.isRunning(provider);
  }

  // 진행 중인 로그인만 { 제공자: { running, urls, prompt } }로 돌려준다(설정 창이 다시 열릴 때 패널 복원용).
  function getProviderLoginSnapshots() {
    const logins = {};
    for (const provider of ["claude", "codex", "agy"]) {
      const snapshot = cliLogin.snapshot?.(provider);
      if (snapshot) logins[provider] = snapshot;
    }
    return logins;
  }

  async function openProviderLoginUrl(provider, url) {
    // 화면이 열어 달라는 주소는 이 로그인이 실제로 출력한 것이어야 한다.
    if (!cliLogin.knowsUrl(provider, url)) throw new Error("이 로그인이 연 주소가 아닙니다.");
    await shell.openExternal(url);
    return true;
  }

  // Windows의 Codex Desktop App만 선별적으로 종료합니다.
  // 일반 터미널 Codex CLI 세션까지 죽이지 않기 위해 WindowsApps 패키지 경로를 가진 프로세스만 대상으로 삼습니다.
  async function stopCodexDesktopApp() {
    if (!CODEX_DESKTOP_RESTART_CONFIG.enabledAfterAccountSwitch) {
      return { ok: true, skipped: true, stdout: "Restart disabled by config." };
    }

    // 떠 있지 않았으면 skipped로 알려 꺼져 있던 앱을 새로 켜지 않는다. 실패는 성공으로 보고하지 않는다(mac-app.js).
    if (process.platform === "darwin") {
      return codexMacStopResult(await quitMacApp("Codex", CODEX_DESKTOP_RESTART_CONFIG.timeoutMs));
    }

    if (process.platform !== "win32") {
      return { ok: true, skipped: true, stdout: "Codex Desktop restart is not available on Linux." };
    }

    const marker = quotePowerShellString(CODEX_DESKTOP_RESTART_CONFIG.windowsProcessPathMarker);
    const launchDelayMs = CODEX_DESKTOP_RESTART_CONFIG.launchDelayMs;
    const command = `
$ErrorActionPreference = 'Stop'
$marker = ${marker}
$processes = @(Get-CimInstance Win32_Process | Where-Object {
  ($_.ExecutablePath -and $_.ExecutablePath.Contains($marker)) -or
  ($_.CommandLine -and $_.CommandLine.Contains($marker))
})
$ids = @($processes | Select-Object -ExpandProperty ProcessId -Unique)
foreach ($id in $ids) {
  try {
    Stop-Process -Id $id -Force -ErrorAction SilentlyContinue
  } catch {}
}
Start-Sleep -Milliseconds ${launchDelayMs}
Write-Output "Stopped $($ids.Count) Codex Desktop process(es)."
`.trim();

    const result = await runHiddenPowerShell(command, CODEX_DESKTOP_RESTART_CONFIG.timeoutMs);
    if (!result.ok) {
      throw new Error(result.stderr || result.stdout || "Codex Desktop stop failed.");
    }

    return result;
  }

  // 현재 ~/.codex/auth.json 기준으로 Codex Desktop App을 실행합니다.
  function launchCodexDesktopApp() {
    if (process.platform === "darwin") {
      const codexCommand = resolveCommand("codex", codexCommandCandidates());
      const child = codexCommand
        ? spawn(codexCommand, ["app"], { detached: true, stdio: "ignore" })
        : spawn("open", ["-a", "Codex"], { detached: true, stdio: "ignore" });
      child.unref();
      return Promise.resolve({ ok: true, skipped: false, stdout: "Launched Codex Desktop." });
    }

    if (process.platform !== "win32") {
      return Promise.resolve({
        ok: true,
        skipped: true,
        stdout: "Codex Desktop restart is not available on Linux.",
      });
    }

    return runHiddenPowerShell(
      buildWindowsCodexLaunchScript(),
      CODEX_DESKTOP_RESTART_CONFIG.timeoutMs
    ).then((result) => {
      if (!result.ok) {
        throw new Error(result.stderr || result.stdout || "Codex Desktop launch failed.");
      }
      return result;
    });
  }

  // provider 계정 변경은 전환 경계를 먼저 엽니다.
  //
  // 요구 순서:
  //   preflight/검증 → 전환 경계 열기(같은 provider의 전환 겹침 거부)
  //     → live credential mutation → 필요하면 provider 재시작/reload
  //     → 전환 경계 닫기(finally)
  //
  // 이것은 best-effort UI 통지가 아니라 safety boundary입니다: 경계를 열지 못하면
  // 예외를 던져서 호출자가 credential을 건드리지 않게 합니다(fail-closed).
  // chat feature가 아직 없는 구성만 명시적으로 immediately-safe 성공입니다.
  // 이 모듈은 chatFeature의 notifyProviderAccountChanged seam만 부릅니다.
  async function installAccountBoundary(provider) {
    const chatFeature = getChatFeature();
    if (!chatFeature) {
      // chat feature가 아직 없는 구성에는 무효화할 native session도, 기다릴 inflight
      // turn도 없습니다. 예외를 삼킨 결과가 아니라 명시적으로 안전한 상태입니다.
      return { ok: true, immediate: true, complete: () => true };
    }
    if (typeof chatFeature.notifyProviderAccountChanged !== "function") {
      // chat feature는 있는데 boundary seam이 없다 = wiring 결함입니다.
      // "진행 중인 턴 없음"으로 오분류해 통과시키면 fail-open이 됩니다.
      throw new Error(
        `${provider} 계정 세션 경계 seam이 없습니다: chat feature에 notifyProviderAccountChanged가 없습니다.`
      );
    }
    const result = await chatFeature.notifyProviderAccountChanged(provider);
    if (result && result.ok === false) {
      // 열린 전환이 있으면 먼저 닫는다. 닫지 않고 던지면 provider admission이
      // 영원히 잠긴 채로 남습니다.
      completeAccountBoundary(result, provider);
      const error = new Error(
        `${provider} 계정 세션 경계를 설치하지 못해 계정을 바꾸지 않았습니다.`
      );
      error.accountSwitchSafe = true;
      throw error;
    }
    if (!result || typeof result !== "object" || typeof result.complete !== "function") {
      // seam이 전환 handle 계약을 지키지 않았습니다. 닫을 방법이 없는 전환을
      // 열어 둔 채 credential을 바꾸지는 않습니다(fail-closed).
      throw new Error(
        `${provider} 계정 세션 경계 handle이 올바르지 않습니다: complete()가 없습니다.`
      );
    }
    return result;
  }

  // 전환 트랜잭션을 닫아 새 턴 시작(admission)을 다시 엽니다.
  // credential mutation이 성공하든 실패하든 확정된 뒤 finally에서 호출합니다.
  // 여기서 실패해도 전환 결과 자체를 뒤집지는 않습니다(로그만 남깁니다).
  function completeAccountBoundary(boundary, provider) {
    if (!boundary || typeof boundary.complete !== "function") return;
    try {
      boundary.complete();
    } catch (error) {
      appendDebugLog(
        `account lifecycle boundary complete failed (${provider}): ${error?.message || String(error)}`
      );
    }
  }

  // boundary 실패를 credential 무변경 fact로 표시해 호출자에게 전달합니다.
  // 실패 자체는 절대 삼키지 않습니다(fail-open 금지) — 로그만 남기고 다시 던집니다.
  async function installAccountBoundaryOrFail(provider) {
    try {
      return await installAccountBoundary(provider);
    } catch (error) {
      appendDebugLog(
        `account lifecycle boundary failed (${provider}): ${error?.message || String(error)}`
      );
      if (error && typeof error === "object" && error.accountSwitchSafe !== true) {
        // boundary 설치 실패 시점에는 credential을 아직 건드리지 않았습니다.
        error.accountSwitchSafe = true;
      }
      throw error;
    }
  }

  // 계정 프로필 실행/전환 결과를 채팅 창의 시스템 공지로 알려줍니다.
  function showAccountNotice(text) {
    openChatWindow();
    const chatFeature = getChatFeature();
    if (chatFeature && typeof chatFeature.showSystemNotice === "function") {
      chatFeature.showSystemNotice(text);
    }
  }

  // 이 PC에서 로그아웃한다(Claude·Codex의 공식 로그아웃 명령). 로그인이 바뀌므로 전환·로그인과 똑같이
  // 계정 경계 뒤에서 한다. 진행 중이던 턴이 반쯤 지워진 로그인으로 이어지지 않게 막고,
  // 로그아웃이 끝나면 경계를 닫는다. 다른 기기의 로그인 세션은 건드리지 않는다.
  // AGY는 Agora가 로그인을 건드리지 않으므로 로그아웃도 없다(사용자가 agy에서 직접 한다).
  async function logoutProvider(provider) {
    if (provider === "agy") throw new Error(AGY_SELF_MANAGED_HINT);
    const switcher = provider === "codex"
      ? codexAccountSwitcher
      : provider === "claude"
        ? claudeAccountSwitcher
        : null;
    if (!switcher) throw new Error("지원하지 않는 계정 유형입니다.");
    const boundary = await installAccountBoundaryOrFail(provider);
    let result;
    try {
      result = await switcher.logout();
    } finally {
      completeAccountBoundary(boundary, provider);
    }
    clearUsageCache(provider);
    refreshTrayMenu();
    return result;
  }

  // 반납용: Claude·Codex는 공식 로그아웃과 예전 사본을, AGY는 예전 사본만 지운다(AGY 로그인은 agy에서 직접 끈다).
  // 로그인을 바꾸는 공급자마다 경계를 세우고(그 공급자의 진행 중인 턴을 멈춘 뒤) 지운다.
  // 한 공급자가 실패해도 나머지는 계속 지우고, 실패는 모아서 알린다.
  async function wipeAllAccounts() {
    const providers = ["claude", "codex", "agy"];
    const results = {};
    const failures = [];
    for (const provider of providers) {
      try {
        results[provider] = await logoutProviderWipe(provider);
      } catch (error) {
        failures.push(`${provider}: ${error?.message || String(error)}`);
      }
    }
    refreshTrayMenu();
    return { results, failures };
  }

  async function logoutProviderWipe(provider) {
    // AGY는 로그인을 건드리지 않으므로 경계도 필요 없다. 예전 사본만 지운다.
    if (provider === "agy") return antigravityAccountSwitcher.wipeAll();
    const switcher = provider === "codex"
      ? codexAccountSwitcher
      : provider === "claude"
        ? claudeAccountSwitcher
        : null;
    if (!switcher) throw new Error("지원하지 않는 계정 유형입니다.");
    const boundary = await installAccountBoundaryOrFail(provider);
    let result;
    try {
      result = await switcher.wipeAll();
    } finally {
      completeAccountBoundary(boundary, provider);
    }
    clearUsageCache(provider);
    return result;
  }

  async function startProviderLogin(provider) {
    if (provider === "codex") return Boolean(await startCodexLogin());

    // AGY 로그인은 Agora가 건드리지 않는다. 예전에는 저장된 로그인을 지우고 AGY IDE를 다시 띄웠지만,
    // 그것도 agy의 로그인 저장소를 직접 지우는 일이라 없앴다(2026-12-07).
    if (provider === "agy") throw new Error(AGY_SELF_MANAGED_HINT);

    if (provider === "claude") {
      if (cliLogin.isRunning("claude")) throw new Error("이미 Claude 로그인이 진행 중입니다.");
      const claudeCommand = resolveCommand("claude", claudeCommandCandidates());
      if (!claudeCommand) throw new Error("Claude 명령을 찾지 못했습니다.");
      // 지금 로그인은 어디에도 옮겨 두지 않는다. 공식 로그인이 성공하면 그 자리에서 새 계정으로 바뀐다.
      // 로그인이 live credential을 바꾸는 시간 창이 열리기 전에 boundary를 설치하고
      // old inflight turn이 실제로 끝날 때까지 기다린다. 실패하면 던져서 로그인을
      // 아예 시작하지 않는다.
      const boundary = await installAccountBoundaryOrFail("claude");
      // 경계는 둘 중 한 곳에서 닫힌다: 프로세스를 띄우지 못했으면 아래 finally에서
      // 바로, 띄웠으면 로그인 프로세스가 끝날 때(onExit)에.
      let started = false;
      try {
        cliLogin.start({
          provider: "claude",
          command: claudeCommand,
          args: ["auth", "login"],
          env: loginEnv(),
          onEvent: notifyAccountLogin,
          onExit: async (result) => {
            // 로그인 프로세스가 끝난 뒤에야 경계를 닫는다. 예전의 터미널 로그인은
            // 앱이 관측할 수 없어 실행 직후 닫았지만, 이제는 credential이 바뀌는
            // 순간까지 지켜볼 수 있다(그 동안 새 턴은 잠깐 막힌다. 사용자가
            // 브라우저에서 끝내지 않으면 러너의 시간 제한이 프로세스를 끊고 여기로 온다).
            completeAccountBoundary(boundary, "claude");
            clearUsageCache("claude");
            await claudeAccountSwitcher.refresh();
            appendDebugLog(`claude login exit: ok=${result.ok} code=${result.code}`);
            if (result.ok) {
              showAccountNotice("Claude 로그인이 끝났습니다. 지금 계정이 새 계정으로 바뀌었습니다.");
            } else if (!result.cancelled) {
              showAccountNotice(`Claude 로그인이 끝나지 않았습니다.\n${loginFailureText(result)}`);
            }
            refreshTrayMenu();
          },
        });
        started = true;
      } finally {
        if (!started) completeAccountBoundary(boundary, "claude");
      }
      appendDebugLog(`claude login started: claude=${claudeCommand}`);
      return true;
    }

    throw new Error("지원하지 않는 계정 유형입니다.");
  }

  function showProviderAccountError(providerLabel, error) {
    showAccountNotice(`${providerLabel} 계정 오류\n${error?.message || String(error)}`);
  }

  // 트레이 메뉴: 공급자마다 지금 계정 하나와 '계정 변경'(로그인돼 있지 않으면 '로그인').
  function buildSimpleProviderSubmenu(switcher, provider, providerLabel) {
    let accounts = [];
    try {
      accounts = switcher.listProfiles();
    } catch {
      accounts = [];
    }
    return buildAccountSubmenu({
      account: accounts[0] || null,
      // AGY는 로그인·로그아웃을 agy에서 직접 한다(메뉴 항목은 안내만).
      loginDisabledReason: provider === "agy" ? "agy에서 직접" : "",
      onLogin: () => startProviderLogin(provider)
        .catch((error) => showProviderAccountError(providerLabel, error)),
    });
  }

  function buildProviderAccountSubmenu() {
    // 순서는 provider-capabilities/레일/사용량과 같은 Claude → Codex → AGY로 고정합니다.
    return [
      { label: "Claude", submenu: buildSimpleProviderSubmenu(claudeAccountSwitcher, "claude", "Claude") },
      { label: "Codex", submenu: buildSimpleProviderSubmenu(codexAccountSwitcher, "codex", "Codex") },
      { label: "AGY", submenu: buildSimpleProviderSubmenu(antigravityAccountSwitcher, "agy", "AGY") },
    ];
  }

  // 예전 Codex 자동 전환 프록시(여러 계정을 한도에 따라 돌려 쓰던 것)는 없앴다(2026-11-30).
  // 그때 config.toml에 넣은 localhost 주소가 남아 있으면 Codex 전체가 막히므로, 시작할 때와 Codex를 부르기 전에
  // 지운다. 사용자가 켜 두었던 설정 값도 끈다.
  let codexConfigCleanup = null;

  function cleanupCodexProxyConfig() {
    codexConfigCleanup = (async () => {
      try {
        disableProxyInConfig();
      } catch (error) {
        appendDebugLog(`codex proxy stale cleanup failed: ${error.message || String(error)}`);
      }
      try {
        if (readSettings().codexProxyMode === true) writeSettings({ codexProxyMode: false });
      } catch {
        // 설정을 못 고쳐도 프록시는 더 이상 켜지지 않는다.
      }
    })();
    return codexConfigCleanup;
  }

  async function prepareChatAgent(agent) {
    if (agent?.id !== "codex") return;
    if (codexConfigCleanup) await codexConfigCleanup;
    disableProxyInConfig();
  }

  // 종료 시에도 남은 마커를 지운다.
  function teardownCodexProxyOnQuit() {
    try {
      disableProxyInConfig();
    } catch {
      // 종료 경로에서는 실패해도 앱 종료를 막지 않습니다.
    }
  }

  const codexAccountSwitcher = new CodexAccountSwitcher();

  // macOS에서는 Claude Code live 자격 증명이 Keychain에 있으므로 플랫폼 저장소를 주입합니다.
  // 테스트가 OS와 무관하게 같은 동작을 검증하도록 live 저장소를 주입할 수 있다(운영은 플랫폼 기본값).
  // 로그인 여부·계정·로그아웃은 공식 CLI 명령으로만 한다(로그인 파일·Keychain·자격 증명 저장소를 읽거나 지우지 않는다).
  // 테스트는 가짜 명령(ui.officialAuth)을 주입해 실제 CLI를 띄우지 않는다.
  // 안전장치: node --test 안에서는(NODE_TEST_CONTEXT) 주입하지 않은 실제 명령을 절대 부르지 않는다.
  // 2026-12-07에 가짜를 주입하지 않은 테스트가 실제 `codex logout`을 불러 개발자 PC의 Codex 로그인을 지웠다
  // (Codex CLI는 테스트가 바꿔 둔 HOME·USERPROFILE을 따르지 않고 실제 홈을 쓴다).
  const realOnly = (name, run) => (...args) => {
    if (process.env.NODE_TEST_CONTEXT) {
      return Promise.reject(new Error(`테스트에서는 실제 ${name}을(를) 부르지 않습니다. ui.officialAuth로 가짜를 주입하세요.`));
    }
    return run(...args);
  };
  const officialAuth = {
    claudeStatus: realOnly("claude auth status", () => getClaudeAuthStatus()),
    claudeLogout: realOnly("claude auth logout", () => runClaudeLogout()),
    codexAccount: realOnly("codex account/read", () => readCodexAccountOfficial()),
    codexLogout: realOnly("codex logout", () => runCodexLogout()),
    ...Object.fromEntries(Object.entries(ui.officialAuth || {}).filter(([, run]) => typeof run === "function")),
  };
  const claudeAccountSwitcher = new ClaudeAccountSwitcher({
    readStatus: () => officialAuth.claudeStatus(),
    runLogout: () => officialAuth.claudeLogout(),
  });
  codexAccountSwitcher.readAccount = () => officialAuth.codexAccount();
  codexAccountSwitcher.runLogout = () => officialAuth.codexLogout();
  const antigravityAccountSwitcher = new AntigravityAccountSwitcher();

  return {
    // 계정 전환기/자격 증명 저장소 인스턴스. 설정 창과 채팅 사이드바의 계정·사용량 묶음
    // (provider-usage.js의 createProviderSnapshots)과 main.js의 codexAccountRows가 직접 조회합니다.
    codexAccountSwitcher,
    claudeAccountSwitcher,
    antigravityAccountSwitcher,
    refreshAccounts,

    prepareChatAgent,
    cleanupCodexProxyConfig,
    // 앱을 켤 때 예전 계정 전환이 남긴 사본만 지운다(legacy-copies.js). 지금 쓰는 로그인은 건드리지 않는다.
    removeLegacyAccountCopies: () => removeLegacyAccountCopies({
      claude: claudeAccountSwitcher, codex: codexAccountSwitcher, antigravity: antigravityAccountSwitcher, log: appendDebugLog,
    }),
    teardownCodexProxyOnQuit,
    startCodexLogin,
    logoutProvider,
    wipeAllAccounts,
    submitProviderLoginInput,
    cancelProviderLogin,
    openProviderLoginUrl,
    isProviderLoginRunning,
    getProviderLoginSnapshots,
    buildProviderAccountSubmenu,
    startProviderLogin,
    getClaudeAuthStatus,
  };
}

module.exports = { createAccountSwitching };
