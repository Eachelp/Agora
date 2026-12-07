const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ProviderProfileStore } = require("./provider-profile-store");

// AGY 계정: 이 PC에 로그인된 계정 하나만 보인다(2026-11-30). 예전에는 로그인 정보를 ~/.agora/antigravity-switch에
// 복사해 두고 바꿔 끼웠지만 없앴다. 저장소(store)는 예전에 남은 복사본을 지울 때만 쓴다.
// Agora는 agy의 로그인을 읽지도 지우지도 않는다(2026-12-07). Antigravity 약관 6조 (a)는 agy의 토큰을 외부 소프트웨어에서
// 쓰는 것을 막고(agy-policy.js), agy의 로그아웃은 대화형 세션의 /logout뿐이라 Agora는 OS 자격 증명 저장소를 직접 지워야 했기 때문이다.
// 로그인·로그아웃·계정 변경은 사용자가 agy에서 직접 한다. 여기서는 agy가 남긴 계정 파일의 이메일만 본다.
const AGY_SELF_MANAGED_HINT = "AGY 로그인·로그아웃은 터미널에서 agy를 실행해 직접 합니다(로그아웃은 agy 안에서 /logout).";

class AntigravityAccountSwitcher {
  constructor({ home = null, store } = {}) {
    const liveHome = home || os.homedir();
    this.store = store || new ProviderProfileStore("antigravity", home);
    this.accountFile = path.join(liveHome, ".gemini", "google_accounts.json");
  }

  // 지금 로그인된 계정(있으면 하나). 로그인 정보는 읽지 않고 AGY가 남긴 계정 파일의 이메일만 본다.
  listProfiles() {
    const email = this.currentAccountHint();
    return email ? [{ key: "current", label: email, email, plan: null, active: true, hasAuth: true }] : [];
  }

  // 반납용: 예전에 남은 복사본만 지운다. agy의 로그인은 그대로다(사용자가 agy에서 로그아웃한다).
  wipeAll() {
    return { live: false, removedProfiles: this.store.clearAll() };
  }

  currentAccountHint() {
    try {
      const current = JSON.parse(fs.readFileSync(this.accountFile, "utf8"));
      return typeof current?.active === "string" && current.active.trim()
        ? current.active.trim()
        : null;
    } catch {
      return null;
    }
  }
}

module.exports = { AntigravityAccountSwitcher, AGY_SELF_MANAGED_HINT };
