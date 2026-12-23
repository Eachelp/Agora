/* global chatMarkdown */
// 메시지 그리기: 말풍선과 본문(마크다운·수식·멘션), 첨부 표시, 시스템 줄 묶기, 대화 목록 다시 그리기.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function renderInlineTokens(container, tokens) {
  for (const token of tokens) {
    if (token.type === "code") {
      const code = document.createElement("code");
      code.className = "inline-code";
      code.textContent = token.text;
      container.append(code);
    } else if (token.type === "bold" || token.type === "italic" || token.type === "strike") {
      const mark = document.createElement({ bold: "strong", italic: "em", strike: "del" }[token.type]);
      mark.textContent = token.text;
      container.append(mark);
    } else if (token.type === "file") {
      // 창은 이동하지 않는다. 누르면 main에 열기를 맡기고(무엇을 어떻게 열지는 chat-links.js가 판정), 오른쪽 클릭·Ctrl+클릭은 경로를 복사한다.
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "file-chip";
      chip.textContent = token.text;
      chip.title = `${token.path}\n클릭하면 열고, 오른쪽 클릭(Ctrl+클릭)하면 경로를 복사합니다`;
      let resetTimer = null;
      const copyPath = async () => {
        try {
          await navigator.clipboard.writeText(token.path);
          chip.textContent = "경로 복사됨";
        } catch {
          chip.textContent = "복사 실패";
        }
        // 연달아 눌러도 원래 라벨은 토큰의 파일 이름이다('경로 복사됨'을 원래 값으로 기억하지 않는다).
        clearTimeout(resetTimer);
        resetTimer = setTimeout(() => {
          chip.textContent = token.text;
        }, 1200);
      };
      chip.addEventListener("click", (event) => {
        if (event.ctrlKey || event.metaKey) copyPath();
        else call(window.chatApi.openFile(token.href));
      });
      chip.addEventListener("contextmenu", copyPath);
      container.append(chip);
    } else if (token.type === "link") {
      const anchor = document.createElement("a");
      anchor.href = token.href;
      anchor.textContent = token.text;
      anchor.rel = "noreferrer noopener";
      // 창은 이동하지 않는다. 왼쪽 클릭만 main에 열기를 맡기고(http·https인지는 main이 판정), 가운데 클릭은 click이 아니라 auxclick으로 와서 따로 막는다.
      anchor.addEventListener("click", (event) => {
        event.preventDefault();
        call(window.chatApi.openLink(token.href));
      });
      anchor.addEventListener("auxclick", (event) => event.preventDefault());
      anchor.title = `${token.href}\n클릭하면 기본 브라우저에서 엽니다`;
      container.append(anchor);
    } else if (token.type === "mention") {
      const span = document.createElement("span");
      span.className = "mention";
      span.textContent = token.text;
      container.append(span);
    } else {
      container.append(document.createTextNode(token.text));
    }
  }
}

// LaTeX 수식을 렌더링합니다. KaTeX 스크립트를 불러오지 못한 예외적인 상황(오프라인 파일
// 손상 등)에서도 채팅 자체는 계속 동작해야 하므로 조용히 건너뜁니다. $...$는 본문의 "$100"류
// 표기와 가려내야 해서 KaTeX 구분자로 넘기지 않고, chat-markdown.js가 수식으로 읽은 것만 \(...\)로 바꿔 둡니다.
function renderMathIfAvailable(container) {
  if (typeof window.renderMathInElement !== "function") return;
  try {
    const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode;
      if (node.data.includes("$") && !node.parentElement?.closest("pre, code")) node.data = chatMarkdown.dollarMathToParens(node.data);
    }
    window.renderMathInElement(container, {
      delimiters: [
        { left: "$$", right: "$$", display: true },
        { left: "\\[", right: "\\]", display: true },
        { left: "\\(", right: "\\)", display: false },
      ],
      throwOnError: false,
      ignoredTags: ["script", "noscript", "style", "textarea", "pre", "code", "option"],
    });
  } catch {
    // 수식을 그리지 못하면 원문 그대로 둔다.
  }
}

