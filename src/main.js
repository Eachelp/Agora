// Codex Desktop 셸에서 켜면 그 앱이 자기 프로세스에 다는 표지 두 개가 물려 들어온다. Agora가 띄우는 Codex CLI가 이것을
// 자기 패키지 신원으로 알고 Windows 샌드박스를 시작하지 않으므로(CodePet 0c6a255), CLI를 띄울 수 있는 모듈보다 먼저 지운다.
for (const name of ["CODEX_WINDOWS_REGISTERED_CORE", "CODEX_WINDOWS_SANDBOX_PACKAGE_FAMILY"]) delete process.env[name];
const { app, BrowserWindow, Menu, Notification, Tray, WebContentsView, nativeImage, nativeTheme, ipcMain, shell, dialog, screen } = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { createProviderSnapshots } = require("./provider-usage");
const { createOfficialUsage } = require("./official-usage");
const { agyAccessPaused } = require("./providers/agy-policy");
const { AGY_SELF_MANAGED_HINT } = require("./antigravity-account-switcher");
const { createGeminiApiProvider } = require("./providers/gemini-api");
const { readCredential, writeCredential, deleteCredential } = require("./credential-store");
const { createAccountSwitching } = require("./agora/account-switching");
const { createAnchorMind } = require("./agora/anchormind-client");
const {
  applyColorScheme,
  normalizeColorScheme,
  normalizeFontFamily,
  normalizeFontSize,
  normalizeUiTheme,
  windowBackground,
} = require("./appearance-settings");
const { createChatFeature } = require("./chat/chat-ipc");
const { getInstalledFonts } = require("./installed-fonts");
const { readSettingsFile, writeSettingsFile } = require("./settings-file");
const { createAppUpdates } = require("./app-updates");
const { registerSessionEndTeardown } = require("./session-end");
const { sendWhenLoaded } = require("./window-navigation");
const { defaultAgoraHome } = require("./app-paths");
const { optionalState, optionalPatch, memoryEmbedConfig, memoryConsolidateConfig, memorySyncConfig, registerOptionalChannels } = require("./optional-features");
const {
  isLinuxAutoLaunchEnabled,
  setLinuxAutoLaunchEnabled,
} = require("./linux-auto-launch");
const { windowsAutoLaunchEnabled } = require("./windows-auto-launch");

const { withCommonCliPaths } = require("./providers/provider-capabilities");

// Finder·Dock으로 띄운 macOS 앱은 PATH가 짧아 npm 설치 CLI(`#!/usr/bin/env node`)가 node를 못 찾는다.
// 탐지뿐 아니라 실행(spawn)도 이 env를 물려받으므로 시작할 때 한 번 보강한다.
if (process.platform !== "win32") process.env.PATH = withCommonCliPaths(process.env).PATH;

const APP_NAME = "Agora";
const APP_ID = "app.agora.desktop";
app.setName(APP_NAME);
if (process.platform === "win32" && typeof app.setAppUserModelId === "function") {
  app.setAppUserModelId(APP_ID);
}

// 중복 실행 방지: 두 번째 인스턴스가 뜨면 첫 번째 창을 포커스하고 종료합니다.
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
  // quit()은 실행을 그 자리에서 멈추지 않는다. 여기서 돌아가지 않으면 두 번째
  // 인스턴스가 채팅 기능·트레이·IPC까지 다 세운 뒤에야 끝난다.
  return;
} else {
  app.on("second-instance", () => {
    // 창을 여는 규칙은 chat-ipc의 openWindow 한 곳에만 둔다. 예전에는 여기서
    // focus()만 따로 불렀는데, 숨겨진 창에 focus()는 아무 일도 하지 않는다.
    // 그래서 트레이에 상주한 상태에서 바탕화면 아이콘을 눌러도 두 번째
    // 인스턴스만 조용히 끝나고 창은 뜨지 않는 것처럼 보였다. openWindow는
    // show() + focus()를 하고, 창이 없으면 새로 만든다.
    const chatWindow = chatFeature?.getWindow?.();
    if (chatWindow?.isMinimized()) chatWindow.restore();
    openChatWindow();
  });
}

app.commandLine.appendSwitch("disable-features", "CalculateNativeWinOcclusion");

// 개발 모드에서는 프로젝트 루트, 패키징된 exe에서는 exe가 있는 폴더입니다.
// portable exe는 실행 시 임시 폴더에 풀리므로 process.execPath 대신
// electron-builder가 넣어주는 PORTABLE_EXECUTABLE_DIR(원래 exe 위치)를 사용해야 합니다.
function getBaseDir() {
  if (process.env.PORTABLE_EXECUTABLE_DIR) {
    return process.env.PORTABLE_EXECUTABLE_DIR;
  }
  return app.isPackaged ? path.dirname(process.execPath) : path.join(__dirname, "..");
}

