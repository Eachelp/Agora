const test = require("node:test");
const assert = require("node:assert/strict");

const fs = require("node:fs");
const path = require("node:path");
const {
  DEFAULT_UI_THEME,
  applyColorScheme,
  applyFontScale,
  applyUiTheme,
  applyUserFont,
  normalizeColorScheme,
  normalizeFontFamily,
  normalizeFontSize,
  normalizeUiTheme,
  quoteFontFamily,
  windowBackground,
} = require("../src/appearance-settings");

test("글꼴은 실제 설치 목록의 안전한 패밀리명만 허용한다", () => {
  const installed = ["Malgun Gothic", "Arial"];
  assert.equal(normalizeFontFamily(" Malgun Gothic ", installed), "Malgun Gothic");
  assert.equal(normalizeFontFamily("Missing Font", installed), null);
  assert.equal(normalizeFontFamily("x; color:red", ["x; color:red"]), null);
  assert.equal(normalizeFontFamily("line\nbreak", ["line\nbreak"]), null);
});

test("CSS에 전달할 글꼴명은 따옴표와 역슬래시를 이스케이프한다", () => {
  assert.equal(quoteFontFamily('A"B'), '"A\\"B"');
  assert.equal(quoteFontFamily("A\\B"), '"A\\\\B"');
  assert.equal(quoteFontFamily(null), null);
});

test("font size accepts integer pixels from 10 through 20", () => {
  assert.equal(normalizeFontSize(10), 10);
  assert.equal(normalizeFontSize("16"), 16);
  assert.equal(normalizeFontSize(14.7), 15);
  assert.equal(normalizeFontSize(9), 12);
  assert.equal(normalizeFontSize(21), 12);
  assert.equal(normalizeFontSize("invalid", 13), 13);
});

test("전체 UI 테마는 허용된 6자리 색상만 저장하고 나머지는 기본값으로 복원한다", () => {
  const theme = normalizeUiTheme({
    page: " #ABCDEF ",
    sidebar: "rgb(1, 2, 3)",
    surface: "#123456",
    accent: "#bad",
  });
  assert.equal(theme.page, "#abcdef");
  assert.equal(theme.surface, "#123456");
  assert.equal(theme.sidebar, DEFAULT_UI_THEME.sidebar);
  assert.equal(theme.accent, DEFAULT_UI_THEME.accent);
  assert.deepEqual(Object.keys(theme), Object.keys(DEFAULT_UI_THEME));
});

// 화면에 쓰는 CSS 변수를 담는 가짜 루트: setProperty·removeProperty만 흉내 낸다.
function fakeRoot() {
  const props = new Map();
  return {
    props,
    style: {
      setProperty: (name, value) => props.set(name, value),
      removeProperty: (name) => props.delete(name),
    },
  };
}

test("applyUiTheme은 유효한 6자리 색만 --ui-<이름> 변수로 쓰고 나머지는 걷는다(어두운 토큰의 --page 등은 건드리지 않는다)", () => {
  const root = fakeRoot();
  applyUiTheme(root, { page: "#ABCDEF", sidebar: "red", ink: "#123", accent: "#112233" });
  assert.deepEqual([...root.props], [["--ui-page", "#abcdef"], ["--ui-accent", "#112233"]]);
  applyUiTheme(root, null);
  assert.equal(root.props.size, 0);
});

test("applyUserFont는 글꼴명을 따옴표·역슬래시를 이스케이프해 쓰고, 없으면 걷는다", () => {
  const root = fakeRoot();
  applyUserFont(root, 'A"B');
  assert.equal(root.props.get("--user-font"), '"A\\"B"');
  applyUserFont(root, null);
  assert.equal(root.props.has("--user-font"), false);
});

test("applyFontScale은 글자 크기를 --font-scale(크기 ÷ 기본 12)로 쓰고, 기본이거나 틀린 값이면 걷는다", () => {
  const root = fakeRoot();
  applyFontScale(root, 16);
  assert.equal(root.props.get("--font-scale"), String(16 / 12));
  applyFontScale(root, "20");
  assert.equal(root.props.get("--font-scale"), String(20 / 12));
  for (const fontSize of [12, "12", 9, 21, "abc", null, undefined]) {
    applyFontScale(root, 16);
    applyFontScale(root, fontSize);
    assert.equal(root.props.has("--font-scale"), false, String(fontSize));
  }
  // 배율은 채팅 창만 받는다. 설정 창의 미리보기는 --preview-font-size로 크기를 따로 보여 준다.
  const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
  assert.match(read("src/renderer/chat/shell.js"), /appearanceSettings\.applyFontScale\(root, appearance\?\.fontSize\)/);
  assert.doesNotMatch(read("src/settings.js"), /applyFontScale/);
});

