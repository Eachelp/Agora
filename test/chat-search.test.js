"use strict";

// 4단계 B의 검색(src/chat/chat-search.js): 색인 없이 방마다 대화 기록을 끝에서부터 정해진 양만 읽어
// 제목과 메시지 글(사용자·AI 답·토론 결론)을 대소문자 무시 부분 일치로 찾는다. 결과는 50건까지.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { searchTranscripts, searchRooms } = require("../src/chat/chat-search");

function sandbox(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-search-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

const line = (message, kind = "message") => JSON.stringify({ v: 1, ts: message.ts || 0, kind, message });
const user = (text, ts) => ({ id: `u${ts}`, ts, authorType: "user", author: "user", text });
const agent = (text, ts, extra = {}) => ({ id: `a${ts}`, ts, authorType: "agent", author: "claude", text, ...extra });
const system = (text, ts, extra = {}) => ({ id: `s${ts}`, ts, authorType: "system", author: "system", text, ...extra });

// 방 하나를 만들어 searchTranscripts가 받는 모양({ id, title, updatedAt, file })으로 돌려준다.
function room(dir, id, title, messages, updatedAt = 1) {
  const file = path.join(dir, `${id}.jsonl`);
  fs.writeFileSync(file, messages.map((message) => (typeof message === "string" ? message : line(message))).join("\n") + "\n");
  return { id, title, updatedAt, file };
}

test("메시지 글을 대소문자 무시 부분 일치로 찾고, 앞뒤를 자른 한 줄과 시각을 준다", (t) => {
  const dir = sandbox(t);
  const rooms = [room(dir, "r1", "릴리스", [user("지난주에 정한 Release 순서를 다시 알려 줘", 1000), agent("RELEASE 순서는 태그, 빌드, 공개입니다.", 2000)])];
  const hits = searchTranscripts({ query: "release", rooms });
  assert.deepEqual(hits.map((hit) => [hit.sessionId, hit.title, hit.ts]), [["r1", "릴리스", 2000], ["r1", "릴리스", 1000]], "방 안에서는 새 것부터");
  assert.match(hits[0].snippet, /RELEASE 순서는 태그/);
  assert.equal(hits[0].snippet.includes("\n"), false);
});

test("긴 글은 맞은 곳 앞뒤만 남기고 줄바꿈은 공백 하나로 접는다", (t) => {
  const dir = sandbox(t);
  const long = `${"앞".repeat(200)}\n\n바늘  글자\n${"뒤".repeat(200)}`;
  const [hit] = searchTranscripts({ query: "바늘 글자", rooms: [room(dir, "r1", "방", [agent(long, 5)])] });
  assert.ok(hit.snippet.startsWith("…") && hit.snippet.endsWith("…"));
  assert.ok(hit.snippet.includes("바늘 글자"), "공백이 접힌 글에서 찾는다");
  assert.ok(hit.snippet.length < 150, `한 줄이 짧아야 한다: ${hit.snippet.length}`);
});

test("두 글자 미만과 공백뿐인 입력은 찾지 않는다", (t) => {
  const dir = sandbox(t);
  const rooms = [room(dir, "r1", "방", [user("a b c", 1)])];
  for (const query of ["", " ", "a", "  a  ", null, undefined, 7]) assert.deepEqual(searchTranscripts({ query, rooms }), [], String(query));
  assert.equal(searchTranscripts({ query: "ab", rooms: [room(dir, "r2", "방", [user("ab", 1)])] }).length, 1, "두 글자부터 찾는다");
});

test("방 제목도 찾는다: 그 방의 첫 결과로, 방 갱신 시각을 달고 글줄은 비어 있다", (t) => {
  const dir = sandbox(t);
  const rooms = [room(dir, "r1", "기억 설계 토론", [user("기억 얘기", 10)], 777)];
  const hits = searchTranscripts({ query: "설계", rooms });
  assert.deepEqual(hits, [{ sessionId: "r1", title: "기억 설계 토론", snippet: "", ts: 777 }]);
  const both = searchTranscripts({ query: "기억", rooms });
  assert.deepEqual(both.map((hit) => hit.snippet), ["", "기억 얘기"], "제목이 먼저, 그다음 글");
});

test("사용자·AI 답·토론 결론만 찾는다: 오류 답, 일반 시스템 줄, 다른 기록 종류는 건너뛴다", (t) => {
  const dir = sandbox(t);
  const rooms = [room(dir, "r1", "방", [
    system("이전 실행이 앱 종료로 중단되었습니다. 열쇠", 1),
    agent("열쇠 실패 사유", 2, { error: true }),
    line({ text: "열쇠 질문", ts: 3 }, "user_question_requested"),
    system("참가자들이 합의해 토론을 마쳤습니다. 열쇠", 4, { discussionMeta: { discussionId: "d1" } }),
    agent("열쇠 요약", 5, { discussionSummary: { discussionId: "d1" } }),
    user("열쇠 확인", 6),
  ])];
  assert.deepEqual(searchTranscripts({ query: "열쇠", rooms }).map((hit) => hit.ts), [6, 5, 4]);
});

test("찢긴 줄·빈 줄·없는 파일이 섞여도 나머지를 찾는다", (t) => {
  const dir = sandbox(t);
  const rooms = [
    room(dir, "r1", "방", [user("바늘 하나", 1), '{"v":1,"ts":2,"kind":"message","message":{"text":"바늘 찢', "", user("바늘 둘", 3)]),
    { id: "r2", title: "없음", updatedAt: 0, file: path.join(dir, "없는-파일.jsonl") },
  ];
  assert.deepEqual(searchTranscripts({ query: "바늘", rooms }).map((hit) => hit.ts), [3, 1]);
});

test("방마다 대화 기록을 끝에서부터 정해진 양만 읽는다: 그보다 오래된 글은 찾지 않는다", (t) => {
  const dir = sandbox(t);
  const filler = (ts) => user("a".repeat(1024 * 1024), ts);
  const rooms = [room(dir, "r1", "큰 방", [user("옛날 바늘", 1), filler(2), filler(3), filler(4), user("요즘 바늘", 5)])];
  assert.deepEqual(searchTranscripts({ query: "바늘", rooms }).map((hit) => hit.ts), [5], "끝쪽은 찾고 맨 앞은 읽지 않는다");
});

test("2MiB 경계를 걸친 긴 줄이 있어도 방마다 읽는 바이트는 2MiB를 넘지 않는다", (t) => {
  const dir = sandbox(t);
  const rooms = [room(dir, "r1", "긴 줄 방", [user("옛날 바늘", 1), agent("b".repeat(5 * 1024 * 1024), 2), user("요즘 바늘", 3)])];
  const original = fs.readSync;
  let bytes = 0;
  fs.readSync = (...args) => {
    const read = original(...args);
    bytes += read;
    return read;
  };
  let hits;
  try {
    hits = searchTranscripts({ query: "바늘", rooms });
  } finally {
    fs.readSync = original;
  }
  assert.deepEqual(hits.map((hit) => hit.ts), [3], "끝쪽 바늘만 찾는다");
  assert.ok(bytes <= 2 * 1024 * 1024, `읽은 바이트 ${bytes}가 2MiB 이하여야 한다`);
});

test("방 하나가 결과를 다 차지하지 못하고, 전체는 50건에서 멈추며, 방은 최근 갱신 순이다", (t) => {
  const dir = sandbox(t);
  const many = Array.from({ length: 30 }, (_, index) => user(`바늘 ${index}`, index + 1));
  const rooms = Array.from({ length: 12 }, (_, index) => room(dir, `r${index}`, `방${index}`, many, 100 - index));
  const hits = searchTranscripts({ query: "바늘", rooms });
  assert.equal(hits.length, 50);
  assert.equal(new Set(hits.map((hit) => hit.sessionId)).size, 10, "방마다 5건씩 열 방에서 채운다");
  assert.deepEqual(hits.slice(0, 5).map((hit) => hit.ts), [30, 29, 28, 27, 26]);
  assert.equal(hits[0].sessionId, "r0");
});

test("searchRooms는 워커 스레드에서 같은 결과를 돌려준다", async (t) => {
  const dir = sandbox(t);
  const rooms = [room(dir, "r1", "방", [user("워커 바늘", 9)])];
  assert.deepEqual(await searchRooms("바늘", rooms), searchTranscripts({ query: "바늘", rooms }));
  assert.deepEqual(await searchRooms("바", rooms), []);
});
