const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  ProviderProfileStore,
  atomicWrite,
} = require("./provider-profile-store");

// AGY 계정: 이 PC에 로그인된 계정 하나만 다룬다(2026-11-30). 예전에는 로그인 정보를 ~/.agora/antigravity-switch에
// 복사해 두고 바꿔 끼웠지만 없앴다. 저장소(store)는 예전에 남은 복사본을 지울 때만 쓴다.
// 로그인 정보를 읽는 길은 두지 않는다. Antigravity 약관 6조 (a)는 agy의 토큰을 외부 소프트웨어에서 쓰는 것을 막는다(agy-policy.js).
// clear는 로그아웃·계정 변경 때 저장된 로그인을 지우기만 한다.
class AntigravityAccountSwitcher {
  constructor({
    home = null,
    store,
    clear = async () => {},
    restart = async () => {},
  } = {}) {
    const liveHome = home || os.homedir();
    this.store = store || new ProviderProfileStore("antigravity", home);
    this.clear = clear;
    this.restart = restart;
    this.accountFile = path.join(liveHome, ".gemini", "google_accounts.json");
  }

  // 지금 로그인된 계정(있으면 하나). 로그인 정보는 읽지 않고 AGY가 남긴 계정 파일의 이메일만 본다.
  listProfiles() {
    const email = this.currentAccountHint();
    return email ? [{ key: "current", label: email, email, plan: null, active: true, hasAuth: true }] : [];
  }

  // 이 PC에서 로그아웃한다. OS 자격 저장소의 인증(clear)과 로컬 계정 파일을 지우고,
  // 예전에 남은 복사본도 지운다. 다른 기기 로그인은 건드리지 않는다.
  // 저장소에 인증이 없을 때 clear는 정상 종료한다. 던졌다면 진짜 실패이므로 그대로 알리고,
  // 아직 로그인 상태인데 프로필만 사라지지 않게 거기서 멈춘다.
  async logout() {
    try {
      await this.clear();
    } catch (error) {
      throw new Error(`AGY 로그인 정보를 지우지 못했습니다: ${error?.message || error}`);
    }
    this.forgetAccountFile();
    const removed = this.store.clearAll();
    return { live: true, removedProfile: removed > 0 };
  }

  // 반납용: 라이브 인증 + 계정 파일 + 이 PC의 모든 저장 프로필을 지운다.
  // 라이브 삭제가 실패해도 나머지는 계속 지우고, 끝에서 실패를 알린다.
  async wipeAll() {
    let failure = null;
    try {
      await this.clear();
    } catch (error) {
      failure = error;
    }
    this.forgetAccountFile();
    const removed = this.store.clearAll();
    if (failure) {
      throw new Error(`AGY 로그인 정보를 지우지 못했습니다: ${failure?.message || failure}`);
    }
    return { live: true, removedProfiles: removed };
  }

  // ~/.gemini/google_accounts.json(로컬 계정 캐시)을 지운다. 없으면 조용히 넘어간다.
  forgetAccountFile() {
    try {
      require("node:fs").rmSync(this.accountFile, { force: true });
      return true;
    } catch {
      return false;
    }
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

  clearAccountHint() {
    let current;
    try {
      current = JSON.parse(fs.readFileSync(this.accountFile, "utf8"));
    } catch {
      return;
    }
    const old = [...new Set([...(Array.isArray(current.old) ? current.old : []), current.active])]
      .filter(Boolean);
    const { active: _active, ...rest } = current;
    atomicWrite(this.accountFile, { ...rest, old });
  }

  // 자격 증명을 이미 바꾼 뒤의 IDE 재시작이다. 실패해도 변경은 적용된 상태이므로,
  // 호출자가 '실패'로 오해하지 않게 표시를 달아 던진다(restartFailedAfterChange).
  async restartAfterChange() {
    try {
      await this.restart();
    } catch (error) {
      if (error && typeof error === "object") error.restartFailedAfterChange = true;
      throw error;
    }
  }

  // 다른 계정으로 로그인하기 전 정리: 지금 로그인을 지우고 AGY를 다시 띄워 로그인 화면을 연다.
  // 지금 로그인은 어디에도 옮겨 두지 않는다(돌아가려면 그 계정으로 다시 로그인한다).
  async prepareLogin() {
    try {
      await this.clear();
      this.clearAccountHint();
      await this.restartAfterChange();
    } catch (error) {
      // clear()가 시도된 이후의 모든 실패(restart 실패 포함)는 live 계정 상태가
      // 부분 변경됐을 수 있으므로 accountSwitchSafe를 절대 갖지 않는다.
      if (error && typeof error === "object") error.accountSwitchSafe = false;
      throw error;
    }
    return true;
  }
}

module.exports = { AntigravityAccountSwitcher };
