"use strict";

// 4단계 B의 내보내기(src/chat/chat-export.js): 방을 .md로. 머리에 제목·프로젝트·내보낸 날짜·참가자, 메시지는 원문 그대로,
// 상태 줄은 `> ` 한 줄, 첨부는 파일 이름만. 실행 로그·기억·승인 대기 카드는 넣지 않는다. 파일 이름은 <방 제목>-<YYYY-MM-DD>.md.
const test = require("node:test");
const assert = require("node:assert/strict");
const { formatRoomMarkdown, exportFileName } = require("../src/chat/chat-export");

// 시험 장비의 시간대와 무관하게 로컬 시각으로 만든다.
const at = (hour, minute) => new Date(2026, 11, 20, hour, minute).getTime();
const agents = [
  { id: "claude", name: "Claude", available: true, enabled: true },
  { id: "codex", name: "Codex", available: true, enabled: true },
  { id: "agy", name: "Gemini", available: true, enabled: false },
  { id: "old", name: "옛 참가자", available: false, enabled: true },
];
const render = (messages, extra = {}) => formatRoomMarkdown({ title: "릴리스 논의", projectName: "Agora", agents, messages, exportedAt: at(9, 0), ...extra });

test("머리: 방 제목·프로젝트·내보낸 날짜·참가자(지금 참여 중인 AI와 말한 AI)", () => {
  const md = render([{ authorType: "agent", author: "agy", text: "안녕", ts: at(10, 0) }]);
  assert.equal(md.split("\n").slice(0, 8).join("\n"), [
    "# 릴리스 논의",
    "",
    "- 프로젝트: Agora",
    "- 내보낸 날짜: 2026-12-20",
    "- 참가자: 나, Claude (@claude), Codex (@codex), Gemini (@agy)",
    "",
    "---",
    "",
  ].join("\n"), "꺼진 Gemini도 말했으니 들어간다. 쓸 수 없는 옛 참가자는 말하지 않았으니 빠진다");
  assert.equal(md.endsWith("\n"), true);
  assert.equal(render([], { projectName: "" }).includes("- 프로젝트:"), false, "프로젝트를 모르면 그 줄은 없다");
});

test("메시지: '### 이름 · 시각' 아래 원문을 그대로 둔다(마크다운 기호도 걷지 않는다)", () => {
  const md = render([
    { authorType: "user", author: "user", text: "한 줄\n\n```js\nconst a = 1;\n```", ts: at(14, 3) },
    { authorType: "agent", author: "claude", text: "**굵게** 와 `코드`", ts: at(14, 4) },
    { authorType: "agent", author: "ghost", text: "이름을 모르는 참가자", ts: at(14, 5) },
  ]);
  assert.ok(md.includes("### 나 · 2026-12-20 14:03\n\n한 줄\n\n```js\nconst a = 1;\n```\n\n"));
  assert.ok(md.includes("### Claude (@claude) · 2026-12-20 14:04\n\n**굵게** 와 `코드`\n\n"));
  assert.ok(md.includes("### @ghost · 2026-12-20 14:05\n\n이름을 모르는 참가자\n"));
});

test("첨부는 파일 이름만 적고, 글이 없고 첨부만 있는 메시지도 남긴다", () => {
  const md = render([
    { authorType: "user", author: "user", text: "이 파일 봐 줘", ts: at(10, 0), attachments: [{ name: "보고서.pdf", path: "C:/비밀/보고서.pdf", size: 5 }, { name: "그림.png" }] },
    { authorType: "user", author: "user", text: "", ts: at(10, 1), attachments: [{ name: "또.txt" }] },
  ]);
  assert.ok(md.includes("이 파일 봐 줘\n\n첨부: 보고서.pdf, 그림.png\n"));
  assert.ok(md.includes("### 나 · 2026-12-20 10:01\n\n첨부: 또.txt\n"));
  assert.equal(md.includes("비밀"), false, "경로는 싣지 않는다");
});

