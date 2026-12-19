const test = require("node:test");
const assert = require("node:assert/strict");

const fs = require("node:fs");
const path = require("node:path");
const {
  DEFAULT_UI_THEME,
  applyUiTheme,
  applyUserFont,
  normalizeFontFamily,
  normalizeFontSize,
  normalizeUiTheme,
  quoteFontFamily,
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

test("applyUiTheme은 유효한 6자리 색만 CSS 변수로 쓰고 나머지는 걷는다", () => {
  const root = fakeRoot();
  applyUiTheme(root, { page: "#ABCDEF", sidebar: "red", ink: "#123", accent: "#112233" });
  assert.deepEqual([...root.props], [["--page", "#abcdef"], ["--accent", "#112233"]]);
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
