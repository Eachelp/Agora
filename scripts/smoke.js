"use strict";
// 앱 띄우기 스모크. 실제 사용자 폴더가 아닌 userData·AGORA_HOME으로 앱을 숨은 창으로 띄워 화면을 찍는다.
//
//   node scripts/smoke.js [--out <폴더>] [--agora-home <폴더>] [--user-data <폴더>] [--theme default|custom|dark]
//
// A. 화면 캡처: 실제 chat.html·settings.html을 실제 preload로 띄우고, 메인 쪽은 가짜 IPC(scripts/smoke-fixtures.js)로 답한다.
//    채팅은 폭 1000·560, 설정은 폭 1000·620(설정 창의 최소 폭)으로 찍는다. 장면마다 넘침·겹침을 재서(scripts/smoke-layout.js)
//    --out 폴더의 layout.json에 남기고, 알려진 것(KNOWN)·허용(ALLOWED)이 아닌 것이 있거나 어느 장면에서도 안 맞은 낡은 줄이 있으면 실패다.
//    --theme custom은 기본 7색 대신 사용자 지정 7색(uiTheme)을 저장해 둔 설정으로 찍는다(A와 B 모두). 기준 화면 두 벌에 쓴다.
//    --theme dark는 사용자 지정 7색을 저장해 둔 채 colorScheme "dark"로 찍는다(A는 main이 하는 대로 nativeTheme을 둔다, B는 main.js가 한다).
//    기본·custom은 colorScheme "light"를 명시해, 이 PC의 시스템 색이 어두워도 밝게로 찍는다.
// B. 실제 켜기: src/main.js를 그대로 격리한 userData·AGORA_HOME으로 켜서 채팅 창이 실리면 찍고 끝낸다. userData의
//    settings.json에는 geminiApiMode: true를 넣는다(값이 없어도 API 모드지만, 기본값이 바뀌어도 agy를 띄우지 않게 직접 적는다). 자격 증명 저장소는 빈 가짜로 바꿔
//    실제 키를 읽거나 Google을 부르지 않는다. --agora-home·--user-data로 폴더를
//    줄 수 있고(실제 자료의 사본), 주지 않으면 AGORA_SMOKE_RUN_DIR나 임시 폴더 아래에 새로 만든다.
// 창은 화면에 띄우지 않는다. 렌더러 콘솔 오류·로드 실패·처리되지 않은 예외·빈 캡처·120초 초과는 실패(종료 코드 1)다.
// Electron은 Windows에서 APPDATA 변수를 따르지 않으므로 userData는 --user-data-dir와 app.setPath 둘 다로 정한다.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { judge, measureLayout, staleRules } = require("./smoke-layout");

const ROOT = path.join(__dirname, "..");
// 한 번의 실행 전체에 거는 상한이다(장면이 60개를 넘어 60초로는 모자란다).
const TIMEOUT_MS = 120000;
const CHAT_WIDTHS = [1000, 560];
const SETTINGS_WIDTHS = [1000, 620];
const HEIGHT = 760;
// 그림은 처음에 낮은 품질로 그려졌다가 디코딩이 끝나면 다시 그려진다(로고 가장자리 화소가 달라진다). 디코딩과 두 프레임을 기다린 뒤 잰다.
const SETTLE_JS = "Promise.all([...document.images].map((image) => image.decode().catch(() => {})))"
  + ".then(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))))";
// 기준 화면이 매번 같은 화소여야 하므로(이전 실행의 화면과 화소로 비교한다) 끝없이 도는 애니메이션(아바타 숨쉬기·입력 중 점·대기 맥박·스피너)과
// 깜박이는 입력 커서를 멈춘다. 멈춘 모습은 CSS 기본 상태다. 화면이 다시 실릴 때마다 넣는다(insertCSS는 이동하면 사라진다).
const FREEZE_CSS = "*, *::before, *::after { animation: none !important; transition: none !important; caret-color: transparent !important; }";

if (!process.versions.electron) runParent();
else if (process.env.AGORA_SMOKE_MODE === "fake") runFake();
else if (process.env.AGORA_SMOKE_MODE === "real") hookReal();

// --- node: 폴더를 정하고 Electron을 두 번(A·B) 띄운다 ---

function runParent() {
  const { spawn, spawnSync } = require("node:child_process");
  const { writeSettingsFile } = require(path.join(ROOT, "src", "settings-file"));
  const options = {};
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i += 2) {
    if (!["--out", "--agora-home", "--user-data", "--theme"].includes(argv[i]) || !argv[i + 1]) {
      console.error("쓰임: node scripts/smoke.js [--out <폴더>] [--agora-home <폴더>] [--user-data <폴더>] [--theme default|custom|dark]");
      process.exit(2);
    }
    options[argv[i].slice(2)] = argv[i] === "--theme" ? argv[i + 1] : path.resolve(argv[i + 1]);
  }
  const theme = options.theme || "default";
  if (!["default", "custom", "dark"].includes(theme)) {
    console.error("[smoke] --theme은 default, custom, dark 중 하나입니다.");
    process.exit(2);
  }
  const base = path.join(process.env.AGORA_SMOKE_RUN_DIR || os.tmpdir(), `agora-smoke-${Date.now()}`);
  const out = options.out || path.join(base, "shots");
  const agoraHome = options["agora-home"] || path.join(base, "agora-home");
  const userData = options["user-data"] || path.join(base, "user-data");

  // 실제 자료 폴더는 받지 않는다(사본을 넣는다). os.userInfo()는 환경 변수가 아니라 OS에서 사용자 폴더를 읽는다.
  const realHome = os.userInfo().homedir;
  const same = (a, b) => path.relative(a, b) === "";
  if (same(agoraHome, path.join(realHome, ".agora")) || same(userData, path.join(realHome, "AppData", "Roaming", "Agora"))) {
    console.error("[smoke] 실제 ~/.agora나 %APPDATA%\\Agora는 쓰지 않습니다. 사본 폴더를 주세요.");
    process.exit(2);
  }
  for (const dir of [out, agoraHome, userData]) fs.mkdirSync(dir, { recursive: true });
  writeSettingsFile(path.join(userData, "settings.json"),
    { geminiApiMode: true, updateCheck: false, ...(theme === "default" ? {} : { uiTheme: require("./smoke-fixtures").CUSTOM_UI_THEME }), ...(theme === "dark" ? { colorScheme: "dark" } : {}) });

  let electron;
  try {
    electron = require("electron");
  } catch {
    console.error("[smoke] electron을 찾지 못했습니다(node_modules).");
    process.exit(2);
  }
  const env = { ...process.env, AGORA_SMOKE_OUT: out, AGORA_SMOKE_THEME: theme };
  delete env.ELECTRON_RUN_AS_NODE;
  const switches = ["--force-device-scale-factor=1"];

  const launch = (label, args, extraEnv, shot) => new Promise((resolve) => {
    const child = spawn(electron, args, { cwd: ROOT, env: { ...env, ...extraEnv }, stdio: "inherit", windowsHide: true });
    // 안쪽 시간 제한(120초)이 듣지 않을 때만 쓴다. 이 자식만 PID로 끝낸다.
    const timer = setTimeout(() => {
      console.error(`[smoke] ${label}: 끝나지 않아 PID ${child.pid}를 끝냅니다.`);
      if (process.platform === "win32") spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
      else child.kill("SIGKILL");
    }, TIMEOUT_MS + 30000);
    const done = (code) => {
      clearTimeout(timer);
      // 조용히 끝난 경우(예: 단일 인스턴스 잠금을 못 얻음)도 실패다. 마지막 캡처가 있어야 통과다.
      const ok = code === 0 && fs.existsSync(path.join(out, shot));
      console.log(`[smoke] ${label}: ${ok ? "통과" : `실패(종료 코드 ${code})`}`);
      resolve(ok);
    };
    child.on("exit", done);
    child.on("error", (error) => {
      console.error(`[smoke] ${label}: ${error.message}`);
      done(null);
    });
  });

  (async () => {
    const fake = await launch("A 화면 캡처(가짜 IPC)",
      [`--user-data-dir=${path.join(base, "fake-user-data")}`, ...switches, __filename],
      { AGORA_SMOKE_MODE: "fake", AGORA_SMOKE_USER_DATA: path.join(base, "fake-user-data") },
      "settings-usage-620.png");
    const real = await launch("B 실제 켜기",
      [`--user-data-dir=${userData}`, ...switches, "-r", __filename, ROOT],
      { AGORA_SMOKE_MODE: "real", AGORA_SMOKE_USER_DATA: userData, AGORA_HOME: agoraHome },
      "real-chat.png");
    console.log(`[smoke] 캡처: ${out}`);
    console.log(`[smoke] B 폴더: AGORA_HOME=${agoraHome} userData=${userData}`);
    process.exit(fake && real ? 0 : 1);
  })();
}

