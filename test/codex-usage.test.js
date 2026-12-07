const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { CodexAccountSwitcher } = require("../src/codex-account-switcher");
const { rateWindowLabel } = require("../src/codex-usage-label");

test("사용량 창 라벨은 기간 값(분)으로 정하고 범위를 앞에 붙인다", () => {
  assert.equal(rateWindowLabel({ window_minutes: 10080 }), "주간");
  assert.equal(rateWindowLabel({ window_minutes: 300 }), "5시간");
  assert.equal(rateWindowLabel({ window_minutes: 30 * 24 * 60 }), "월간");
  assert.equal(rateWindowLabel({ window_minutes: null, scope: "코드 리뷰" }), "코드 리뷰 · 한도");
  assert.equal(rateWindowLabel({ window_minutes: 10080, scope: "GPT-5.3-Codex-Spark" }), "GPT-5.3-Codex-Spark · 주간");
});

test("Codex 계정은 공식 account/read로만 읽고, 로그아웃은 공식 명령을 부른 뒤 예전 복사본 폴더를 지운다", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codepet-codex-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  let logouts = 0;
  const switcher = new CodexAccountSwitcher({
    homeDir: home,
    readAccount: async () => ({ ok: true, result: { account: { type: "chatgpt", email: "a@x.com", planType: "plus" } } }),
    runLogout: async () => { logouts += 1; },
  });
  const liveAuth = path.join(home, ".codex", "auth.json");
  const legacy = path.join(home, ".agora", "codex-switch", "profiles", "old-copy");
  fs.mkdirSync(path.dirname(liveAuth), { recursive: true });
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(liveAuth, JSON.stringify({ tokens: { access_token: "a", account_id: "acc-1" } }));
  fs.writeFileSync(path.join(legacy, "auth.json"), "saved");

  const listed = await switcher.refresh();
  assert.equal(listed.length, 1, "예전 복사본은 목록에 오르지 않는다");
  assert.equal(listed[0].key, "current");
  assert.equal(listed[0].label, "a@x.com (plus)");
  assert.deepEqual(await switcher.logout(), { live: true, removedProfile: true });
  assert.equal(logouts, 1);
  assert.equal(fs.existsSync(liveAuth), true, "auth.json은 공식 명령이 다룬다(Agora가 지우지 않는다)");
  assert.equal(fs.existsSync(path.join(home, ".agora", "codex-switch")), false);
  assert.deepEqual(switcher.listProfiles(), []);
});

