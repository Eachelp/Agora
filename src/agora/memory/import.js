"use strict";

// Memory Bank(.md) 들여오기(설계 10절). 닻 하나가 항목 하나다. 원래 파일은 읽지도 고치지도 않고 글만 받는다.
const { chunkText, scopeOf } = require("./store");

// memory-store.js의 append가 쓰는 닻 줄. 줄 전체가 이 꼴이고 바로 위 줄이 `## `일 때만 닻이다. 검증 여부(셋째 칸)는 보지 않는다.
const ANCHOR = /^\s*<!-- agora-memory-entry: (.+?) \| (사람이 추가|기록관 초안) \| (?:검증됨|검토 필요) \| (\S+) -->\s*$/;
const DEFAULT_TITLES = new Set(["사람이 추가한 기록", "기록관 요약 초안", "토론 요약 초안"]);

// 본문은 닻 다음 줄부터 다음 닻 바로 위의 `## ` 줄 앞까지다. 요약 본문에 `## ` 제목이 있을 수 있어 "다음 `## `"에서 끊지 않는다.
function parseEntries(markdown) {
  const lines = markdown.split(/\r?\n/);
  const anchors = [];
  lines.forEach((line, at) => {
    const found = at > 0 && lines[at - 1].startsWith("## ") && ANCHOR.exec(line);
    if (found) anchors.push({ at, id: found[1], human: found[2] === "사람이 추가", iso: found[3] });
  });
  return anchors.map((anchor, i) => ({
    ...anchor,
    title: lines[anchor.at - 1].slice(3).trim(),
    body: lines.slice(anchor.at + 1, i + 1 < anchors.length ? anchors[i + 1].at - 1 : lines.length).join("\n").trim(),
  }));
}

// 새 항목만 들여오고 { imported: 새 항목 수 }를 돌려준다. 처리한 entryId는 import 줄로 남아 완전히 지운 뒤에도 다시 들어오지 않는다.
// projectId가 없으면(미분류) 들여오지 않는다. scopeOf(null)은 개인 범위라 여기서 막는다.
function importMemoryBank(store, { projectId, markdown, file }) {
  const scope = projectId && scopeOf(projectId);
  if (!scope) return { imported: 0 };
  const done = store.importedEntryIds(scope);
  const fresh = parseEntries(markdown).filter((entry) => !done.has(entry.id));
  for (const entry of fresh) {
    const text = DEFAULT_TITLES.has(entry.title) ? entry.body : `${entry.title}: ${entry.body}`;
    // createdAt은 원래 시각, updatedAt은 지금이라 몇 달 전 요약도 들여오자마자 잠들지 않는다(7절).
    for (const piece of chunkText(text)) {
      store.add(scope, {
        type: entry.human ? "fact" : "summary",
        trust: entry.human ? "user" : "agent",
        text: piece,
        createdAt: Date.parse(entry.iso),
        source: { sessionId: null, messageId: null, author: "import", file, entryId: entry.id },
      });
    }
  }
  if (fresh.length) store.markImported(scope, file, fresh.map((entry) => entry.id));
  return { imported: fresh.length };
}

module.exports = { importMemoryBank };
