const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { atomicWriteText } = require("./provider-profile-store");

// 예전 버전의 Codex 계정 로테이션 프록시가 ~/.codex/config.toml에 남겼을 수 있는 줄을 지운다.
// 프록시는 Codex 로그인 토큰을 앱이 직접 갱신하고 ChatGPT 서버로 중계했기 때문에 코드째 없앴고(2026-12-07),
// 여기에는 남은 설정을 걷어내는 일만 남는다. 마커 주석과 그 바로 다음 openai_base_url 한 줄만 건드린다.
const CONFIG_MARKER = "# agora-codex-proxy";

function stripAgoraProxyLines(content) {
  const lines = String(content ?? "").split("\n");
  const kept = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (lines[index].trim() === CONFIG_MARKER) {
      if (/^\s*openai_base_url\s*=/.test(lines[index + 1] || "")) index += 1;
      continue;
    }
    kept.push(lines[index]);
  }
  return kept.join("\n");
}

function defaultConfigPath(codexHome = path.join(os.homedir(), ".codex")) {
  return path.join(codexHome, "config.toml");
}

// 마커가 없으면 파일을 다시 쓰지 않는다.
function disableProxyInConfig(configPath = defaultConfigPath()) {
  let content;
  try {
    content = fs.readFileSync(configPath, "utf8");
  } catch {
    return;
  }
  const stripped = stripAgoraProxyLines(content);
  if (stripped === content) return;
  atomicWriteText(configPath, stripped);
}

module.exports = { CONFIG_MARKER, defaultConfigPath, disableProxyInConfig, stripAgoraProxyLines };
