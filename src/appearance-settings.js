// 화면 설정(글꼴·글자 크기·7색)의 기본값·정규화와, 렌더러가 그 값을 문서에 쓰는 일.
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

  function normalizeFontSize(value, fallback = 12) {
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

  // 렌더러가 저장된 설정을 root(documentElement)의 인라인 변수로 쓴다. 값이 없거나 틀리면 변수를 지워
  // app-theme.css의 기본으로 돌아간다. 채팅 창과 설정 창이 같이 쓴다.
  function applyUserFont(root, fontFamily) {
    const quoted = quoteFontFamily(fontFamily);
    if (quoted) root.style.setProperty("--user-font", quoted);
    else root.style.removeProperty("--user-font");
  }

  function applyUiTheme(root, uiTheme) {
    for (const key of UI_THEME_KEYS) {
      const color = normalizeHexColor(uiTheme?.[key], "");
      if (color) root.style.setProperty(`--${key}`, color);
      else root.style.removeProperty(`--${key}`);
    }
  }

  const api = {
    DEFAULT_UI_THEME,
    UI_THEME_KEYS,
    applyUiTheme,
    applyUserFont,
    normalizeFontFamily,
    normalizeFontSize,
    normalizeHexColor,
    normalizeUiTheme,
    quoteFontFamily,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    global.appearanceSettings = api;
  }
})(globalThis);