// --- Electron 안에서 함께 쓰는 것 ---

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 시험용 로컬 http 서버(127.0.0.1, 빈 포트): 내장 브라우저가 열 페이지 하나를 준다. 바깥 인터넷 주소는 열지 않는다.
function startPage() {
  const server = require("node:http").createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    response.end("<!doctype html><meta charset=utf-8><title>내장 브라우저 시험</title><body style=\"font:16px sans-serif\"><h1>내장 브라우저 시험 페이지</h1><p>시험이 띄운 로컬 서버의 페이지입니다.</p>");
  });
  server.unref();
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, close: () => server.close() })));
}

async function until(check, label, ms = 30000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const value = await check();
      if (value) return value;
    } catch {
      // 창이 아직 실리는 중이면 다시 본다.
    }
    await pause(100);
  }
  throw new Error(`기다리다 시간이 다 됐습니다: ${label}`);
}

function watchErrors(webContents, label, errors) {
  webContents.on("console-message", (event) => {
    if (event.level === "error") errors.push(`${label} 콘솔 오류: ${event.message}`);
  });
  webContents.on("did-fail-load", (_event, code, description, url) => errors.push(`${label} 로드 실패 ${code} ${description} ${url}`));
  webContents.on("preload-error", (_event, preloadPath, error) => errors.push(`${label} preload 오류: ${error.message}`));
  webContents.on("render-process-gone", (_event, details) => errors.push(`${label} 렌더러 종료: ${details.reason}`));
}

// 숨은 창은 그리기를 멈춰 캡처가 예전 화면에 머문다. 프레임을 구독해 두면 창은 숨은 채로 계속 그린다.
// 페이지가 실린 뒤에 부른다(실리기 전에 구독하면 B에서 예전 화면이 찍혔다).
function keepPainting(webContents) {
  webContents.beginFrameSubscription(false, () => {});
}

// 숨은 창을 찍는다. 모든 점이 같은 색이면(빈 화면) 실패다.
async function capture(webContents, name) {
  const image = await webContents.capturePage();
  const bitmap = image.toBitmap();
  let varied = false;
  for (let i = 4; i < bitmap.length && !varied; i += 4) varied = bitmap.readUInt32LE(i) !== bitmap.readUInt32LE(0);
  if (image.isEmpty() || !varied) throw new Error(`빈 화면이 찍혔습니다: ${name}`);
  fs.writeFileSync(path.join(process.env.AGORA_SMOKE_OUT, name), image.toPNG());
  console.log(`[smoke] 찍음 ${name}`);
}

// 처리되지 않은 예외·시간 초과는 종료 코드 1로 끝낸다. 돌려주는 check()는 모인 오류가 있으면 던지고(→ 실패),
// finished면 시간 제한을 푼다.
function exitOnErrors(app, errors, cleanup = () => {}) {
  const fail = (error) => {
    console.error(`[smoke] 실패: ${error?.stack || error}`);
    cleanup();
    app.exit(1);
  };
  process.on("uncaughtException", fail);
  process.on("unhandledRejection", fail);
  const timer = setTimeout(() => fail(new Error([...errors, `${TIMEOUT_MS / 1000}초 안에 끝나지 않았습니다.`].join("\n"))), TIMEOUT_MS);
  return (finished = false) => {
    if (errors.length > 0) throw new Error(errors.join("\n"));
    if (finished) clearTimeout(timer);
  };
}

// --- A. 가짜 IPC 위의 실제 화면 ---

