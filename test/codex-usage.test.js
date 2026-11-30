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

test("Codex 로그아웃은 라이브 auth.json과 예전 복사본 폴더를 지우고, 목록은 라이브 계정 하나만 본다", (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codepet-codex-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const switcher = new CodexAccountSwitcher({ homeDir: home });
  const liveAuth = path.join(home, ".codex", "auth.json");
  const legacy = path.join(home, ".agora", "codex-switch", "profiles", "old-copy");
  fs.mkdirSync(path.dirname(liveAuth), { recursive: true });
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(liveAuth, JSON.stringify({ tokens: { access_token: "a", account_id: "acc-1" } }));
  fs.writeFileSync(path.join(legacy, "auth.json"), "saved");

  const listed = switcher.listProfiles();
  assert.equal(listed.length, 1, "예전 복사본은 목록에 오르지 않는다");
  assert.equal(listed[0].key, "current");
  assert.deepEqual(switcher.logout(), { live: true, removedProfile: true });
  assert.equal(fs.existsSync(liveAuth), false);
  assert.equal(fs.existsSync(path.join(home, ".agora", "codex-switch")), false);
  assert.deepEqual(switcher.listProfiles(), []);
});

