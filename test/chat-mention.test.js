const test = require("node:test");
const assert = require("node:assert/strict");
const { parseMentions, tokenMatchesAlias } = require("../src/chat/chat-mention");
const { tokenizeBlocks } = require("../src/chat-markdown");

// 렌더러가 문단에 멘션으로 그리는 이름. 호출 판정과 화면이 같은 펜스 규칙을 써야 한다.
const renderedMentions = (text) => tokenizeBlocks(text)
  .filter((block) => block.type === "paragraph")
  .flatMap((block) => block.lines.flat())
  .filter((token) => token.type === "mention")
  .map((token) => token.text);

const AGENTS = [
  { id: "claude", aliases: ["claude"] },
  { id: "codex", aliases: ["codex"] },
  { id: "agy", aliases: ["agy", "antigravity"] },
];

test("여러 에이전트를 한 메시지에서 순서대로 찾는다", () => {
  assert.deepEqual(parseMentions("@codex, @claude 응답해라", AGENTS), ["codex", "claude"]);
});

test("한국어 조사가 붙어도 멘션을 인식한다", () => {
  assert.deepEqual(parseMentions("@claude야 네 생각은 어때?", AGENTS), ["claude"]);
  assert.deepEqual(parseMentions("@codex한테 물어봐", AGENTS), ["codex"]);
});

test("별칭 뒤에 영문이 이어지면 다른 이름으로 보고 제외한다", () => {
  assert.deepEqual(parseMentions("@claudette 안녕", AGENTS), []);
  assert.equal(tokenMatchesAlias("claudette", "claude"), false);
  assert.equal(tokenMatchesAlias("claude", "claude"), true);
});

test("보조 별칭(@antigravity)도 같은 에이전트로 연결한다", () => {
  assert.deepEqual(parseMentions("@antigravity 상태 알려줘", AGENTS), ["agy"]);
});

test("같은 에이전트를 여러 번 불러도 한 번만 반환한다", () => {
  assert.deepEqual(parseMentions("@codex @codex야 @codex!", AGENTS), ["codex"]);
});

test("그룹 별칭은 모든 에이전트를 부른다", () => {
  assert.deepEqual(parseMentions("@모두 회의 시작", AGENTS, ["all", "모두"]), [
    "claude",
    "codex",
    "agy",
  ]);
  assert.deepEqual(parseMentions("@all standup", AGENTS, ["all", "모두"]), [
    "claude",
    "codex",
    "agy",
  ]);
});

test("멘션이 없으면 빈 배열을 반환한다", () => {
  assert.deepEqual(parseMentions("그냥 혼잣말입니다", AGENTS), []);
  assert.deepEqual(parseMentions("", AGENTS), []);
});

test("코드 블록과 인라인 코드 안의 이름은 실제 멘션으로 보지 않는다", () => {
  assert.deepEqual(parseMentions("`@codex` 예시와\n```\n@claude 검토\n```", AGENTS), []);
  assert.deepEqual(parseMentions("```\n@codex 닫히지 않은 예시", AGENTS), []);
});

test("코드 안의 백틱 문자열은 펜스를 닫지 않고, 줄 중간 백틱은 펜스를 열지 않는다", () => {
  for (const newline of ["\n", "\r\n"]) {
    const closed = ["```js", 'const d = "```";', "@codex", "```", "@claude"].join(newline);
    assert.deepEqual(parseMentions(closed, AGENTS), ["claude"]);
    assert.deepEqual(parseMentions(["```js", 'const d = "```";', "@codex"].join(newline), AGENTS), []);
    const midLine = ["명령은 ``` 로 감쌉니다", "@claude 확인해 줘"].join(newline);
    assert.deepEqual(parseMentions(midLine, AGENTS), ["claude"]);
    for (const text of [closed, midLine]) assert.deepEqual(renderedMentions(text), ["@claude"], text);
  }
});

test("긴 백틱 펜스와 ~~~ 펜스 안의 이름도 렌더러와 같이 가린다", () => {
  for (const text of [
    ["````md", "```", "@codex", "```", "````", "@claude"].join("\n"),
    ["~~~", "@codex", "~~~", "@claude"].join("\n"),
    ["~~~", "```", "@codex", "~~~", "@claude"].join("\n"),
  ]) {
    assert.deepEqual(parseMentions(text, AGENTS), ["claude"], text);
    assert.deepEqual(renderedMentions(text), ["@claude"], text);
  }
});