// 트레이 아이콘은 개발 중에는 build/icon.ico를, 패키징된 exe에서는 extraResources로 복사된 icon.ico를 우선 사용합니다.
// 아이콘 파일을 못 찾더라도 트레이 기능 자체가 죽지 않게 투명한 1px PNG를 fallback으로 만듭니다.
function createTrayIcon() {
  // macOS 메뉴바는 .ico를 읽지 못하므로 png를 우선 사용하고, 메뉴바 크기에 맞게 줄입니다.
  const iconNames = process.platform === "win32" ? ["icon.ico", "icon.png"] : ["icon.png", "icon.ico"];
  const iconCandidates = iconNames.flatMap((name) => [
    path.join(process.resourcesPath || "", name),
    path.join(__dirname, "..", "build", name),
    path.join(getBaseDir(), name),
  ]);

  const iconPath = iconCandidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (iconPath) {
    const image = nativeImage.createFromPath(iconPath);
    if (!image.isEmpty()) {
      return process.platform === "darwin" ? image.resize({ width: 18, height: 18 }) : image;
    }
  }

  console.warn("[agora] Tray icon not found. Using transparent fallback icon.");
  return nativeImage.createFromDataURL(
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII="
  );
}

// 글꼴 같은 간단한 설정을 userData/settings.json에 저장합니다.
function getSettingsPath() {
  return path.join(app.getPath("userData"), "settings.json");
}

function readSettings() {
  return readSettingsFile(getSettingsPath());
}

function writeSettings(patch) {
  writeSettingsFile(getSettingsPath(), patch);
}

// 새 버전 알림: 하루 한 번 최신 릴리스 번호만 조회한다(설정 updateCheck, 기본 켬).
const appUpdates = createAppUpdates({ currentVersion: app.getVersion(), readSettings, writeSettings, Notification, shell, onChange: () => refreshTrayMenu() });

let settingsWindow = null;
// 설정 창에 마지막으로 요청된 탭. 창이 실리는 동안 요청이 또 오면 마지막 요청이 이긴다.
let settingsSectionRequest = "general";
let tray = null;
let isQuitting = false;
// prepareAgent 콜백은 나중(실제 에이전트 실행 시점)에만 호출되므로, accountSwitching이
// 뒤에서 할당돼도 안전합니다. (순환 초기화: chatFeature ↔ accountSwitching)
let accountSwitching = null;
// Gemini(@agy)의 API 모드. 켜짐 여부는 settings.json의 geminiApiMode(없으면 켜짐, gemini-api.js), 키는 OS 자격 증명 저장소(Agora 항목 → 없으면 아틀리에 항목).
const geminiApi = createGeminiApiProvider({
  credentials: { read: readCredential, write: writeCredential, delete: deleteCredential },
  getMode: () => readSettings().geminiApiMode,
  setMode: (enabled) => writeSettings({ geminiApiMode: enabled === true }),
});
// AnchorMind 기억 애드온. onStatus는 만드는 동안 불리지 않으므로 chatFeature보다 먼저 만들어도 된다(위 accountSwitching과 같은 순환 초기화).
const anchorMind = createAnchorMind({
  getSettings: readSettings,
  saveSettings: writeSettings,
  storeRoot: defaultAgoraHome(),
  onStatus: sendAnchorMindStatus,
});
// 채팅 기능은 창·세션·IPC·프로세스 실행을 chat/chat-ipc.js가 조립합니다.
const chatFeature = createChatFeature({
  electron: { ipcMain, dialog, BrowserWindow, shell, Notification, WebContentsView },
  onWindowReady: () => sendAppearanceToWindows(),
  getAppearance: getAppearancePayload,
  prepareAgent: ({ agent }) => accountSwitching.prepareChatAgent(agent),
  // 출력 hard limit은 기본값이 없습니다(상한 없음).
  // 사용자가 settings.json의 agentOutputHardLimitMB에 양수를 넣은 경우에만 적용됩니다.
  getHardOutputLimitBytes: () => {
    const megabytes = Number(readSettings().agentOutputHardLimitMB);
    return Number.isFinite(megabytes) && megabytes > 0 ? Math.floor(megabytes * 1024 * 1024) : null;
  },
  geminiApi,
  // 내장 기억 전역 스위치(settings.json의 builtinMemory, 없으면 켜짐). 부를 때마다 읽어 설정 저장이 바로 반영된다.
  builtinMemoryOn: () => readSettings().builtinMemory !== false,
  // 채팅 창이 뒤에 있을 때의 OS 알림·깜박임 스위치(settings.json의 chatAttention, 없으면 켜짐). 사이드바 표시는 이 스위치와 무관하다.
  chatAttentionOn: () => readSettings().chatAttention !== false,
  // 일반 대화의 Claude가 CLI 세션을 이어받는 스위치(settings.json의 chatCliSessions, 없으면 켜짐). 끄면 지금처럼 매번 새 실행이다.
  cliSessionsOn: () => readSettings().chatCliSessions !== false,
  // 뜻으로 기억 찾기를 쓸 설정(선택 기능, 꺼져 있으면 null). 부를 때마다 읽어 설정 저장이 바로 반영된다.
  memoryEmbedConfig: () => memoryEmbedConfig(readSettings()),
  // AI 기억 정리를 쓸 설정(선택 기능, 꺼져 있으면 null). 기억 탭이 [지금 정리]를 보일지와 정리 채널이 읽는다.
  memoryConsolidateConfig: () => memoryConsolidateConfig(readSettings()),
  // 기억 동기화 폴더를 쓸 설정(선택 기능, 꺼져 있으면 null). 부를 때마다 읽어 설정 저장이 바로 반영된다.
  memorySyncConfig: () => memorySyncConfig(readSettings()),
  // 변경 파일 패널 스위치(선택 기능). 꺼져 있으면 채팅 쪽이 git 코드를 불러오지 않는다.
  gitPanelOn: () => optionalState(readSettings()).gitPanel,
  // 명령 실행기 스위치(선택 기능). 꺼져 있으면 채팅 쪽이 실행기 코드를 불러오지 않고 실행을 거절한다.
  commandRunnerOn: () => optionalState(readSettings()).commandRunner,
  // 내장 브라우저 스위치(선택 기능). 꺼져 있으면 채팅 쪽이 웹 뷰 코드를 불러오지 않고 열기를 거절한다.
  browserPanelOn: () => optionalState(readSettings()).browserPanel,
  // 기억의 작업 증거 스위치(선택 기능). 꺼져 있으면 기억 쪽이 git 코드를 불러오지 않는다.
  memoryWorkEvidenceOn: () => optionalState(readSettings()).memoryWorkEvidence,
  // 채팅 창 크기·위치·최대화는 settings.json의 chatWindow 칸에 둔다. 설정 저장(settings:save)은 보낸 칸만 합쳐 쓰므로 이 칸을 지우지 않는다.
  windowState: {
    read: () => readSettings().chatWindow,
    write: (value) => writeSettings({ chatWindow: value }),
    workAreas: () => screen.getAllDisplays().map((display) => display.workArea),
  },
  // 창을 띄울 때의 바탕색(어두운 화면이면 어둡게). nativeTheme은 시작할 때 설정값으로 정해 둔다.
  windowBackground: () => windowBackground(nativeTheme),
  anchorMind,
});

