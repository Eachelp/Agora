"use strict";

// F122 AGORA_HOME이 홈 밖이어도 Codex 로그아웃·전체 지우기가 거부되지 않는다.
// (F123·F125는 저장 프로필 사본과 계정 전환을 다뤘는데, 둘 다 없앴다.)

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CodexAccountSwitcher } = require("../src/codex-account-switcher");

function jwt(payload) {
  return `header.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.signature`;
}

function auth(email, { refresh = "r", lastRefresh } = {}) {
  const claims = { chatgpt_account_id: `ws-${email}`, chatgpt_plan_type: "plus" };
  return {
    auth_mode: "chatgpt",
    ...(lastRefresh ? { last_refresh: lastRefresh } : {}),
    tokens: {
      account_id: claims.chatgpt_account_id,
      access_token: jwt({ sub: `sub-${email}`, email }),
      refresh_token: refresh,
      id_token: jwt({ sub: `sub-${email}`, email, "https://api.openai.com/auth": claims }),
    },
  };
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value), "utf8");
}

function makeSwitcher(t, { outsideHome = false, account = null, logout = async () => {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-codex-store-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  fs.mkdirSync(homeDir, { recursive: true });
  const agoraHome = outsideHome ? path.join(root, "AgoraData") : path.join(homeDir, ".agora");
  const switcher = new CodexAccountSwitcher({
    homeDir,
    agoraHome,
    readAccount: async () => ({ ok: true, result: { account } }),
    runLogout: logout,
  });
  return { switcher, homeDir, agoraHome };
}


// 예전 계정 전환이 남긴 복사본 폴더(프로필·백업·활성 표시)를 흉내 낸다.
function seedLegacyStore(switcher) {
  writeJson(path.join(switcher.profilesRoot, "a", "auth.json"), auth("a@x.com"));
  writeJson(path.join(switcher.switchHome, "backups", "20260101-000000", "auth.json"), auth("a@x.com"));
  fs.writeFileSync(path.join(switcher.switchHome, "active"), "a\n");
}

test("F122: AGORA_HOME이 홈 밖이어도 로그아웃은 공식 명령을 부른 뒤 예전 복사본 폴더를 끝까지 지운다", async (t) => {
  let logouts = 0;
  const { switcher } = makeSwitcher(t, { outsideHome: true, logout: async () => { logouts += 1; } });
  seedLegacyStore(switcher);

  const result = await switcher.logout();
  assert.deepEqual(result, { live: true, removedProfile: true });
  assert.equal(logouts, 1);
  assert.equal(fs.existsSync(switcher.switchHome), false);
  assert.deepEqual(switcher.listProfiles(), []);
});

test("F122: AGORA_HOME이 홈 밖이어도 전체 지우기가 끝까지 동작하고, 남은 것이 없어도 던지지 않는다", async (t) => {
  const { switcher } = makeSwitcher(t, { outsideHome: true });
  seedLegacyStore(switcher);

  assert.deepEqual(await switcher.wipeAll(), { live: true, removedProfiles: 1 });
  assert.equal(fs.existsSync(switcher.switchHome), false);
  assert.deepEqual(await switcher.wipeAll(), { live: true, removedProfiles: 0 }, "두 번째 지우기도 던지지 않는다");
});

test("Codex 로그아웃 명령이 실패하면 던지고 예전 복사본도 남긴다. 전체 지우기는 사본을 지운 뒤 실패를 알린다", async (t) => {
  const { switcher } = makeSwitcher(t, { logout: async () => { throw new Error("거절"); } });
  seedLegacyStore(switcher);
  await assert.rejects(() => switcher.logout(), /거절/);
  assert.equal(fs.existsSync(switcher.switchHome), true);
  await assert.rejects(() => switcher.wipeAll(), /거절/);
  assert.equal(fs.existsSync(switcher.switchHome), false);
});

test("F122: 홈 밖·저장소 밖 경로는 여전히 지우지 않는다", (t) => {
  const { switcher } = makeSwitcher(t, { outsideHome: true });
  const stranger = fs.mkdtempSync(path.join(os.tmpdir(), "agora-stranger-"));
  t.after(() => fs.rmSync(stranger, { recursive: true, force: true }));
  assert.throws(() => switcher.removePathIfInsideHome(stranger), /홈 디렉터리 밖/);
  assert.ok(fs.existsSync(stranger));
});

test("Codex 계정 목록은 account/read 결과 하나만 보이고, 예전 복사본은 목록에 오르지 않으며 새로 만들지도 않는다", async (t) => {
  const { switcher } = makeSwitcher(t, { account: { type: "chatgpt", email: "a@x.com", planType: "plus" } });
  writeJson(path.join(switcher.profilesRoot, "old", "auth.json"), auth("old@x.com"));

  const listed = await switcher.refresh();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].email, "a@x.com");
  assert.equal(listed[0].planType, "plus");
  assert.equal(listed[0].active, true);
  assert.deepEqual(fs.readdirSync(switcher.profilesRoot), ["old"], "복사본을 새로 만들지 않는다");
  for (const name of ["readCurrentAuthSummary", "readAuthSummaryFromFile", "summarizeAuth", "decodeJwtPayload"]) {
    assert.equal(typeof switcher[name], "undefined", `${name}는 없다(auth.json을 읽는 길이 없다)`);
  }
});

test("Codex 계정을 읽지 못하면 마지막으로 알던 계정을 유지하고 오류를 남긴다. API 키 로그인은 'API 키'로 보인다", async () => {
  let reply = { ok: true, result: { account: { type: "apiKey" } } };
  const switcher = new CodexAccountSwitcher({ readAccount: async () => reply });
  const [account] = await switcher.refresh();
  assert.equal(account.label, "API 키");
  reply = { ok: false, reason: "응답 시간 초과" };
  assert.equal((await switcher.refresh()).length, 1);
  assert.match(switcher.accountError.message, /응답 시간 초과/);
});
