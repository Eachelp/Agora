// 화면 설정(글꼴·글자 크기·7색·시스템/밝게/어둡게)의 기본값·정규화와, 렌더러가 그 값을 문서에 쓰는 일.
// 메인과 시험은 require로, 채팅·설정 창은 <script>로 싣는다(전역 appearanceSettings). usage-view.js와 같은 방식이다.
// 기본 7색의 CSS 쪽 짝은 src/app-theme.css의 :root다(test/app-theme.test.js가 같은지 본다).
(function attachAppearanceSettings(global) {
  function normalizeFontFamily(value, installedFonts = []) {
    if (typeof value !== "string") return null;
    const font = value.trim();
    if (!font || font.length > 120 || /[{};<>\n\r]/.test(font)) return null;
    return installedFonts.includes(font) ? font : null;
  }

  function quoteFontFamily(font) {
    return font ? `"${font.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"` : null;
  }

  const DEFAULT_FONT_SIZE = 12;

  function normalizeFontSize(value, fallback = DEFAULT_FONT_SIZE) {
    const size = Number(value);
    return Number.isFinite(size) && size >= 10 && size <= 20
      ? Math.round(size)
      : fallback;
  }

  const DEFAULT_UI_THEME = Object.freeze({
    page: "#f6f8fc",
    sidebar: "#eef2f8",
    surface: "#ffffff",
    ink: "#102342",
    muted: "#64748b",
    accent: "#173f78",
    line: "#dbe3ef",
  });

  const UI_THEME_KEYS = Object.freeze(Object.keys(DEFAULT_UI_THEME));

  function normalizeHexColor(value, fallback) {
    if (typeof value !== "string") return fallback;
    const color = value.trim().toLowerCase();
    return /^#[0-9a-f]{6}$/.test(color) ? color : fallback;
  }

  function normalizeUiTheme(value) {
    const source = value && typeof value === "object" && !Array.isArray(value) ? value : {};
    return Object.fromEntries(
      UI_THEME_KEYS.map((key) => [key, normalizeHexColor(source[key], DEFAULT_UI_THEME[key])])
    );
  }

  // 빠른 테마 다섯. 밝게의 7색을 한 번에 채운다(설정 창이 입력 칸에 넣는다).
  const THEME_PRESETS = Object.freeze({
    "agora-blue": {
      page: "#f4f7fb", sidebar: "#eaf2f9", surface: "#ffffff",
      ink: "#102a43", muted: "#657d94", accent: "#0b67a1", line: "#d5e1ec",
    },
    "deep-navy": {
      page: "#f5f7fb", sidebar: "#e9edf5", surface: "#ffffff",
      ink: "#0f172a", muted: "#64748b", accent: "#1e3a8a", line: "#dbe2ee",
    },
    "aubergine": {
      page: "#faf6fb", sidebar: "#f1e8f2", surface: "#ffffff",
      ink: "#2a1730", muted: "#7c6a80", accent: "#7c3aed", line: "#e8dcec",
    },
    "emerald": {
      page: "#f3faf6", sidebar: "#e6f3ec", surface: "#ffffff",
      ink: "#0f2a1f", muted: "#5c7d6c", accent: "#059669", line: "#d3e7db",
    },
    "charcoal": {
      page: "#f6f6f7", sidebar: "#ececee", surface: "#ffffff",
      ink: "#1f2124", muted: "#6b6f76", accent: "#27272a", line: "#dcdde0",
    },
  });

  // 앱 화면 색상: 시스템·밝게·어둡게. 없거나 틀리면 밝게(업데이트만으로 화면이 바뀌지 않게).
  const COLOR_SCHEMES = Object.freeze(["light", "dark", "system"]);

  function normalizeColorScheme(value) {
    return COLOR_SCHEMES.includes(value) ? value : "light";
  }

  // 메인이 설정값을 nativeTheme에 둔다. 그러면 두 창의 prefers-color-scheme과 기본 컨트롤·스크롤바가 함께 따른다.
  function applyColorScheme(nativeTheme, value) {
    nativeTheme.themeSource = normalizeColorScheme(value);
  }

  // 창을 띄울 때(첫 그림 전) 바탕색. 어두운 쪽은 app-theme.css 어두운 --page와 같다(test/theme-contrast.test.js).
  function windowBackground(nativeTheme) {
    return nativeTheme.shouldUseDarkColors ? "#0f1624" : DEFAULT_UI_THEME.page;
  }

  // 렌더러가 저장된 설정을 root(documentElement)의 인라인 변수로 쓴다. 값이 없거나 틀리면 변수를 지워
  // app-theme.css의 기본으로 돌아간다. 채팅 창과 설정 창이 같이 쓴다.
  function applyUserFont(root, fontFamily) {
    const quoted = quoteFontFamily(fontFamily);
    if (quoted) root.style.setProperty("--user-font", quoted);
    else root.style.removeProperty("--user-font");
  }

  // 글자 크기는 --font-scale(= 크기 ÷ 기본 12)로 쓴다. app-theme.css의 --fs-*가 이 값을 곱한다.
  // 기본 크기이거나 틀린 값이면 변수를 지워 기본 배율 1로 돌아간다. 채팅 창만 부른다(설정 창은 배율을 받지 않는다).
  function applyFontScale(root, fontSize) {
    const size = normalizeFontSize(fontSize);
    if (size === DEFAULT_FONT_SIZE) root.style.removeProperty("--font-scale");
    else root.style.setProperty("--font-scale", String(size / DEFAULT_FONT_SIZE));
  }

  // 7색은 --ui-<이름>에 쓴다. app-theme.css의 밝은 :root가 --page: var(--ui-page, 기본값)처럼 이어 받으므로
  // 어두울 때는 이 값이 어두운 토큰을 덮지 못한다(사용자 7색은 밝게의 색이다).
  function applyUiTheme(root, uiTheme) {
    for (const key of UI_THEME_KEYS) {
      const color = normalizeHexColor(uiTheme?.[key], "");
      if (color) root.style.setProperty(`--ui-${key}`, color);
      else root.style.removeProperty(`--ui-${key}`);
    }
  }

  const api = {
    DEFAULT_UI_THEME,
    THEME_PRESETS,
    UI_THEME_KEYS,
    applyColorScheme,
    applyFontScale,
    applyUiTheme,
    applyUserFont,
    normalizeColorScheme,
    normalizeFontFamily,
    normalizeFontSize,
    normalizeHexColor,
    normalizeUiTheme,
    quoteFontFamily,
    windowBackground,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    global.appearanceSettings = api;
  }
})(globalThis);