function renderRichText(container, text) {
  const blocks = chatMarkdown.tokenizeBlocks(text);
  if (blocks.length === 0) {
    container.textContent = text;
    renderMathIfAvailable(container);
    return;
  }
  renderBlocks(container, blocks);
  renderMathIfAvailable(container);
}

// 목록 항목 아래의 하위 블록도 같은 방법으로 그린다.
function renderBlocks(container, blocks) {
  for (const block of blocks) {
    if (block.type === "fence") {
      const wrap = document.createElement("div");
      wrap.className = "code-block";
      const bar = document.createElement("div");
      bar.className = "code-bar";
      const lang = document.createElement("span");
      lang.textContent = block.lang || "code";
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "code-copy";
      copyBtn.textContent = "복사";
      copyBtn.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(block.code);
          copyBtn.textContent = "복사됨";
          setTimeout(() => {
            copyBtn.textContent = "복사";
          }, 1500);
        } catch {
          // 클립보드에 쓰지 못하면 버튼 글자를 바꾸지 않는다.
        }
      });
      bar.append(lang, copyBtn);
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      appendHighlightedCode(code, block.code, block.lang);
      pre.append(code);
      wrap.append(bar, pre);
      container.append(wrap);
    } else if (block.type === "heading") {
      // 에이전트가 흔히 쓰는 ## 제목. h1~h6을 그대로 만들되 크기는 CSS가 정합니다.
      const heading = document.createElement("h" + block.level);
      heading.className = "md-heading";
      renderInlineTokens(heading, block.tokens);
      container.append(heading);
    } else if (block.type === "table") {
      // 좁은 사이드바/말풍선에서 표가 넘칠 수 있으므로 표만 가로 스크롤합니다.
      const wrap = document.createElement("div");
      wrap.className = "table-wrap";
      const table = document.createElement("table");
      table.className = "md-table";
      // 열 정렬(:--, --:, :-:)은 클래스로 건다. 표기가 없는 열(빈 값)은 기본 정렬이다.
      const alignClass = (column) => (block.align[column] ? `md-align-${block.align[column]}` : "");
      const thead = document.createElement("thead");
      const headRow = document.createElement("tr");
      block.header.forEach((cellTokens, column) => {
        const th = document.createElement("th");
        th.className = alignClass(column);
        renderInlineTokens(th, cellTokens);
        headRow.append(th);
      });
      thead.append(headRow);
      const tbody = document.createElement("tbody");
      for (const rowTokens of block.rows) {
        const tr = document.createElement("tr");
        for (const [column, cellTokens] of rowTokens.entries()) {
          const td = document.createElement("td");
          td.className = alignClass(column);
          renderInlineTokens(td, cellTokens);
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(thead, tbody);
      wrap.append(table);
      container.append(wrap);
    } else if (block.type === "quote") {
      const quote = document.createElement("blockquote");
      quote.className = "md-quote";
      renderBlocks(quote, block.children);
      container.append(quote);
    } else if (block.type === "list") {
      const list = document.createElement(block.ordered ? "ol" : "ul");
      list.className = "md-list";
      if (block.ordered && block.start !== 1) list.start = block.start;
      block.items.forEach((itemTokens, index) => {
        const item = document.createElement("li");
        // 번호가 건너뛰면 원문 번호를 그대로 보여 준다.
        if (block.ordered && block.numbers[index] !== block.start + index) item.value = block.numbers[index];
        renderInlineTokens(item, itemTokens);
        renderBlocks(item, block.children[index]);
        list.append(item);
      });
      container.append(list);
    } else {
      const paragraph = document.createElement("p");
      paragraph.className = "md-paragraph";
      block.lines.forEach((lineTokens, lineIndex) => {
        if (lineIndex > 0) paragraph.append(document.createElement("br"));
        renderInlineTokens(paragraph, lineTokens);
      });
      container.append(paragraph);
    }
  }
}

function renderTextWithMentions(container, text) {
  // 내 말풍선은 쓴 글 그대로 보여 준다(에이전트가 받는 글과 같아야 한다). 멘션만 표시한다.
  renderInlineTokens(container, chatMarkdown.tokenizeMentions(text));
  renderMathIfAvailable(container);
}

