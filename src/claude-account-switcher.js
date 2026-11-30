const os = require("node:os");
const { ProviderProfileStore } = require("./provider-profile-store");
const {
  normalizeClaudeAccountMetadata,
  readClaudeAccountMetadata,
} = require("./claude-account-metadata");
const { createClaudeFileStore } = require("./claude-live-credentials");

// Claude 계정: 이 PC에 로그인된 계정 하나만 다룬다(2026-11-30).
// 예전에는 로그인 정보를 ~/.agora/claude-switch에 복사해 두고 바꿔 끼웠지만, Anthropic 문서가 다른 앱이
// Claude.ai 자격 증명을 저장·중개하는 것을 막아 없앴다. 다른 계정으로 바꾸려면 공식 로그인(claude auth login)으로
// 새로 로그인하고, 그러면 기존 로그인이 그 자리에서 바뀐다. 저장소(store)는 예전에 남은 복사본을 지울 때만 쓴다.
class ClaudeAccountSwitcher {
  // liveStore를 넘기지 않으면 파일 저장소를 사용합니다.
  // macOS 실사용 경로는 main.js가 createClaudeLiveStore()로 Keychain 저장소를 주입합니다.
  constructor({ home = null, store, liveStore } = {}) {
    this.home = home || os.homedir();
    this.liveStore = liveStore || createClaudeFileStore(this.home);
    this.store = store || new ProviderProfileStore("claude", home);
  }

  current() {
    return this.liveStore.read();
  }

  // macOS 데스크톱 앱이 관리하는 인증은 refreshToken 없이 accessToken만 있을 수 있어 둘 다 허용합니다.
  static hasClaudeToken(secret) {
    const oauth = secret?.claudeAiOauth;
    return Boolean(oauth?.refreshToken || oauth?.accessToken);
  }

  // 지금 로그인된 계정(있으면 하나). 이메일·요금제는 Claude가 남긴 계정 파일과 상태 조회(meta)에서 읽고,
  // 로그인 정보는 어디에도 옮겨 적지 않는다.
  listProfiles(meta = {}) {
    let live = null;
    try {
      live = this.current();
    } catch {
      live = null;
    }
    if (!ClaudeAccountSwitcher.hasClaudeToken(live)) return [];
    const localMeta = readClaudeAccountMetadata(this.home);
    const credentialMeta = normalizeClaudeAccountMetadata(live.claudeAiOauth);
    const rawEmail = meta.email || localMeta.email || null;
    const email = rawEmail ? rawEmail.trim().toLowerCase() : null;
    return [{
      key: "current",
      label: email || "Claude 계정",
      email,
      plan: meta.plan || credentialMeta.plan || localMeta.plan || null,
      active: true,
      hasAuth: true,
    }];
  }

  // 이 PC에서 로그아웃한다. 라이브 자격 증명(파일/Keychain)을 지우고, 예전에 남은 복사본도 함께 지운다.
  // 다른 기기의 로그인 세션은 건드리지 않는다. 지우지 못하면 clear가 던지고 복사본도 그대로 둔다.
  logout() {
    const live = typeof this.liveStore.clear === "function" ? this.liveStore.clear() : false;
    const removed = this.store.clearAll();
    return { live, removedProfile: removed > 0 };
  }

  // 반납용: 라이브 자격 증명 + 예전에 남은 복사본을 지운다.
  // 라이브 삭제가 실패해도 복사본은 계속 지우고, 끝에서 실패를 알린다.
  wipeAll() {
    let live = false;
    let failure = null;
    try {
      live = typeof this.liveStore.clear === "function" ? this.liveStore.clear() : false;
    } catch (error) {
      failure = error;
    }
    const removed = this.store.clearAll();
    if (failure) throw failure;
    return { live, removedProfiles: removed };
  }
}

module.exports = { ClaudeAccountSwitcher };
