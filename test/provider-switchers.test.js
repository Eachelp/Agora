// 공급자 계정 모듈: 이 PC에 로그인된 계정 하나만 다루고, 로그인 정보를 복사해 저장하지 않는다(2026-11-30).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { ProviderProfileStore, atomicWrite } = require("../src/provider-profile-store");
const { AntigravityAccountSwitcher } = require("../src/antigravity-account-switcher");
const { ClaudeAccountSwitcher } = require("../src/claude-account-switcher");

function tempHome(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codepet-provider-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return home;
}

function claudeSecret(refreshToken, extra = {}) {
  return {
    claudeAiOauth: { accessToken: `access-${refreshToken}`, refreshToken, ...extra },
  };
}

function agySecret(refreshToken) {
  return { token: { access_token: `access-${refreshToken}`, refresh_token: refreshToken } };
}

// 예전 계정 전환이 남긴 복사본 하나를 흉내 낸다.
function writeLegacyCopy(home, provider) {
  const file = path.join(home, ".agora", `${provider}-switch`, "profiles", "0123456789abcdef.json");
  atomicWrite(file, { key: "0123456789abcdef", secret: { copied: true } });
  return file;
}

function listFiles(dir) {
  try {
    return fs.readdirSync(dir, { recursive: true });
  } catch {
    return [];
  }
}

test("Claude 계정 목록은 라이브 로그인 하나만 보이고 아무것도 저장하지 않는다", (t) => {
  const home = tempHome(t);
  atomicWrite(path.join(home, ".claude", ".credentials.json"), claudeSecret("rt-A"));
  const switcher = new ClaudeAccountSwitcher({ home });

  const accounts = switcher.listProfiles({ email: "A@Example.com", plan: "max" });
  assert.deepEqual(accounts, [{
    key: "current", label: "a@example.com", email: "a@example.com", plan: "max", active: true, hasAuth: true,
  }]);
  assert.ok(!JSON.stringify(accounts).includes("rt-A"), "목록에 로그인 정보가 실리지 않는다");
  assert.deepEqual(listFiles(path.join(home, ".agora")), [], "~/.agora에 복사본을 만들지 않는다");
  for (const name of ["snapshotCurrent", "switchToProfile", "deleteProfile"]) {
    assert.equal(typeof switcher[name], "undefined", `${name}는 없다`);
  }
});

test("Claude 로그인이 없으면 목록이 비고, 로그아웃은 라이브 로그인과 예전 복사본을 지운다", (t) => {
  const home = tempHome(t);
  const live = path.join(home, ".claude", ".credentials.json");
  const legacy = writeLegacyCopy(home, "claude");
  assert.deepEqual(new ClaudeAccountSwitcher({ home }).listProfiles(), []);

  atomicWrite(live, claudeSecret("rt-A"));
  const result = new ClaudeAccountSwitcher({ home }).logout();
  assert.equal(result.removedProfile, true);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(new ProviderProfileStore("claude", home).count(), 0);
});

test("AGY 계정 목록은 로그인 정보를 읽지 않고 계정 파일의 이메일만 본다", async (t) => {
  const home = tempHome(t);
  let reads = 0;
  const switcher = new AntigravityAccountSwitcher({ home, read: async () => { reads += 1; return agySecret("a"); } });
  assert.deepEqual(switcher.listProfiles(), []);
  atomicWrite(path.join(home, ".gemini", "google_accounts.json"), { active: "a@example.com" });
  assert.deepEqual(switcher.listProfiles().map((account) => account.email), ["a@example.com"]);
  assert.equal(reads, 0);
  for (const name of ["snapshotCurrent", "switchToProfile", "deleteProfile"]) {
    assert.equal(typeof switcher[name], "undefined", `${name}는 없다`);
  }
});

test("AGY 첫 로그인은 저장할 현재 계정이 없어도 자격 증명을 비우고 앱을 연다", async (t) => {
  const home = tempHome(t);
  let clearCount = 0;
  let restartCount = 0;
  const switcher = new AntigravityAccountSwitcher({
    home,
    read: async () => {
      throw new Error("credential not found");
    },
    clear: async () => {
      clearCount += 1;
    },
    restart: async () => {
      restartCount += 1;
    },
  });

  await switcher.prepareLogin();

  assert.equal(clearCount, 1);
  assert.equal(restartCount, 1);
  assert.deepEqual(switcher.listProfiles(), []);
});

test("AGY 새 로그인 준비는 지금 로그인을 어디에도 옮기지 않고 이메일 힌트만 비활성으로 돌린다", async (t) => {
  const home = tempHome(t);
  const accountFile = path.join(home, ".gemini", "google_accounts.json");
  atomicWrite(accountFile, { active: "old@example.com", old: ["older@example.com"] });
  const switcher = new AntigravityAccountSwitcher({
    home,
    read: async () => agySecret("old"),
  });

  await switcher.prepareLogin();
  const hint = JSON.parse(fs.readFileSync(accountFile, "utf8"));
  assert.equal(Object.hasOwn(hint, "active"), false);
  assert.deepEqual(hint.old, ["older@example.com", "old@example.com"]);
  assert.equal(new ProviderProfileStore("antigravity", home).count(), 0, "복사본을 만들지 않는다");
});

test("AGY 로그아웃은 예전 복사본도 지운다", async (t) => {
  const home = tempHome(t);
  const legacy = writeLegacyCopy(home, "antigravity");
  let cleared = 0;
  const switcher = new AntigravityAccountSwitcher({ home, clear: async () => { cleared += 1; } });
  const result = await switcher.logout();
  assert.equal(cleared, 1);
  assert.equal(result.removedProfile, true);
  assert.equal(fs.existsSync(legacy), false);
});
