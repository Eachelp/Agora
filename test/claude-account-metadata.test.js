const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  normalizeClaudeAccountMetadata,
  readClaudeAccountMetadata,
} = require("../src/claude-account-metadata");
const { ClaudeAccountSwitcher } = require("../src/claude-account-switcher");
const { atomicWrite } = require("../src/provider-profile-store");

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codepet-claude-meta-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}


test("Claude 계정 메타데이터는 CLI 버전별 이메일 필드 위치를 정규화한다", () => {
  assert.deepEqual(
    normalizeClaudeAccountMetadata({ email: "top@example.com", subscriptionType: "max" }),
    { email: "top@example.com", plan: "max" }
  );
  assert.deepEqual(
    normalizeClaudeAccountMetadata({ account: { emailAddress: "nested@example.com", seatTier: "pro" } }),
    { email: "nested@example.com", plan: "pro" }
  );
});

test("로컬 계정 파일(.claude.json)의 이메일은 읽을 수 있지만, 계정 표시는 공식 상태 조회만 쓴다", async (t) => {
  const home = tempHome(t);
  atomicWrite(path.join(home, ".claude.json"), {
    oauthAccount: {
      emailAddress: "Claude.User@Example.com",
      seatTier: "pro",
    },
  });

  const local = readClaudeAccountMetadata(home);
  assert.equal(local.email, "Claude.User@Example.com");

  const switcher = new ClaudeAccountSwitcher({ home, readStatus: async () => ({ loggedIn: false }) });
  assert.deepEqual(await switcher.refresh(), [], "로그아웃 상태면 로컬 파일에 이메일이 있어도 목록은 빈다");
});