// 계정 로그인·로그아웃(공급자마다 지금 계정 하나)은 agora/account-switching.js가
// 담당합니다. 그 모듈은 트레이/채팅 UI를 소유하지 않으므로, 여기서 필요한 함수만 주입합니다.
accountSwitching = createAccountSwitching({
  electron: { app, shell },
  openChatWindow,
  refreshTrayMenu,
  readSettings,
  writeSettings,
  getChatFeature: () => chatFeature,
  // 앱 안 CLI 로그인의 진행 상황을 설정 창에 흘려보낸다. 끝나면 갱신된 계정
  // 목록을 함께 실어 화면이 다시 조회하지 않아도 되게 한다.
  notifyAccountLogin: async (event) => {
    let payload = event;
    if (event?.type === "exit") {
      try {
        payload = { ...event, data: await getSettingsData() };
      } catch {
        // 목록 조회가 막혀도 종료 사실은 알린다.
      }
    }
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.webContents.send("settings:account-login", payload);
    }
    // 로그인이 바뀌었을 수 있으니 채팅방 참가자를 다시 판정한다(로그아웃으로 빠졌던 참가자가 돌아온다).
    if (event?.type === "exit") void runCliSerially(() => chatFeature.refreshProviderLogin(event.provider));
  },
});
const {
  codexAccountSwitcher,
  claudeAccountSwitcher,
  antigravityAccountSwitcher,
  cleanupCodexProxyConfig,
  removeLegacyAccountCopies,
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
  refreshAccounts,
} = accountSwitching;

// 설정 창과 채팅 사이드바의 계정·사용량 묶음은 provider-usage.js가 만듭니다.
// 계정·사용량을 읽는 공식 CLI 실행(상태 조회·/usage·app-server)은 한 번에 하나씩 돈다.
// Windows 일부 환경에서 .cmd를 동시에 띄우면 EPERM이 난다(provider-capabilities.js의 순차 탐지와 같은 까닭).
let cliQueue = Promise.resolve();
function runCliSerially(job) {
  const next = cliQueue.then(job, job);
  cliQueue = next.catch(() => {});
  return next;
}

