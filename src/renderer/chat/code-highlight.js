// 코드 블록 강조: 주석·문자열·숫자·키워드만 칠하는 작은 강조기. 문법을 풀지 않고 글자를 한 번 훑으며 다음 조각을 고른다.
// chat.html이 messages.js보다 먼저 싣는다. 이 폴더의 파일은 함수 선언만 둘 수 있어(chat-renderer-bundle 시험) 언어 표는 switch로 쓴다.
// 색은 app-theme.css의 --syn-* 토큰이고, 칠하지 않는 글은 코드 블록의 기본 글자색 그대로다.

// 언어 이름(별칭·대소문자 무시)에 맞는 규칙. 모르는 언어는 null이라 칠하지 않는다.
// line: 줄 주석 시작, block: 블록 주석 [시작, 끝], quotes: 따옴표(긴 것부터), keywords: 공백으로 나눈 목록,
// word: 낱말 정규식 원문, ci: 키워드의 대소문자 무시, spaced: 줄 주석 앞이 공백·구분자여야 함(sh의 $#), markup: 태그 안만 본다,
// escape: 문자열 안 이스케이프 글자(기본 역슬래시), raw: 이스케이프가 없는 따옴표(sh·PowerShell의 작은따옴표).
function codeLanguageRules(lang) {
  switch (String(lang || "").toLowerCase()) {
    case "js": case "javascript": case "jsx": case "mjs": case "cjs": case "ts": case "typescript": case "tsx":
      return {
        line: ["//"], block: ["/*", "*/"], quotes: ["\"", "'", "`"],
        keywords: "as async await abstract break case catch class const continue debugger declare default delete do else enum export extends false finally for from function if implements import in instanceof interface let namespace new null of private protected public readonly return static super switch this throw true try typeof undefined var void while with yield",
      };
    case "py": case "python":
      return {
        line: ["#"], block: null, quotes: ["\"\"\"", "'''", "\"", "'"],
        keywords: "False None True and as assert async await break class continue def del elif else except finally for from global if import in is lambda nonlocal not or pass raise return try while with yield",
      };
    case "json":
      return { line: [], block: null, quotes: ["\""], keywords: "true false null" };
    case "sh": case "bash": case "shell": case "zsh":
      return {
        line: ["#"], block: null, quotes: ["\"", "'"], spaced: true, raw: "'",
        keywords: "if then else elif fi for while until do done case esac in select function return exit export local readonly unset shift break continue trap",
      };
    case "powershell": case "ps1": case "pwsh":
      // 낱말은 Get-Thing·ForEach-Object처럼 하이픈으로 이은 이름을 하나로 봐서, 대소문자를 가려도 이름 속 ForEach가 키워드로 칠해지지 않는다.
      return {
        line: ["#"], block: ["<#", "#>"], quotes: ["\"", "'"], spaced: true, ci: true, escape: "`", raw: "'",
        keywords: "if else elseif for foreach while until do switch function return exit break continue param try catch finally throw trap in $true $false $null",
        word: "[A-Za-z_$][\\w$]*(?:-[A-Za-z_][\\w$]*)*",
      };
    case "css":
      return {
        line: [], block: ["/*", "*/"], quotes: ["\"", "'"],
        keywords: "@media @import @keyframes @font-face @supports @layer @charset @container @property !important",
        word: "#[\\da-fA-F]{3,8}\\b|[@!]?-{0,2}[A-Za-z_][\\w-]*",
      };
    case "html": case "htm": case "xml": case "svg":
      return { line: [], block: ["<!--", "-->"], quotes: ["\"", "'"], keywords: "", markup: true, word: "[A-Za-z_][\\w:-]*" };
    case "sql":
      return {
        line: ["--"], block: ["/*", "*/"], quotes: ["'", "\""], ci: true,
        keywords: "select from where insert into values update set delete create table alter drop index view join inner left right outer full cross on group by order having limit offset union all distinct as and or not null is in like between exists case when then else end primary key foreign references default unique check constraint begin commit rollback with asc desc",
      };
    default:
      return null;
  }
}

// 정규식(sticky)이 code의 i에서 시작해 맞는 글. 맞지 않으면 빈 글.
function codeMatchAt(pattern, code, i) {
  pattern.lastIndex = i;
  const match = pattern.exec(code);
  return match ? match[0] : "";
}

