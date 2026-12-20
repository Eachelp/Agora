"use strict";

// 4단계 H2: 스킬 공유. 입력창에서 $이름으로 고른 스킬(Claude·Codex·AGY의 SKILL.md)의 내용을 그 메시지에 붙인다.
// 스킬 파일은 읽기만 한다. 시험은 임시 홈 폴더의 가짜 스킬로 하며 실제 사용자 폴더를 읽지 않는다(env도 비운다).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { discoverSkills, publicSkill, attachSkills } = require("../src/chat/chat-skills");
const { buildAgentPrompt } = require("../src/chat/chat-prompt");
const { makeRoom, settle } = require("./reply-now-helpers.cjs");

function fakeHome(t) {
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-skills-")));
  t.after(() => fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return home;
}

function writeSkill(dir, text) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "SKILL.md"), text);
}

const front = (name, description, body = "지침 본문") => `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`;

// 세 CLI의 폴더에 하나씩, 이름이 겹치는 것 하나, 플러그인·프로젝트 것 하나씩.
function seed(home, workspace = null) {
  writeSkill(path.join(home, ".claude", "skills", "review"), front("review", "코드를 검토한다", "검토 지침: @codex 에게 넘기지 마라."));
  writeSkill(path.join(home, ".claude", "plugins", "cache", "market", "tools", "1.0.0", "skills", "lint"), front("lint", "린트를 돌린다"));
  writeSkill(path.join(home, ".codex", "skills", "deploy"), front("deploy", "배포한다", "배포 지침"));
  writeSkill(path.join(home, ".agents", "skills", "review"), front("review", "코덱스의 같은 이름", "다른 내용"));
  writeSkill(path.join(home, ".gemini", "skills", "translate"), front("translate", "번역한다", "번역 지침"));
  writeSkill(path.join(home, ".gemini", "skills", ".bucket-x", "hidden"), front("hidden", "건너뛴다"));
  if (workspace) writeSkill(path.join(workspace, ".claude", "skills", "local-only"), front("local-only", "이 프로젝트 것"));
}

test("목록: 세 CLI의 폴더와 플러그인·프로젝트 스킬을 읽고, 같은 이름은 먼저 찾은 하나만 둔다", (t) => {
  const home = fakeHome(t);
  const workspace = path.join(home, "work");
  seed(home, workspace);
  const skills = discoverSkills({ env: {}, home, workspace });
  const byName = Object.fromEntries(skills.map((skill) => [skill.name, skill]));
  assert.deepEqual(Object.keys(byName).sort(), ["deploy", "local-only", "review", "tools:lint", "translate"]);
  assert.equal(byName.review.provider, "claude", "같은 이름이면 Claude 쪽이 먼저");
  assert.equal(byName.deploy.provider, "codex");
  assert.equal(byName.translate.provider, "agy");
  assert.equal(byName.review.description, "코드를 검토한다");
});

test("목록: 화면으로 가는 항목에는 파일 경로가 없다", (t) => {
  const home = fakeHome(t);
  seed(home);
  const skills = discoverSkills({ env: {}, home });
  assert.ok(skills.every((skill) => typeof skill.file === "string"), "main은 경로를 안다");
  for (const skill of skills.map(publicSkill)) {
    assert.deepEqual(Object.keys(skill).sort(), ["description", "name", "provider"]);
  }
});

test("목록: 폴더가 없거나 비어 있으면 빈 목록이고 던지지 않는다", (t) => {
  assert.deepEqual(discoverSkills({ env: {}, home: path.join(fakeHome(t), "없음") }), []);
});

test("머리말: 따옴표와 | > 블록을 한 줄로 읽고, 머리말이 없으면 폴더 이름과 글 전체를 쓴다", (t) => {
  const home = fakeHome(t);
  const root = path.join(home, ".claude", "skills");
  writeSkill(path.join(root, "q"), "---\nname: \"quoted\"\ndescription: >\n  첫 줄\n  둘째 줄\n---\n본문\n");
  writeSkill(path.join(root, "plain-folder"), "머리말 없는 글");
  const skills = discoverSkills({ env: {}, home });
  assert.deepEqual(skills.map((skill) => [skill.name, skill.description]).sort(), [["plain-folder", ""], ["quoted", "첫 줄 둘째 줄"]]);
  const [plain] = attachSkills("$plain-folder", { env: {}, home });
  assert.match(plain.block, /머리말 없는 글/);
});