const providerSnapshots = createProviderSnapshots({
  claudeAccountSwitcher,
  antigravityAccountSwitcher,
  // 사용량은 공식 CLI가 자기 로그인으로 읽는다(claude -p /usage, codex app-server account/rateLimits/read, agy -p /usage).
  // /usage를 모르는 Claude·agy 버전은 settings.json에 기억해 같은 버전에서는 다시 부르지 않는다(모델로 가 한도를 쓰지 않게).
  officialUsage: createOfficialUsage({
    providerCommand: (providerId) => chatFeature.providerCommand(providerId),
    memory: {
      get: () => readSettings().officialUsage || null,
      set: (value) => writeSettings({ officialUsage: value }),
    },
  }),
  agyAccessPaused: agyAccessPaused(),
  // API 모드 동안은 사용량 조회도 agy를 띄우지 않는다.
  geminiApiMode: () => geminiApi.modeEnabled(),
});
const loadProviderSnapshots = (forceUsage) => runCliSerially(() => providerSnapshots.loadProviderSnapshots(forceUsage));
const getUsageData = (options) => runCliSerially(() => providerSnapshots.getUsageData(options));

// 윈도우 로그인 시 자동 실행 설정입니다.
// - portable exe: 임시 폴더의 execPath가 아니라 원래 exe 경로를 등록해야 합니다.
// - 개발 모드(npm run dev): 실행 파일이 electron.exe라서 앱 경로를 인자로 함께 등록합니다.
// - 설치형/일반 패키징: 실행 파일 자체를 등록하면 됩니다.
function getLoginItemOptions() {
  if (process.platform === "linux") {
    return {
      path: process.env.APPIMAGE || process.execPath,
      args: app.isPackaged ? [] : [app.getAppPath()],
    };
  }
  if (process.env.PORTABLE_EXECUTABLE_FILE) {
    return { path: process.env.PORTABLE_EXECUTABLE_FILE };
  }
  return app.isPackaged
    ? {}
    : { path: process.execPath, args: [app.getAppPath()] };
}

function isAutoLaunchEnabled() {
  if (process.platform === "linux") return isLinuxAutoLaunchEnabled();
  const options = getLoginItemOptions();
  const settings = app.getLoginItemSettings(options);
  return process.platform === "win32" ? windowsAutoLaunchEnabled(settings, options.args) : settings.openAtLogin;
}

function toggleAutoLaunch() {
  if (process.platform === "linux") {
    const options = getLoginItemOptions();
    setLinuxAutoLaunchEnabled(!isAutoLaunchEnabled(), {
      executable: options.path,
      args: options.args,
    });
    return;
  }
  const enable = !isAutoLaunchEnabled();
  app.setLoginItemSettings({
    openAtLogin: enable,
    // 시작 앱 설정에서 꺼 둔 항목은 Run 명령만 다시 써서는 켜지지 않는다.
    ...(process.platform === "win32" && enable ? { enabled: true } : {}),
    ...getLoginItemOptions(),
  });
}

// 시스템 트레이 메뉴는 채팅 창이 닫혀 있어도 설정/계정/종료에 접근할 수 있는 안전장치입니다.
function buildTrayMenu() {
  return Menu.buildFromTemplate([
    ...appUpdates.trayItems(),
    {
      label: "설정…",
      click: openSettingsWindow,
    },
    {
      label: "에이전트 채팅방…",
      click: openChatWindow,
    },
    { type: "separator" },
    { label: "계정", submenu: buildProviderAccountSubmenu() },
    { type: "separator" },
    {
      label: "로그인 시 자동 실행",
      type: "checkbox",
      checked: isAutoLaunchEnabled(),
      // 실제로 바뀐 상태를 다시 읽어 체크 표시를 맞춘다.
      click: () => { toggleAutoLaunch(); refreshTrayMenu(); },
    },
    { type: "separator" },
    {
      label: "완전 종료",
      click: quitApp,
    },
  ]);
}

// 트레이 메뉴는 현재 계정/프록시 상태를 반영해야 하므로 상태가 바뀔 때마다 다시 만듭니다.
function refreshTrayMenu() {
  if (!tray) return;
  tray.setToolTip("Ἀγορά");
  tray.setContextMenu(buildTrayMenu());
}

// 시스템 트레이를 생성합니다.
// 아이콘을 더 바꾸고 싶으면 build/icon.ico를 교체한 뒤 다시 빌드하면 됩니다.
function createTray() {
  if (tray) return;

  tray = new Tray(createTrayIcon());
  tray.on("click", openChatWindow);
  tray.on("double-click", openChatWindow);
  refreshTrayMenu();
}

// 실제 앱 종료는 이 함수만 통하게 합니다.
// 일반 close는 트레이로 숨기고, "완전 종료"만 프로세스를 끝내도록 분리합니다.
function quitApp() {
  isQuitting = true;

  if (tray) {
    tray.destroy();
    tray = null;
  }

  app.quit();
}

