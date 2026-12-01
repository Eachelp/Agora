"use strict";
// 앱을 켤 때 예전 계정 전환이 남긴 로그인 사본(~/.agora의 claude-switch·codex-switch·antigravity-switch)을 지운다
// (사용자 결정, 2026-12-01). 지금 쓰는 로그인(~/.claude/.credentials.json·macOS Keychain, ~/.codex/auth.json,
// 자격 증명 저장소의 gemini:antigravity)은 건드리지 않는다. 로그아웃·전체 지우기가 쓰는 사본 지우기만 다시 쓴다.
// 지울 것이 없으면 아무 일도 하지 않고(존재 확인만), 실패해도 던지지 않는다(시작을 막지 않는다).
const fs = require("node:fs");

// claude·antigravity: 계정 모듈의 store(ProviderProfileStore, root = 사본 폴더).
// codex: CodexAccountSwitcher(switchHome = 사본 폴더, clearLegacyCopies()는 라이브 auth.json을 지우지 않는다).
function removeLegacyAccountCopies({ claude, codex, antigravity, log = () => {}, existsSync = fs.existsSync } = {}) {
  const targets = [
    ["claude", claude?.store?.root, () => claude.store.clearAll()],
    ["codex", codex?.switchHome, () => codex.clearLegacyCopies()],
    ["antigravity", antigravity?.store?.root, () => antigravity.store.clearAll()],
  ];
  const removed = [];
  const failures = [];
  for (const [provider, dir, clear] of targets) {
    let present = false;
    try {
      present = Boolean(dir) && existsSync(dir);
    } catch {
      present = false;
    }
    if (!present) continue;
    try {
      clear();
      removed.push(provider);
    } catch (error) {
      failures.push(provider);
      log(`legacy ${provider} copy cleanup failed: ${error?.message || String(error)}`);
    }
  }
  if (removed.length > 0) log(`legacy account copies removed: ${removed.join(", ")}`);
  return { removed, failures };
}

module.exports = { removeLegacyAccountCopies };