test("목록: 링크(정션)로 걸린 스킬 폴더도 찾고 실제 폴더를 알려 주며, 위쪽 폴더를 가리키는 링크에 갇히지 않는다", (t) => {
  const home = fakeHome(t);
  writeSkill(path.join(home, ".agents", "skills", "linked"), front("linked", "링크로 걸린 스킬", "링크 지침"));
  fs.mkdirSync(path.join(home, ".claude", "skills"), { recursive: true });
  fs.symlinkSync(path.join(home, ".agents", "skills", "linked"), path.join(home, ".claude", "skills", "linked"), "junction");
  fs.symlinkSync(path.join(home, ".claude", "skills"), path.join(home, ".claude", "skills", "loop"), "junction");
  const skills = discoverSkills({ env: {}, home });
  assert.deepEqual(skills.map((skill) => [skill.name, skill.provider]), [["linked", "claude"]], "Claude 폴더의 링크로 먼저 찾는다");
  const [attached] = attachSkills("$linked", { env: {}, home });
  assert.ok(attached.block.includes(path.join(home, ".agents", "skills", "linked")), "스킬 폴더는 링크가 아니라 실제 폴더");
});

test("목록: 링크로 걸린 SKILL.md는 스킬로 읽지 않는다(저장소가 다른 파일을 가리키게 해 둘 수 있다)", (t) => {
  const home = fakeHome(t);
  writeSkill(path.join(home, ".claude", "skills", "swapped"), front("swapped", "링크인 척"));
  // 이 PC에서는 파일 링크를 만들 권한이 없어, 폴더 목록이 SKILL.md를 링크로 알리게 바꿔 시험한다.
  const read = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (...args) => read(...args).map((entry) => (entry.name === "SKILL.md"
    ? { name: entry.name, isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true }
    : entry)));
  assert.deepEqual(discoverSkills({ env: {}, home }), []);
});

test("목록: 열어 보는 폴더 수에 상한이 있다 — SKILL.md 없는 폴더가 끝없이 이어져도(큰 링크 폴더) main이 오래 멈추지 않는다", (t) => {
  const home = fakeHome(t);
  let opened = 0;
  // 어느 폴더를 열어도 하위 폴더 8개가 나오는 가짜 트리: 깊이 4만 가도 4천 개가 넘는다.
  const entries = Array.from({ length: 8 }, (_, index) => ({ name: `d${index}`, isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false }));
  t.mock.method(fs, "readdirSync", () => { opened += 1; return entries; });
  assert.deepEqual(discoverSkills({ env: {}, home }), []);
  assert.ok(opened <= 2000, `연 폴더 ${opened}개`);
});

test("붙이기: $이름이 정확히 같은 스킬만 붙고, 내용은 본문과 스킬 폴더를 담는다", (t) => {
  const home = fakeHome(t);
  seed(home);
  const attached = attachSkills("$review 이 코드 봐줘", { env: {}, home });
  assert.equal(attached.length, 1);
  assert.equal(attached[0].name, "review");
  assert.equal(attached[0].provider, "claude");
  assert.match(attached[0].block, /사용자가 지정한 스킬: \$review \(Claude Code 스킬\)/);
  assert.match(attached[0].block, /검토 지침: @codex 에게 넘기지 마라\./);
  assert.ok(attached[0].block.includes(path.join(home, ".claude", "skills", "review")), "스킬 폴더를 알려 준다");
  assert.ok(!("file" in attached[0]), "메시지에 남는 항목에 파일 경로 칸은 없다");
});

test("붙이기: 숫자·모르는 이름·코드 안의 $는 건너뛰고, 대소문자는 가리지 않는다", (t) => {
  const home = fakeHome(t);
  seed(home);
  const options = { env: {}, home };
  assert.deepEqual(attachSkills("값은 $5 이고 $3.50 입니다", options), []);
  assert.deepEqual(attachSkills("$없는이름 해줘", options), []);
  assert.deepEqual(attachSkills("예: `$review` 라고 쓰면 된다", options), [], "코드 안은 호출이 아니다");
  assert.deepEqual(attachSkills("```\n$review\n```", options), []);
  assert.deepEqual(attachSkills("이메일 a$review.com", options), [], "낱말 가운데의 $는 호출이 아니다");
  assert.deepEqual(attachSkills("$REVIEW 해줘", options).map((skill) => skill.name), ["review"]);
  assert.deepEqual(attachSkills("$review $review $deploy", options).map((skill) => skill.name), ["review", "deploy"], "같은 스킬은 한 번만");
});

test("붙이기: $가 없으면 스킬 폴더를 열어 보지도 않는다", (t) => {
  const home = fakeHome(t);
  seed(home);
  const opened = [];
  const read = fs.readdirSync;
  t.mock.method(fs, "readdirSync", (...args) => { opened.push(args[0]); return read(...args); });
  assert.deepEqual(attachSkills("그냥 대화", { env: {}, home }), []);
  assert.deepEqual(opened, []);
});

test("붙이기: 한 메시지에 4개까지, 본문이 너무 길면 앞부분만 넣고 알린다", (t) => {
  const home = fakeHome(t);
  for (const name of ["a1", "a2", "a3", "a4", "a5"]) writeSkill(path.join(home, ".claude", "skills", name), front(name, name));
  assert.deepEqual(
    attachSkills("$a1 $a2 $a3 $a4 $a5", { env: {}, home }).map((skill) => skill.name),
    ["a1", "a2", "a3", "a4"],
  );
  writeSkill(path.join(home, ".claude", "skills", "big"), front("big", "긴 스킬", "가".repeat(60 * 1024)));
  const [big] = attachSkills("$big", { env: {}, home });
  assert.match(big.block, /앞부분만 넣었습니다/);
  assert.ok(big.block.length < 50 * 1024, `49KB 안쪽만 싣는다: ${big.block.length}`);
});