// preload가 노출한 API 호출을 main process에서 처리합니다.
function registerIpcHandlers() {
  registerOptionalChannels(ipcMain, { chooseFolder: (title) => chatFeature.chooseWorkspace(title, settingsWindow) });
  ipcMain.handle("settings:get", async () => ({
    ok: true,
    // 설정 창을 열거나 새로고침할 때는 Gemini 키 출처를 다시 읽는다(아틀리에 키는 Agora 밖에서 바뀐다).
    data: await getSettingsData({ refreshGeminiKey: true }),
  }));
  ipcMain.handle("settings:usage", async () => ({
    ok: true,
    data: await getSettingsData({ forceUsage: true }),
  }));
  ipcMain.handle("settings:fonts", async () => ({
    ok: true,
    data: await getInstalledFonts(),
  }));
  ipcMain.handle("settings:save", async (_event, input) => {
    const next = input && typeof input === "object" ? input : {};
    const patch = {};
    // 선택 기능 구역의 칸은 검사에 걸리면 아무것도 저장하지 않는다(optional-features.js).
    const optional = optionalPatch(next, readSettings());
    if (optional.error) return { ok: false, error: optional.error };
    Object.assign(patch, optional.patch);
    // 설정 창은 두 기억 스위치를 늘 보낸다. 보낸 칸이 아니라 실효 값이 바뀐 때만 채팅 쪽을 맞춘다(설계 9.4).
    const memorySwitches = () => `${readSettings().builtinMemory !== false}/${anchorMind.status().enabled}`;
    const memoryBefore = memorySwitches();

    // 글꼴 목록은 글꼴을 바꾼 저장에서만 조회한다 — 조회가 느리거나 계속 실패하는 PC에서 테마·자동 실행
    // 저장이 그 시간만큼 기다리지 않게. 목록이 비었으면(조회 실패) 목록으로 검증할 수 없으니 저장된
    // 글꼴을 지우지 않는다.
    if (Object.hasOwn(next, "fontFamily")) {
      const fonts = await getInstalledFonts();
      if (fonts.length > 0 || !next.fontFamily) {
        patch.fontFamily = normalizeFontFamily(next.fontFamily, fonts);
      }
    }
    if (Object.hasOwn(next, "fontSize")) {
      patch.fontSize = normalizeFontSize(next.fontSize);
    }
    if (Object.hasOwn(next, "uiTheme")) {
      patch.uiTheme = normalizeUiTheme(next.uiTheme);
    }
    if (Object.hasOwn(next, "colorScheme")) {
      patch.colorScheme = normalizeColorScheme(next.colorScheme);
    }
    if (typeof next.showAwaiting === "boolean") {
      patch.showAwaiting = next.showAwaiting;
    }
    if (typeof next.builtinMemory === "boolean") patch.builtinMemory = next.builtinMemory;
    if (typeof next.updateCheck === "boolean") patch.updateCheck = next.updateCheck;
    if (typeof next.chatAttention === "boolean") patch.chatAttention = next.chatAttention;
    if (typeof next.chatCliSessions === "boolean") patch.chatCliSessions = next.chatCliSessions;
    if (typeof next.autoStart === "boolean" && next.autoStart !== isAutoLaunchEnabled()) {
      toggleAutoLaunch();
    }
    // AnchorMind 기억 애드온: 화면의 네 칸만, 형식이 맞을 때만(폴더는 빈 값이거나 절대 경로) 받아 저장된 값 위에
    // 합친다. writeSettings는 얕게 합치므로 보낸 칸만 쓰면 lastConsolidateAt 같은 나머지가 지워진다.
    const form = next.anchorMind;
    if (form && typeof form === "object") {
      const changed = {};
      if (typeof form.enabled === "boolean") changed.enabled = form.enabled;
      for (const key of ["folder", "startCommand", "stopCommand"]) {
        if (typeof form[key] !== "string") continue;
        const value = form[key].trim();
        if (key !== "folder" || !value || path.isAbsolute(value)) changed[key] = value;
      }
      patch.anchorMind = { ...readSettings().anchorMind, ...changed };
    }

    writeSettings(patch);
    // 두 창이 같은 nativeTheme을 따르므로 prefers-color-scheme이 바로 바뀐다.
    if (patch.colorScheme) applyColorScheme(nativeTheme, patch.colorScheme);
    sendAppearanceToWindows();
    refreshTrayMenu();
    // 켜기·끄기가 바뀌었을 수 있으니 채팅 창의 기억 표시를 맞춘다(입구는 설정 저장을 모른다).
    if (patch.anchorMind) sendAnchorMindStatus(anchorMind.status());
    // 기억 방식이 바뀌었으면 열린 방의 문맥(누적 요약)과 프로젝트 목록의 기억 방식을 맞춘다.
    if (memorySwitches() !== memoryBefore) chatFeature.refreshMemorySettings();
    // 기억 동기화 폴더가 켜졌거나 바뀌었으면 한 번 동기화한다.
    chatFeature.memorySyncChanged();
    return { ok: true, data: await getSettingsData() };
  });
  ipcMain.handle("settings:account", async (_event, input) => {
    try {
      const provider = input?.provider;
      const action = input?.action;
      if (!["agy", "claude", "codex"].includes(provider)) {
        return { ok: false, error: "지원하지 않는 계정 유형입니다." };
      }
      // 앱 안 CLI 로그인의 진행 조작. 코드 붙여넣기(Claude)·취소·주소 열기는
      // 제공자와 무관하게 같은 러너를 쓴다.
      if (action === "login-input") {
        submitProviderLoginInput(provider, input.text);
        return { ok: true, login: { running: isProviderLoginRunning(provider) } };
      }
      if (action === "login-cancel") {
        cancelProviderLogin(provider);
        return { ok: true, login: { running: isProviderLoginRunning(provider) } };
      }
      if (action === "login-open-url") {
        await openProviderLoginUrl(provider, input.url);
        return { ok: true, login: { running: isProviderLoginRunning(provider) } };
      }

      if (action === "logout") {
        // 라이브 인증(이 PC 로컬 복사본)을 지운다. 다른 기기 로그인은 그대로.
        await logoutProvider(provider);
        const data = await getSettingsData();
        void runCliSerially(() => chatFeature.refreshProviderLogin(provider));
        return { ok: true, data, login: { running: false } };
      }

      // 계정 전환·저장 계정 삭제는 없앴다(이 PC에 로그인된 계정 하나만 다룬다). 다른 계정은 로그인으로 바꾼다.
      if (action !== "login") return { ok: false, error: "알 수 없는 계정 작업입니다." };
      const succeeded = provider === "codex" ? await startCodexLogin() : await startProviderLogin(provider);

      if (!succeeded) {
        return {
          ok: false,
          error: provider === "codex"
            ? "작업을 완료하지 못했습니다. 채팅 창의 안내를 확인해 주세요."
            : "작업을 완료하지 못했습니다.",
        };
      }
      return {
        ok: true,
        data: await getSettingsData(),
        login: { running: isProviderLoginRunning(provider) },
      };
    } catch (error) {
      // 자격 증명은 이미 바뀌었는데 뒤따르는 재시작만 실패한 경우, 화면이 옛 계정을 보이지 않게 목록을 함께 보낸다.
      const data = error?.restartFailedAfterChange ? await getSettingsData().catch(() => undefined) : undefined;
      return { ok: false, error: error.message || String(error), ...(data ? { data } : {}) };
    }
  });

  // 설정 > 계정의 Gemini API 키 줄: { action: "save", key } | { action: "clear" }. 키 값은 응답에 싣지 않는다.
  ipcMain.handle("settings:gemini-key", async (_event, input) => {
    try {
      if (input?.action === "save") await geminiApi.saveKey(input.key);
      else if (input?.action === "clear") await geminiApi.clearKey();
      else return { ok: false, error: "알 수 없는 Gemini API 키 작업입니다." };
      await chatFeature.refreshApiProvider();
      return { ok: true, data: await getSettingsData() };
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  });

  // 반납용: 이 PC의 모든 CLI 로그인·저장 계정과 Agora가 저장한 Gemini API 키를 지운다. 되돌릴 수 없다.
  // 아틀리에가 저장한 Gemini 키는 다른 앱 것이라 그대로 둔다.
  ipcMain.handle("settings:wipe-all", async () => {
    // 키 지우기는 CLI 로그인 지우기가 실패해도 따로 한다.
    const keyFailures = [];
    try {
      await geminiApi.clearKey();
      await chatFeature.refreshApiProvider();
    } catch (error) {
      // 저장소를 쓸 수 없는 PC처럼 지울 키가 처음부터 없으면 실패로 알리지 않는다.
      if ((await geminiApi.keyStatus({ refresh: true })).source === "agora") keyFailures.push(`Gemini API 키: ${error.message || String(error)}`);
    }
    try {
      const { failures: accountFailures } = await wipeAllAccounts();
      const failures = [...accountFailures, ...keyFailures];
      const data = await getSettingsData();
      for (const provider of ["claude", "codex"]) void runCliSerially(() => chatFeature.refreshProviderLogin(provider));
      if (failures.length > 0) {
        return { ok: false, error: `일부 계정을 지우지 못했습니다:\n${failures.join("\n")}`, data };
      }
      return { ok: true, data };
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  });

  // AnchorMind 기억 애드온: 연결 확인(/health와 initialize만, 임베딩 호출 없음)과 폴더 고르기. 고른 폴더는 화면 칸에만 넣고 저장은 적용이 한다.
  ipcMain.handle("settings:anchormind", async (_event, input) => {
    try {
      if (input?.action === "check") return { ok: true, status: await anchorMind.check() };
      if (input?.action !== "choose-folder") return { ok: false, error: "알 수 없는 AnchorMind 작업입니다." };
      const folder = await chatFeature.chooseWorkspace("AnchorMind 폴더 선택", settingsWindow);
      return folder ? { ok: true, folder } : { ok: true, canceled: true };
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  });

  ipcMain.on("settings:minimize", () => {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.minimize();
    }
  });
  ipcMain.on("settings:maximize", () => {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      if (settingsWindow.isMaximized()) {
        settingsWindow.unmaximize();
      } else {
        settingsWindow.maximize();
      }
    }
  });
  ipcMain.on("settings:close", () => {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.close();
    }
  });

  ipcMain.handle("chat:usage", async (_event, input) => ({
    ok: true,
    data: await getUsageData({ forceUsage: input?.force === true }),
  }));

  // section을 그대로 넘겨 설정 창이 사용량 탭에서 바로 열리게 합니다.
  // openSettingsWindow가 허용 목록을 검증하므로 잘못된 값은 general로 떨어집니다.
  ipcMain.on("chat:open-settings", (_event, section) => {
    openSettingsWindow(section);
  });

  chatFeature.registerIpcHandlers();
}

