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

function makeSwitcher(t, { outsideHome = false } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-codex-store-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const homeDir = path.join(root, "home");
  fs.mkdirSync(homeDir, { recursive: true });
  const agoraHome = outsideHome ? path.join(root, "AgoraData") : path.join(homeDir, ".agora");
  return { switcher: new CodexAccountSwitcher({ homeDir, agoraHome }), homeDir, agoraHome };
}


// 예전 계정 전환이 남긴 복사본 폴더(프로필·백업·활성 표시)를 흉내 낸다.
function seedLegacyStore(switcher) {
  writeJson(path.join(switcher.profilesRoot, "a", "auth.json"), auth("a@x.com"));
  writeJson(path.join(switcher.switchHome, "backups", "20260101-000000", "auth.json"), auth("a@x.com"));
  fs.writeFileSync(path.join(switcher.switchHome, "active"), "a\n");
}

test("F122: AGORA_HOME이 홈 밖이어도 로그아웃은 라이브 auth.json과 예전 복사본 폴더를 끝까지 지운다", (t) => {
  const { switcher } = makeSwitcher(t, { outsideHome: true });
  writeJson(switcher.targetAuthPath, auth("a@x.com"));
  seedLegacyStore(switcher);

  const result = switcher.logout();
  assert.deepEqual(result, { live: true, removedProfile: true });
  assert.equal(fs.existsSync(switcher.targetAuthPath), false);
  assert.equal(fs.existsSync(switcher.switchHome), false);
  assert.deepEqual(switcher.listProfiles(), []);
});

test("F122: AGORA_HOME이 홈 밖이어도 전체 지우기가 끝까지 동작하고, 남은 것이 없어도 던지지 않는다", (t) => {
  const { switcher } = makeSwitcher(t, { outsideHome: true });
  writeJson(switcher.targetAuthPath, auth("b@x.com"));
  seedLegacyStore(switcher);

  assert.deepEqual(switcher.wipeAll(), { live: true, removedProfiles: 1 });
  assert.equal(fs.existsSync(switcher.targetAuthPath), false);
  assert.equal(fs.existsSync(switcher.switchHome), false);
  assert.deepEqual(switcher.wipeAll(), { live: false, removedProfiles: 0 }, "두 번째 지우기도 던지지 않는다");
  assert.deepEqual(switcher.logout(), { live: false, removedProfile: false });
});

test("F122: 홈 밖·저장소 밖 경로는 여전히 지우지 않는다", (t) => {
  const { switcher } = makeSwitcher(t, { outsideHome: true });
  const stranger = fs.mkdtempSync(path.join(os.tmpdir(), "agora-stranger-"));
  t.after(() => fs.rmSync(stranger, { recursive: true, force: true }));
  assert.throws(() => switcher.removePathIfInsideHome(stranger), /홈 디렉터리 밖/);
  assert.ok(fs.existsSync(stranger));
});

test("Codex 계정 목록은 라이브 auth.json 하나만 보이고, 예전 복사본은 목록에 오르지 않으며 새로 만들지도 않는다", (t) => {
  const { switcher } = makeSwitcher(t);
  writeJson(path.join(switcher.profilesRoot, "old", "auth.json"), auth("old@x.com"));
  writeJson(switcher.targetAuthPath, auth("a@x.com"));

  const listed = switcher.listProfiles();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].email, "a@x.com");
  assert.equal(listed[0].active, true);
  assert.ok(!JSON.stringify(listed).includes("refresh"), "목록에 토큰을 싣지 않는다");
  assert.deepEqual(fs.readdirSync(switcher.profilesRoot), ["old"], "복사본을 새로 만들지 않는다");
});
