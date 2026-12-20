const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const projectDir = path.resolve(__dirname, "..");
const packageJson = JSON.parse(fs.readFileSync(path.join(projectDir, "package.json"), "utf8"));
const buildScript = fs.readFileSync(path.join(projectDir, "scripts", "build.js"), "utf8");
const releaseWorkflow = fs.readFileSync(
  path.join(projectDir, ".github", "workflows", "release.yml"),
  "utf8"
);
const ciWorkflow = fs.readFileSync(
  path.join(projectDir, ".github", "workflows", "ci.yml"),
  "utf8"
);

test("release packaging defines one native package for Windows, Linux, and macOS", () => {
  assert.deepEqual(packageJson.build.win.target, ["portable"]);
  assert.deepEqual(packageJson.build.linux.target, ["AppImage"]);
  assert.deepEqual(packageJson.build.mac.target, ["dmg"]);
  assert.equal(packageJson.build.portable.artifactName, "Agora-${version}.exe");
  assert.equal(packageJson.build.linux.artifactName, "Agora-${version}-linux-${arch}.${ext}");
  assert.equal(packageJson.build.mac.artifactName, "Agora-${version}-mac.${ext}");
  assert.equal(packageJson.desktopName, "Agora.desktop");
  assert.equal(packageJson.build.linux.syncDesktopName, true);
});

test("build script selects Linux on Linux and accepts an explicit Linux target", () => {
  assert.match(buildScript, /process\.argv\.includes\("--linux"\).*Platform\.LINUX/);
  assert.match(buildScript, /process\.platform === "linux".*Platform\.LINUX/);
  assert.match(buildScript, /publish:\s*"never"/);
});

// 릴리스 tier 정책: Windows/Linux는 required(publish gate), macOS는 optional.
// Agora의 릴리스는 "태그가 붙은 repository state"이며 네이티브 패키지는 편의용이다.
test("release workflow gates publish on Windows/Linux and keeps macOS optional", () => {
  assert.match(releaseWorkflow, /windows-latest[\s\S]*artifacts\/\*\.exe/);
  assert.match(releaseWorkflow, /ubuntu-latest[\s\S]*artifacts\/\*\.AppImage/);
  assert.match(releaseWorkflow, /gh release upload/);
  assert.match(releaseWorkflow, /gh release create[^\n]+--draft/);
  assert.match(releaseWorkflow, /gh release edit[^\n]+--draft=false/);
  assert.doesNotMatch(releaseWorkflow, /actions\/(?:upload|download)-artifact/);
  assert.match(releaseWorkflow, /xvfb-run -a artifacts\/linux-unpacked\/agora/);

  // required matrix에는 macOS가 없어야 한다(별도 optional job).
  const requiredMatrix = releaseWorkflow.slice(
    releaseWorkflow.indexOf("matrix:"),
    releaseWorkflow.indexOf("build-macos:")
  );
  assert.doesNotMatch(requiredMatrix, /macos-latest/);

  // macOS job은 continue-on-error로 실패해도 워크플로를 실패시키지 않는다.
  const macJob = releaseWorkflow.slice(
    releaseWorkflow.indexOf("build-macos:"),
    releaseWorkflow.indexOf("publish:")
  );
  assert.match(macJob, /macos-latest/);
  assert.match(macJob, /continue-on-error: true/);
  assert.match(macJob, /artifacts\/\*\.dmg/);

  // publish gate는 required build만 기다린다(macOS 실패가 publish를 막지 않는다).
  const publishJob = releaseWorkflow.slice(releaseWorkflow.indexOf("publish:"), releaseWorkflow.indexOf("\n  checksums:\n"));
  assert.match(publishJob, /needs: build\s*\n/);
  assert.doesNotMatch(publishJob, /needs:[^\n]*build-macos/);
});

// 패키징 실패가 CI 스텝에서 초록으로 둔갑하지 않도록 즉시 종료를 강제한다.
// (v1.1.0 macOS 릴리스에서 exitCode 지정만으로는 실패가 전달되지 않은 사례)
test("build script exits non-zero immediately when packaging fails", () => {
  assert.match(buildScript, /process\.exit\(1\)/);
});