// 보낸 글을 쓴 본문과 접어 보낸 붙여넣기 글들로 나눈다. composer.js의 withPastedTexts가 이은 [붙여넣은 글 1], [붙여넣은 글 2] … 머리를
// 차례대로 찾는다. 머리는 저장된 글에 그대로 있으므로 예전 대화도 똑같이 접힌다.
function splitPastedTexts(text) {
  const headAt = (number, from) => {
    const head = `[붙여넣은 글 ${number}]\n`;
    if (from === 0 && text.startsWith(head)) return { at: 0, start: head.length };
    const at = text.indexOf(`\n\n${head}`, from);
    return at < 0 ? null : { at, start: at + 2 + head.length };
  };
  let head = headAt(1, 0);
  if (!head) return { body: text, pastes: [] };
  const body = text.slice(0, head.at);
  const pastes = [];
  while (head) {
    const next = headAt(pastes.length + 2, head.start);
    pastes.push(text.slice(head.start, next ? next.at : text.length));
    head = next;
  }
  return { body, pastes };
}

// 내 말풍선. 접어 보낸 긴 글은 여기서도 칩으로 접어 두고, 누르면 그 자리에 높이가 정해진 상자로 펼치고 다시 누르면 접는다.
function renderUserText(container, text) {
  const { body, pastes } = splitPastedTexts(String(text || ""));
  renderTextWithMentions(container, body);
  pastes.forEach((paste, index) => {
    const row = document.createElement("div");
    row.className = "message-attachments";
    const pill = document.createElement("span");
    pill.className = "attachment-pill is-paste";
    const open = makePasteOpenButton(paste, index, "누르면 펼치거나 접습니다");
    open.setAttribute("aria-expanded", "false");
    const box = document.createElement("div");
    box.className = "pasted-text";
    box.hidden = true;
    open.addEventListener("click", () => {
      // 긴 글은 처음 펼칠 때 그린다.
      if (!box.textContent) renderTextWithMentions(box, paste);
      box.hidden = !box.hidden;
      open.setAttribute("aria-expanded", String(!box.hidden));
    });
    pill.append(open);
    row.append(pill);
    container.append(row, box);
  });
}

// 예전 대화에는 캐릭터 이모티콘 이미지가 섞인 contentParts가 저장되어 있을 수 있습니다.
// 캐릭터 이미지 렌더링은 더 이상 하지 않지만, 텍스트 조각만 이어붙여
// 예전 대화를 열었을 때 내용이 비지 않도록 호환성을 유지합니다.
function renderAgentMessageContent(bubble, message) {
  if (!Array.isArray(message.contentParts)) {
    renderRichText(bubble, message.text);
    return;
  }
  const textParts = message.contentParts.filter((part) => part?.type === "text" && part.text);
  if (textParts.length === 0) {
    renderRichText(bubble, message.text);
    return;
  }
  for (const part of textParts) {
    const segment = document.createElement("div");
    segment.className = "message-text-segment";
    renderRichText(segment, part.text);
    bubble.append(segment);
  }
}

// 그림 대신 확장자를 적는다. 📄/📦 두 가지로는 PDF와 ZIP이 구분되지 않았다.
function makeAttachmentIcon(attachment) {
  const icon = document.createElement("span");
  icon.className = "attachment-icon";
  const extension = /\.([a-z0-9]{1,5})$/i.exec(String(attachment.name || ""))?.[1];
  icon.textContent = extension ? extension.toUpperCase() : attachment.kind === "text" ? "TXT" : "FILE";
  icon.setAttribute("aria-hidden", "true");
  return icon;
}

