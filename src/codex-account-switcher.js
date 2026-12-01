const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { defaultAgoraHome } = require("./app-paths");
const { findWindowsPathMatches } = require("./command-resolution");

// Codex 계정: 이 PC에 로그인된 계정(~/.codex/auth.json) 하나만 다룬다(2026-11-30).
// 예전에는 auth.json을 ~/.agora/codex-switch에 복사해 두고 바꿔 끼우거나 한도가 차면 다른 계정으로 돌렸지만,
// 구독 계정을 여러 개 돌려 쓰는 것은 약관 위험이 커서 없앴다. 다른 계정으로 바꾸려면 공식 로그인(codex login)으로
// 새로 로그인하고, 그러면 auth.json이 그 자리에서 바뀐다. codex-switch 폴더는 예전에 남은 복사본을 지울 때만 쓴다.
// 사용량은 이 파일이 아니라 Codex CLI(app-server의 account/rateLimits/read)가 자기 로그인으로 읽는다(official-usage.js).
const AUTH_FILE = "auth.json";

class CodexAccountSwitcher {
  constructor(options = {}) {
    this.homeDir = options.homeDir || os.homedir();
    this.codexHome = options.codexHome || path.join(this.homeDir, ".codex");
    this.targetAuthPath = path.join(this.codexHome, AUTH_FILE);

    this.agoraHome = options.agoraHome || (
      options.homeDir ? path.join(this.homeDir, ".agora") : defaultAgoraHome()
    );
    // 예전 계정 저장소(복사본·백업). 로그아웃·반납 때 지운다.
    this.switchHome = path.join(this.agoraHome, "codex-switch");
    this.profilesRoot = path.join(this.switchHome, "profiles");

  }

  // 계정 저장소 폴더입니다. 여기에 auth.json 사본이 들어가므로 절대 공유하거나 git에 넣으면 안 됩니다.
  getSwitcherDir() {
    return this.switchHome;
  }

  // 삭제는 홈 디렉터리 안, 또는 Agora 자기 저장소(codex-switch) 안으로 확인된 경로에만 수행합니다.
  // AGORA_HOME으로 저장소를 홈 밖에 둔 경우에도 자기 저장소는 지울 수 있어야 합니다.
  removePathIfInsideHome(targetPath) {
    if (!targetPath || !fs.existsSync(targetPath)) return;

    const resolved = path.resolve(targetPath);
    const lower = resolved.toLowerCase();
    const switchHome = path.resolve(this.switchHome);
    const isInside = (root) => {
      const base = path.resolve(root);
      const prefix = base.endsWith(path.sep) ? base : `${base}${path.sep}`;
      return lower.startsWith(prefix.toLowerCase());
    };
    if (!isInside(this.homeDir) && !isInside(switchHome) && lower !== switchHome.toLowerCase()) {
      throw new Error(`홈 디렉터리 밖 경로는 삭제하지 않습니다: ${resolved}`);
    }

    fs.rmSync(resolved, { recursive: true, force: true });
  }

  readJson(filePath) {
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  }

  decodeJwtPayload(token) {
    if (!token || typeof token !== "string" || !token.includes(".")) return {};

    try {
      const payloadPart = token.split(".")[1];
      const normalized = payloadPart.replace(/-/g, "+").replace(/_/g, "/");
      const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
      return JSON.parse(Buffer.from(padded, "base64").toString("utf8"));
    } catch {
      return {};
    }
  }

  summarizeAuth(auth, authPath = null) {
    const idPayload = this.decodeJwtPayload(auth?.tokens?.id_token);
    const accessPayload = this.decodeJwtPayload(auth?.tokens?.access_token);
    const openAiAuth =
      idPayload["https://api.openai.com/auth"] ||
      accessPayload["https://api.openai.com/auth"] ||
      {};
    const accountId =
      auth?.tokens?.account_id ||
      auth?.account_id ||
      openAiAuth.chatgpt_account_id ||
      accessPayload.chatgpt_account_id ||
      null;
    // 토큰 값은 들고 다니지 않는다. 로그인돼 있는지만 본다.
    const hasAccessToken = Boolean(auth?.tokens?.access_token || auth?.access_token);
    const subject = idPayload.sub || accessPayload.sub || null;
    const email = idPayload.email || accessPayload.email || null;
    const displayId =
      email ||
      idPayload.name ||
      accessPayload.name ||
      (accountId ? String(accountId).slice(0, 8) : null);
    const planType = openAiAuth.chatgpt_plan_type || auth?.plan_type || null;
    const organization = openAiAuth.organization_id || openAiAuth.org_id || null;

    return {
      hasAuth: hasAccessToken,
      authPath,
      accountId,
      subject,
      email,
      displayId,
      planType,
      organization,
      authMode: auth?.auth_mode || "unknown",
      label: this.formatProfileLabel(displayId, planType),
    };
  }

