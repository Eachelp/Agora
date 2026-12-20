"use strict";

// 방을 Markdown 글로 만든다. 메시지는 원문 그대로 두고(이미 걷힌 제어 줄은 기록에 없다), 토론 시작·끝, 지휘 단계 같은
// 상태 줄은 `> ` 한 줄로 적는다. 첨부는 파일 이름만 싣고, 실행 로그·기억·승인 대기 카드는 넣지 않는다.
// 머리·시간 꼴의 틀은 CodePet src/chat/chat-export.js (0954842), MIT에서 가져왔다.

const MAX_FILE_BASE = 100;
const MAX_FAILURE_LINE = 200;

const pad = (value) => String(value).padStart(2, "0");
const oneLine = (value) => String(value || "").replace(/\s+/g, " ").trim();

function dateOf(ts) {
  const date = new Date(ts);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function timeOf(ts) {
  const date = new Date(Number(ts));
  return Number.isFinite(date.getTime()) ? `${dateOf(date)} ${pad(date.getHours())}:${pad(date.getMinutes())}` : "시간 미상";
}

// <방 제목>-<YYYY-MM-DD>.md. 파일 이름에 못 쓰는 글자는 바꾼다. 날짜가 붙으니 점 없는 제목(CON)은 Windows 예약 이름이 되지 않고,
// 첫 점 앞이 예약 이름인 제목(CON.txt)은 밑줄을 앞에 붙인다(Windows는 첫 점 앞을 장치 이름으로 본다).
const RESERVED_BASE = /^(?:con|prn|aux|nul|com\d|lpt\d)\./i;

function exportFileName(title, ts) {
  const base = Array.from(oneLine(title).replace(/[\u0000-\u001f<>:"/\\|?*]/g, "-").replace(/^[. ]+|[. ]+$/g, ""))
    .slice(0, MAX_FILE_BASE).join("").replace(/[. ]+$/, "");
  return `${RESERVED_BASE.test(base) ? "_" : ""}${base || "채팅"}-${dateOf(ts)}.md`;
}

function formatRoomMarkdown({ title, projectName, agents, messages, exportedAt }) {
  const byId = new Map((agents || []).map((agent) => [agent.id, agent]));
  const label = (id) => (byId.has(id) ? `${byId.get(id).name} (@${id})` : `@${id}`);
  const spoke = new Set(messages.filter((message) => message.authorType === "agent").map((message) => message.author));
  const participants = (agents || [])
    .filter((agent) => (agent.available && agent.enabled) || spoke.has(agent.id))
    .map((agent) => label(agent.id));

  const head = [
    ...(projectName ? [`- 프로젝트: ${projectName}`] : []),
    `- 내보낸 날짜: ${dateOf(exportedAt)}`,
    `- 참가자: ${["나", ...participants].join(", ")}`,
  ].join("\n");

  const blocks = [];
  for (const message of messages) {
    const text = String(message.text || "").replace(/^(?:[ \t]*\n)+/, "").trimEnd();
    if (message.authorType === "system") {
      if (text) blocks.push(`> ${oneLine(text)}`);
    } else if (message.error) {
      const reason = oneLine(text);
      const shown = reason.length > MAX_FAILURE_LINE ? `${reason.slice(0, MAX_FAILURE_LINE)}…` : reason;
      blocks.push(`> ${label(message.author)} 응답 실패: ${shown}`);
    } else {
      const names = (message.attachments || []).map((attachment) => oneLine(attachment.name)).filter(Boolean);
      if (!text.trim() && names.length === 0) continue;
      const who = message.authorType === "user" ? "나" : label(message.author);
      const summary = message.discussionSummary ? (message.discussionSummary.record ? " · 토론 기록" : " · 토론 종합") : "";
      blocks.push([`### ${who} · ${timeOf(message.ts)}${summary}`, text.trim() ? text : null, names.length ? `첨부: ${names.join(", ")}` : null]
        .filter((part) => part !== null).join("\n\n"));
    }
  }
  return `${[`# ${oneLine(title) || "채팅"}`, head, "---", ...(blocks.length ? blocks : ["_메시지가 없습니다._"])].join("\n\n")}\n`;
}

module.exports = { formatRoomMarkdown, exportFileName };