// 앱 수명주기 진입점입니다.
app.whenReady().then(() => {
  // 창을 만들기 전에 밝게·어둡게·시스템을 정한다(없으면 밝게).
  applyColorScheme(nativeTheme, readSettings().colorScheme);
  // 트레이 상주형 앱이라 macOS Dock에는 남기지 않습니다.
  if (process.platform === "darwin" && app.dock) {
    app.dock.hide();
  }
  registerIpcHandlers();
  createTray();
  appUpdates.start();
  if (process.argv.includes("--settings")) {
    openSettingsWindow();
  }
  if (process.argv.includes("--chat") || !process.argv.includes("--settings")) {
    openChatWindow();
  }
  // 예전 Codex 자동 전환 프록시가 config.toml에 남긴 주소를 지운다(프록시는 없앴다). Codex 실행은
  // accountSwitching 안에서 이 정리를 기다린다.
  cleanupCodexProxyConfig();
  // 예전 계정 전환이 남긴 로그인 사본(~/.agora/*-switch)을 지운다. 없으면 아무 일도 하지 않고, 실패해도 시작을 막지 않는다.
  removeLegacyAccountCopies();
  // 트레이의 계정 표시를 공식 CLI 명령(claude auth status, codex app-server account/read)으로 채운다.
  // CLI 탐지가 끝난 뒤(providerCommand가 기다린다) 다른 CLI 조회와 겹치지 않게 대기열로 돈다. 실패해도 시작을 막지 않는다.
  void runCliSerially(async () => {
    await chatFeature.providerCommand("codex");
    await refreshAccounts();
  }).catch(() => {});

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      openChatWindow();
    }
  });
});

