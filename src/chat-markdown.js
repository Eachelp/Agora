// 안전한 마크다운-라이트 토크나이저.
// HTML을 만들지 않고 토큰만 반환합니다. 렌더링은 chat.js가 DOM API(textContent)로만 수행하므로
// 에이전트 출력에 어떤 마크업이 있어도 스크립트/HTML로 해석되지 않습니다.
// 지원: 문단, # 제목, > 인용(안의 목록·제목·중첩 인용), 파이프 표(열 정렬), 순서/비순서 목록(들여 쓴 하위 목록), ```·~~~ 코드 펜스(언어 라벨),
// `인라인 코드`, **굵게**, *기울임*, ~~취소선~~, http(s) 링크, @멘션.
(function attachChatMarkdown(global) {
  // 펜스 앞에는 들여쓰기와 인용 표시(>)가, 여는 줄에는 목록 표시(-, 1.)도 올 수 있습니다(목록·인용 속 코드).
  // 백틱 펜스의 정보 문자열에는 백틱이 없어야 하고(같은 줄에서 닫히면 인라인 코드), ~~~ 펜스는 무엇이든 받습니다.
  // 닫는 줄의 모양은 모두 여는 줄로도 받습니다. 여는 줄을 놓치면 닫는 줄이 거꾸로 펜스를 열어 뒤의 글을 가립니다.
  const FENCE_OPEN = /^((?:[ \t>]|(?:[-*]|\d+[.)])[ \t])*)(`{3,}(?=[^`]*$)|~{3,})(.*)/;
  const FENCE_CLOSE = /^([ \t>]*)(`{3,}|~{3,})\s*$/;
  const MAX_LIST_NUMBER = 99;
  // ponytail: 이보다 깊은 목록은 더 중첩하지 않고 형제 항목으로 폅니다. 단마다 글을 다시 읽는 비용(깊이 × 크기)의 상한입니다.
  const MAX_LIST_DEPTH = 8;
  const LIST_ITEM = /^(\s*)([-*]|\d+[.)])\s+(.*)$/;
  const HEADING = /^(#{1,6})\s+(.*)$/;
  const QUOTE_LINE = /^ {0,3}>[ \t]?(.*)$/;
  // 자동 링크 끝의 문장 부호는 주소가 아니라 문장의 일부입니다.
  const URL_TRAILING_PUNCTUATION = /[.,;:!?。、，！？…]+$/u;

  // opening은 FENCE_OPEN의 결과입니다. 여는 펜스와 같은 글자로 그보다 짧지 않아야 닫힙니다(```` 펜스 안의 ``` 예시는 코드로 남습니다).
  // 여는 줄보다 앞이 긴 줄(더 들여 쓰거나 > 를 붙인 줄)은 코드 속 예시라 닫지 않습니다.
  function closesFence(line, opening) {
    const [, prefix, marker] = FENCE_CLOSE.exec(line) || [];
    const [, openPrefix, openMarker] = opening;
    return Boolean(marker) && marker[0] === openMarker[0] && marker.length >= openMarker.length && prefix.length <= openPrefix.length;
  }

  // 코드 펜스 안의 줄(여닫는 줄 포함)과 `인라인 코드`를 같은 길이의 fill 글자로 가리고 줄바꿈은 그대로 둡니다.
  // 메인의 멘션 호출·제어 줄 판정이 화면(tokenizeBlocks)과 같은 펜스 규칙을 쓰게 하는 함수입니다.
  function maskCode(text, fill) {
    let open = null;
    return String(text || "").split(/(\r?\n)/).map((part, index) => {
      if (index % 2) return part;
      const opening = open ? null : FENCE_OPEN.exec(part);
      const fenced = Boolean(open || opening);
      if (opening) open = opening;
      else if (open && closesFence(part, open)) open = null;
      return fenced ? fill.repeat(part.length) : part;
    }).join("")
      .replace(/`[^`\r\n]*`/g, (match) => fill.repeat(match.length));
  }

  // 파이프 표: 앞뒤 | 는 있어도 없어도 되고, 셀은 | 로 나눕니다.
  // \| 와 인라인 코드(닫는 백틱이 있을 때) 속 | 는 칸을 나누지 않습니다.
  function splitRow(line) {
    let body = line.trim();
    if (body.startsWith("|")) body = body.slice(1);
    if (body.endsWith("|") && !body.endsWith("\\|")) body = body.slice(0, -1);
    const cells = [];
    let cell = "";
    let inCode = false;
    for (let index = 0; index < body.length; index += 1) {
      const char = body[index];
      if (char === "\\" && body[index + 1] === "|") {
        cell += "|";
        index += 1;
        continue;
      }
      if (char === "`" && (inCode || body.includes("`", index + 1))) inCode = !inCode;
      if (char === "|" && !inCode) {
        cells.push(cell.trim());
        cell = "";
        continue;
      }
      cell += char;
    }
    cells.push(cell.trim());
    return cells;
  }

  // 구분선(---, :--, --:, :--:)만으로 이뤄진 줄이어야 표로 인정합니다.
  function isTableSeparator(line) {
    if (!line || !line.includes("-")) return false;
    const cells = splitRow(line);
    return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
  }

  // 구분선의 칸마다 열 정렬을 읽습니다. 표기가 없는 열은 빈 값(기본 정렬)입니다.
  function tableAlign(separator) {
    return splitRow(separator).map((cell) => {
      const left = cell.startsWith(":");
      const right = cell.endsWith(":");
      return left && right ? "center" : right ? "right" : left ? "left" : "";
    });
  }
  // URL 본문: 공백과 따옴표류는 제외하되, 파일 이름에 흔한 괄호쌍은 짝이 맞을 때만 허용합니다.
  // (예: .../기업용 인성검사(BFI)_20260812.xlsx)
  const INLINE_PATTERN =
    /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(\[[^\]\n]*\]\((?:https?|file):\/\/(?:[^\s<>"'`\[\]()]|\([^\s()]*\))+\))|((?:https?|file):\/\/(?:[^\s<>"'`\[\]()]|\([^\s()]*\))+)|(@[\p{L}\p{N}_-]+)/gu;
  // $…$ 한 줄 수식. 금액·셸 변수와 헷갈리지 않게 여는 $ 뒤와 닫는 $ 앞은 공백이 아니고, 바깥쪽에 영문·숫자·$가 붙지 않아야 합니다
  // ("$100 and $200", "$HOME/$USER", "$rev와 $foo"는 글로 남고, "$x$는"처럼 한글 조사가 붙는 것은 수식입니다).
  const DOLLAR_MATH = /(?<![A-Za-z0-9_\\$])\$(?![\s$])((?:\\[^\n]|[^$\\\n`])+?)(?<!\s)\$(?![A-Za-z0-9_$])/g;
  // 화면과 서식 없는 복사(stripMarkdown)가 함께 쓰는 한 줄 수식 규칙입니다.
  const INLINE_MATH = new RegExp(`\\$\\$[^\\n]+?\\$\\$|\\\\\\([^\\n]+?\\\\\\)|\\\\\\[[^\\n]+?\\\\\\]|${DOLLAR_MATH.source}`, "g");
  // 여러 줄 수식의 여는 줄과 닫는 표시.
  const MATH_BLOCK_OPEN = /^\s*(?:\$\$(?!.*\$\$)|\\\[(?!.*\\\]))/;
  // 사용자가 쓴 글(tokenizeMentions)은 위 패턴만 씁니다. 에이전트 답은 *기울임*·~~취소선~~을 더해 읽습니다.
  // 기울임은 서식 없이 복사(stripMarkdown)와 같은 낱말 경계 규칙입니다: 2*3*4, a*b*c, x * y * z 의 *는 서식이 아니고
  // _밑줄_은 파일 이름·식별자(my_var_name)와 구별되지 않아 읽지 않습니다.
  // 취소선은 안쪽 가장자리가 공백이면 서식이 아닙니다(한국어 늘임표 "좋아요~~ 그럼~~").
  // 한 줄 안의 수식(INLINE_MATH)은 마지막 대안이 통째로 삼킵니다. 안의 ^*(켤레)를 기울임으로
  // 읽어 <em>이 글 노드를 가르면 KaTeX가 구분자를 찾지 못합니다. 삼킨 구간은 토큰으로 만들지 않고 글 조각에 그대로 남깁니다.
  const FORMAT_PATTERN = new RegExp(
    `${INLINE_PATTERN.source}|(?<![\\p{L}\\p{N}*])\\*(?=\\S)([^*\\n]+?)(?<=\\S)\\*(?![\\p{L}\\p{N}*])|~~(?=\\S)([^~\\n]+?)(?<=\\S)~~|(${INLINE_MATH.source})`,
    "gu"
  );

  // 퍼센트 인코딩된 한글 경로(%EB%82%B4…)를 그대로 두면 사람이 읽을 수 없습니다.
  function decodeUrlText(value) {
    const text = String(value || "");
    try {
      return decodeURIComponent(text);
    } catch {
      // 잘린 URL 등 디코딩할 수 없는 입력은 원문을 지킵니다.
    }
    try {
      return decodeURI(text);
    } catch {
      return text;
    }
  }

  function fileNameFromPath(path) {
    const parts = String(path).split(/[\\/]/).filter(Boolean);
    return parts[parts.length - 1] || String(path);
  }

  // file://은 링크(이동 가능)로 만들지 않습니다. 별도 토큰으로 넘겨 renderer가
  // 이동하지 않는 칩으로만 그리게 합니다. http(s)만 link 토큰이 됩니다.
  function makeUrlToken(href, label) {
    if (/^file:\/\//i.test(href)) {
      // file:///C:/a는 드라이브 앞의 /만 떼어 C:/a로, file:///home/u/a는 /home/u/a로 둔다.
      const path = decodeUrlText(href.replace(/^file:\/\/(?:\/(?=[A-Za-z]:))?/i, ""));
      return { type: "file", href, path, text: label || fileNameFromPath(path) };
    }
    return { type: "link", href, text: label || href };
  }

  function tokenizeInline(text) {
    const source = String(text || "");
    const tokens = [];
    let lastIndex = 0;
    for (const match of source.matchAll(FORMAT_PATTERN)) {
      if (match[8]) continue; // 수식: lastIndex를 두어 앞뒤 글과 한 조각으로 잇는다.
      if (match.index > lastIndex) {
        tokens.push({ type: "text", text: source.slice(lastIndex, match.index) });
      }
      const [full, code, bold, markdownLink, link, mention, italic, strike] = match;
      let consumed = full;
      if (code) tokens.push({ type: "code", text: code.slice(1, -1) });
      else if (bold) tokens.push({ type: "bold", text: bold.slice(2, -2) });
      else if (italic) tokens.push({ type: "italic", text: italic });
      else if (strike) tokens.push({ type: "strike", text: strike });
      else if (markdownLink) {
        // [제목](주소) — 에이전트가 습관적으로 쓰는 문법인데 지금까지는 원문 그대로 보였습니다.
        const split = markdownLink.lastIndexOf("](");
        tokens.push(makeUrlToken(
          markdownLink.slice(split + 2, -1),
          markdownLink.slice(1, split)
        ));
      }
      else if (link) {
        // 떼어 낸 끝 부호는 다음 글 조각에 그대로 남습니다.
        consumed = link.replace(URL_TRAILING_PUNCTUATION, "");
        tokens.push(makeUrlToken(consumed, ""));
      }
      else if (mention) tokens.push({ type: "mention", text: mention });
      lastIndex = match.index + consumed.length;
    }
    if (lastIndex < source.length) {
      tokens.push({ type: "text", text: source.slice(lastIndex) });
    }
    return tokens;
  }

  // 사용자가 쓴 글은 서식을 해석하지 않는다. 멘션만 골라내고 나머지(**, 백틱, 링크 주소, 파일 경로 포함)는
  // 쓴 그대로 text 토큰에 둔다. 코드·링크 안의 @는 멘션이 아니므로 INLINE_PATTERN이 먼저 삼키게 둔다.
  function tokenizeMentions(text) {
    const source = String(text || "");
    const tokens = [];
    let lastIndex = 0;
    for (const match of source.matchAll(INLINE_PATTERN)) {
      if (!match[5]) continue;
      if (match.index > lastIndex) tokens.push({ type: "text", text: source.slice(lastIndex, match.index) });
      tokens.push({ type: "mention", text: match[5] });
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < source.length) tokens.push({ type: "text", text: source.slice(lastIndex) });
    return tokens;
  }

  // KaTeX(auto-render)는 $…$를 이 규칙 없이 짝지으므로, 화면은 수식으로 읽은 것만 \(…\)로 바꿔 넘깁니다.
  function dollarMathToParens(text) {
    return String(text || "").replace(DOLLAR_MATH, "\\($1\\)");
  }

  // 여러 줄 수식($$ 또는 \[ 로 열어 뒤의 줄에서 닫는 것)이 끝나는 줄 번호. 빈 줄이나 글 끝까지 안 닫히면 -1(보통 글)입니다.
  function mathBlockEnd(lines, start) {
    if (!MATH_BLOCK_OPEN.test(lines[start])) return -1;
    const closing = lines[start].trim().startsWith("$$") ? "$$" : "\\]";
    for (let index = start + 1; index < lines.length && lines[index].trim(); index += 1) {
      if (lines[index].includes(closing)) return lines[index].trimEnd().endsWith(closing) ? index : -1;
    }
    return -1;
  }

  function tokenizeBlocks(text, depth = 0) {
    const lines = String(text || "").split(/\r?\n/);
    const blocks = [];
    let paragraph = [];
    let index = 0;

    const flushParagraph = () => {
      if (paragraph.length === 0) return;
      blocks.push({ type: "paragraph", lines: paragraph.map(tokenizeInline) });
      paragraph = [];
    };

    while (index < lines.length) {
      const line = lines[index];
      const fenceMatch = line.match(FENCE_OPEN);
      if (fenceMatch) {
        flushParagraph();
        const [, prefix, , info] = fenceMatch;
        const codeLines = [];
        index += 1;
        while (index < lines.length && !closesFence(lines[index], fenceMatch)) {
          // 여는 줄 앞만큼의 들여쓰기는 목록의 들여쓰기라 코드에서 뗍니다.
          codeLines.push(lines[index].slice(Math.min(prefix.length, lines[index].search(/[^ \t]|$/))));
          index += 1;
        }
        index += 1; // 닫는 펜스(또는 EOF) 건너뛰기
        blocks.push({ type: "fence", lang: info.trim().split(/\s+/)[0], code: codeLines.join("\n") });
        continue;
      }

      // 여러 줄 수식은 글 토큰 하나로 둡니다. 줄마다 나누면 <br>이 글 노드를 갈라 KaTeX가 구분자를 찾지 못합니다.
      const mathEnd = mathBlockEnd(lines, index);
      if (mathEnd > 0) {
        flushParagraph();
        blocks.push({ type: "paragraph", lines: [[{ type: "text", text: lines.slice(index, mathEnd + 1).join("\n") }]] });
        index = mathEnd + 1;
        continue;
      }

      // 인용: > 로 시작하는 줄이 이어지는 동안 모아 > 를 뗀 글을 블록으로 다시 읽습니다(안의 목록·제목·중첩 인용).
      // 펜스를 여는 줄('> ```js')은 위의 펜스 규칙이 가져가므로 거기서 끊습니다. 깊이 상한을 넘으면 글로 남습니다.
      if (depth < MAX_LIST_DEPTH && QUOTE_LINE.test(line)) {
        flushParagraph();
        const inner = [];
        while (index < lines.length && !FENCE_OPEN.test(lines[index]) && QUOTE_LINE.test(lines[index])) {
          inner.push(lines[index].match(QUOTE_LINE)[1]);
          index += 1;
        }
        const children = tokenizeBlocks(inner.join("\n"), depth + 1);
        if (children.length > 0) blocks.push({ type: "quote", children });
        continue;
      }

      const headingMatch = line.match(HEADING);
      if (headingMatch) {
        flushParagraph();
        blocks.push({ type: "heading", level: headingMatch[1].length, tokens: tokenizeInline(headingMatch[2]) });
        index += 1;
        continue;
      }

      // 헤더 줄 바로 다음이 구분선이어야 표입니다. 본문에 쓰인 | 를 표로 오인하지 않습니다.
      if (line.includes("|") && !isTableSeparator(line) && isTableSeparator(lines[index + 1])) {
        flushParagraph();
        const header = splitRow(line).map(tokenizeInline);
        const align = tableAlign(lines[index + 1]);
        index += 2;
        const rows = [];
        while (index < lines.length && lines[index].includes("|") && lines[index].trim()) {
          rows.push(splitRow(lines[index]).map(tokenizeInline));
          index += 1;
        }
        blocks.push({ type: "table", align, header, rows });
        continue;
      }

      const listMatch = line.match(LIST_ITEM);
      if (listMatch) {
        flushParagraph();
        const indent = listMatch[1].length;
        const ordered = /^\d/.test(listMatch[2]);
        const items = [];
        const children = []; // 항목마다 그 아래에 들여 쓴 하위 블록
        const rawLines = [];
        const numbers = [];
        // 펜스를 여는 줄('- ```js')은 항목이 아니라 펜스입니다(멘션·제어 줄 가림과 같게).
        const itemOf = (candidate) => (FENCE_OPEN.test(candidate) ? null : candidate.match(LIST_ITEM));
        const deeper = (candidate) => depth < MAX_LIST_DEPTH && (itemOf(candidate)?.[1].length ?? -1) > indent;
        while (index < lines.length) {
          if (deeper(lines[index])) {
            const nested = [];
            while (index < lines.length && deeper(lines[index])) {
              nested.push(lines[index]);
              index += 1;
            }
            children[children.length - 1].push(...tokenizeBlocks(nested.join("\n"), depth + 1));
            continue;
          }
          const itemMatch = itemOf(lines[index]);
          if (!itemMatch || /^\d/.test(itemMatch[2]) !== ordered) break;
          if (ordered) numbers.push(parseInt(itemMatch[2], 10));
          items.push(tokenizeInline(itemMatch[3]));
          children.push([]);
          rawLines.push(lines[index].trim());
          index += 1;
        }
        // 연도 같은 큰 숫자('2026. 10. 10.')는 목록 번호가 아니라 날짜 줄이므로 문단으로 그대로 보여 줍니다.
        // 그 밖의 순서 목록은 원문 번호(start와 numbers)를 함께 넘겨, 3번부터 시작하거나 건너뛰어도 번호가 유지되게 합니다.
        // 날짜 줄 아래 들여 쓴 하위 블록은 그 줄 뒤에 그대로 둡니다.
        if (ordered && numbers.some((number) => number > MAX_LIST_NUMBER)) {
          rawLines.forEach((rawLine, itemIndex) => {
            paragraph.push(rawLine);
            if (children[itemIndex].length === 0) return;
            flushParagraph();
            blocks.push(...children[itemIndex]);
          });
          flushParagraph();
        } else {
          blocks.push(ordered ? { type: "list", ordered, items, children, start: numbers[0], numbers } : { type: "list", ordered, items, children });
        }
        continue;
      }

      if (!line.trim()) {
        flushParagraph();
        index += 1;
        continue;
      }

      paragraph.push(line);
      index += 1;
    }
    flushParagraph();
    return blocks;
  }

  // depth는 하위 목록을 읽는 재귀만 넘긴다. 밖에서는 글만 받는다.
  const api = { maskCode, tokenizeBlocks: (text) => tokenizeBlocks(text), tokenizeInline, tokenizeMentions, dollarMathToParens, INLINE_MATH };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    global.chatMarkdown = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
