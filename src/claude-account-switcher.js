const { ProviderProfileStore } = require("./provider-profile-store");

// Claude 계정: 이 PC에 로그인된 계정 하나만 다룬다(2026-11-30).
// 예전에는 로그인 정보를 ~/.agora/claude-switch에 복사해 두고 바꿔 끼웠지만, Anthropic 문서가 다른 앱이
// Claude.ai 자격 증명을 수집·저장·중개하는 것을 막아 없앴다(2026-11-30). 2026-12-07부터는 로그인 파일·Keychain을
// 읽지도 지우지도 않는다. 로그인 여부·이메일·요금제는 공식 `claude auth status --json`(readStatus)으로,
// 로그아웃은 공식 `claude auth logout`(runLogout)으로 한다. 저장소(store)는 예전에 남은 복사본을 지울 때만 쓴다.
class ClaudeAccountSwitcher {
  constructor({ home = null, store, readStatus, runLogout } = {}) {
    this.store = store || new ProviderProfileStore("claude", home);
    this.readStatus = typeof readStatus === "function" ? readStatus : async () => ({ loggedIn: false });
    this.runLogout = typeof runLogout === "function" ? runLogout : async () => {};
    // 마지막으로 읽은 상태. 트레이 메뉴처럼 기다릴 수 없는 곳은 이 값을 쓴다.
    this.status = null;
    this.statusError = null;
  }

  // 공식 상태 조회로 지금 계정을 다시 읽는다. 조회가 실패하면 마지막으로 알던 상태를 그대로 두고 오류만 남긴다.
  async refresh() {
    try {
      this.status = await this.readStatus();
      this.statusError = null;
    } catch (error) {
      this.statusError = error;
    }
    return this.listProfiles();
  }

  // 지금 로그인된 계정(있으면 하나). 마지막 상태 조회 결과만 본다.
  listProfiles() {
    const status = this.status;
    if (!status?.loggedIn) return [];
    const email = status.email ? String(status.email).trim().toLowerCase() : null;
    return [{
      key: "current",
      label: email || "Claude 계정",
      email,
      plan: status.plan || null,
      active: true,
      hasAuth: true,
    }];
  }

  // 이 PC에서 로그아웃한다(공식 명령). 실패하면 던지고 복사본도 그대로 둔다. 다른 기기의 로그인은 건드리지 않는다.
  async logout() {
    await this.runLogout();
    this.status = { loggedIn: false };
    const removed = this.store.clearAll();
    return { live: true, removedProfile: removed > 0 };
  }

  // 반납용: 공식 로그아웃 + 예전에 남은 복사본. 로그아웃이 실패해도 복사본은 계속 지우고, 끝에서 실패를 알린다.
  async wipeAll() {
    let failure = null;
    try {
      await this.runLogout();
      this.status = { loggedIn: false };
    } catch (error) {
      failure = error;
    }
    const removed = this.store.clearAll();
    if (failure) throw failure;
    return { live: true, removedProfiles: removed };
  }
}

module.exports = { ClaudeAccountSwitcher };
