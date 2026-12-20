"use strict";

// H1 코드 강조: 의존성 없이 주석·문자열·숫자·키워드만 칠하는 작은 강조기(src/renderer/chat/code-highlight.js)와
// 코드 블록(messages.js의 renderBlocks)에 이어 붙인 자리. 실제 화면 파일을 격리된 컨텍스트에서 돌린다.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { chatRendererScripts } = require("./source-helpers.cjs");
const { makeUiDocument } = require("./regress-ui-dom.cjs");

const copied = [];

function load() {
  const context = { document: makeUiDocument(), navigator: { clipboard: { writeText: async (text) => { copied.push(text); } } }, setTimeout() {} };
  vm.createContext(context);
  const scripts = chatRendererScripts();
  for (const file of ["src/renderer/chat/code-highlight.js", "src/renderer/chat/messages.js"]) {
    const script = scripts.find((item) => item.file === file);
    assert.ok(script, `chat.html이 ${file}을 싣지 않습니다`);
    vm.runInContext(script.text, context);
  }
  return context;
}

const ctx = load();
// 컨텍스트가 만든 배열은 다른 영역의 것이라 deepEqual이 맞지 않는다. Array.from으로 이쪽 배열에 옮겨 문자열로 비교한다.
const marks = (code, lang) => Array.from(ctx.highlightCode(code, lang), (part) => part).filter((part) => part.type).map((part) => `${part.type}:${part.text}`);
const lines = (...rows) => rows.join("\n");

test("js·ts: 주석·문자열(이스케이프·템플릿)·숫자·키워드를 칠하고 식별자는 그대로 둔다", () => {
  const code = lines('const a = "x\\"y" + 12; // 끝', "/* 블록", "둘째 줄 */ let b = `t", "u`;");
  assert.deepEqual(marks(code, "js"), [
    "keyword:const", 'string:"x\\"y"', "number:12", "comment:// 끝", "comment:/* 블록\n둘째 줄 */", "keyword:let", "string:`t\nu`",
  ]);
  assert.deepEqual(marks("interface A { readonly n: number }", "ts"), ["keyword:interface", "keyword:readonly"]);
});

test("py: # 주석, 삼중 따옴표 문자열(여러 줄), 16진수, 키워드", () => {
  const code = lines("def f(x):  # 설명", '    """문서', '    둘째"""', "    return x is None or x == 'a#b' or 0x1F");
  assert.deepEqual(marks(code, "py"), [
    "keyword:def", "comment:# 설명", 'string:"""문서\n    둘째"""', "keyword:return", "keyword:is", "keyword:None", "keyword:or", "string:'a#b'", "keyword:or", "number:0x1F",
  ]);
});

test("json: 문자열·숫자(지수)·true/false/null", () => {
  assert.deepEqual(marks('{"a": [1, -2.5e3, true, null], "b": "x"}', "json"), [
    'string:"a"', "number:1", "number:2.5e3", "keyword:true", "keyword:null", 'string:"b"', 'string:"x"',
  ]);
});

test("sh: $#는 주석이 아니고, 따옴표 안의 #도 아니며, 줄 속 #부터 끝까지가 주석이다", () => {
  assert.deepEqual(marks('echo $# "a # b" # 진짜\nif [ -f x ]; then ls; fi', "bash"), [
    'string:"a # b"', "comment:# 진짜", "keyword:if", "keyword:then", "keyword:fi",
  ]);
});

test("sh: 작은따옴표 안에는 이스케이프가 없어 역슬래시 뒤의 따옴표가 문자열을 닫고, 큰따옴표 안의 \\\"는 이스케이프다", () => {
  assert.deepEqual(marks("echo 'a\\' b 'c' \"d\\\"e\" f", "bash"), ["string:'a\\'", "string:'c'", 'string:"d\\"e"']);
});

test("powershell: 이스케이프는 백틱이고 역슬래시(Windows 경로)는 아니다", () => {
  assert.deepEqual(marks('Set-Location "C:\\Users\\a\\"; $x = 1', "powershell"), ['string:"C:\\Users\\a\\"', "number:1"]);
  assert.deepEqual(marks('"a`"b" 2', "pwsh"), ['string:"a`"b"', "number:2"]);
  assert.deepEqual(marks("'a\\' 'it''s' 3", "ps1"), ["string:'a\\'", "string:'it''s'", "number:3"]);
});

test("powershell: 키워드는 대소문자를 가리지 않고, 이름 속 낱말(ForEach-Object·Select-Object)은 키워드가 아니다", () => {
  assert.deepEqual(marks("If ($True) { ForEach ($a In $b) { Param($c) } }", "powershell"), ["keyword:If", "keyword:$True", "keyword:ForEach", "keyword:In", "keyword:Param"]);
  assert.deepEqual(marks("$x = $true; function Get-Thing { param($a) }", "powershell"), ["keyword:$true", "keyword:function", "keyword:param"]);
  assert.deepEqual(marks("Get-ChildItem -Filter a | ForEach-Object { $_ } | Select-Object Name", "powershell"), []);
});

test("powershell: <# ... #> 블록 주석은 안의 따옴표와 # 줄을 모두 삼킨다", () => {
  assert.deepEqual(marks("<# it's\n.SYNOPSIS # a #>\nif ($a) { } # 끝", "powershell"), ["comment:<# it's\n.SYNOPSIS # a #>", "keyword:if", "comment:# 끝"]);
});

test("css: at 규칙·단위 붙은 숫자·색 코드·!important·주석·문자열, 식별자의 숫자는 그대로", () => {
  const code = '@media (min-width: 600px) { h1 { color: #fff; margin: 0 !important; } } /* c */ .x::after { content: "a"; }';
  assert.deepEqual(marks(code, "css"), ["keyword:@media", "number:600px", "number:#fff", "number:0", "keyword:!important", "comment:/* c */", 'string:"a"']);
});