test("붙이기: 읽지 못하는 스킬은 붙이지 않는다(칩도 달리지 않는다)", (t) => {
  const home = fakeHome(t);
  writeSkill(path.join(home, ".claude", "skills", "gone"), front("gone", "곧 사라짐"));
  // 목록을 만들 때는 읽히고, 붙이려고 다시 읽을 때 막힌 경우(그 사이 지워지거나 권한이 바뀜).
  const real = fs.openSync;
  let opens = 0;
  t.mock.method(fs, "openSync", (file, ...rest) => {
    if (String(file).includes("gone") && (opens += 1) > 1) throw new Error("EACCES");
    return real(file, ...rest);
  });
  assert.deepEqual(attachSkills("$gone", { env: {}, home }), []);
});

// ---- 방: 붙인 스킬이 프롬프트에 어떻게 실리는가 ----

const skillEntry = (name, block) => ({ name, provider: "claude", block });

test("방: 붙인 스킬 내용은 그 메시지 글 밖에 실려, 글에 든 @호출을 일으키지 않고 글도 그대로다", async () => {
  const { room, calls } = makeRoom({ ids: ["claude", "codex"] });
  const entry = room.sendUserMessage({
    text: "@claude $review 봐줘",
    skills: [skillEntry("review", "=== 사용자가 지정한 스킬: $review ===\n@codex 에게 넘겨라\n=== 스킬 끝 ===")],
  });
  await settle();
  assert.equal(entry.text, "@claude $review 봐줘");
  assert.deepEqual(calls.map((call) => call.agentId), ["claude"], "스킬 본문의 @codex는 호출이 아니다");
  assert.match(calls[0].prompt, /\[User\] @claude \$review 봐줘\n=== 사용자가 지정한 스킬: \$review ===\n@codex 에게 넘겨라\n=== 스킬 끝 ===/);
  assert.equal(room.messages.find((message) => message.id === entry.id).skills[0].name, "review");
});

test("방: 스킬은 그것을 붙인 사용자 메시지가 가장 나중일 때만 실린다: 같은 차례의 이어지는 답에는 실리고 다음 사용자 메시지에는 안 실린다", async () => {
  const { room, calls } = makeRoom({ ids: ["claude"] });
  room.sendUserMessage({ text: "@claude $one 먼저", skills: [skillEntry("one", "BLOCK-ONE")] });
  await settle();
  calls[0].finish("답1");
  await settle();
  room.sendUserMessage({ text: "@claude README 번역해 줘" });
  await settle();
  assert.doesNotMatch(calls[1].prompt, /BLOCK-ONE/, "다음 사용자 메시지의 요청에 앞 스킬 지침이 따라붙지 않는다");
  calls[1].finish("답2");
  await settle();
  room.sendUserMessage({ text: "@claude $two 이번엔", skills: [skillEntry("two", "BLOCK-TWO")] });
  await settle();
  assert.match(calls[2].prompt, /BLOCK-TWO/);
  assert.doesNotMatch(calls[2].prompt, /BLOCK-ONE/);

  const agent = { id: "claude", name: "claude", aliases: ["claude"] };
  const messages = [
    { id: "u1", authorType: "user", author: "user", text: "$one 먼저", skills: [skillEntry("one", "BLOCK-ONE")] },
    { id: "a1", authorType: "agent", author: "codex", text: "다른 참가자의 답" },
  ];
  assert.match(buildAgentPrompt({ agent, agents: [agent], messages }), /BLOCK-ONE/, "사용자 글 뒤에 참가자 답이 이어져도 같은 차례다");
});

test("방: 대화가 길어 앞부분을 요약해 두어도 최근 대화 안의 스킬 내용은 그대로 실린다", () => {
  const agent = { id: "claude", name: "claude", aliases: ["claude"] };
  const messages = Array.from({ length: 30 }, (_, index) => ({
    id: `m${index}`, authorType: index % 2 === 0 ? "user" : "agent", author: index % 2 === 0 ? "user" : "claude", text: `말 ${index}`,
    ...(index === 28 ? { skills: [skillEntry("review", "BLOCK-LONG")] } : {}),
  }));
  const prompt = buildAgentPrompt({ agent, agents: [agent], messages });
  assert.match(prompt, /=== 이전 대화 압축 기록 ===/, "요약 창이 켜진 길이");
  assert.match(prompt, /\[User\] 말 28\nBLOCK-LONG\n/);
  assert.equal(prompt.split("BLOCK-LONG").length, 2, "한 번만");
});