function runFake() {
  const { app, BrowserWindow, ipcMain, nativeTheme } = require("electron");
  const { applyColorScheme, windowBackground } = require(path.join(ROOT, "src", "appearance-settings"));
  app.setPath("userData", process.env.AGORA_SMOKE_USER_DATA);
  app.on("window-all-closed", () => {});
  const errors = [];
  const check = exitOnErrors(app, errors);

  app.whenReady().then(async () => {
    // main.js가 시작할 때 하는 일(설정값을 nativeTheme에 둔다). 가짜 IPC 쪽은 main이 없으니 여기서 한다.
    applyColorScheme(nativeTheme, process.env.AGORA_SMOKE_THEME === "dark" ? "dark" : "light");
    const { createFixtures } = require("./smoke-fixtures");
    const { handlers, memories, liveEvents, stepEvents, codeEvents, cliModeEvents, skillEvents, limitEvents } = await createFixtures(process.env.AGORA_SMOKE_THEME);
    // 내장 브라우저(선택 기능)는 가짜 대신 실제 채널 모듈과 웹 뷰를 쓴다(웹 뷰가 창에 붙어 자리·숨김이 실제로 움직인다). 붙는 창은 browser.window다.
    const browser = { window: null };
    const { registerBrowserChannels, destroyBrowser } = require(path.join(ROOT, "src", "chat", "ipc", "channels-browser"));
    registerBrowserChannels({
      ipcMain: { handle: (channel, handler) => { handlers[channel] = handler; } },
      wrap: (handler) => async (_event, input) => {
        try {
          return { ok: true, ...(await handler(input || {})) };
        } catch (error) {
          return { ok: false, error: error.message };
        }
      },
      options: { browserPanelOn: () => true, electron: { WebContentsView: require("electron").WebContentsView } },
      get chatWindow() { return browser.window; },
      broadcast: (channel, payload) => browser.window.webContents.send(channel, payload),
    });
    // preload에 적힌 채널은 모두 답한다. 고정 자료가 없는 채널은 { ok: true }.
    const channels = new Set();
    for (const file of ["chat-preload.js", "settings-preload.js"]) {
      const source = fs.readFileSync(path.join(ROOT, "src", file), "utf8");
      for (const match of source.matchAll(/"((?:chat|settings):[\w:-]+)"/g)) channels.add(match[1]);
    }
    for (const channel of channels) ipcMain.handle(channel, handlers[channel] || (() => ({ ok: true })));

    const open = async (page, preload) => {
      const win = new BrowserWindow({
        show: false, width: CHAT_WIDTHS[0], height: HEIGHT, frame: false, backgroundColor: windowBackground(nativeTheme),
        webPreferences: { preload: path.join(ROOT, "src", preload), contextIsolation: true, nodeIntegration: false, sandbox: true },
      });
      watchErrors(win.webContents, page, errors);
      win.webContents.on("did-finish-load", () => win.webContents.insertCSS(FREEZE_CSS));
      await win.loadFile(path.join(ROOT, "src", page));
      keepPainting(win.webContents);
      return win;
    };
    const js = (win, source) => win.webContents.executeJavaScript(source);
    // 장면마다 넘침·겹침을 재서 모은다(끝에서 layout.json으로 쓰고, 알려진 것이 아닌 것이 있으면 실패로 센다).
    const used = new Set();
    const layout = { theme: process.env.AGORA_SMOKE_THEME, scenes: {}, known: [], allowed: [], failures: [] };
    const inspect = (scene, findings) => {
      const result = judge(scene, findings, used);
      layout.scenes[scene] = findings.length;
      for (const kind of ["known", "allowed", "failures"]) layout[kind].push(...result[kind]);
    };
    const resize = async (win, width, prefix) => {
      win.setSize(width, HEIGHT);
      await until(async () => (await js(win, "innerWidth")) === width, `${prefix} 폭 ${width}`, 5000);
    };
    // 폭마다 크기를 바꾸고(script가 있으면 스크롤 등을 한 뒤) 재고 찍는다.
    const shoot = async (win, prefix, script = "", widths = CHAT_WIDTHS) => {
      for (const width of widths) {
        // 같은 폭이어도 한 번 흔든다. 다시 싣고 처음 찍는 화면만 로고 가장자리 화소가 두 가지로 갈렸다(크기가 바뀌면 다시 그려져 하나로 모인다).
        await resize(win, width + 1, prefix);
        await resize(win, width, prefix);
        // 크기가 바뀐 뒤의 자리 맞춤(바닥에 다시 붙이기 등)이 끝난 다음에 스크롤한다.
        await pause(400);
        if (script) await js(win, script);
        await pause(300);
        await js(win, SETTLE_JS);
        inspect(`${prefix}-${width}`, await js(win, `(${measureLayout})()`));
        await capture(win.webContents, `${prefix}-${width}.png`);
      }
    };

    // 채팅: 첫 실행 안내(진단 창)를 본 것으로 두고 사용량 띠를 펼친 채 다시 싣는다.
    const chat = await open("chat.html", "chat-preload.js");
    await until(() => js(chat, "document.querySelectorAll('#message-list .message').length > 0"), "채팅 메시지");
    await js(chat, "localStorage.setItem(DOCTOR_SEEN_KEY, 'true'); localStorage.setItem('agora.chat.usageOpen', 'true')");
    const reloaded = new Promise((resolve) => chat.webContents.once("did-finish-load", resolve));
    chat.webContents.reload();
    await reloaded;
    await until(() => js(chat, "document.querySelectorAll('#message-list .message').length > 0 && doctorBackdrop.hidden"), "다시 실린 채팅");
    // 먼저 메시지(표·코드·목록·토론·실패)를 맨 위부터, 그다음 대기·질문 카드·실행 중 표시를 띄워 맨 아래를 찍는다.
    await shoot(chat, "chat-messages", "chatScroll.scrollTop = 0");
    for (const [channel, payload] of liveEvents) chat.webContents.send(channel, payload);
    await until(() => js(chat, "!!document.querySelector('.message.is-live')"), "실행 중 표시");
    await shoot(chat, "chat-live", "chatScroll.scrollTop = chatScroll.scrollHeight");
    // 방 ⋯ 메뉴의 [프로젝트 기록]에서 연 기억 탭: 기본 모습, 그리고 자세히와 잠든 기억을 펼치고 맨 아래까지 내린 모습. 팝오버는 창 크기가 바뀌면 닫히므로 폭마다 연다.
    const memoryTab = "document.getElementById('btn-room-menu').click(); [...popover.querySelectorAll('.popover-menu-item')].find((item) => item.textContent === '프로젝트 기록').click(); [...popover.querySelectorAll('.workflow-tab-button')].find((tab) => tab.textContent === '기억').click();";
    await shoot(chat, "memory-tab", "(() => {" + memoryTab + "})()");
    await shoot(chat, "memory-tab-detail", "(async () => {" + memoryTab + "await new Promise((resolve) => setTimeout(resolve, 200));"
      + "[...popover.querySelectorAll('.workflow-card')[1].querySelectorAll('button')].find((button) => button.textContent === '자세히').click(); popover.querySelector('details').open = true;"
      + "popover.scrollTop = popover.scrollHeight; })()");
    await js(chat, "closePopover()");
    // AI 기억 정리를 켠 기억 탭: [지금 정리]를 눌러 합치기·고치기 제안 카드를 띄운다(꺼진 앞 장면과 달리 정리 줄이 생긴다). 장면이 끝나면 다시 끈다.
    memories.consolidate = true;
    // 정리 화면 스크립트는 켜진 탭을 처음 연 뒤에 실리므로 단추가 생길 때까지 기다린다.
    await shoot(chat, "memory-tab-consolidate", "(async () => {" + memoryTab + "const find = () => [...popover.querySelectorAll('button')].find((button) => button.textContent === '지금 정리');"
      + "for (let i = 0; i < 40 && !find(); i += 1) await new Promise((resolve) => setTimeout(resolve, 50));"
      + "find().click(); await new Promise((resolve) => setTimeout(resolve, 200)); })()");
    memories.consolidate = false;
    await js(chat, "closePopover()");
    // 기억 동기화 폴더를 켠 기억 탭: [지금 동기화]와 마지막 동기화 상태 줄(꺼진 앞 장면에는 없다). 동기화 화면 스크립트는 켜진 탭을 처음 연 뒤에 실리므로 단추가 생길 때까지 기다린다. 장면이 끝나면 다시 끈다.
    memories.sync = { status: "동기화함 15:07 · 가져옴 3건 · 쓴 파일 2개" };
    await shoot(chat, "memory-tab-sync", "(async () => {" + memoryTab + "const find = () => [...popover.querySelectorAll('button')].find((button) => button.textContent === '지금 동기화');"
      + "for (let i = 0; i < 40 && !find(); i += 1) await new Promise((resolve) => setTimeout(resolve, 50)); })()");
    // 원격 git을 켠 기억 탭: 가장 긴 git 실패 안내(원격·추적 브랜치 없음)가 상태 줄 한 줄로 이어진다.
    memories.sync = { status: "동기화함 15:07 · 가져옴 3건 · 쓴 파일 2개 · 원격 git: 원격(origin)이나 추적 브랜치가 없습니다. 동기화 폴더에서 git으로 원격을 연결하고 push -u로 추적 브랜치를 한 번 정해 주세요." };
    await shoot(chat, "memory-tab-sync-git", "(async () => {" + memoryTab + "const find = () => [...popover.querySelectorAll('button')].find((button) => button.textContent === '지금 동기화');"
      + "for (let i = 0; i < 40 && !find(); i += 1) await new Promise((resolve) => setTimeout(resolve, 50)); })()");
    memories.sync = null;
    await js(chat, "closePopover()");
    // Gemini 팝오버에서 API 모드를 끄려 할 때의 알림, 그리고 끈 뒤(CLI 모드) 이 대화만 방에서 Gemini가 빠진 모습.
    // 폭마다 다시 돌므로 블록으로 감싼다(최상위 const는 두 번째에 이미 선언됐다고 던진다).
    const geminiPopover = "agentChips.querySelector('[data-agent-id=\"agy\"]').click();"
      + "const apiField = [...popover.querySelectorAll('.popover-field')].find((field) => field.firstChild.textContent === 'API 모드');";
    await shoot(chat, "chat-gemini-off-notice", "{" + geminiPopover
      + "const toggle = apiField.querySelector('input'); toggle.checked = false; toggle.dispatchEvent(new Event('change')); }");
    await js(chat, "[...popover.querySelectorAll('button')].find((button) => button.textContent === 'CLI 모드로 바꾸기').click()");
    for (const [channel, payload] of cliModeEvents) chat.webContents.send(channel, payload);
    await until(() => js(chat, "agentChips.querySelector('[data-agent-id=\"agy\"]').classList.contains('is-unavailable')"), "CLI 모드 참가자");
    await shoot(chat, "chat-gemini-cli-mode", "{" + geminiPopover + "}");
    // 글자 크기 16: 저장된 화면 설정에 크기만 바꿔 채팅 창이 받는 길(applyAppearance)로 적용한다. 폭 1000만 찍는다.
    await shoot(chat, "chat-font-16", "(async () => { const { appearance } = await window.chatApi.appearanceGet();"
      + "applyAppearance({ ...appearance, fontSize: 16 }); chatScroll.scrollTop = 0; })()", [CHAT_WIDTHS[0]]);
    // 작업 단계 표시: 단계가 쌓이는 실행 중 초안과 단계가 접힌 답 하나. 글자 크기 16을 되돌리고 폭 1000만 찍는다.
    for (const [channel, payload] of stepEvents) chat.webContents.send(channel, payload);
    await until(() => js(chat, "!!document.querySelector('.run-steps-done') && !!document.querySelector('.run-steps-live:not([hidden])')"), "작업 단계");
    await shoot(chat, "chat-steps", "(async () => { const { appearance } = await window.chatApi.appearanceGet();"
      + "applyAppearance(appearance); chatScroll.scrollTop = chatScroll.scrollHeight; })()", [CHAT_WIDTHS[0]]);
    // 주의 표시: 끝남·실패 행, 접힌 프로젝트의 활동 점(승인 대기·실행 중). 앞 장면의 화소가 달라지지 않게 화면 안의 상태로만 만들고,
    // 바로 앞 장면의 글자 크기 16은 저장된 화면 설정으로 되돌린다. 폭 1000만 찍는다.
    await shoot(chat, "chat-attention", "(async () => { const { appearance } = await window.chatApi.appearanceGet(); applyAppearance(appearance); const mark = (id, patch) => Object.assign(Object.values(sessionsByProject).flat().find((entry) => entry.id === id), patch);"
      + "mark('smoke-room-2', { attention: 'done' }); mark('smoke-room-3', { attention: 'failed' }); mark('smoke-room-4', { attention: 'approval' }); mark('smoke-room-5', { status: 'running' });"
      + "closedProjects.add('p-report'); closedProjects.add('uncategorized'); renderProjects(); chatScroll.scrollTop = 0; })()", [CHAT_WIDTHS[0]]);
    // 코드 강조: 칠해지는 언어마다 블록 하나가 든 답을 맨 아래에 두고 폭 1000만 찍는다.
    for (const [channel, payload] of codeEvents) chat.webContents.send(channel, payload);
    await until(() => js(chat, "document.body.textContent.includes('열 번째 방')"), "코드 강조");
    await shoot(chat, "chat-code-highlight", "chatScroll.scrollTop = chatScroll.scrollHeight", [CHAT_WIDTHS[0]]);
    // 대화 검색: 사이드바 검색 칸에 두 글자를 넣으면 입력이 멈춘 뒤(250ms) 결과 목록이 프로젝트 트리를 대신한다. 폭 1000만 찍는다.
    await shoot(chat, "chat-search", "(async () => { const box = document.getElementById('chat-search'); box.value = '기억'; box.dispatchEvent(new Event('input'));"
      + "await new Promise((resolve) => setTimeout(resolve, 700)); })()", [CHAT_WIDTHS[0]]);
    // 스킬 공유(앞 장면의 검색 칸을 비워 트리로 돌린 뒤): 스킬을 붙인 사용자 메시지의 칩과, 입력창에 $rev를 친 뒤 뜬 스킬 목록(칩이 가려지지 않게 하나만 남긴다). 폭 1000만 찍는다.
    for (const [channel, payload] of skillEvents) chat.webContents.send(channel, payload);
    await until(() => js(chat, "!!document.querySelector('.message-skill')"), "스킬 칩");
    await shoot(chat, "chat-skills", "(async () => { const box = document.getElementById('chat-search'); box.value = ''; box.dispatchEvent(new Event('input'));"
      + "await new Promise((resolve) => setTimeout(resolve, 400)); chatScroll.scrollTop = chatScroll.scrollHeight; composerInput.focus(); composerInput.value = '$rev'; composerInput.setSelectionRange(4, 4);"
      + "updateMentionPopup(); await new Promise((resolve) => setTimeout(resolve, 300)); })()", [CHAT_WIDTHS[0]]);
    // 방 고정·보관·끌기: 앞 장면이 남긴 표시(주의 표시·접힌 프로젝트·입력창 글)를 걷고, 고정 1·보관 2(보관함 펼침)·놓을 자리 표시를 화면 안의 상태로만 만든다. 폭 1000만 찍고 되돌린다.
    await shoot(chat, "chat-room-layout", "(async () => { composerInput.value = ''; closeMentionPopup(); closedProjects.clear(); sessionsByProject = (await window.chatApi.state()).sessionsByProject;"
      + "const [current, notes, memory] = sessionsByProject['p-agora']; const kept = (id, title, minutes) => ({ id, projectId: 'p-agora', title, updatedAt: notes.updatedAt - minutes * 60000, status: 'idle', archived: true });"
      + "sessionsByProject['p-agora'] = [{ ...memory, pinned: true }, current, notes, kept('smoke-room-6', '배포 점검 메모', 2000), kept('smoke-room-7', '지난 분기 회고', 5000)];"
      + "localStorage.setItem('agora.chat.archiveOpen', JSON.stringify(['p-agora'])); renderProjects();"
      + "projectListEl.querySelector('[data-session-id=smoke-room-2]').classList.add('is-drop-before'); })()", [CHAT_WIDTHS[0]]);
    await js(chat, "(async () => { sessionsByProject = (await window.chatApi.state()).sessionsByProject; localStorage.removeItem('agora.chat.archiveOpen'); renderProjects(); })()");
    // 스레드 분기: 마지막 AI 답의 ⋯ 메뉴를 연 모습(숨은 창은 마우스를 올리거나 초점을 줄 수 없어 동작 줄을 인라인으로 보이게 한다). 앞 장면의 입력창 글과 스킬 목록을 걷고 찍은 뒤 메뉴·인라인 스타일도 되돌린다. 폭 1000만 찍는다.
    await shoot(chat, "chat-fork-menu", "(async () => { composerInput.value = ''; closeMentionPopup(); closePopover();"
      + "const buttons = [...document.querySelectorAll('#message-list .message:not(.is-user):not(.is-system) .message-menu-button')]; const button = buttons[buttons.length - 1];"
      + "button.scrollIntoView({ block: 'center' }); button.parentElement.style.cssText = 'visibility: visible; opacity: 1'; button.click(); await new Promise((resolve) => setTimeout(resolve, 300)); })()", [CHAT_WIDTHS[0]]);
    await js(chat, "closePopover(); document.querySelector('.message-actions[style]').removeAttribute('style')");
    // 한도 넘기기 제안: 앞 장면이 입력창에 남긴 $rev와 스킬 목록을 비운 뒤, 요청·한도 오류·넘기기 단추가 달린 제안을 맨 아래에 두고 폭 1000만 찍는다.
    for (const [channel, payload] of limitEvents) chat.webContents.send(channel, payload);
    await until(() => js(chat, "[...document.querySelectorAll('.discussion-summary-button')].some((button) => button.textContent === '넘기기')"), "한도 넘기기 제안");
    await shoot(chat, "chat-limit-handoff", "(async () => { composerInput.value = ''; closeMentionPopup(); chatScroll.scrollTop = chatScroll.scrollHeight; })()", [CHAT_WIDTHS[0]]);
    // 머리줄이 가장 긴 때(기억 상태가 보이고 오케스트레이터가 켜짐). 980은 한 줄이 마지막으로 드는 폭(대화 쪽 760 ≥ 한 줄 최소 744), 800은 줄을 바꾼 폭이다.
    await shoot(chat, "chat-header", "(() => { anchorMindStatusEl.textContent = ANCHORMIND_STATE_LABELS.connected; anchorMindStatusEl.hidden = false;"
      + "orchestratorChip.classList.add('is-active'); orchestratorChip.textContent = '오케스트레이터 · @claude(claude-opus-4-8)'; chatScroll.scrollTop = 0; })()", [980, 800]);
    chat.destroy();

    // 설정: 일반·계정·한도 탭.
    const settings = await open("settings.html", "settings-preload.js");
    await until(() => js(settings, "document.querySelector('#accounts')?.children.length > 0"), "설정 계정 목록");
    for (const section of ["general", "accounts", "usage"]) {
      settings.webContents.send("settings:navigate", section);
      await shoot(settings, `settings-${section}`, "", SETTINGS_WIDTHS);
    }
    // 앱 안 확인 창: 계정 탭의 "모든 로그인 지우기"를 눌러 연 모습(폭 1000만).
    settings.webContents.send("settings:navigate", "accounts");
    await shoot(settings, "settings-confirm", "document.querySelector('#wipe-all').click()", [1000]);
    settings.destroy();
    // 선택 기능 켠 상태: 스위치를 켜면 생기는 주소·모델 칸과 [연결 확인] 결과(가짜 서버가 1024차원이라 답한다). 스크롤 위치가 앞 장면에 남지 않게 새 창에서 찍는다.
    const optional = await open("settings.html", "settings-preload.js");
    await until(() => js(optional, "!!document.querySelector('#optional-memoryEmbed')"), "설정 선택 기능");
    await shoot(optional, "settings-optional", "(async () => { const toggle = document.querySelector('#optional-memoryEmbed'); toggle.checked = true; toggle.dispatchEvent(new Event('change'));"
      + "document.querySelector('#optional-memoryEmbedModel').value = 'bge-m3'; document.querySelector('#optional-memoryEmbed-check').click();"
      + "await new Promise((resolve) => setTimeout(resolve, 300)); document.querySelector('#optional-features').scrollIntoView({ block: 'center' }); })()", SETTINGS_WIDTHS);
    optional.destroy();
    // 선택 기능 "AI로 기억 정리"를 켠 설정: 스위치를 켜면 정리 담당 목록과 안내가 생긴다.
    const consolidate = await open("settings.html", "settings-preload.js");
    await until(() => js(consolidate, "!!document.querySelector('#optional-memoryConsolidate')"), "설정 AI 기억 정리");
    await shoot(consolidate, "settings-optional-consolidate", "(async () => { const toggle = document.querySelector('#optional-memoryConsolidate'); toggle.checked = true; toggle.dispatchEvent(new Event('change'));"
      + "const agent = document.querySelector('#optional-memoryConsolidateAgent'); agent.value = 'claude'; document.querySelector('#optional-features').scrollIntoView({ block: 'center' }); })()", SETTINGS_WIDTHS);
    consolidate.destroy();
    // 선택 기능 "기억 동기화 폴더"를 켠 설정: 스위치를 켜면 폴더 칸·[폴더 고르기]·기기 id 칸과 안내가 생긴다(폴더와 기기 id는 저장한 뒤의 모습으로 채운다).
    const sync = await open("settings.html", "settings-preload.js");
    await until(() => js(sync, "!!document.querySelector('#optional-memorySync')"), "설정 기억 동기화");
    await shoot(sync, "settings-optional-sync", "(async () => { const toggle = document.querySelector('#optional-memorySync'); toggle.checked = true; toggle.dispatchEvent(new Event('change'));"
      + "document.querySelector('#optional-memorySyncFolder').value = 'C:\\\\Users\\\\사용자\\\\OneDrive\\\\Agora 기억'; document.querySelector('#optional-memorySyncDevice').value = '0a1b2c3d';"
      + "document.querySelector('#optional-features').scrollIntoView({ block: 'center' }); })()", SETTINGS_WIDTHS);
    sync.destroy();
    // 선택 기능 "기억 동기화의 원격 git"까지 켠 설정: 동기화 폴더 아래에 git 스위치 줄과 안내가 생긴다.
    const syncGit = await open("settings.html", "settings-preload.js");
    await until(() => js(syncGit, "!!document.querySelector('#optional-memorySyncGit')"), "설정 원격 git");
    await shoot(syncGit, "settings-optional-sync-git", "(async () => { for (const id of ['memorySync', 'memorySyncGit']) { const toggle = document.querySelector('#optional-' + id); toggle.checked = true; toggle.dispatchEvent(new Event('change')); }"
      + "document.querySelector('#optional-memorySyncFolder').value = 'C:\\\\Users\\\\사용자\\\\OneDrive\\\\Agora 기억'; document.querySelector('#optional-memorySyncDevice').value = '0a1b2c3d';"
      + "document.querySelector('#optional-memorySyncGit').closest('.control-grid').parentElement.scrollIntoView({ block: 'end' }); })()", SETTINGS_WIDTHS);
    syncGit.destroy();
    // 변경 파일 패널 켠 상태(선택 기능): 새 창에서 화면 설정 신호로 켜고(스크립트를 싣는다) 목록, 파일 하나의 diff, git 폴더가 아닌 방의 안내를 찍는다. 1000은 자리를 차지하고 560은 대화 위에 겹친다.
    const gitChat = await open("chat.html", "chat-preload.js");
    await until(() => js(gitChat, "document.querySelectorAll('#message-list .message').length > 0"), "패널용 채팅");
    await js(gitChat, "localStorage.setItem(DOCTOR_SEEN_KEY, 'true')");
    const enablePanel = "const { appearance } = await window.chatApi.appearanceGet(); applyAppearance({ ...appearance, gitPanel: true });"
      + "await new Promise((resolve) => setTimeout(resolve, 300)); const toggle = document.getElementById('btn-side-panel');"
      + "if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click(); await new Promise((resolve) => setTimeout(resolve, 300));";
    await shoot(gitChat, "chat-git-panel", "(async () => {" + enablePanel + "chatScroll.scrollTop = 0; })()");
    await shoot(gitChat, "chat-git-panel-diff", "(async () => { if (!document.querySelector('.git-diff')) { document.querySelector('.git-file').click(); await new Promise((resolve) => setTimeout(resolve, 300)); } })()");
    await shoot(gitChat, "chat-git-panel-notrepo", "(async () => { if (activeSessionId !== 'smoke-room-3') { switchActiveSession('smoke-room-3'); await new Promise((resolve) => setTimeout(resolve, 300)); } })()", [CHAT_WIDTHS[0]]);
    gitChat.destroy();
    // 명령 실행기 켠 상태(선택 기능): 변경 파일 패널도 함께 켜서 탭 줄이 보이는 패널에서 명령 탭으로 짧은 명령을 실행한 모습(가짜 main이 출력과 종료 코드를 보낸다)과 같은 패널의 변경 탭. 1000은 자리를 차지하고 560은 대화 위에 겹친다.
    const commandChat = await open("chat.html", "chat-preload.js");
    await until(() => js(commandChat, "document.querySelectorAll('#message-list .message').length > 0"), "명령 패널용 채팅");
    await js(commandChat, "localStorage.setItem(DOCTOR_SEEN_KEY, 'true')");
    const tabClick = (label) => `[...document.querySelectorAll('.side-panel-tab')].find((node) => node.textContent === '${label}').click();`;
    const enableCommand = "const { appearance } = await window.chatApi.appearanceGet(); applyAppearance({ ...appearance, gitPanel: true, commandRunner: true });"
      + "await new Promise((resolve) => setTimeout(resolve, 400)); const toggle = document.getElementById('btn-side-panel');"
      + "if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click(); await new Promise((resolve) => setTimeout(resolve, 300));"
      + tabClick("명령") + "document.querySelector('.command-input').value = 'npm test'; document.querySelector('.command-form').requestSubmit();"
      + "await new Promise((resolve) => setTimeout(resolve, 600));";
    await shoot(commandChat, "chat-command-panel", "(async () => {" + enableCommand + "chatScroll.scrollTop = 0; })()");
    await shoot(commandChat, "chat-command-panel-git", "(async () => {" + tabClick("변경") + "await new Promise((resolve) => setTimeout(resolve, 300)); })()", [CHAT_WIDTHS[0]]);
    commandChat.destroy();
    // 내장 브라우저 켠 상태(선택 기능): 변경 파일 패널도 함께 켜서 탭이 둘인 패널의 브라우저 탭에 시험용 로컬 서버의 페이지를 연 모습. 웹 뷰는 DOM이 아니라 창에 따로 얹혀 창 캡처(capturePage)에 안 잡힌다.
    // 그래서 이 그림은 웹 영역(빈 칸)의 배치만 보이고, 웹 뷰의 자리·보임·주소·격리는 main 쪽에서 직접 읽어 맞춘다(checkBrowser). 숨은 창의 웹 뷰는 그리지 않아 웹 뷰 자신의 capturePage는 UnknownVizError로 실패한다. 1000은 자리를 차지하고 560은 대화 위에 겹친다.
    const page = await startPage();
    const browserChat = await open("chat.html", "chat-preload.js");
    browser.window = browserChat;
    await until(() => js(browserChat, "document.querySelectorAll('#message-list .message').length > 0"), "내장 브라우저용 채팅");
    await js(browserChat, "localStorage.setItem(DOCTOR_SEEN_KEY, 'true')");
    const pageUrl = `http://127.0.0.1:${page.port}/`;
    const enableBrowser = "const { appearance } = await window.chatApi.appearanceGet(); applyAppearance({ ...appearance, gitPanel: true, browserPanel: true });"
      + "await new Promise((resolve) => setTimeout(resolve, 400)); const toggle = document.getElementById('btn-side-panel');"
      + "if (toggle.getAttribute('aria-expanded') !== 'true') toggle.click(); await new Promise((resolve) => setTimeout(resolve, 300));"
      + tabClick("브라우저") + `const input = document.querySelector('.browser-address'); if (!input.value) { input.value = '127.0.0.1:${page.port}/'; document.querySelector('.browser-bar').requestSubmit(); }`
      + "await new Promise((resolve) => setTimeout(resolve, 800));";
    // 웹 뷰가 창에 하나 붙어 있고, 보임이 기대와 같고, 보이면 웹 영역(.browser-area)의 자리(창 안쪽 영역 밖으로 나간 부분은 main이 잘라 낸다)와 같으며, 시험 서버의 페이지를 열었고, 세션이 디스크에 남지 않는지(persist: 아님) 본다.
    const checkBrowser = async (label, visible) => {
      const [view, ...more] = browserChat.contentView.children;
      if (!view || more.length) return errors.push(`내장 브라우저(${label}): 웹 뷰가 창에 하나 붙어 있어야 한다(${browserChat.contentView.children.length}개)`);
      const area = await js(browserChat, "(() => { const box = document.querySelector('.browser-area').getBoundingClientRect(); return { x: Math.round(box.left), y: Math.round(box.top), width: Math.round(box.width), height: Math.round(box.height) }; })()");
      const content = browserChat.getContentBounds();
      const expected = { ...area, width: Math.min(area.x + area.width, content.width) - area.x, height: Math.min(area.y + area.height, content.height) - area.y };
      const bounds = view.getBounds();
      if (view.getVisible() !== visible) errors.push(`내장 브라우저(${label}): 웹 뷰 보임이 ${view.getVisible()}이다(기대 ${visible})`);
      if (visible && ["x", "y", "width", "height"].some((key) => bounds[key] !== expected[key])) errors.push(`내장 브라우저(${label}): 웹 뷰 자리 ${JSON.stringify(bounds)}가 웹 영역 ${JSON.stringify(expected)}와 다르다`);
      if (view.webContents.getURL() !== pageUrl) errors.push(`내장 브라우저(${label}): 연 주소가 ${view.webContents.getURL()}이다(기대 ${pageUrl})`);
      if (view.webContents.session.isPersistent()) errors.push(`내장 브라우저(${label}): 웹 뷰 세션이 디스크에 남는 세션이다`);
    };
    await shoot(browserChat, "chat-browser-panel", "(async () => {" + enableBrowser + "chatScroll.scrollTop = 0; })()");
    await until(() => !browserChat.contentView.children[0]?.webContents.isLoading(), "내장 브라우저 페이지");
    await checkBrowser("560 폭", true);
    // 팝오버(방 ⋯ 메뉴)가 열려 있는 동안은 웹 뷰가 숨고, 닫으면 다시 보인다. 폭 1000만 찍는다.
    await shoot(browserChat, "chat-browser-panel-popover", "document.getElementById('btn-room-menu').click()", [CHAT_WIDTHS[0]]);
    await checkBrowser("팝오버가 열린 동안", false);
    await js(browserChat, "closePopover()");
    await pause(300);
    await checkBrowser("팝오버를 닫은 뒤", true);
    destroyBrowser();
    browserChat.destroy();
    page.close();
    // 기억의 작업 증거 켠 상태(선택 기능): 기억 탭 카드에 "(관련 파일이 그 뒤 바뀜)" 한 줄이 붙은 모습. 기억 탭 자료의 둘째 카드가 바뀐 것으로 치고, 앞의 기억 탭 장면이 바뀌지 않게 이 자리에서만 단다.
    memories.records[1].workChanged = true;
    const workChat = await open("chat.html", "chat-preload.js");
    await until(() => js(workChat, "document.querySelectorAll('#message-list .message').length > 0"), "작업 증거용 채팅");
    await js(workChat, "localStorage.setItem(DOCTOR_SEEN_KEY, 'true')");
    await shoot(workChat, "memory-tab-work", "(() => {" + memoryTab + "})()");
    workChat.destroy();
    layout.stale = staleRules(used).map((rule) => `${rule.scene} ${rule.kind} ${rule.key}`);
    fs.writeFileSync(path.join(process.env.AGORA_SMOKE_OUT, "layout.json"), JSON.stringify(layout, null, 2));
    console.log(`[smoke] 화면 검사: 실패 ${layout.failures.length}, 알려진 것 ${layout.known.length}, 허용 ${layout.allowed.length}`);
    for (const stale of layout.stale) errors.push(`낡은 줄(고쳐졌으면 scripts/smoke-layout.js에서 지운다. 허용 줄이면 측정기나 화면이 달라졌는지 본다): ${stale}`);
    for (const f of layout.failures) errors.push(`화면 검사 ${f.scene} ${f.kind} ${f.key} ${f.text}`);
    check(true);
    app.quit();
  });
}