test("두 창은 appearance-settings.js를 쓰는 스크립트보다 먼저 싣고, 기본 색은 그 파일에만 있다", () => {
  const read = (file) => fs.readFileSync(path.join(__dirname, "..", file), "utf8");
  for (const [html, consumer] of [["src/chat.html", "renderer/chat/shell.js"], ["src/settings.html", "settings.js"]]) {
    const scripts = [...read(html).matchAll(/<script src="\.\/([^"]+)"/g)].map((match) => match[1]);
    assert.ok(scripts.includes("appearance-settings.js"), `${html}에 appearance-settings.js가 없다`);
    assert.ok(scripts.indexOf("appearance-settings.js") < scripts.indexOf(consumer), `${html}: ${consumer}보다 앞이어야 한다`);
  }
  assert.doesNotMatch(read("src/settings.html"), /placeholder="#/);
  assert.doesNotMatch(read("src/settings.js"), /defaultValue:/);
});

test("화면 모드(colorScheme)는 시스템·밝게·어둡게만 받고, 없거나 틀리면 밝게다", () => {
  for (const value of ["light", "dark", "system"]) assert.equal(normalizeColorScheme(value), value);
  for (const value of [undefined, null, "", "Dark", "auto", 1, {}]) assert.equal(normalizeColorScheme(value), "light");
});

test("applyColorScheme은 정규화한 값을 nativeTheme.themeSource에 두고, 창 바탕색은 지금 어두운지를 따른다", () => {
  const nativeTheme = { themeSource: "system", shouldUseDarkColors: false };
  for (const [value, expected] of [["dark", "dark"], ["system", "system"], ["light", "light"], [undefined, "light"], ["blue", "light"]]) {
    applyColorScheme(nativeTheme, value);
    assert.equal(nativeTheme.themeSource, expected, String(value));
  }
  assert.equal(windowBackground({ shouldUseDarkColors: false }), "#fafafa");
  assert.equal(windowBackground({ shouldUseDarkColors: true }), "#0f1624");
});

test("main.js는 창을 만들기 전과 설정을 저장할 때 화면 모드를 nativeTheme에 두고, 두 창의 바탕색을 거기서 얻는다", () => {
  const main = fs.readFileSync(path.join(__dirname, "..", "src", "main.js"), "utf8");
  const ready = main.slice(main.indexOf("app.whenReady()"));
  const start = ready.indexOf("applyColorScheme(nativeTheme, readSettings().colorScheme)");
  assert.ok(start > 0 && start < ready.indexOf("openChatWindow()") && start < ready.indexOf("openSettingsWindow()"), "시작할 때 창보다 먼저");
  const save = main.slice(main.indexOf('ipcMain.handle("settings:save"'), main.indexOf('ipcMain.handle("settings:account"'));
  assert.match(save, /patch\.colorScheme = normalizeColorScheme\(next\.colorScheme\)/);
  assert.ok(save.indexOf("writeSettings(patch)") < save.indexOf("applyColorScheme(nativeTheme, patch.colorScheme)") && save.indexOf("applyColorScheme(nativeTheme, patch.colorScheme)") < save.indexOf("sendAppearanceToWindows()"), "저장한 뒤 nativeTheme을 바꾸고 창에 알린다");
  assert.equal(main.split("colorScheme: normalizeColorScheme(settings.colorScheme)").length - 1, 2, "화면 설정 알림과 설정 창 데이터");
  assert.match(main, /windowBackground: \(\) => windowBackground\(nativeTheme\)/);
  assert.match(main, /backgroundColor: windowBackground\(nativeTheme\)/);
  const send = main.slice(main.indexOf("function sendAppearanceToWindows()"), main.indexOf("function sendAnchorMindStatus"));
  assert.match(send, /settingsWindow\.setBackgroundColor\(background\)/, "열려 있는 설정 창도 저장 때 바탕색을 맞춘다");
  assert.match(send, /chatWindow\.setBackgroundColor\(background\)/, "열려 있는 채팅 창도 저장 때 바탕색을 맞춘다");
  assert.match(fs.readFileSync(path.join(__dirname, "..", "src", "chat", "chat-ipc.js"), "utf8"), /backgroundColor: windowBackground\?\.\(\)/);
});