test("상태 줄(토론 시작·끝, 지휘 단계)은 `> ` 한 줄이고, 여러 줄이어도 한 줄로 접는다", () => {
  const md = render([
    { authorType: "system", author: "system", text: "자율 토론 시작 · @claude, @codex · 최대 15턴", ts: at(10, 0), discussionStart: { discussionId: "d1" } },
    { authorType: "system", author: "system", text: "지휘 AI가 2단계로 나눴습니다.\n(1/2 읽기)", ts: at(10, 1) },
    { authorType: "system", author: "system", text: "참가자들이 합의해 토론을 마쳤습니다.", ts: at(10, 2), discussionMeta: { discussionId: "d1" } },
  ]);
  assert.ok(md.includes("> 자율 토론 시작 · @claude, @codex · 최대 15턴\n"));
  assert.ok(md.includes("> 지휘 AI가 2단계로 나눴습니다. (1/2 읽기)\n"));
  assert.ok(md.includes("> 참가자들이 합의해 토론을 마쳤습니다.\n"));
  assert.equal(md.includes("### 시스템"), false);
});

test("토론 결론 요약은 그 자리에 두고 머리에 표시를 붙인다", () => {
  const md = render([
    { authorType: "agent", author: "claude", text: "결론은 A입니다.", ts: at(10, 0), discussionSummary: { discussionId: "d1" } },
    { authorType: "agent", author: "codex", text: "기억 초안", ts: at(10, 1), discussionSummary: { discussionId: "d1", record: true } },
  ]);
  assert.ok(md.includes("### Claude (@claude) · 2026-12-20 10:00 · 토론 종합\n\n결론은 A입니다."));
  assert.ok(md.includes("### Codex (@codex) · 2026-12-20 10:01 · 토론 기록\n\n기억 초안"));
});

test("실패한 답은 사유를 한 줄로 줄인 `> ` 줄이고, 비어 있는 메시지는 건너뛴다", () => {
  const long = `토큰 한도 초과\n${"자세한 사유 ".repeat(100)}`;
  const md = render([
    { authorType: "agent", author: "claude", text: long, error: true, ts: at(10, 0), runOutput: "원본 로그" },
    { authorType: "user", author: "user", text: "   ", ts: at(10, 1) },
  ]);
  const line = md.split("\n").find((entry) => entry.startsWith("> Claude (@claude) 응답 실패: "));
  assert.ok(line && line.startsWith("> Claude (@claude) 응답 실패: 토큰 한도 초과 자세한 사유"));
  assert.ok(line.endsWith("…") && line.length < 260);
  assert.equal(md.includes("원본 로그"), false, "실행 로그는 넣지 않는다");
  assert.equal(md.includes("10:01"), false);
});

test("메시지가 없으면 그렇게 적는다", () => {
  assert.ok(render([]).includes("_메시지가 없습니다._"));
});

test("파일 이름: <방 제목>-<YYYY-MM-DD>.md, 못 쓰는 글자는 바꾼다", () => {
  const day = at(9, 0);
  assert.equal(exportFileName("릴리스 논의", day), "릴리스 논의-2026-12-20.md");
  assert.equal(exportFileName('a/b\\c:d*e?f"g<h>i|j', day), "a-b-c-d-e-f-g-h-i-j-2026-12-20.md");
  assert.equal(exportFileName("  .점과 공백.  ", day), "점과 공백-2026-12-20.md");
  assert.equal(exportFileName("", day), "채팅-2026-12-20.md");
  assert.equal(exportFileName("CON", day), "CON-2026-12-20.md", "날짜가 붙어 Windows 예약 이름(CON.md)이 되지 않는다");
  assert.equal(exportFileName("CON.txt", day), "_CON.txt-2026-12-20.md", "첫 점 앞이 예약 이름이면 밑줄을 앞에 붙인다");
  assert.equal(exportFileName("nul.v2", day), "_nul.v2-2026-12-20.md");
  assert.equal(exportFileName("concept.txt", day), "concept.txt-2026-12-20.md", "예약 이름이 아니면 그대로");
  assert.equal(exportFileName("가".repeat(300), day).length, 100 + "-2026-12-20.md".length);
  assert.equal(exportFileName("줄\n바꿈\t탭", day), "줄 바꿈 탭-2026-12-20.md");
});