// --- B. 실제 메인 프로세스(electron -r scripts/smoke.js <앱 폴더>) ---

function hookReal() {
  const { app, BrowserWindow, Tray, dialog } = require("electron");
  const { readSettingsFile, writeSettingsFile } = require(path.join(ROOT, "src", "settings-file"));
  const trays = [];
  const removeTrays = () => trays.forEach((tray) => tray.isDestroyed() || tray.destroy());
  const errors = [];
  const check = exitOnErrors(app, errors, removeTrays);
  // 오류 창(모달)이 떠서 멈추지 않게 한다. 내용은 출력하고 실패로 센다.
  dialog.showErrorBox = (title, content) => {
    console.error(`[smoke] 오류 창: ${title} ${content}`);
    errors.push(`오류 창: ${title} ${content}`);
  };

  const userData = process.env.AGORA_SMOKE_USER_DATA;
  app.setPath("userData", userData);
  // main.js가 실리기 전에 확인한다(main.js와 같은 방법으로 설정을 읽는다). 하나라도 틀리면 앱을 켜지 않고 끝낸다.
  const saved = readSettingsFile(path.join(app.getPath("userData"), "settings.json"));
  if (path.relative(app.getPath("userData"), userData) !== "" || saved.geminiApiMode !== true || !process.env.AGORA_HOME) {
    console.error("[smoke] userData·geminiApiMode·AGORA_HOME 확인에 실패해 앱을 켜지 않습니다.");
    process.exit(1);
  }
  // 실제 자격 증명 저장소(Windows 자격 증명 관리자·Keychain)를 읽지 않는다. 키가 없는 PC로 두어 Gemini API 모드가
  // Google(listModels)을 부르지 않게 한다. main.js는 실릴 때 이 모듈의 함수를 꺼내 두므로 그보다 먼저 바꾼다.
  const credentials = require(path.join(ROOT, "src", "credential-store"));
  credentials.readCredential = async () => "";
  credentials.writeCredential = credentials.deleteCredential = async () => {
    throw new Error("스모크는 자격 증명 저장소를 쓰지 않습니다.");
  };
  // 창은 만들되 화면에 띄우거나 포커스를 가져가지 않는다.
  BrowserWindow.prototype.show = function show() {};
  BrowserWindow.prototype.focus = function focus() {};
  // 끝낼 때 트레이 아이콘을 지운다("완전 종료"와 같은 순서). main.js는 트레이를 만들자마자 툴팁을 단다.
  const setToolTip = Tray.prototype.setToolTip;
  Tray.prototype.setToolTip = function (...args) {
    trays.push(this);
    return setToolTip.apply(this, args);
  };
  app.on("second-instance", () => console.log("[smoke] second-instance 신호를 받았습니다."));
  app.on("browser-window-created", (_event, win) => watchErrors(win.webContents, "실제 앱", errors));

  app.whenReady().then(async () => {
    if (!app.hasSingleInstanceLock()) throw new Error("단일 인스턴스 잠금을 얻지 못했습니다.");
    console.log(`[smoke] userData=${app.getPath("userData")} AGORA_HOME=${process.env.AGORA_HOME}`);
    const win = await until(() => BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith("chat.html")), "채팅 창");
    await until(() => win.webContents.executeJavaScript("document.querySelectorAll('#project-list .project-item').length > 0"), "프로젝트 목록", 45000);
    keepPainting(win.webContents);
    await pause(800);
    check();
    await capture(win.webContents, "real-chat.png");
    // 변경 파일 패널 채널을 진짜 main으로 확인한다: 꺼져 있으면 거절하고, 설정 파일에서 켜면(main은 부를 때마다 읽는다) 안내를 돌려준다(이 프로젝트에는 작업 폴더가 없다).
    const gitStatus = () => win.webContents.executeJavaScript("window.chatApi.gitStatus(activeSessionId)");
    const refused = await gitStatus();
    if (refused.ok !== false || !/꺼져 있습니다/.test(refused.error || "")) errors.push(`변경 파일 패널이 꺼져 있는데 거절하지 않았다: ${JSON.stringify(refused)}`);
    writeSettingsFile(path.join(userData, "settings.json"), { gitPanel: true });
    const answered = await gitStatus();
    if (answered.ok !== true || answered.kind !== "no-workspace") errors.push(`변경 파일 패널을 켠 뒤의 답이 다르다: ${JSON.stringify(answered)}`);
    // 명령 실행기도 같다: 꺼져 있으면 거절하고, 켜도 이 프로젝트에는 작업 폴더가 없어 실행하지 않는다(명령은 띄우지 않는다).
    const commandRun = () => win.webContents.executeJavaScript("window.chatApi.commandRun(activeSessionId, 'echo smoke')");
    const refusedRun = await commandRun();
    if (refusedRun.ok !== false || !/꺼져 있습니다/.test(refusedRun.error || "")) errors.push(`명령 실행기가 꺼져 있는데 거절하지 않았다: ${JSON.stringify(refusedRun)}`);
    writeSettingsFile(path.join(userData, "settings.json"), { gitPanel: true, commandRunner: true });
    const noFolder = await commandRun();
    if (noFolder.ok !== false || !/작업 폴더가 없어/.test(noFolder.error || "")) errors.push(`명령 실행기를 켠 뒤의 답이 다르다: ${JSON.stringify(noFolder)}`);
    // 내장 브라우저도 같다: 꺼져 있으면 거절하고, 켜면(진짜 main이 WebContentsView를 넘긴다) 시험용 로컬 서버의 페이지를 채팅 창에 붙인 웹 뷰로 열고, file:은 거절하며, 닫으면 웹 뷰를 뗀다.
    const browserGo = (address) => win.webContents.executeJavaScript(`window.chatApi.browserGo(${JSON.stringify(address)})`);
    const refusedGo = await browserGo("localhost:3000");
    if (refusedGo.ok !== false || !/꺼져 있습니다/.test(refusedGo.error || "")) errors.push(`내장 브라우저가 꺼져 있는데 거절하지 않았다: ${JSON.stringify(refusedGo)}`);
    writeSettingsFile(path.join(userData, "settings.json"), { gitPanel: true, commandRunner: true, browserPanel: true });
    const page = await startPage();
    const opened = await browserGo(`127.0.0.1:${page.port}/`);
    if (opened.ok !== true) errors.push(`내장 브라우저를 켠 뒤 주소를 열지 못했다: ${JSON.stringify(opened)}`);
    await until(() => win.contentView.children.length === 1 && win.contentView.children[0].webContents.getURL() === `http://127.0.0.1:${page.port}/`, "실제 main의 내장 브라우저 웹 뷰");
    const refusedFile = await browserGo("file:///C:/Windows/win.ini");
    if (refusedFile.ok !== false || !/http·https 주소만/.test(refusedFile.error || "")) errors.push(`내장 브라우저가 file: 주소를 거절하지 않았다: ${JSON.stringify(refusedFile)}`);
    await win.webContents.executeJavaScript("window.chatApi.browserClose()");
    if (win.contentView.children.length !== 0) errors.push(`내장 브라우저를 닫았는데 웹 뷰가 남았다: ${win.contentView.children.length}개`);
    page.close();
    check(true);
    removeTrays();
    app.quit();
  });
}
