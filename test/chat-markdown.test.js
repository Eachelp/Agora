const test = require("node:test");
const assert = require("node:assert/strict");
const { tokenizeBlocks, tokenizeInline } = require("../src/chat-markdown");

test("문단과 코드 펜스를 분리하고 언어를 보존한다", () => {
  const blocks = tokenizeBlocks("설명입니다.\n\n```js\nconst a = 1;\nconsole.log(a);\n```\n끝.");
  assert.deepEqual(blocks.map((block) => block.type), ["paragraph", "fence", "paragraph"]);
  assert.equal(blocks[1].lang, "js");
  assert.equal(blocks[1].code, "const a = 1;\nconsole.log(a);");
});

test("닫히지 않은 펜스도 끝까지 코드로 취급한다", () => {
  const blocks = tokenizeBlocks("```python\nprint(1)");
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, "fence");
  assert.equal(blocks[0].code, "print(1)");
});

test("순서/비순서 목록", () => {
  const blocks = tokenizeBlocks("- 하나\n- 둘\n\n1. 첫째\n2. 둘째");
  assert.equal(blocks[0].type, "list");
  assert.equal(blocks[0].ordered, false);
  assert.equal(blocks[0].items.length, 2);
  assert.equal(blocks[1].ordered, true);
});

test("인라인 코드/굵게/링크/멘션 토큰", () => {
  const tokens = tokenizeInline("`code` **bold** https://example.com/x @claude 끝");
  assert.deepEqual(tokens.map((token) => token.type), [
    "code", "text", "bold", "text", "link", "text", "mention", "text",
  ]);
  assert.equal(tokens[0].text, "code");
  assert.equal(tokens[2].text, "bold");
  assert.equal(tokens[4].href, "https://example.com/x");
  assert.equal(tokens[6].text, "@claude");
});

test("http 이외 스킴은 링크로 인식하지 않는다", () => {
  const tokens = tokenizeInline("javascript:alert(1) file:///etc/passwd");
  assert.ok(tokens.every((token) => token.type !== "link"));
});

test("HTML 마크업은 일반 텍스트 토큰으로만 나온다 (XSS 안전)", () => {
  const payload = '<img src=x onerror=alert(1)> <script>alert(2)</script>';
  const blocks = tokenizeBlocks(payload);
  assert.equal(blocks.length, 1);
  for (const lineTokens of blocks[0].lines) {
    for (const token of lineTokens) {
      assert.equal(token.type, "text");
    }
  }
  // 토큰을 모두 이어 붙이면 원문 그대로다(변조/해석 없음).
  const joined = blocks[0].lines[0].map((token) => token.text).join("");
  assert.equal(joined, payload);
});

test("빈 입력은 빈 블록 배열", () => {
  assert.deepEqual(tokenizeBlocks(""), []);
  assert.deepEqual(tokenizeInline(""), []);
});

test("마크다운 링크 문법을 원문 그대로 두지 않는다", () => {
  const tokens = tokenizeInline("자세히는 [문서](https://example.com/a(b)c) 참고");
  const link = tokens.find((token) => token.type === "link");
  assert.equal(link.text, "문서");
  // 파일 이름에 흔한 괄호쌍은 주소 안에 그대로 남습니다.
  assert.equal(link.href, "https://example.com/a(b)c");
  assert.ok(tokens.every((token) => !String(token.text).includes("](")));
});

test("file 경로는 링크가 아니라 읽을 수 있는 file 토큰이 된다", () => {
  const tokens = tokenizeInline(
    "[보고서](file:///l:/%EB%82%B4%20%EB%AC%B8%EC%84%9C/%EA%B2%80%EC%82%AC(BFI).xlsx) 확인"
  );
  const file = tokens.find((token) => token.type === "file");
  // 이동 가능한 link 토큰으로는 절대 나오지 않습니다.
  assert.ok(tokens.every((token) => token.type !== "link"));
  assert.equal(file.text, "보고서");
  // 퍼센트 인코딩된 한글 경로를 사람이 읽는 형태로 되돌립니다.
  assert.equal(file.path, "l:/내 문서/검사(BFI).xlsx");
});