// Windows 종료·재시작·로그오프에서는 before-quit이 오지 않는다. 같은 정리를 session-end에도 건다.
registerSessionEndTeardown(app, teardownCodexProxyOnQuit);
// Agora가 켠 AnchorMind도 끈다. 창이 없는 트레이 상태에서는 session-end가 오지 않고, 그때는 Windows가 함께 끝낸다.
registerSessionEndTeardown(app, () => anchorMind.stopOnQuitSync());

app.on("before-quit", () => {
  isQuitting = true;
  teardownCodexProxyOnQuit();
  chatFeature.shutdown();
});

// Agora가 켠 AnchorMind는 창이 다 닫힌 뒤 동기로 끈다. 비동기 끄기는 앱과 함께 죽는다.
app.on("will-quit", () => anchorMind.stopOnQuitSync());

app.on("window-all-closed", () => {
  // 채팅 창만 닫혀도 트레이 프로세스는 남습니다. "완전 종료"만 프로세스를 끝냅니다.
  if (isQuitting) {
    app.quit();
  }
});

function getAppearancePayload() {
  const settings = readSettings();
  return {
    fontFamily: settings.fontFamily || "",
    fontSize: normalizeFontSize(settings.fontSize),
    uiTheme: normalizeUiTheme(settings.uiTheme),
    colorScheme: normalizeColorScheme(settings.colorScheme),
    // '답변 대기 표시'. 저장된 적 없으면 켬.
    showAwaiting: settings.showAwaiting !== false,
    // 변경 파일 패널(선택 기능): 채팅 화면이 패널 스크립트를 싣고 걷는 신호다.
    gitPanel: optionalState(settings).gitPanel,
    commandRunner: optionalState(settings).commandRunner,
    browserPanel: optionalState(settings).browserPanel,
  };
}

function sendAppearanceToWindows() {
  const payload = getAppearancePayload();
  // 창을 띄울 때 정한 바탕색도 지금 화면 색에 맞춘다(크기를 줄일 때 드러나는 가장자리가 밝게 남지 않게).
  const background = windowBackground(nativeTheme);
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.setBackgroundColor(background);
    settingsWindow.webContents.send("appearance:update", payload);
  }
  const chatWindow = chatFeature.getWindow();
  if (chatWindow) {
    chatWindow.setBackgroundColor(background);
    chatWindow.webContents.send("appearance:update", payload);
  }
}

