const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { chatRendererSource, jsFilesUnder } = require("./source-helpers.cjs");

const ROOT = path.join(__dirname, "..");
const packageJson = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

test("Agora 앱과 채팅은 하나의 Agora 패키지로 배포된다", () => {
  assert.equal(packageJson.name, "agora");
  assert.equal(packageJson.main, "src/main.js");
  assert.equal(packageJson.build.productName, "Agora");
  assert.equal(packageJson.build.appId, "app.agora.desktop");
});

test("MIT 라이선스 파일과 license 필드가 있다", () => {
  assert.equal(packageJson.license, "MIT");
  const license = fs.readFileSync(path.join(ROOT, "LICENSE"), "utf8");
  assert.match(license, /MIT License/);
});

test("전역 실행 도우미(bin)가 선언되어 있고 존재한다", () => {
  assert.equal(packageJson.private, false);
  assert.equal(packageJson.bin.agora, "bin/agora.js");
  assert.ok(packageJson.optionalDependencies.electron, "npm 전역 설치본에도 Electron 런타임이 필요합니다");
  const launcher = fs.readFileSync(path.join(ROOT, "bin", "agora.js"), "utf8");
  assert.match(launcher, /doctor/);
  // doctor는 자격 증명을 출력하지 않는다: 상태/버전/안내만 출력하는 구조인지 확인
  assert.doesNotMatch(launcher, /auth|token|credential/i);
});

test("npm 팩 대상(files)에 src와 bin이 포함된다", () => {
  assert.ok(packageJson.files.some((entry) => entry.startsWith("src")));
  assert.ok(packageJson.files.some((entry) => entry.startsWith("bin")));
});

test("electron-builder 설정이 유지된다 (portable/dmg/AppImage)", () => {
  assert.deepEqual(packageJson.build.win.target, ["portable"]);
  assert.deepEqual(packageJson.build.mac.target, ["dmg"]);
  assert.deepEqual(packageJson.build.linux.target, ["AppImage"]);
  assert.ok(packageJson.build.files.includes("src/**/*"));
});

test("패키징은 node_modules/electron(개발·CLI용 전체 배포본)을 중복 포함하지 않는다", () => {
  // optionalDependencies.electron은 npm 전역 설치 CLI(bin/agora.js)가 쓰므로 그대로 둔다 —
  // 패키징 쪽(electron-builder)만 실제 실행 바이너리(Agora.exe)와 중복되는 사본을 뺀다.
  // 실측: 이 제외가 없으면 artifacts/win-unpacked가 705MB, 있으면 353MB(node_modules/electron
  // dist 345MB가 app.asar.unpacked에 그대로 들어간 탓).
  assert.ok(packageJson.optionalDependencies.electron);
  assert.ok(packageJson.build.files.includes("!node_modules/electron/**/*"));
  assert.ok(packageJson.build.files.includes("!node_modules/@electron-internal/**/*"));
});

test("로컬 실행 체크리스트는 전문 모드 시대 역사 기록이라고 밝힌다(현재 기능 확인 결과가 아니다)", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  const docsReadme = fs.readFileSync(path.join(ROOT, "docs", "README.md"), "utf8");
  // README.md의 링크 문구, docs/README.md의 전체 Markdown 목록 표의 그 행 — 둘 다 이 문서를
  // "제거됨·역사 기록"으로 밝혀야 한다("현재 UI·CLI 확인 시나리오"처럼 지금 쓰는 것으로 읽히면 안 된다).
  const readmeLink = readme.split("\n").find((l) => l.includes("AGORA_V1_5_LOCAL_SMOKE_CHECKLIST.md"));
  const tableRow = docsReadme.split("\n").find((l) => l.startsWith("|") && l.includes("AGORA_V1_5_LOCAL_SMOKE_CHECKLIST.md"));
  assert.ok(readmeLink && tableRow, "두 문서 모두에서 체크리스트를 가리키는 줄을 찾아야 한다");
  for (const line of [readmeLink, tableRow]) {
    assert.match(line, /제거됨|역사 기록/, "전문 모드 시대 문서라고 밝혀야 한다");
  }
});