test("html·xml: 태그 이름·속성 값·주석만 칠하고 태그 밖의 글(따옴표·숫자)은 그대로 둔다", () => {
  assert.deepEqual(marks('<!-- c --><a href="x" id=7>안녕 "나" 5</a>', "html"), ["comment:<!-- c -->", "keyword:a", 'string:"x"', "number:7", "keyword:a"]);
  assert.deepEqual(marks('<?xml version="1.0"?><svg/>', "xml"), ["keyword:xml", 'string:"1.0"', "keyword:svg"]);
});

test("sql: 키워드는 대소문자를 가리지 않고, -- 와 /* */ 주석, '' 이스케이프 문자열", () => {
  const code = lines("SELECT name, count(*) from t WHERE id = 10 -- 주석", "AND x = 'it''s'; /* b */");
  assert.deepEqual(marks(code, "sql"), ["keyword:SELECT", "keyword:from", "keyword:WHERE", "number:10", "comment:-- 주석", "keyword:AND", "string:'it''s'", "comment:/* b */"]);
});

test("언어 이름은 별칭·대소문자를 받고, 모르는 언어나 언어가 없는 블록은 칠하지 않는다", () => {
  for (const lang of ["JavaScript", "TSX", "jsx", "mjs", "typescript"]) assert.deepEqual(marks("let a = 1", lang), ["keyword:let", "number:1"], lang);
  for (const lang of ["sh", "zsh", "shell", "PS1", "pwsh"]) assert.deepEqual(marks("# c", lang), ["comment:# c"], lang);
  for (const lang of ["htm", "svg"]) assert.deepEqual(marks("<b>", lang), ["keyword:b"], lang);
  for (const lang of ["diff", "text", "", undefined, "c++"]) {
    assert.deepEqual(marks("let a = 1 // x", lang), [], String(lang));
    assert.equal(ctx.highlightCode("let a = 1 // x", lang).length, 1, String(lang));
  }
});

test("어떤 입력이든 조각을 이으면 원문이고, 빈 조각이나 같은 종류의 이웃 조각이 없다", () => {
  const samples = {
    js: ['"닫히지 않은', "a = '\\", "/* 닫히지 않은 주석", "x = `끝", "1.5.2e", ""],
    py: ['"""닫히지 않은', "'a\\", "# 끝"],
    html: ["<", "<a", '<a href="x', "<!-- 열림", "a > b < c", "</"],
    css: ["#", "#12", "@", "!", "--x-1: 2px"],
    bash: ["$", "#", "echo '열림", "${#a[@]}", "echo 'a\\"],
    powershell: ["<#", "<# 열림", '"a`', "'열림", "$", "Get-", "Get-1"],
    sql: ["'열림", "-", "--", "/*"],
    json: ['{"a":', "-", "tru"],
  };
  for (const [lang, codes] of Object.entries(samples)) {
    for (const code of codes) {
      const parts = ctx.highlightCode(code, lang);
      assert.equal(parts.map((part) => part.text).join(""), code, `${lang} ${JSON.stringify(code)}`);
      assert.ok(parts.every((part, i) => part.text !== "" && (i === 0 || part.type !== parts[i - 1].type)), `${lang} ${JSON.stringify(code)}`);
    }
  }
});

test("아주 긴 코드는 칠하지 않는다(조각 수가 화면을 무겁게 하지 않게)", () => {
  const long = "const a = 1;\n".repeat(3000);
  assert.ok(long.length > 30000);
  assert.deepEqual(marks(long, "js"), []);
  assert.deepEqual(marks(long.slice(0, 20000), "js").slice(0, 2), ["keyword:const", "number:1"]);
});

test("appendHighlightedCode: 칠한 조각은 span.syn-<종류>, 나머지는 글 노드이고 글자는 그대로다(HTML로 해석하지 않는다)", () => {
  const code = ctx.document.createElement("code");
  ctx.appendHighlightedCode(code, 'const a = "<b>x</b>"; // 1', "js");
  assert.equal(code.textContent, 'const a = "<b>x</b>"; // 1');
  assert.deepEqual(code.children.map((node) => `${node.tagName}.${node.className}:${node.textContent}`), [
    "SPAN.syn-keyword:const", "#TEXT.: a = ", 'SPAN.syn-string:"<b>x</b>"', "#TEXT.:; ", "SPAN.syn-comment:// 1",
  ]);
});

test("renderBlocks: 언어를 아는 코드 블록은 칠하고, 모르는 블록은 span 없이 글 그대로 둔다", () => {
  const container = ctx.document.createElement("div");
  ctx.renderBlocks(container, [{ type: "fence", lang: "js", code: "return 1;" }, { type: "fence", lang: "diff", code: "- return 1;" }]);
  const [colored, plain] = container.findAll((node) => node.tagName === "CODE");
  assert.deepEqual(colored.children.map((node) => node.className), ["syn-keyword", "", "syn-number", ""]);
  assert.equal(colored.textContent, "return 1;");
  assert.deepEqual(plain.children.filter((node) => node.className), []);
  assert.equal(plain.textContent, "- return 1;");
});

test("renderBlocks: 복사 단추는 칠하기 전의 원문을 복사한다", () => {
  const container = ctx.document.createElement("div");
  ctx.renderBlocks(container, [{ type: "fence", lang: "js", code: "return 1;" }]);
  container.findAll((node) => node.className === "code-copy")[0].click();
  assert.deepEqual(copied, ["return 1;"]);
});