test("정보 문자열이 자유롭거나, 들여 쓰거나, 인용·목록 표시 뒤에 연 펜스 안의 이름도 가린다", () => {
  // 여는 줄을 펜스로 보지 못하면 닫는 줄이 거꾸로 펜스를 열어 뒤의 진짜 멘션까지 가린다.
  for (const [open, close] of [
    ["```c#", "```"],
    ["``` js", "```"],
    ['```js title="a.js"', "```"],
    ["```ts:src/a.ts", "```"],
    ["~~~ c# 예시", "~~~"],
    ["   ```bash", "   ```"],
    ["  ```bash", "  ```"],
    ["> ```js", "> ```"],
    ["- ```js", "  ```"],
    ["2. ```bash", "   ```"],
  ]) {
    const text = ["1. 설치", open, "@codex 예시", close, "@claude"].join("\n");
    assert.deepEqual(parseMentions(text, AGENTS), ["claude"], open);
    assert.deepEqual(renderedMentions(text), ["@claude"], open);
  }
  const mixed = ["```c#", "@codex", "```", "@claude 확인", "```python", "@codex", "```"].join("\n");
  assert.deepEqual(parseMentions(mixed, AGENTS), ["claude"]);
  // 같은 줄에 백틱이 또 있으면 펜스가 아니라 인라인 코드다.
  assert.deepEqual(parseMentions("```npm i @codex```\n@claude", AGENTS), ["claude"]);
  // 여는 줄보다 더 들여 쓰거나 인용 표시를 붙인 펜스 줄은 코드 속 예시라 바깥 펜스를 닫지 않는다.
  for (const inner of [["1. 설치", "   ```bash", "   @codex 예시", "   ```", "2. 실행"], ["> ```js", "> @codex 예시", "> ```"]]) {
    const nested = ["```markdown", ...inner, "```", "@claude"].join("\n");
    assert.deepEqual(parseMentions(nested, AGENTS), ["claude"], inner[0]);
    assert.deepEqual(renderedMentions(nested), ["@claude"], inner[0]);
  }
});

test("그룹 별칭은 쓸 수 없는 참가자를 담지 않고, 이름으로 부르면 그대로 담는다", () => {
  const agents = [
    { id: "claude", aliases: ["claude"], available: true },
    { id: "codex", aliases: ["codex"], available: false },
    { id: "agy", aliases: ["agy"], available: true, enabled: false },
  ];
  assert.deepEqual(parseMentions("@all 의견 줘", agents, ["all"]), ["claude"]);
  // 이름으로 부른 참가자는 호출하는 쪽이 못 쓰는 이유를 안내하도록 남긴다.
  assert.deepEqual(parseMentions("@all @codex 의견 줘", agents, ["all"]), ["claude", "codex"]);
});

test("이메일 주소 안의 @는 실제 멘션으로 보지 않는다", () => {
  assert.deepEqual(parseMentions("contact@claude.ai로 보내고 @codex는 불러줘", AGENTS), ["codex"]);
});

// 이름표는 도구(Codex/Antigravity)가 아니라 대화 상대(GPT/Gemini)로 적는다.
// 새 별칭을 앞에 두어 @ 자동완성 목록에 그것이 뜨게 하되, 옛 별칭을 남겨
// @codex 습관과 저장된 대화 속 호출이 계속 동작해야 한다(id는 바꾸지 않는다).
test("모델 이름과 도구 이름 별칭이 모두 같은 참가자로 풀린다", () => {
  const caps = require("../src/providers/provider-capabilities");
  const list = Object.values(caps).find((v) => Array.isArray(v) && v[0]?.aliases);
  const agents = list.map((p) => ({ id: p.id, aliases: p.aliases }));

  const codex = list.find((p) => p.id === "codex");
  const agy = list.find((p) => p.id === "agy");
  assert.equal(codex.name, "GPT");
  assert.equal(agy.name, "Gemini");
  // 자동완성 목록은 aliases[0]을 보여준다(chat.js mentionTargets).
  assert.equal(codex.aliases[0], "gpt");
  assert.equal(agy.aliases[0], "gemini");
  // id는 그대로여야 저장된 전사·세션키·인증 경로가 깨지지 않는다.
  assert.equal(codex.id, "codex");
  assert.equal(agy.id, "agy");

  for (const [token, expected] of [
    ["@gpt", "codex"], ["@codex", "codex"],
    ["@gemini", "agy"], ["@agy", "agy"], ["@antigravity", "agy"],
  ]) {
    assert.deepEqual(parseMentions(token, agents, []), [expected], token);
  }
  // 모델 버전 문자열은 호출로 오인되지 않아야 한다.
  assert.deepEqual(parseMentions("@gpt-5.6-sol @gemini-3.7-flash", agents, []), []);
});
