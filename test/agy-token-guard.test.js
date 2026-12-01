"use strict";

// Antigravity 약관 6조 (a)는 agy의 로그인 정보(OAuth 토큰 등)를 외부 소프트웨어에서 직접 쓰는 것을 막는다(agy-policy.js).
// AGY를 다시 쓰게 되면서(2026-12-02) 예전의 직접 조회 경로(agy 토큰으로 Google 한도·계정 서버 부르기)를 지웠다.
// 그 경로가 소스에 다시 들어오지 않게 글자로 지킨다. 저장된 AGY 로그인을 지우는 것(로그아웃·계정 변경)은 쓰는 것이 아니라 남는다.
const test = require("node:test");
const assert = require("node:assert/strict");
const { jsFilesUnder, readSource } = require("./source-helpers.cjs");

const AGY_CREDENTIAL_TARGET = "gemini:antigravity";
const isComment = (line) => /^\s*(?:\/\/|\*|\/\*)/.test(line);

test("src에는 agy 대신 Google 한도·계정 서버를 부르는 주소가 없다", () => {
  const found = [];
  for (const file of jsFilesUnder("src")) {
    const source = readSource(file);
    for (const pattern of ["cloudcode-pa", "oauth2/v2/userinfo", "retrieveUserQuotaSummary", "loadCodeAssist"]) {
      if (source.includes(pattern)) found.push(`${file}: ${pattern}`);
    }
  }
  assert.deepEqual(found, []);
});

test("src는 AGY 로그인 정보(gemini:antigravity)를 읽지 않는다. 그 이름은 지우기 호출과 주석에만 나온다", () => {
  const offending = [];
  let deletes = 0;
  for (const file of jsFilesUnder("src")) {
    readSource(file).split(/\r?\n/).forEach((line, index) => {
      if (!line.includes(AGY_CREDENTIAL_TARGET)) return;
      if (isComment(line)) return;
      if (/\bdeleteCredential\(\s*["'`]gemini:antigravity["'`]\s*\)/.test(line) && !/read/i.test(line)) {
        deletes += 1;
        return;
      }
      offending.push(`${file}:${index + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offending, []);
  assert.equal(deletes, 1, "로그아웃·계정 변경이 쓰는 지우기 하나만 남는다");
});

test("AGY 계정 전환기와 사용량 묶음에는 로그인 정보를 읽는 길이 없다", () => {
  const switcher = readSource("src/antigravity-account-switcher.js");
  assert.doesNotMatch(switcher, /this\.read\b|\bread\s*=/, "AntigravityAccountSwitcher에 read가 없다");
  const usage = readSource("src/provider-usage.js") + readSource("src/official-usage.js");
  assert.doesNotMatch(usage, /antigravityAccountSwitcher\.read|access_token|refresh_token|fetch\(/);
  // Gemini API 모드가 읽는 자격 증명은 자기 키 항목뿐이다.
  const geminiApi = readSource("src/providers/gemini-api.js");
  assert.match(geminiApi, /const AGORA_CREDENTIAL_TARGET = "agora\/gemini-api-key";/);
  assert.match(geminiApi, /const ATELIER_CREDENTIAL_TARGET = "atelier\/gemini-api-key";/);
  assert.ok(!geminiApi.includes(AGY_CREDENTIAL_TARGET));
});
