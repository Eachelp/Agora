const { contextBridge, ipcRenderer } = require("electron");

const CHANNELS = Object.freeze({
  GET: "settings:get",
  SAVE: "settings:save",
  FONTS: "settings:fonts",
  ACCOUNT: "settings:account",
  ACCOUNT_LOGIN: "settings:account-login",
  WIPE_ALL: "settings:wipe-all",
  GEMINI_KEY: "settings:gemini-key",
  ANCHORMIND: "settings:anchormind",
  EMBED_CHECK: "settings:embed-check",
  SYNC_FOLDER: "settings:sync-folder",
  USAGE: "settings:usage",
  APPEARANCE: "appearance:update",
  NAVIGATE: "settings:navigate",
});

contextBridge.exposeInMainWorld("settingsApi", {
  get: () => ipcRenderer.invoke(CHANNELS.GET),
  save: (value) => ipcRenderer.invoke(CHANNELS.SAVE, value),
  fonts: () => ipcRenderer.invoke(CHANNELS.FONTS),
  account: (value) => ipcRenderer.invoke(CHANNELS.ACCOUNT, value),
  wipeAll: () => ipcRenderer.invoke(CHANNELS.WIPE_ALL),
  // Gemini API 키: { action: "save", key } | { action: "clear" }. 응답에는 키 값이 없고 출처(data.geminiKey)만 있다.
  geminiKey: (value) => ipcRenderer.invoke(CHANNELS.GEMINI_KEY, value),
  // AnchorMind 기억 애드온: { action: "check" | "choose-folder" }.
  anchorMind: (value) => ipcRenderer.invoke(CHANNELS.ANCHORMIND, value),
  // 선택 기능 "뜻으로 기억 찾기"의 연결 확인: { url, model }. 응답은 { ok, dims } | { ok: false, error }.
  embedCheck: (value) => ipcRenderer.invoke(CHANNELS.EMBED_CHECK, value),
  // 선택 기능 "기억 동기화 폴더"의 [폴더 고르기]. 응답은 { ok, folder }(취소하면 folder가 null) | { ok: false, error }.
  syncFolder: () => ipcRenderer.invoke(CHANNELS.SYNC_FOLDER),
  usage: () => ipcRenderer.invoke(CHANNELS.USAGE),
  onAppearance: (handler) => {
    if (typeof handler !== "function") return () => {};
    const listener = (_event, value) => handler(value);
    ipcRenderer.on(CHANNELS.APPEARANCE, listener);
    return () => ipcRenderer.removeListener(CHANNELS.APPEARANCE, listener);
  },
  // 앱 안 CLI 로그인의 진행 상황(started · url · output · exit).
  onAccountLogin: (handler) => {
    if (typeof handler !== "function") return () => {};
    const listener = (_event, value) => handler(value);
    ipcRenderer.on(CHANNELS.ACCOUNT_LOGIN, listener);
    return () => ipcRenderer.removeListener(CHANNELS.ACCOUNT_LOGIN, listener);
  },
  onNavigate: (handler) => {
    if (typeof handler !== "function") return () => {};
    const listener = (_event, section) => handler(section);
    ipcRenderer.on(CHANNELS.NAVIGATE, listener);
    return () => ipcRenderer.removeListener(CHANNELS.NAVIGATE, listener);
  },
  minimize: () => ipcRenderer.send("settings:minimize"),
  maximize: () => ipcRenderer.send("settings:maximize"),
  close: () => ipcRenderer.send("settings:close"),
  onMaximizedState: (handler) => {
    if (typeof handler !== "function") return () => {};
    const listener = (_event, isMaximized) => handler(isMaximized);
    ipcRenderer.on("settings:maximized-state", listener);
    return () => ipcRenderer.removeListener("settings:maximized-state", listener);
  },
});