function makeAttachmentPill(attachment, { removable = false } = {}) {
  const pill = document.createElement("span");
  pill.className = "attachment-pill";
  pill.title = `${attachment.name} · ${attachment.mime} · ${formatBytes(attachment.size)}`;

  if (attachment.kind === "image") {
    const img = document.createElement("img");
    img.className = "attachment-thumb";
    img.alt = attachment.name;
    window.chatApi
      .attachmentsPreview(activeSessionId, attachment.id)
      .then((result) => {
        if (result?.ok && result.dataUrl) {
          img.src = result.dataUrl;
        } else {
          // 큰 이미지는 미리보기가 제한되므로 아이콘으로 대체한다.
          img.replaceWith(makeAttachmentIcon(attachment));
        }
      })
      .catch(() => img.replaceWith(makeAttachmentIcon(attachment)));
    pill.append(img);
  } else {
    pill.append(makeAttachmentIcon(attachment));
  }

  const name = document.createElement("span");
  name.className = "attachment-name";
  name.textContent = attachment.name;
  pill.append(name);

  if (removable) {
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "attachment-remove";
    remove.textContent = "×";
    remove.title = "첨부 제거";
    remove.addEventListener("click", async () => {
      const sessionId = activeSessionId;
      const result = await call(window.chatApi.attachmentsRemove(sessionId, attachment.id));
      if (result && sessionId === activeSessionId) {
        pendingAttachments = result.pendingAttachments || [];
        renderPendingAttachments();
      }
    });
    pill.append(remove);
  }
  return pill;
}

function formatTime(ts) {
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function isNearBottom() {
  return chatScroll.scrollHeight - chatScroll.scrollTop - chatScroll.clientHeight < 80;
}

function scrollToBottom(force = false) {
  if (force || isNearBottom()) chatScroll.scrollTop = chatScroll.scrollHeight;
}

// 마크다운 기호를 걷어내 순수 텍스트로 만듭니다.
// 메모장·메신저처럼 마크다운을 해석하지 않는 곳에 붙여넣기 위한 용도입니다.
function stripMarkdown(text) {
  // 코드와 주소는 바꾸지 않고 그대로 둔다(파일 이름·식별자의 밑줄, 코드의 #·- 가 서식으로 오인되면 값이 틀려진다).
  const kept = [];
  const keep = (value) => `\uE000${kept.push(value) - 1}\uE001`;
  let out = String(text || "");
  out = out.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, code) => keep(code));
  out = out.replace(/`([^`]+)`/g, (_, code) => keep(code));
  // 한 줄 수식도 그대로 둔다(^*가 기울임 기호로 오인되면 식이 틀려진다. chat-markdown.js의 수식 규칙과 같다).
  out = out.replace(chatMarkdown.INLINE_MATH, (math) => keep(math));
  // 이미지 → 대체 텍스트, 링크 → 표시 텍스트만.
  out = out.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  out = out.replace(/(?:https?|file):\/\/[^\s<>"'`]+/g, keep);
  // 제목·인용 기호 제거.
  out = out.replace(/^\s{0,3}#{1,6}\s+/gm, "");
  out = out.replace(/^[ \t]{0,3}(?:>[ \t]?)+/gm, "");
  // 강조 기호 제거. 이 화면이 그리는 서식은 **굵게**·*기울임*·~~취소선~~이라 _밑줄_ 강조는 건드리지 않고(파일 이름·식별자 보호),
  // 단어 안의 *는 곱셈 등일 수 있어 단어 경계에서만 지운다(chat-markdown.js의 기울임 규칙과 같다).
  out = out.replace(/\*\*\*(.+?)\*\*\*/g, "$1");
  out = out.replace(/\*\*(.+?)\*\*/g, "$1");
  out = out.replace(/(?<![\p{L}\p{N}*])\*(?=\S)([^*\n]+?)(?<=\S)\*(?![\p{L}\p{N}*])/gu, "$1");
  out = out.replace(/~~(?=\S)(.+?)(?<=\S)~~/g, "$1");
  // 목록 기호는 가운뎃점으로, 수평선은 제거.
  out = out.replace(/^\s{0,3}[-*+]\s+/gm, "· ");
  out = out.replace(/^\s{0,3}(?:[-*_]\s*){3,}$/gm, "");
  // 표 구분선 제거.
  out = out.replace(/^\s*\|?[\s:|-]+\|[\s:|-]*$/gm, "");
  out = out.replace(/\uE000(\d+)\uE001/g, (_, index) => kept[Number(index)]);
  return out.replace(/\n{3,}/g, "\n\n").trim();
}

