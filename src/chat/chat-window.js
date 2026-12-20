const path = require("node:path");
const { sendWhenLoaded } = require("../window-navigation");

const DEFAULT_SIZE = { width: 900, height: 700 };
const MIN_SIZE = { width: 560, height: 480 };
const SAVE_DELAY_MS = 500;
// 저장값은 믿지 않는다. 이보다 큰 숫자는 깨진 값으로 본다.
const LIMIT = 20000;
// 프레임이 없어 제목 줄(위 32px)을 잡고 끈다. 그 줄이 어느 작업 영역 안에 폭 100px 이상 들어와 있어야 창을 되찾을 수 있다.
const TITLE_BAR = 32;
const MIN_REACHABLE = 100;

const inRange = (value, min, max) => Number.isInteger(value) && value >= min && value <= max;

// 저장된 { x, y, width, height, maximized }를 창 옵션으로 바꾼다. 못 믿거나 지금 화면들에 닿지 않으면 null(기본 크기·가운데).
function restoreState(saved, workAreas) {
  if (!saved || typeof saved !== "object") return null;
  const { x, y, width, height } = saved;
  if (!inRange(x, -LIMIT, LIMIT) || !inRange(y, -LIMIT, LIMIT)) return null;
  if (!inRange(width, MIN_SIZE.width, LIMIT) || !inRange(height, MIN_SIZE.height, LIMIT)) return null;
  const reachable = workAreas.some(
    (area) =>
      Math.min(x + width, area.x + area.width) - Math.max(x, area.x) >= MIN_REACHABLE &&
      y >= area.y &&
      y + TITLE_BAR <= area.y + area.height
  );
  return reachable ? { bounds: { x, y, width, height }, maximized: saved.maximized === true } : null;
}

// 옮기거나 크기를 바꾸면 짧게 모아 저장하고, 닫을 때(파괴되기 전의 close)는 바로 저장한다.
// 최대화·최소화 중의 getBounds는 화면 크기(최소화는 -32000)라 되돌릴 자리인 getNormalBounds를 저장한다.
function rememberState(win, write) {
  let timer = null;
  const save = () => {
    clearTimeout(timer);
    if (!win.isDestroyed()) write({ ...win.getNormalBounds(), maximized: win.isMaximized() });
  };
  const later = () => {
    clearTimeout(timer);
    timer = setTimeout(save, SAVE_DELAY_MS);
  };
  for (const event of ["move", "resize", "maximize", "unmaximize"]) win.on(event, later);
  win.on("close", save);
}

// 채팅 창 생성. 설정창과 같은 프레임리스 패턴을 따릅니다.
// windowState({ read, write, workAreas })를 주면 크기·위치·최대화를 기억해 다음에 그대로 연다.
function createChatWindow({ BrowserWindow, onReady, onClosed, windowState, backgroundColor }) {
  const restored = windowState && restoreState(windowState.read(), windowState.workAreas());
  const win = new BrowserWindow({
    ...DEFAULT_SIZE,
    ...restored?.bounds,
    minWidth: MIN_SIZE.width,
    minHeight: MIN_SIZE.height,
    show: false,
    frame: false,
    title: "Ἀγορά 채팅",
    icon: path.join(__dirname, "..", "..", "build", "icon.ico"),
    backgroundColor,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, "..", "chat-preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      // preload는 electron 모듈(contextBridge·ipcRenderer·webUtils)만 쓰므로 샌드박스에서 돈다.
      sandbox: true,
    },
  });

  win.on("maximize", () => {
    win.webContents.send("chat:maximized-state", true);
  });
  win.on("unmaximize", () => {
    win.webContents.send("chat:maximized-state", false);
  });

  // 외부 주소가 앱 안의 새 창으로 열리지 않게 한다(가운데 클릭·Ctrl+클릭·window.open 모두).
  win.webContents.setWindowOpenHandler?.(() => ({ action: "deny" }));
  // 링크 누름이나 끌어다 놓은 파일이 채팅 문서를 바꾸지 못하게 한다. 열기는 chat:link:* 채널이 main에서 판정해 한다.
  win.webContents.on?.("will-navigate", (event) => event.preventDefault());

  win.setMenuBarVisibility(false);
  if (windowState) rememberState(win, windowState.write);
  win.once("ready-to-show", () => {
    // 최대화는 그릴 준비가 된 뒤에 한다(그 전에 하면 빈 창이 먼저 보인다). ready-to-show는 문서가 실리기 전에 올 수 있어 제목 줄 단추 모양은 실린 뒤에 알린다.
    if (restored?.maximized) {
      win.maximize();
      sendWhenLoaded(win.webContents, "chat:maximized-state", () => win.isMaximized());
    }
    win.show();
    win.focus();
    if (typeof onReady === "function") onReady(win);
  });
  win.on("closed", () => {
    if (typeof onClosed === "function") onClosed();
  });
  win.loadFile(path.join(__dirname, "..", "chat.html"));
  return win;
}

module.exports = { createChatWindow };