test("README가 .agora 저장소·권한·첨부·AGY 구분을 문서화한다", () => {
  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.match(readme, /\.agora/);
  assert.match(readme, /AGORA_HOME/);
  assert.match(readme, /워크스페이스와 권한/);
  assert.match(readme, /첨부 파일/);
  assert.match(readme, /IDE와 `agy` CLI는 별개/);
  // 예전 문구는 "자격 증명은 저장하지 않습니다"였는데 사실이 아니었다 — 계정 전환은
  // 각 CLI의 auth.json 사본을 ~/.agora 아래에 둔다. 저장하지 않는 것은 비밀번호이고,
  // 저장하는 것은 인증정보 사본이다. 둘을 구분해 밝히는지 확인한다.
  assert.match(readme, /비밀번호를 직접 입력받지 않습니다/);
  assert.match(readme, /인증정보 사본을 이 PC에 저장/);
});

test("위험 우회 플래그는 명시적 자동 승인 경로에만 있다", () => {
  // 파일을 나누거나 옮겨도 빠지지 않게 src 전체를 본다. 위험 플래그는 공급자 파일의 명령 인자(claudeArgv·codexArgv·agyArgv)가
  // autoApprove일 때만 붙이고, chat-argv.js가 workspace-write가 아니면 autoApprove를 거절하고 허용 목록 밖의 플래그를 막는다.
  const providerArgvFiles = ["src/providers/claude.js", "src/providers/codex.js", "src/providers/agy.js"];
  const targets = jsFilesUnder("src");
  assert.ok(targets.includes("src/chat/chat-argv.js") && targets.includes("src/chat/chat-ipc.js"));
  assert.ok(providerArgvFiles.every((file) => targets.includes(file)));
  for (const target of targets) {
    const source = fs.readFileSync(path.join(ROOT, target), "utf8");
    if (target === "src/chat/chat-argv.js") {
      assert.match(source, /autoApprove/);
      assert.match(source, /permissionMode !== "workspace-write"/);
    } else if (providerArgvFiles.includes(target)) {
      // 위험 플래그를 넣는 줄마다 autoApprove 조건이 붙어 있어야 한다.
      const flagLines = source.split("\n").filter((line) => /["']--dangerously/.test(line));
      assert.equal(flagLines.length, 1, target + "의 위험 우회 플래그 줄은 하나여야 합니다");
      for (const line of flagLines) assert.match(line, /^\s*if \(autoApprove\) /, target + ": " + line.trim());
    } else {
      assert.ok(!source.includes('"--dangerously') && !source.includes("'--dangerously"), target + "에 위험 우회 플래그가 있습니다");
    }
  }
});

test("닫힌 팝오버는 CSS 우선순위와 무관하게 숨고 모델 직접 입력 UI가 없다", () => {
  const css = fs.readFileSync(path.join(ROOT, "src", "chat.css"), "utf8");
  const renderer = chatRendererSource();
  assert.match(css, /\.popover\[hidden\]\s*\{\s*display:\s*none/);
  assert.doesNotMatch(renderer, /직접 입력|customModelInput|__custom__/);
  assert.match(renderer, /provider\.modelOptions/);
});

test("채팅 사이드바는 접기와 드래그 너비 조절을 지원하고 입력창은 그림자 표면이다", () => {
  const html = fs.readFileSync(path.join(ROOT, "src", "chat.html"), "utf8");
  const css = fs.readFileSync(path.join(ROOT, "src", "chat.css"), "utf8");
  const renderer = chatRendererSource();
  assert.match(html, /id="sidebar-resizer"/);
  assert.match(html, /id="sidebar-toggle"/);
  assert.match(renderer, /setPointerCapture/);
  assert.match(renderer, /SIDEBAR_WIDTH_KEY/);
  assert.match(css, /\.app\.is-sidebar-collapsed \.sidebar/);
  const composerRule = css.match(/\.composer-box\s*\{([\s\S]*?)\}/)?.[1] || "";
  const composerAreaRule = css.match(/\.composer\s*\{([\s\S]*?)\}/)?.[1] || "";
  assert.match(composerAreaRule, /border-top:\s*none/);
  assert.match(composerRule, /border:\s*none/);
  assert.match(composerRule, /box-shadow:/);
  assert.doesNotMatch(composerRule, /0\s+0\s+0\s+[12]px/);
});

test("에이전트 프로필 사진은 배경색과 합성하지 않고 앞 레이어에 표시한다", () => {
  const css = fs.readFileSync(path.join(ROOT, "src", "chat.css"), "utf8");
  assert.doesNotMatch(css, /mix-blend-mode:\s*multiply/);
  assert.match(css, /\.message \.avatar::before[\s\S]*?z-index:\s*0/);
  assert.match(css, /\.message \.avatar img[\s\S]*?z-index:\s*1/);
});