test("라벨이 없는 file 주소는 파일 이름만 남긴다", () => {
  const [token] = tokenizeInline("file:///C:/work/%EA%B2%B0%EA%B3%BC.xlsx");
  assert.equal(token.type, "file");
  assert.equal(token.text, "결과.xlsx");
  assert.equal(token.path, "C:/work/결과.xlsx");
});

test("macOS·Linux 경로는 맨 앞 /를 지키고, 드라이브 경로만 /를 뗀다", () => {
  const [posix] = tokenizeInline("file:///home/u/%EB%B3%B4%EA%B3%A0.pdf");
  assert.equal(posix.type, "file");
  assert.equal(posix.path, "/home/u/보고.pdf");
  assert.equal(posix.text, "보고.pdf");
  assert.equal(tokenizeInline("file:///C:/work/a.pdf")[0].path, "C:/work/a.pdf");
  assert.equal(tokenizeInline("file://C:/work/a.pdf")[0].path, "C:/work/a.pdf");
});

test("디코딩할 수 없는 주소도 원문을 잃지 않는다", () => {
  const [token] = tokenizeInline("file:///c:/%E0%A4%A.txt");
  assert.equal(token.type, "file");
  assert.ok(token.path.includes("%E0%A4%A"));
});

// 에이전트가 실제로 내보내는 형태: ## 제목과 파이프 표.
// 둘 다 렌더되지 않으면 화면에 원문 기호가 그대로 노출된다.
test("## 제목과 파이프 표를 블록으로 인식한다", () => {
  const md = [
    "## 산출물",
    "",
    "| 산출물 | 크기 |",
    "|---|---:|",
    "| a.json | 28MB |",
    "",
    "본문에 | 파이프가 있어도 표가 아니다",
  ].join("\n");
  const blocks = tokenizeBlocks(md);
  assert.deepEqual(blocks.map((b) => b.type), ["heading", "table", "paragraph"]);
  assert.equal(blocks[0].level, 2);
  assert.equal(blocks[1].header.length, 2);
  assert.equal(blocks[1].rows.length, 1);

  // 셀 안에서도 인라인 토큰이 그대로 동작한다.
  const bold = tokenizeBlocks(["| **굵게** |", "|---|", "| 값 |"].join("\n"))[0];
  assert.equal(bold.header[0][0].type, "bold");
});

test("백틱 4개 이상과 ~~~ 펜스를 알아보고, 여는 펜스보다 짧거나 다른 펜스로는 닫지 않는다", () => {
  const long = tokenizeBlocks(["````md", "```js", "a", "```", "````", "끝"].join("\n"));
  assert.deepEqual(long.map((block) => block.type), ["fence", "paragraph"]);
  assert.equal(long[0].lang, "md");
  assert.equal(long[0].code, "```js\na\n```");

  const tilde = tokenizeBlocks(["~~~python", "print(1)", "```", "~~~~", "끝"].join("\n"));
  assert.deepEqual(tilde.map((block) => block.type), ["fence", "paragraph"]);
  assert.equal(tilde[0].lang, "python");
  assert.equal(tilde[0].code, "print(1)\n```");
});

