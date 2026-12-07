// 공급자 계정 모듈: 이 PC에 로그인된 계정 하나만 다루고, 로그인 정보를 복사해 저장하지 않는다(2026-11-30).
// Claude·Codex는 공식 명령으로만 상태를 읽고 로그아웃하며, AGY 로그인은 건드리지 않는다(2026-12-07).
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

test("Claude 계정 목록은 공식 상태 조회 결과만 보이고, 로그인 파일을 읽지 않으며 아무것도 저장하지 않는다", async (t) => {
  const home = tempHome(t);
  // 로그인 파일이 있어도 보지 않는다: 상태 조회가 로그아웃이라고 하면 목록은 빈다.
  atomicWrite(path.join(home, ".claude", ".credentials.json"), { claudeAiOauth: { accessToken: "a", refreshToken: "rt-A" } });
  let loggedIn = false;
  const switcher = new ClaudeAccountSwitcher({
    home,
    readStatus: async () => ({ loggedIn, email: "A@Example.com", plan: "max" }),
  });
  assert.deepEqual(await switcher.refresh(), []);

  loggedIn = true;
  const accounts = await switcher.refresh();
  assert.deepEqual(accounts, [{
    key: "current", label: "a@example.com", email: "a@example.com", plan: "max", active: true, hasAuth: true,
  }]);
  assert.deepEqual(switcher.listProfiles(), accounts, "트레이는 마지막 상태를 그대로 쓴다");
  assert.deepEqual(listFiles(path.join(home, ".agora")), [], "~/.agora에 복사본을 만들지 않는다");
  for (const name of ["current", "liveStore", "snapshotCurrent", "switchToProfile", "deleteProfile"]) {
    assert.equal(typeof switcher[name], "undefined", `${name}는 없다`);
  }
});

test("Claude 상태 조회가 실패하면 마지막으로 알던 계정을 유지하고 오류를 남긴다", async () => {
  let fail = false;
  const switcher = new ClaudeAccountSwitcher({
    readStatus: async () => {
      if (fail) throw new Error("시간 초과");
      return { loggedIn: true, email: "a@example.com", plan: "pro" };
    },
  });
  await switcher.refresh();
  fail = true;
  const accounts = await switcher.refresh();
  assert.equal(accounts.length, 1);
  assert.match(switcher.statusError.message, /시간 초과/);
});

test("Claude 로그아웃은 공식 명령(runLogout)을 부르고 예전 복사본을 지운다. 로그인 파일은 건드리지 않는다", async (t) => {
  const home = tempHome(t);
  const live = path.join(home, ".claude", ".credentials.json");
  atomicWrite(live, { claudeAiOauth: { accessToken: "a" } });
  const legacy = writeLegacyCopy(home, "claude");
  let logouts = 0;
  const switcher = new ClaudeAccountSwitcher({
    home,
    readStatus: async () => ({ loggedIn: true, email: "a@example.com" }),
    runLogout: async () => { logouts += 1; },
  });
  await switcher.refresh();
  const result = await switcher.logout();
  assert.equal(logouts, 1);
  assert.equal(result.removedProfile, true);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(new ProviderProfileStore("claude", home).count(), 0);
  assert.equal(fs.existsSync(live), true, "로그인 파일은 공식 명령이 다룬다(Agora가 지우지 않는다)");
  assert.deepEqual(switcher.listProfiles(), [], "로그아웃 뒤 목록이 빈다");
});

test("Claude 로그아웃 명령이 실패하면 던지고 예전 복사본도 남긴다", async (t) => {
  const home = tempHome(t);
  const legacy = writeLegacyCopy(home, "claude");
  const switcher = new ClaudeAccountSwitcher({ home, runLogout: async () => { throw new Error("거절"); } });
  await assert.rejects(() => switcher.logout(), /거절/);
  assert.equal(fs.existsSync(legacy), true);
});

test("AGY 계정 목록은 로그인 정보를 읽지 않고 계정 파일의 이메일만 본다(로그인 정보를 읽는 길이 없다)", async (t) => {
  const home = tempHome(t);
  const switcher = new AntigravityAccountSwitcher({ home });
  assert.deepEqual(switcher.listProfiles(), []);
  atomicWrite(path.join(home, ".gemini", "google_accounts.json"), { active: "a@example.com" });
  assert.deepEqual(switcher.listProfiles().map((account) => account.email), ["a@example.com"]);
  // Antigravity 약관 6조 (a): agy의 토큰을 Agora에서 쓰지 않는다. 읽는 멤버 자체가 없다.
  for (const name of ["read", "snapshotCurrent", "switchToProfile", "deleteProfile"]) {
    assert.equal(typeof switcher[name], "undefined", `${name}는 없다`);
  }
});

test("AGY 로그인은 Agora가 건드리지 않는다: 로그아웃·로그인 준비·지우기 경로가 없고, 전체 지우기는 예전 사본만 지운다", (t) => {
  const home = tempHome(t);
  const accountFile = path.join(home, ".gemini", "google_accounts.json");
  atomicWrite(accountFile, { active: "a@example.com" });
  const legacy = writeLegacyCopy(home, "antigravity");
  const switcher = new AntigravityAccountSwitcher({ home });
  for (const name of ["logout", "prepareLogin", "clear", "restart", "forgetAccountFile", "clearAccountHint"]) {
    assert.equal(typeof switcher[name], "undefined", `${name}는 없다`);
  }
  const result = switcher.wipeAll();
  assert.equal(result.live, false);
  assert.equal(result.removedProfiles, 1);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.existsSync(accountFile), true, "agy가 남긴 계정 파일도 그대로 둔다");
});