  readAuthSummaryFromFile(authPath) {
    try {
      return this.summarizeAuth(this.readJson(authPath), authPath);
    } catch (error) {
      return {
        hasAuth: false,
        authPath,
        accountId: null,
        subject: null,
        email: null,
        displayId: null,
        planType: null,
        organization: null,
        authMode: "unknown",
        label: "로그인 정보 없음",
        error: error.message || String(error),
      };
    }
  }

  readCurrentAuthSummary() {
    return this.readAuthSummaryFromFile(this.targetAuthPath);
  }

  formatProfileLabel(displayId, planType) {
    const id = displayId || "Codex 계정";
    return planType ? `${id} (${planType})` : id;
  }

  // 목록에는 auth.json이 있는 프로필만 표시합니다. 빈 pending 폴더는 절대 UI에 나오지 않습니다.
  // 지금 로그인된 계정(있으면 하나). auth.json을 읽기만 하고 어디에도 옮겨 적지 않는다.
  listProfiles() {
    const summary = this.readCurrentAuthSummary();
    if (!summary.hasAuth) return [];
    return [{
      key: "current",
      id: "current",
      active: true,
      hasAuth: true,
      accountId: summary.accountId,
      shortId: summary.accountId ? String(summary.accountId).slice(0, 8) : null,
      displayId: summary.displayId,
      email: summary.email,
      planType: summary.planType,
      authMode: summary.authMode,
      label: summary.label,
    }];
  }

  // 예전에 남은 복사본 폴더 수(백업 제외).
  countLegacyProfiles() {
    try {
      return fs.readdirSync(this.profilesRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory()).length;
    } catch {
      return 0;
    }
  }

  // 예전에 남은 복사본 폴더(codex-switch)만 지운다. 라이브 ~/.codex/auth.json은 건드리지 않는다(앱을 켤 때 쓴다).
  // 지운 복사본 수를 돌려준다.
  clearLegacyCopies() {
    const removedProfiles = this.countLegacyProfiles();
    this.removePathIfInsideHome(this.switchHome);
    return removedProfiles;
  }

  // 이 PC에서 로그아웃한다. 라이브 ~/.codex/auth.json과 예전에 남은 복사본(codex-switch)을 지운다.
  // 다른 기기 로그인은 건드리지 않는다.
  logout() {
    const live = fs.existsSync(this.targetAuthPath);
    this.removePathIfInsideHome(this.targetAuthPath);
    return { live, removedProfile: this.clearLegacyCopies() > 0 };
  }

  // 반납용: 로그아웃과 같다. 지운 복사본 수를 돌려준다.
  wipeAll() {
    const live = fs.existsSync(this.targetAuthPath);
    this.removePathIfInsideHome(this.targetAuthPath);
    return { live, removedProfiles: this.clearLegacyCopies() };
  }

  resolveCodexCommandForBatch() {
    try {
      // where.exe 출력은 OEM 코드페이지라 한글 경로가 깨지므로 Windows는 PATH를 직접 훑습니다.
      const scanned = process.platform === "win32" ? findWindowsPathMatches("codex", process.env, fs.existsSync) : [];
      if (scanned.length > 0) {
        return scanned.find((candidate) => candidate.toLowerCase().endsWith(".cmd")) ||
          scanned.find((candidate) => candidate.toLowerCase().endsWith(".exe")) ||
          scanned[0];
      }
      const result = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["codex"], {
        encoding: "utf8",
        windowsHide: true,
      });

      if (result.status !== 0) return null;

      const candidates = String(result.stdout || "")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);

      return (
        candidates.find((candidate) => candidate.toLowerCase().endsWith(".cmd")) ||
        candidates.find((candidate) => candidate.toLowerCase().endsWith(".exe")) ||
        candidates[0] ||
        null
      );
    } catch {
      return null;
    }
  }
}

module.exports = {
  CodexAccountSwitcher,
};