// 여는 따옴표(i)에서 문자열이 끝나는 자리. 이스케이프 글자(규칙의 escape, 기본 역슬래시) 다음 글자는 건너뛰고(raw 따옴표는 이스케이프가 없다),
// 여러 줄 문자열(삼중 따옴표·백틱)이 아니면 줄 끝에서 멈춘다.
function codeStringEnd(code, i, quote, rules) {
  const multiline = quote.length === 3 || quote === "`";
  const escape = quote === rules.raw ? "" : rules.escape || "\\";
  let j = i + quote.length;
  while (j < code.length) {
    if (escape && code[j] === escape) j += 2;
    else if (code.startsWith(quote, j)) return j + quote.length;
    else if (code[j] === "\n" && !multiline) return j;
    else j++;
  }
  return code.length;
}

// i에서 시작하는 조각 하나: { type: "comment" | "string" | "number" | "keyword" | "", end }. type이 ""이면 칠하지 않는다.
// 마크업은 태그 안(scan.inTag)에서만 문자열·숫자·낱말을 본다. 태그 밖의 글(따옴표·숫자)은 칠하지 않는다.
function codeTokenAt(scan, i) {
  const { code, rules } = scan;
  if (rules.markup && !scan.inTag && !code.startsWith("<!--", i)) {
    scan.inTag = code[i] === "<" && /[A-Za-z/?!]/.test(code[i + 1] || "");
    const next = code.indexOf("<", i + 1);
    return { type: "", end: scan.inTag ? i + 1 : next < 0 ? code.length : next };
  }
  if (rules.line.some((start) => code.startsWith(start, i)) && (!rules.spaced || i === 0 || /[\s;&|(]/.test(code[i - 1]))) {
    const lineEnd = code.indexOf("\n", i);
    return { type: "comment", end: lineEnd < 0 ? code.length : lineEnd };
  }
  if (rules.block && code.startsWith(rules.block[0], i)) {
    const close = code.indexOf(rules.block[1], i + rules.block[0].length);
    return { type: "comment", end: close < 0 ? code.length : close + rules.block[1].length };
  }
  const quote = rules.quotes.find((open) => code.startsWith(open, i));
  if (quote) return { type: "string", end: codeStringEnd(code, i, quote, rules) };
  const number = codeMatchAt(scan.number, code, i);
  if (number) return { type: "number", end: i + number.length };
  const word = codeMatchAt(scan.word, code, i);
  if (word) {
    const tagName = rules.markup && /<[/?!]?$/.test(code.slice(Math.max(0, i - 2), i));
    const keyword = tagName || scan.keywords.has(rules.ci ? word.toLowerCase() : word);
    return { type: keyword ? "keyword" : word[0] === "#" ? "number" : "", end: i + word.length };
  }
  if (code[i] === ">") scan.inTag = false;
  return { type: "", end: i + 1 };
}

// code를 [{ type, text }]로 나눈다. 이은 글은 항상 원문이고, 이웃한 조각은 종류가 다르다. 모르는 언어나 긴 코드는 조각 하나(칠하지 않음).
function highlightCode(code, lang) {
  const rules = codeLanguageRules(lang);
  // 3만 자를 넘는 코드는 칠하지 않는다(조각마다 노드를 만들어 화면이 무거워진다).
  if (!rules || code.length > 30000) return [{ type: "", text: code }];
  const scan = {
    code,
    rules,
    inTag: false,
    keywords: new Set(rules.keywords.split(" ")),
    word: new RegExp(rules.word || "[A-Za-z_$][\\w$]*", "y"),
    number: /0[xX][\da-fA-F_]+|\d[\d_]*(?:\.\d+)?(?:[eE][+-]?\d+)?[A-Za-z%]*/y,
  };
  const parts = [];
  for (let i = 0; i < code.length;) {
    const { type, end } = codeTokenAt(scan, i);
    const last = parts[parts.length - 1];
    if (last && last.type === type) last.text += code.slice(i, end);
    else parts.push({ type, text: code.slice(i, end) });
    i = end;
  }
  return parts;
}

// 칠한 조각만 span.syn-<종류>로 만들고 나머지는 글 노드로 둔다. 글은 글 노드·textContent로만 넣어 HTML로 해석되지 않는다.
function appendHighlightedCode(target, code, lang) {
  for (const part of highlightCode(code, lang)) {
    if (!part.type) {
      target.append(document.createTextNode(part.text));
      continue;
    }
    const span = document.createElement("span");
    span.className = "syn-" + part.type;
    span.textContent = part.text;
    target.append(span);
  }
}