// 클릭하면 클립보드에 넣고 잠시 "복사됨"으로 바뀌는 작은 버튼을 만듭니다.
function makeCopyButton(label, title, getText) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "message-copy-button";
  button.textContent = label;
  button.title = title;
  button.addEventListener("click", async (event) => {
    event.stopPropagation();
    const text = getText();
    if (!text) {
      flashNotice("복사할 내용이 없습니다.");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      button.textContent = "복사됨";
      button.classList.add("is-copied");
      setTimeout(() => {
        button.textContent = label;
        button.classList.remove("is-copied");
      }, 1200);
    } catch {
      flashNotice("복사하지 못했습니다.");
    }
  });
  return button;
}

function renderMessage(message) {
  const item = document.createElement("li");
  item.className = "message";

  if (message.authorType === "system") {
    item.classList.add("is-system");
    if (message.error) item.classList.add("is-error");
    // 바로 앞 알림과 같은지 비교하는 열쇠입니다. 오류 여부가 다르면 다른 알림으로 봅니다.
    const discId = message.discussionMeta?.discussionId;
    item.dataset.systemKey = discId ? `disc-${discId}` : `${message.error ? "!" : ""}${message.text}`;
    const bubble = document.createElement("div");
    bubble.className = "bubble";
    const textSpan = document.createElement("span");
    textSpan.textContent = message.text;
    bubble.append(textSpan);

    if (message.discussionMeta && message.discussionMeta.discussionId) {
      const actions = document.createElement("div");
      actions.className = "discussion-summary-actions";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "discussion-summary-button";
      btn.textContent = "결론 종합하기";
      btn.title = "원하는 AI를 선택해 토론 결론을 요약 카드로 정리합니다";
      btn.addEventListener("click", (event) => {
        event.stopPropagation();
        openDiscussionSummaryPopover(btn, message.discussionMeta);
      });
      actions.append(btn);
      bubble.append(actions);
    }
    if (message.limitHandoff) bubble.append(makeLimitHandoffActions(message));
    item.append(bubble);
    return item;
  }

  const isUser = message.authorType === "user";
  if (isUser) item.classList.add("is-user");
  if (message.error) item.classList.add("is-error");

  const agent = isUser ? null : agentById(message.author);
  const name = isUser ? "나" : agent ? agent.name : message.author;
  const color = isUser ? "var(--accent)" : agent ? agent.color : "#52525b";

  const body = document.createElement("div");
  body.className = "body";

  const meta = document.createElement("div");
  meta.className = "meta";
  const nameEl = document.createElement("span");
  nameEl.className = "name";
  const agentMeta = message.agentMeta || {};
  nameEl.textContent = isUser ? name : `${name} (@${message.author})`;
  meta.append(nameEl);

  if (!isUser) {
    // 1. 모델 배지 — 별칭(fable)으로 실행했으면 CLI가 보고한 실제 모델을 함께 적어
    //    "최신"이 지금 어떤 버전인지 보이게 합니다.
    const shownModel = agentMeta.model && agentMeta.model !== "default" ? agentMeta.model : agent?.model;
    if (shownModel) {
      const modelBadge = document.createElement("span");
      modelBadge.className = "meta-pill model-pill";
      const resolved = agentMeta.resolvedModel && agentMeta.resolvedModel !== shownModel
        ? agentMeta.resolvedModel
        : "";
      modelBadge.textContent = resolved ? `${shownModel} · ${resolved}` : shownModel;
      if (resolved) modelBadge.title = `${shownModel} 별칭이 실제로 실행한 모델: ${resolved}`;
      meta.append(modelBadge);
    }

    // 2. 노력/속도 배지
    const shownEffort = agentMeta.effort && agentMeta.effort !== "default" ? agentMeta.effort : agent?.effort;
    if (shownEffort) {
      const effortBadge = document.createElement("span");
      effortBadge.className = "meta-pill effort-pill";
      effortBadge.textContent = effortLabel(shownEffort);
      meta.append(effortBadge);
    }

    // 3. 토론 결론 종합 배지
    const summaryMeta = message.discussionSummary || agentMeta.discussionSummary;
    if (summaryMeta) {
      const summaryBadge = document.createElement("span");
      summaryBadge.className = "role-badge role-discussion-summary";
      summaryBadge.textContent = summaryMeta.record ? "토론 기록" : "토론 종합";
      summaryBadge.title = summaryMeta.record
        ? "토론 내용을 프로젝트 기억 초안으로 남긴 기록입니다"
        : "이전 토론을 종합한 요약 카드입니다";
      meta.append(summaryBadge);
    }

    if (message.simplifyMeta || agentMeta.simplifyMeta) {
      const simplifyBadge = document.createElement("span");
      simplifyBadge.className = "role-badge role-simplify-summary";
      simplifyBadge.textContent = "쉬운 설명";
      simplifyBadge.title = "복잡한 기술 용어를 비개발자도 이해하기 쉬운 말로 깔끔하게 풀어주는 요약본입니다";
      meta.append(simplifyBadge);
    }
  }

  const timeEl = document.createElement("span");
  timeEl.className = "meta-time";
  timeEl.textContent = formatTime(message.ts);
  meta.append(timeEl);

  const bubble = document.createElement("div");
  bubble.className = "bubble";
  if (message.error) {
    renderFailedMessage(bubble, message);
  } else if (isUser) {
    renderUserText(bubble, message.text);
  } else {
    bubble.classList.add("is-rich");
    renderAgentMessageContent(bubble, message);
  }

  if (Array.isArray(message.attachments) && message.attachments.length > 0) {
    const attachWrap = document.createElement("div");
    attachWrap.className = "message-attachments";
    for (const attachment of message.attachments) {
      attachWrap.append(makeAttachmentPill(attachment));
    }
    bubble.append(attachWrap);
  }
  if (isUser && message.skills?.length > 0) bubble.append(makeSkillChips(message.skills));

  // 사용량(Usage) 표기: 토큰 사용량 정보가 제공된 경우 노출합니다.
  const usage = message.usage || agentMeta.usage || message.runOutput?.usage;
  if (usage && (usage.promptTokens || usage.completionTokens || usage.totalTokens)) {
    const usageEl = document.createElement("div");
    usageEl.className = "message-usage";
    const prompt = usage.promptTokens ? `입력 ${usage.promptTokens.toLocaleString()}` : "";
    const completion = usage.completionTokens ? `출력 ${usage.completionTokens.toLocaleString()}` : "";
    const total = usage.totalTokens ? `합계 ${usage.totalTokens.toLocaleString()}` : "";
    const details = [prompt, completion, total].filter(Boolean).join(" · ");
    usageEl.textContent = `토큰 ${details}`;
    bubble.append(usageEl);
  }

  // 전달 배지: 일부 첨부가 이 에이전트로 전달되지 못한 경우 표시
  if (Array.isArray(message.deliveries)) {
    const failed = message.deliveries.filter((delivery) => delivery.method === "unsupported");
    if (failed.length > 0) {
      const badge = document.createElement("div");
      badge.className = "delivery-badge";
      badge.textContent = `첨부 ${failed.length}개는 이 에이전트에 전달되지 않았습니다`;
      bubble.append(badge);
    }
  }

  body.append(meta, bubble);

  // 메시지 하단 액션 줄. AI 답에는 복사 2종·쉽게 설명·전달을 두고, 기억하기는 사용자 말에도 둔다
  // (선호·결정은 사용자 말에서 나온다).
  const actions = document.createElement("div");
  actions.className = "message-actions";

  // 전달(Handoff) 버튼: 다른 AI가 보낸 에이전트 메시지를 다른 에이전트에게 이어서 전달합니다.
  if (!isUser && message.id) {
    // 복사 버튼 2종: 마크다운 원본(옵시디언/노션용)과 서식 없는 순수 텍스트(메모장/메신저용).
    const copyMarkdownBtn = makeCopyButton("복사", "마크다운 원본 그대로 복사", () => message.text || "");
    const copyPlainBtn = makeCopyButton("서식 없이 복사", "굵게·제목 등 기호를 걷어낸 순수 텍스트로 복사", () =>
      stripMarkdown(message.text || "")
    );
    actions.append(copyMarkdownBtn, copyPlainBtn);

    // 쉽게 설명 독립 버튼: 원문 작성 에이전트를 기본 대상으로 즉시 실행
    const simplifyBtn = document.createElement("button");
    simplifyBtn.type = "button";
    simplifyBtn.className = "message-simplify-button";
    simplifyBtn.textContent = "쉽게 설명";
    // 같은 저자 + 같은 모델 고정 계약: 원문 작성 에이전트만 수행할 수 있고
    // 다른 에이전트로 대체하지 않습니다. 실제 구체적 모델 정보가 없거나 사용할 수 없으면 버튼을 비활성화합니다.
    const simplifyAuthor = agentById(message.author);
    const simplifyModel =
      message.agentMeta?.resolvedModel ||
      (message.agentMeta?.model && message.agentMeta.model !== "default"
        ? message.agentMeta.model
        : null);
    const simplifyBlock = chatOnlyBlock(message.author);
    const simplifyAuthorUsable = Boolean(
      simplifyAuthor && simplifyAuthor.available && simplifyAuthor.enabled !== false && simplifyModel && !simplifyBlock
    );
    simplifyBtn.title = !simplifyModel
      ? "원문 작성 당시 실제 모델을 확인할 수 없어 쉽게 설명을 실행할 수 없습니다"
      : simplifyBlock
        ? simplifyBlock.reason
        : simplifyAuthorUsable
          ? "원문을 작성한 에이전트가 같은 모델로 알기 쉽게 다시 설명합니다"
          : "원문을 작성한 에이전트를 사용할 수 없어 쉽게 설명을 실행할 수 없습니다";
    if (!simplifyAuthorUsable) {
      simplifyBtn.disabled = true;
      simplifyBtn.classList.add("is-disabled");
    }
    simplifyBtn.addEventListener("click", async (event) => {
      event.stopPropagation();
      // fallback 금지: 원문 작성 에이전트나 실제 모델 정보를 쓸 수 없으면 실행하지 않습니다.
      const target = agentById(message.author);
      const targetModel =
        message.agentMeta?.resolvedModel ||
        (message.agentMeta?.model && message.agentMeta.model !== "default"
          ? message.agentMeta.model
          : null);
      const simplifyBlock = chatOnlyBlock(message.author);
      if (!target || !target.available || target.enabled === false || !targetModel || simplifyBlock) {
        flashNotice(simplifyBlock?.reason || "원문 작성 에이전트나 실제 모델 정보를 확인할 수 없어 쉽게 설명을 실행할 수 없습니다.");
        return;
      }
      await call(window.chatApi.handoffMessage(sessionMeta?.id, target.id, message.id, "SIMPLIFY_SELF"));
    });
    actions.append(simplifyBtn);

    const handoffBtn = document.createElement("button");
    handoffBtn.type = "button";
    handoffBtn.className = "message-handoff-button";
    handoffBtn.title = "이 메시지를 다른 AI에게 전달";
    handoffBtn.textContent = "다른 AI에게 전달";
    handoffBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      openHandoffPopover(handoffBtn, message.id, message.author);
    });
    actions.append(handoffBtn);
    body.append(actions);
  }

  // 기억하기. 오류 메시지는 기억할 내용이 아니라 뺀다. 이 프로젝트의 기억 방식이 끔이 아닐 때만 보인다(목록의 is-memory와 CSS).
  if (message.id && !message.error) {
    const rememberBtn = document.createElement("button");
    rememberBtn.type = "button";
    rememberBtn.className = "message-remember-button";
    rememberBtn.title = "이 메시지를 다듬어 기억으로 저장";
    rememberBtn.textContent = "기억하기";
    rememberBtn.addEventListener("click", (event) => {
      event.stopPropagation();
      openBuiltinRememberPopover(rememberBtn, message);
    });
    actions.append(rememberBtn, makeMessageMenuButton(message));
    // AI 답의 동작 줄은 위에서 붙였고, 사용자 말에는 기억하기·⋯ 메뉴만 있는 줄을 여기서 붙인다.
    if (isUser) body.append(actions);
  }

  if (!isUser) {
    const avatar = makeAgentAvatar(agent || { id: message.author, name, color });
    item.append(avatar, body);
  } else {
    item.append(body);
  }
  return item;
}