test("펜스는 정보 문자열이 자유롭고 들여 쓰거나 인용·목록 표시 뒤에서도 열리며, 언어 라벨은 첫 낱말이다", () => {
  for (const [open, close, lang] of [
    ["```c#", "```", "c#"],
    ['```js title="a.js"', "```", "js"],
    ["```ts:src/a.ts", "```", "ts:src/a.ts"],
    ["~~~ c# 예시", "~~~", "c#"],
    ["   ```bash", "   ```", "bash"],
    ["> ```js", "> ```", "js"],
    ["- ```js", "  ```", "js"],
  ]) {
    const blocks = tokenizeBlocks([open, "x", close, "끝"].join("\n"));
    assert.deepEqual(blocks.map((block) => block.type), ["fence", "paragraph"], open);
    assert.equal(blocks[0].lang, lang, open);
  }
  // 목록 아래 들여 쓴 펜스는 여는 줄만큼 들여쓰기를 떼어 코드에 목록 들여쓰기가 남지 않는다.
  const [, fence, next] = tokenizeBlocks(["1. 설치", "   ```bash", "   npm i \\", "     --save", "   ```", "2. 실행"].join("\n"));
  assert.equal(fence.code, "npm i \\\n  --save");
  assert.equal(next.start, 2);
  // 여는 줄보다 더 들여 쓰거나 인용 표시를 붙인 펜스 줄은 코드 속 예시라 바깥 펜스를 닫지 않는다.
  for (const inner of [["1. 설치", "   ```bash", "   npm i", "   ```", "2. 실행"], ["> ```js", "> x", "> ```"]]) {
    const nested = tokenizeBlocks(["```markdown", ...inner, "```", "끝"].join("\n"));
    assert.deepEqual(nested.map((block) => block.type), ["fence", "paragraph"], inner[0]);
    assert.equal(nested[0].code, inner.join("\n"), inner[0]);
  }
  // 같은 줄에 백틱이 또 있으면 펜스가 아니라 인라인 코드다.
  assert.deepEqual(tokenizeBlocks("```npm i```\n끝").map((block) => block.type), ["paragraph"]);
});

test("표 셀의 \\|와 인라인 코드 속 |는 칸을 나누지 않는다", () => {
  const [table] = tokenizeBlocks(["| 식 | 뜻 |", "|---|---|", "| `a|b` | 또는\\|그리고 |"].join("\n"));
  assert.equal(table.type, "table");
  assert.equal(table.rows[0].length, 2);
  assert.deepEqual(table.rows[0][0], [{ type: "code", text: "a|b" }]);
  assert.deepEqual(table.rows[0][1], [{ type: "text", text: "또는|그리고" }]);
});

test("자동 링크는 문장 끝 구두점을 주소에 넣지 않는다", () => {
  for (const mark of [".", ",", ";", ":", "!", "?", "。"]) {
    const source = `주소는 https://example.com/a${mark} 다음`;
    const tokens = tokenizeInline(source);
    assert.equal(tokens.find((token) => token.type === "link")?.href, "https://example.com/a", mark);
    assert.equal(tokens.map((token) => token.text).join(""), source, mark);
  }
  const [file] = tokenizeInline("file:///C:/work/report.xlsx.");
  assert.equal(file.path, "C:/work/report.xlsx");
});

test("자동 링크는 짝이 없는 닫는 괄호를 주소에 넣지 않는다", () => {
  const tokens = tokenizeInline("(https://example.com/a) 와 https://example.com/b(c)");
  assert.deepEqual(tokens.filter((token) => token.type === "link").map((token) => token.href), [
    "https://example.com/a", "https://example.com/b(c)",
  ]);
});

test("번호 목록 아래 들여 쓴 글머리표는 앞 항목의 하위 목록이 된다", () => {
  const [list, ...rest] = tokenizeBlocks(["1. 하나", "2. 둘", "   - 하위", "     - 더 아래", "3. 셋"].join("\n"));
  assert.equal(rest.length, 0);
  assert.equal(list.ordered, true);
  assert.deepEqual(list.numbers, [1, 2, 3]);
  assert.deepEqual(list.children.map((blocks) => blocks.length), [0, 1, 0]);
  const [sub] = list.children[1];
  assert.equal(sub.ordered, false);
  assert.deepEqual(sub.items, [[{ type: "text", text: "하위" }]]);
  assert.deepEqual(sub.children[0][0].items, [[{ type: "text", text: "더 아래" }]]);
});

