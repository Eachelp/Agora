"use strict";

// 새 버전 알림. 하루 한 번 GitHub 릴리스의 최신 태그 번호만 조회해(요청에 다른 정보를 싣지 않는다)
// 지금보다 새 안정판이 있으면 OS 알림 한 번과 트레이 메뉴 줄로 알린다. 내려받기·교체는 하지 않는다.
// 업데이트는 지금처럼 Agora-업데이트.bat이다.
// 출처: CodePet src/app-updates.js (0954842), MIT — 버전 비교와 최신 릴리스 조회만. 내려받기·교체·번역·펫은 떼어 냈다.
const RELEASE_PAGE = "https://github.com/Eachelp/Agora/releases/latest";
const RELEASE_API = "https://api.github.com/repos/Eachelp/Agora/releases/latest";
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
// 오래 떠 있는 트레이 앱이라 시작할 때만 보면 하루가 지나도 다시 보지 않는다. 시계는 6시간마다 보고, 조회는 하루가 지났을 때만 한다.
const TICK_MS = 6 * 60 * 60 * 1000;

const SEMVER = /^v?(\d+)\.(\d+)\.(\d+)(-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function parseVersion(value) {
  const match = SEMVER.exec(String(value || ""));
  if (!match) return null;
  const parts = match.slice(1, 4).map(Number);
  return { parts, prerelease: Boolean(match[4]), version: parts.join(".") };
}

function isNewerStableVersion(latest, current) {
  const next = parseVersion(latest);
  const installed = parseVersion(current);
  if (!next || !installed || next.prerelease) return false;
  for (let index = 0; index < 3; index++) {
    if (next.parts[index] !== installed.parts[index]) return next.parts[index] > installed.parts[index];
  }
  return installed.prerelease;
}

function createAppUpdates({ currentVersion, readSettings, writeSettings, Notification, shell, onChange = () => {}, fetchImpl = globalThis.fetch, now = Date.now }) {
  // Electron이 알림 객체를 먼저 치우면 누름 처리기가 사라진다. 마지막 것을 붙들어 둔다.
  let lastNotification = null;

  async function fetchLatestVersion() {
    const response = await fetchImpl(RELEASE_API, {
      headers: { Accept: "application/vnd.github+json", "User-Agent": "Agora" },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) throw new Error(`release lookup failed (${response.status})`);
    const release = await response.json();
    const version = parseVersion(release?.tag_name);
    if (!version || version.prerelease || release.draft || release.prerelease) throw new Error("no stable release");
    return version.version;
  }

  const openRelease = () => { shell.openExternal(RELEASE_PAGE).catch(() => {}); };

  function notify(version) {
    if (!Notification.isSupported()) return;
    lastNotification = new Notification({
      title: `Agora ${version} 새 버전이 나왔습니다`,
      body: "Agora-업데이트.bat을 실행하면 업데이트됩니다. 눌러서 변경 내용을 봅니다.",
    });
    lastNotification.on("click", openRelease);
    lastNotification.show();
  }

  // 실패(오프라인·응답 이상)는 기록하지 않아 다음 확인(6시간 뒤) 때 다시 시도한다.
  async function check() {
    const settings = readSettings();
    if (settings.updateCheck === false) return;
    const age = now() - (Number(settings.updateCheckedAt) || 0);
    if (age >= 0 && age < CHECK_EVERY_MS) return;
    let latest;
    try {
      latest = await fetchLatestVersion();
    } catch {
      return;
    }
    writeSettings({ updateCheckedAt: now(), updateLatest: latest });
    if (!isNewerStableVersion(latest, currentVersion)) return;
    if (latest !== settings.updateLatest) notify(latest);
    onChange();
  }

  // 알림을 놓쳐도 새 버전이 남아 있는 동안은 트레이 메뉴에 줄이 있다. 끄면 줄도 없다.
  function trayItems() {
    const { updateCheck, updateLatest } = readSettings();
    if (updateCheck === false || !isNewerStableVersion(updateLatest, currentVersion)) return [];
    return [{ label: `새 버전 ${updateLatest} — 변경 내용 보기`, click: openRelease }, { type: "separator" }];
  }

  function start() {
    const run = () => { check().catch(() => {}); };
    run();
    setInterval(run, TICK_MS).unref();
  }

  return { check, trayItems, start };
}

module.exports = { createAppUpdates };