test("release workflow triggers on both v* and Agora-* tags", () => {
  assert.match(releaseWorkflow, /tags:\s*\n\s*- "v\*"/);
  assert.match(releaseWorkflow, /tags:\s*\n\s*- "v\*"\s*\n\s*- "Agora-\*"/);
});

test("Linux smoke test treats only timeout's exit code 124 as success", () => {
  assert.match(releaseWorkflow, /status" -ne 124/);
  assert.doesNotMatch(releaseWorkflow, /-ne 124.*-ne 0/);
});

test("CI는 main push와 수동 dispatch에서만 자동 실행되고 3-OS matrix를 유지한다", () => {
  // 운영정책: main branch push에서만 자동 실행하고, feature branch push나 pull_request로는
  // 자동 실행하지 않으며, 필요 시 workflow_dispatch로 수동 실행한다(Actions 사용량 절감).
  assert.match(ciWorkflow, /on:/);
  assert.match(ciWorkflow, /push:/);
  // 자동 push 대상은 main branch 뿐이다.
  assert.match(ciWorkflow, /push:\s*\n\s*branches:\s*\n\s*-\s*main\s*\n/);
  // 모든 branch(와일드카드) 자동 push는 사용하지 않는다(feature branch 자동 실행 없음).
  assert.doesNotMatch(ciWorkflow, /branches:\s*\n\s*-\s*["']?\*\*["']?/);
  // 수동 실행(workflow_dispatch)을 지원한다.
  assert.match(ciWorkflow, /workflow_dispatch:/);
  // pull_request 자동 trigger는 사용하지 않는다.
  assert.doesNotMatch(ciWorkflow, /pull_request:/);
  // 수동 실행에서도 Windows / Ubuntu / macOS 3-OS 테스트 + npm ci + npm test를 유지한다.
  assert.match(ciWorkflow, /windows-latest/);
  assert.match(ciWorkflow, /ubuntu-latest/);
  assert.match(ciWorkflow, /macos-latest/);
  assert.match(ciWorkflow, /npm ci/);
  assert.match(ciWorkflow, /npm test/);
});

// 앱의 새 버전 알림(src/app-updates.js)은 내려받는 쪽이 대조할 수 있게 릴리스에 체크섬을 붙인다.
// 공개(draft=false) 직전에 required 패키지(exe·AppImage)로 한 번 만들고, 늦게 붙는 macOS dmg까지 넣은
// 목록은 macOS 작업이 끝난 뒤 별도 작업이 다시 만든다(publish의 gate는 macOS를 기다리지 않는다).
test("release workflow attaches SHA256SUMS before publishing", () => {
  const publishJob = releaseWorkflow.slice(releaseWorkflow.indexOf("publish:"), releaseWorkflow.indexOf("\n  checksums:\n"));
  const sums = publishJob.indexOf("SHA256SUMS");
  assert.ok(sums > 0, "publish 작업에 SHA256SUMS가 있다");
  assert.ok(sums < publishJob.indexOf("--draft=false"), "공개 전에 붙인다");
  // 아직 올라가는 중일 수 있는 dmg는 받지 않는다.
  assert.match(publishJob, /gh release download "\$TAG" --pattern "Agora-\*\.exe" --pattern "Agora-\*\.AppImage"/);
  assert.match(publishJob, /sha256sum Agora-\* > SHA256SUMS/);
  assert.match(publishJob, /gh release upload "\$TAG" SHA256SUMS --clobber/);
});

test("release workflow re-attaches SHA256SUMS after macOS finishes, pass or fail", () => {
  const checksumsJob = releaseWorkflow.slice(releaseWorkflow.indexOf("\n  checksums:\n"));
  assert.match(checksumsJob, /needs: \[publish, build-macos\]/);
  // build-macos가 실패해도 돌고, 공개가 안 됐거나 취소됐으면 돌지 않는다.
  assert.match(checksumsJob, /if: \$\{\{ !cancelled\(\) && needs\.publish\.result == 'success' \}\}/);
  assert.match(checksumsJob, /gh release download "\$TAG" --pattern "Agora-\*"/);
  assert.match(checksumsJob, /sha256sum Agora-\* > SHA256SUMS/);
  assert.match(checksumsJob, /gh release upload "\$TAG" SHA256SUMS --clobber/);
});