test("아주 깊은 계단 들여쓰기는 상한에서 더 중첩하지 않고 형제 항목으로 펴되 글은 모두 남긴다", () => {
  const depth = 40;
  const text = Array.from({ length: depth }, (_, level) => `${" ".repeat(level)}- 항목${level}`).join("\n");
  const texts = [];
  let deepest = 0;
  const walk = (blocks, level) => blocks.filter((block) => block.type === "list").forEach((list) => {
    deepest = Math.max(deepest, level);
    list.items.forEach((item, index) => {
      texts.push(item.map((token) => token.text).join(""));
      walk(list.children[index], level + 1);
    });
  });
  walk(tokenizeBlocks(text), 0);
  assert.deepEqual(texts, Array.from({ length: depth }, (_, level) => `항목${level}`));
  assert.ok(deepest <= 8, `중첩 ${deepest}단`);
});

test("*기울임*과 ~~취소선~~은 토큰이 되고 곱셈·식별자의 기호와 밑줄은 글로 남는다", () => {
  const tokens = tokenizeInline("*기울임* 그리고 ~~취소~~ 와 **굵게**");
  assert.deepEqual(tokens.filter((token) => token.type !== "text"), [
    { type: "italic", text: "기울임" },
    { type: "strike", text: "취소" },
    { type: "bold", text: "굵게" },
  ]);
  // stripMarkdown과 같은 낱말 경계 규칙: 숫자·낱말 사이의 *, 공백으로 둘러싸인 *, _밑줄_은 서식이 아니다.
  // 취소선은 안쪽 가장자리가 공백이면 서식이 아니다(한국어 늘임표 "좋아요~~ 그럼~~").
  for (const text of ["2*3*4 계산", "a*b*c", "x * y * z", "my_var_name 과 _a_", "~/a ~/b 경로", "***", "좋아요~~ 그럼 내일 봐요~~", "~~ a ~~"]) {
    assert.ok(tokenizeInline(text).every((token) => token.type === "text"), text);
  }
  // 굵게가 먼저이고, 코드·주소 속 기호는 건드리지 않는다.
  assert.deepEqual(tokenizeInline("**굵게**").map((token) => token.type), ["bold"]);
  assert.deepEqual(tokenizeInline("`*a*` https://x.y/*b*").map((token) => token.type), ["code", "text", "link"]);
});

test("한 줄 안의 수식($$…$$, \\(…\\), \\[…\\])은 안의 *를 기울임으로 읽지 않고 글 하나로 남는다", () => {
  // KaTeX(renderMathInElement)는 구분자를 한 글 노드 안에서 찾으므로 <em>이 수식을 가르면 원문이 그대로 남는다.
  for (const text of ["$$(AB)^* = B^*A^*$$", "\\(f^*(x) = g^*(y)\\)", "\\[A^* + B^*C^*\\]", "앞 $$x^*y^*z$$ 뒤"]) {
    assert.deepEqual(tokenizeInline(text), [{ type: "text", text }], text);
  }
  // 수식 밖의 서식은 그대로 읽고, 짝 없는 $$는 수식이 아니다.
  assert.deepEqual(tokenizeInline("*밖* $$a^*b^*$$ **굵게**").map((token) => token.type), ["italic", "text", "bold"]);
  assert.deepEqual(tokenizeInline("$$ 한 번만 *기울임*").map((token) => token.type), ["text", "italic"]);
});

test("$…$ 수식은 금액·셸 변수·스킬 이름과 가려 읽는다", () => {
  const { dollarMathToParens } = require("../src/chat-markdown");
  for (const [text, expected] of [
    ["최소화 ($-\\text{Var}_{i \\in G}(x_i)$) 또는", "최소화 (\\(-\\text{Var}_{i \\in G}(x_i)\\)) 또는"],
    ["$x$는 $R^2=14.4\\%$, $n$", "\\(x\\)는 \\(R^2=14.4\\%\\), \\(n\\)"],
    ["$a^*$와 $b^*$", "\\(a^*\\)와 \\(b^*\\)"],
  ]) {
    assert.equal(dollarMathToParens(text), expected);
    assert.deepEqual(tokenizeInline(text), [{ type: "text", text }], "서식이 수식을 가르지 않는다");
  }
  for (const text of ["$100 and $200", "$100~$200", "$5, 그리고 $10", "$HOME/$USER", "$rev와 $foo를", "US$5$", "$$x$$", "$ x $", "\\$5와 6$"]) {
    assert.equal(dollarMathToParens(text), text, text);
  }
});