// 같은 시스템 알림이 연달아 오면 줄을 늘리지 않고 횟수만 올립니다.
// (같은 안내가 반복되면 똑같은 문장이 화면을 채웁니다)
function mergeIntoPreviousSystem(item) {
  if (!item.classList.contains("is-system")) return false;
  if (item.querySelector(".discussion-summary-button")) return false;
  const last = messageList.lastElementChild;
  if (!last || !last.classList.contains("is-system")) return false;
  if (last.querySelector(".discussion-summary-button")) return false;
  if (last.dataset.systemKey !== item.dataset.systemKey) return false;

  const count = Number(last.dataset.systemCount || "1") + 1;
  last.dataset.systemCount = String(count);
  let badge = last.querySelector(".system-count");
  if (!badge) {
    badge = document.createElement("span");
    badge.className = "system-count";
    last.querySelector(".bubble").append(badge);
  }
  badge.textContent = `×${count}`;
  return true;
}

function trailingSystemRun() {
  const run = [];
  let cursor = messageList.lastElementChild;
  while (cursor && cursor.classList.contains("is-system")) {
    if (cursor.querySelector(".discussion-summary-button")) break;
    if (cursor !== systemToggle) run.unshift(cursor);
    cursor = cursor.previousElementSibling;
  }
  return run;
}

