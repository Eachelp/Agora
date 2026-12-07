const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { defaultAgoraHome } = require("./app-paths");
const { findWindowsPathMatches } = require("./command-resolution");

// Codex 계정: 이 PC에 로그인된 계정 하나만 다룬다(2026-11-30).
// 예전에는 auth.json을 ~/.agora/codex-switch에 복사해 두고 바꿔 끼우거나 한도가 차면 다른 계정으로 돌렸지만,
// 구독 계정을 여러 개 돌려 쓰는 것은 약관 위험이 커서 없앴다. 다른 계정으로 바꾸려면 공식 로그인(codex login)으로
// 새로 로그인하고, 그러면 로그인이 그 자리에서 바뀐다. codex-switch 폴더는 예전에 남은 복사본을 지울 때만 쓴다.
// 2026-12-07부터 Agora는 ~/.codex/auth.json을 읽지도 지우지도 않는다. 계정(이메일·요금제)은 Codex CLI의
// app-server `account/read`(readAccount)로, 로그아웃은 공식 `codex logout`(runLogout)으로 한다.
// 사용량도 Codex CLI가 자기 로그인으로 읽는다(official-usage.js).
class CodexAccountSwitcher {
  constructor(options = {}) {
    this.homeDir = options.homeDir || os.homedir();
    this.agoraHome = options.agoraHome || (
      options.homeDir ? path.join(this.homeDir, ".agora") : defaultAgoraHome()
    );
    // 예전 계정 저장소(복사본·백업). 로그아웃·반납 때 지운다.
    this.switchHome = path.join(this.agoraHome, "codex-switch");
    this.profilesRoot = path.join(this.switchHome, "profiles");

    // readAccount(): Promise<{ ok, result: { account: { type, email, planType } | null } } | { ok: false, reason }>
    this.readAccount = typeof options.readAccount === "function"
      ? options.readAccount
      : async () => ({ ok: true, result: { account: null } });
    this.runLogout = typeof options.runLogout === "function" ? options.runLogout : async () => {};
    // 마지막으로 읽은 계정. 트레이 메뉴처럼 기다릴 수 없는 곳은 이 값을 쓴다.
    this.account = null;
    this.accountError = null;
  }

  // 계정 저장소 폴더입니다. 예전 버전이 여기에 auth.json 사본을 두었으므로 공유하거나 git에 넣으면 안 됩니다.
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

  formatProfileLabel(displayId, planType) {
    const id = displayId || "Codex 계정";
    return planType ? `${id} (${planType})` : id;
  }

  // Codex CLI에 지금 계정을 다시 묻는다. 묻지 못하면 마지막으로 알던 계정을 그대로 두고 오류만 남긴다.
  async refresh() {
    try {
      const reply = await this.readAccount();
      if (!reply?.ok) throw new Error(reply?.reason || "Codex 계정을 읽지 못했습니다");
      this.account = reply.result?.account || null;
      this.accountError = null;
    } catch (error) {
      this.accountError = error;
    }
    return this.listProfiles();
  }

  // 지금 로그인된 계정(있으면 하나). 마지막 account/read 결과만 본다.
  listProfiles() {
    const account = this.account;
    if (!account) return [];
    const email = typeof account.email === "string" && account.email.trim() ? account.email.trim() : null;
    const planType = account.planType || null;
    const displayId = email || (account.type === "apiKey" ? "API 키" : null);
    return [{
      key: "current",
      id: "current",
      active: true,
      hasAuth: true,
      displayId,
      email,
      planType,
      authMode: account.type || "unknown",
      label: this.formatProfileLabel(displayId, planType),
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

  // 예전에 남은 복사본 폴더(codex-switch)만 지운다. 지금 쓰는 Codex 로그인은 건드리지 않는다(앱을 켤 때 쓴다).
  // 지운 복사본 수를 돌려준다.
  clearLegacyCopies() {
    const removedProfiles = this.countLegacyProfiles();
    this.removePathIfInsideHome(this.switchHome);
    return removedProfiles;
  }

  // 이 PC에서 로그아웃한다(공식 `codex logout`). 실패하면 던지고 복사본도 그대로 둔다.
  async logout() {
    await this.runLogout();
    this.account = null;
    return { live: true, removedProfile: this.clearLegacyCopies() > 0 };
  }

  // 반납용: 공식 로그아웃 + 예전에 남은 복사본. 로그아웃이 실패해도 복사본은 계속 지우고, 끝에서 실패를 알린다.
  async wipeAll() {
    let failure = null;
    try {
      await this.runLogout();
      this.account = null;
    } catch (error) {
      failure = error;
    }
    const removedProfiles = this.clearLegacyCopies();
    if (failure) throw failure;
    return { live: true, removedProfiles };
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