test("여러 줄 수식은 글 토큰 하나로 남고, 닫히지 않으면 보통 글이다", () => {
  for (const math of ["$$\nx^*\n+ y^*\n$$", "\\[\nx\n\\]", "$$ x\n= 1 $$"]) {
    assert.deepEqual(tokenizeBlocks(`앞\n${math}\n뒤`), [
      { type: "paragraph", lines: [[{ type: "text", text: "앞" }]] },
      { type: "paragraph", lines: [[{ type: "text", text: math }]] },
      { type: "paragraph", lines: [[{ type: "text", text: "뒤" }]] },
    ]);
  }
  assert.equal(tokenizeBlocks("$$\n- 항목\n\n글")[1].type, "list");
  assert.equal(tokenizeBlocks("```\n$$\nx\n$$\n```")[0].type, "fence");
});

test("사용자가 쓴 글에서는 기울임·취소선을 해석하지 않고 멘션만 고른다", () => {
  const { tokenizeMentions } = require("../src/chat-markdown");
  const tokens = tokenizeMentions("*@claude* 와 ~~쓴 글~~");
  assert.deepEqual(tokens.map((token) => token.type), ["text", "mention", "text"]);
  assert.equal(tokens[2].text, "* 와 ~~쓴 글~~");
});

test("> 인용은 인용 블록이 되고 안의 목록·제목·중첩 인용도 블록으로 읽는다", () => {
  const blocks = tokenizeBlocks(["앞", "> 첫 줄", "> 둘째 줄 **굵게**", ">", "> - 항목", ">> 중첩", "", "뒤"].join("\n"));
  assert.deepEqual(blocks.map((block) => block.type), ["paragraph", "quote", "paragraph"]);
  const [paragraph, list, nested] = blocks[1].children;
  assert.deepEqual(paragraph.lines.map((line) => line.map((token) => token.type)), [["text"], ["text", "bold"]]);
  assert.equal(list.type, "list");
  assert.equal(nested.type, "quote");
  assert.equal(nested.children[0].lines[0][0].text, "중첩");
  // 여는 줄 앞 공백 3칸까지는 인용이다. 줄머리가 아닌 >는 글이다.
  assert.equal(tokenizeBlocks("   > 들여 씀")[0].type, "quote");
  assert.equal(tokenizeBlocks("a > b")[0].type, "paragraph");
});

test("인용 속 코드 펜스는 인용이 삼키지 않고 펜스로 남으며, 아주 깊은 중첩은 상한에서 글로 남는다", () => {
  const blocks = tokenizeBlocks(["> 설명", "> ```js", "> x", "> ```", "끝"].join("\n"));
  assert.deepEqual(blocks.map((block) => block.type), ["quote", "fence", "paragraph"]);
  assert.equal(blocks[1].lang, "js");
  let deepest = 0;
  const walk = (list, level) => list.forEach((block) => {
    if (block.type === "quote") { deepest = Math.max(deepest, level + 1); walk(block.children, level + 1); }
  });
  walk(tokenizeBlocks(`${">".repeat(60)} 깊다`), 0);
  assert.ok(deepest > 0 && deepest <= 9, `중첩 ${deepest}단`);
});

test("표의 :--, --:, :-:는 열 정렬로 읽고, 정렬이 없는 열은 빈 값이다", () => {
  const [table] = tokenizeBlocks(["| 가 | 나 | 다 | 라 |", "|:--|--:|:-:|---|", "| 1 | 2 | 3 | 4 |"].join("\n"));
  assert.deepEqual(table.align, ["left", "right", "center", ""]);
  assert.equal(table.rows[0].length, 4);
  // 앞뒤 | 가 없는 표도 같다.
  assert.deepEqual(tokenizeBlocks("a | b\n--: | :-:\n1 | 2")[0].align, ["right", "center"]);
});