// 알림 묶음이 끝나도(뒤에 다른 메시지가 붙어도) 그 묶음의 토글은 남는다. 그래서 모든 토글의 글자를 함께 맞춘다.
function updateSystemToggleLabel() {
  const expanded = messageList.classList.contains("show-system-history");
  for (const toggle of messageList.querySelectorAll(".system-toggle")) {
    toggle.querySelector(".system-toggle-button").textContent = expanded
      ? "이전 알림 접기"
      : `이전 알림 ${toggle.dataset.hiddenCount}개 보기`;
  }
}

function syncSystemRun() {
  if (systemToggle && !systemToggle.isConnected) systemToggle = null;

  const run = trailingSystemRun();
  // 끝이 알림이 아니면 앞 묶음은 이미 끝났다. 접힌 알림은 그 묶음의 토글로 계속 펼칠 수 있어야 하므로
  // 토글과 접힘은 그대로 두고, 다음 묶음이 새 토글을 만들도록 놓아 준다.
  if (run.length === 0) {
    systemToggle = null;
    return;
  }
  const hiddenCount = Math.max(0, run.length - SYSTEM_RUN_VISIBLE);
  run.forEach((item, index) => item.classList.toggle("is-collapsed", index < hiddenCount));

  if (hiddenCount === 0) {
    if (systemToggle) systemToggle.remove();
    systemToggle = null;
    return;
  }

  if (!systemToggle) {
    systemToggle = document.createElement("li");
    systemToggle.className = "message is-system system-toggle";
    const button = document.createElement("button");
    button.type = "button";
    button.className = "system-toggle-button";
    button.addEventListener("click", () => {
      messageList.classList.toggle("show-system-history");
      updateSystemToggleLabel();
    });
    systemToggle.append(button);
  }
  systemToggle.dataset.hiddenCount = String(hiddenCount);
  run[0].before(systemToggle);
  updateSystemToggleLabel();
}

function appendMessageItem(item) {
  if (mergeIntoPreviousSystem(item)) {
    syncSystemRun();
    return;
  }
  messageList.append(item);
  syncSystemRun();
}

function appendMessage(message) {
  const stick = isNearBottom();
  // 같은 runId의 라이브 초안이 있으면 정식 메시지로 대체합니다. 그 실행의 작업 단계는 접어서 답 위에 남긴다.
  let doneSteps = null;
  if (message.runId && liveRuns.has(message.runId)) {
    const live = liveRuns.get(message.runId);
    doneSteps = makeDoneSteps(live);
    live.item.remove();
    liveRuns.delete(message.runId);
  }
  chatMessages.push(message);
  const item = renderMessage(message);
  if (doneSteps) item.querySelector(".body").insertBefore(doneSteps, item.querySelector(".bubble"));
  appendMessageItem(item);
  scrollToBottom(stick || message.authorType === "user");
}

function renderAllMessages(messages) {
  messageList.textContent = "";
  liveRuns.clear();
  chatMessages = [...(messages || [])];
  systemToggle = null;
  messageList.classList.remove("show-system-history");
  for (const message of chatMessages) {
    appendMessageItem(renderMessage(message));
  }
}