function sendAnchorMindStatus(status) {
  chatFeature.getWindow()?.webContents.send("chat:anchormind-status", status);
}

function accountsNote(error) {
  return error ? "로그인 상태를 확인하지 못했습니다." : "";
}

// 지금 로그인된 Codex 계정(있으면 하나). Codex CLI(app-server account/read)에 다시 묻는다.
async function codexAccountRows() {
  return (await runCliSerially(() => codexAccountSwitcher.refresh())).map((profile) => ({
    key: profile.key,
    label: profile.label,
    active: profile.active,
    email: profile.email,
    plan: profile.planType,
    hasAuth: profile.hasAuth,
  }));
}

async function getSettingsData({ forceUsage = false, refreshGeminiKey = false } = {}) {
  const settings = readSettings();
  const { enabled, folder, startCommand, stopCommand } = settings.anchorMind || {};
  const { codexUsage, agy, claude } = await loadProviderSnapshots(forceUsage);
  const codexAccounts = await codexAccountRows();

  return {
    appearance: getAppearancePayload(),
    autoStart: isAutoLaunchEnabled(),
    // 진행 중인 앱 안 로그인. 설정 창을 닫았다 다시 열어도 패널(취소·코드 입력)을 되살린다.
    logins: getProviderLoginSnapshots(),
    // 순서는 provider-capabilities/레일과 같은 Claude → Codex → AGY로 고정합니다.
    providers: [
      // 공식 상태 조회가 막혀 계정을 모르면 "로그인되어 있지 않음"으로 단정하지 않는다(accountsNote).
      { id: "claude", label: "Claude", accounts: claude.accounts, accountsNote: accountsNote(claudeAccountSwitcher.statusError) },
      { id: "codex", label: "Codex", accounts: codexAccounts, accountsNote: accountsNote(codexAccountSwitcher.accountError) },
      // AGY 로그인·로그아웃은 Agora가 하지 않는다(agy에서 직접). 화면은 버튼 대신 이 안내를 보인다.
      { id: "agy", label: "AGY", accounts: agy.accounts, selfManagedHint: AGY_SELF_MANAGED_HINT, accountsNote: "표시할 계정 정보가 없습니다. 로그인 여부는 agy에서 확인하세요." },
    ],
    usage: [claude.usage, codexUsage, agy.usage],
    // 키 값이 아니라 출처만("agora" | "atelier" | "none").
    geminiKey: await geminiApi.keyStatus({ refresh: refreshGeminiKey }),
    builtinMemory: settings.builtinMemory !== false,
    updateCheck: settings.updateCheck !== false,
    chatAttention: settings.chatAttention !== false,
    chatCliSessions: settings.chatCliSessions !== false,
    ...optionalState(settings),
    anchorMind: { enabled, folder, startCommand, stopCommand, status: anchorMind.status() },
  };
}

function openSettingsWindow(section = "general") {
  const requestedSection = ["general", "accounts", "usage"].includes(section)
    ? section
    : "general";
  settingsSectionRequest = requestedSection;
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    settingsWindow.webContents.send("settings:navigate", requestedSection);
    return;
  }

  settingsWindow = new BrowserWindow({
    width: 980,
    height: 720,
    minWidth: 620,
    minHeight: 500,
    show: false,
    frame: false,
    title: "Ἀγορά 설정",
    icon: path.join(__dirname, "..", "build", "icon.ico"),
    backgroundColor: windowBackground(nativeTheme),
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "settings-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // preload는 electron 모듈(contextBridge·ipcRenderer)만 쓰므로 샌드박스에서 돈다.
      sandbox: true,
    },
  });

  settingsWindow.on("maximize", () => {
    settingsWindow.webContents.send("settings:maximized-state", true);
  });
  settingsWindow.on("unmaximize", () => {
    settingsWindow.webContents.send("settings:maximized-state", false);
  });

  settingsWindow.setMenuBarVisibility(false);
  settingsWindow.once("ready-to-show", () => {
    settingsWindow.show();
    settingsWindow.focus();
    sendAppearanceToWindows();
    // ready-to-show는 문서가 다 실리기 전에 올 수 있다. 그때 보내면 renderer가 듣기 전이라 첫 탭 요청이 사라진다.
    sendWhenLoaded(settingsWindow.webContents, "settings:navigate", () => settingsSectionRequest);
  });
  settingsWindow.on("closed", () => {
    settingsWindow = null;
  });
  settingsWindow.loadFile(path.join(__dirname, "settings.html"));
}

// 채팅 창 열기: 트레이/컨텍스트 메뉴에서 호출됩니다. 실제 구현은 chat/chat-window.js.
function openChatWindow() {
  chatFeature.openWindow();
}
