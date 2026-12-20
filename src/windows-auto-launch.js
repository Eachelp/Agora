// 출처: CodePet src/main.js autoLaunchStatus (0954842), MIT
// openAtLogin은 Run 명령만 본다. 시작 앱 설정에서 끄면 Run 항목은 남고 launchItems의 enabled만 false가 되므로,
// 켜진 것으로 치려면 사용자 범위의 같은 인자 항목이 켜져 있어야 한다(Electron이 launchItems를 실행 파일로 걸러 준다).
function windowsAutoLaunchEnabled(settings, args = []) {
  if (!settings.openAtLogin) return false;
  return Boolean(settings.executableWillLaunchAtLogin) && (settings.launchItems || []).some((item) =>
    item.scope === "user" && item.enabled && item.args.length === args.length &&
    item.args.every((arg, i) => arg === args[i]));
}

module.exports = { windowsAutoLaunchEnabled };
