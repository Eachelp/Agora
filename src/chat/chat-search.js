"use strict";

// 지난 대화 검색. 색인을 만들지 않고, 방마다 대화 기록(transcript.jsonl)을 끝에서부터 정해진 양만 읽어
// 제목과 메시지 글(사용자·AI 답·토론 결론)을 대소문자 무시 부분 일치로 찾는다. 실행 로그·기억·첨부 내용은 읽지 않는다.
// 끝에서부터 줄을 읽는 reverseLines는 CodePet src/chat/chat-history.js (0954842), MIT에서 가져왔다.
// 찾는 일은 워커 스레드(chat-search-worker.js)에서 한다: 방이 많으면 읽는 양이 커 main이 막힌다.

const fs = require("node:fs");
const path = require("node:path");

const MIN_QUERY = 2;
const MAX_RESULTS = 50;
// 한 방이 결과를 다 차지하면 오래된 방이 가려진다.
const PER_ROOM = 5;
// 방마다 끝에서부터 읽는 양. 이보다 오래된 글은 찾지 않는다.
const ROOM_BYTES = 2 * 1024 * 1024;
const READ_BLOCK = 64 * 1024;
// 결과 목록의 글줄은 두 줄까지 보인다.
const CONTEXT_BEFORE = 24;
const CONTEXT_AFTER = 50;

// 파일 끝에서 줄 단위로 거꾸로 읽는다. UTF-8은 한 줄을 다 모은 뒤에 디코딩한다.
// floor보다 앞은 읽지 않는다: 경계를 걸친 긴 줄은 잘린 채 넘어가 JSON으로 읽히지 않고 건너뛴다.
function* reverseLines(fd, size, floor) {
  let position = size;
  let parts = [];
  while (position > floor) {
    const start = Math.max(floor, position - READ_BLOCK);
    const block = Buffer.allocUnsafe(position - start);
    const read = fs.readSync(fd, block, 0, block.length, start);
    let end = read;
    for (let i = read - 1; i >= 0; i -= 1) {
      if (block[i] !== 10) continue;
      parts.push(block.subarray(i + 1, end));
      yield { raw: Buffer.concat(parts.reverse()), before: start + i + 1 };
      parts = [];
      end = i;
    }
    if (end > 0) parts.push(block.subarray(0, end));
    position = start;
  }
  if (parts.length) yield { raw: Buffer.concat(parts.reverse()), before: floor };
}

const oneLine = (value) => String(value || "").replace(/\s+/g, " ").trim();

function snippetAround(text, at, length) {
  const from = Math.max(0, at - CONTEXT_BEFORE);
  const to = Math.min(text.length, at + length + CONTEXT_AFTER);
  return `${from > 0 ? "…" : ""}${text.slice(from, to)}${to < text.length ? "…" : ""}`;
}

// 찾을 글이 있는 메시지인가: 사용자·AI 답, 그리고 토론 결론(결론 줄은 시스템 메시지에 discussionMeta가 붙는다).
// 오류 답과 그 밖의 시스템 줄("실행이 중단되었습니다" 등)은 글이 아니라 상태다.
function searchableText(event) {
  const message = event?.kind === "message" ? event.message : null;
  if (!message || typeof message !== "object" || message.error || typeof message.text !== "string") return null;
  if (message.authorType === "system" && !message.discussionMeta) return null;
  return message;
}

function searchRoom(room, needle) {
  const hits = [];
  if (room.title && oneLine(room.title).toLowerCase().includes(needle)) {
    hits.push({ sessionId: room.id, title: room.title, snippet: "", ts: room.updatedAt || 0 });
  }
  let fd;
  try {
    fd = fs.openSync(room.file, "r");
  } catch {
    return hits;
  }
  try {
    const size = fs.fstatSync(fd).size;
    for (const entry of reverseLines(fd, size, Math.max(0, size - ROOM_BYTES))) {
      if (hits.length >= PER_ROOM) break;
      let event;
      try { event = JSON.parse(entry.raw.toString("utf8")); } catch { continue; }
      const message = searchableText(event);
      if (!message) continue;
      const text = oneLine(message.text);
      const at = text.toLowerCase().indexOf(needle);
      if (at < 0) continue;
      hits.push({ sessionId: room.id, title: room.title, snippet: snippetAround(text, at, needle.length), ts: Number.isFinite(message.ts) ? message.ts : 0 });
    }
  } finally {
    fs.closeSync(fd);
  }
  return hits;
}

// rooms: [{ id, title, updatedAt, file }]를 보여 줄 순서(최근 갱신 순)로 준다.
function searchTranscripts({ query, rooms }) {
  const needle = oneLine(query).toLowerCase();
  if (needle.length < MIN_QUERY) return [];
  const results = [];
  for (const room of rooms) {
    results.push(...searchRoom(room, needle));
    if (results.length >= MAX_RESULTS) break;
  }
  return results.slice(0, MAX_RESULTS);
}

// ponytail: 질의마다 워커를 새로 띄우고 앞 질의는 끊지 않는다. 한 질의의 읽기 상한은 방 수 x 2MiB. 저장소가 느린 드라이브면 워커가 오래 남는다. 문제가 되면 이전 워커를 끊고 그 약속은 빈 결과로 닫는다(거절하면 렌더러가 오류 알림을 띄운다).
function searchRooms(query, rooms) {
  const { Worker } = require("node:worker_threads");
  return new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, "chat-search-worker.js"), { workerData: { query, rooms } });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) => { if (code !== 0) reject(new Error(`검색 워커가 ${code}로 끝났습니다.`)); });
  });
}

module.exports = { searchTranscripts, searchRooms };
