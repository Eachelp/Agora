"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
// F17 순서 목록 번호 보존.
const { tokenizeBlocks } = require("../src/chat-markdown");
const textOf = (lines) => lines.flat().map((t) => t.text).join("");

test("F17 한국식 날짜 줄은 연도가 지워지지 않고 원문 그대로 남는다", () => {
  const blocks = tokenizeBlocks("일정:\n2026. 10. 10. 배포\n2026. 10. 17. 회고");
  const dates = blocks.find((b) => b.type === "paragraph" && textOf(b.lines).includes("배포"));
  assert.ok(dates, "목록이 아닌 문단으로 남아야 한다");
  assert.deepEqual(dates.lines.map((l) => l.map((t) => t.text).join("")), [
    "2026. 10. 10. 배포",
    "2026. 10. 17. 회고",
  ]);
});

test("F17 날짜 줄 아래 들여 쓴 글머리표는 문단에 섞이지 않고 그 줄 뒤의 목록으로 남는다", () => {
  const blocks = tokenizeBlocks("2026. 12. 18. 배포 내역\n   - 펜스 수정\n   - 표 수정\n2026. 12. 19. 회고\n2026. 12. 20. 정리");
  assert.deepEqual(blocks.map((b) => b.type), ["paragraph", "list", "paragraph"]);
  assert.deepEqual(blocks[0].lines.map((l) => textOf([l])), ["2026. 12. 18. 배포 내역"]);
  assert.deepEqual(blocks[1].items.map((item) => textOf([item])), ["펜스 수정", "표 수정"]);
  assert.deepEqual(blocks[2].lines.map((l) => textOf([l])), ["2026. 12. 19. 회고", "2026. 12. 20. 정리"]);
});

test("F17 3번부터 시작하는 순서 목록은 번호가 1로 바뀌지 않는다", () => {
  // 목록 모양을 유지하되 시작 번호(start)와 원문 번호(numbers)를 함께 넘겨 렌더러가 <ol start>·li.value로 그린다.
  const [list] = tokenizeBlocks("3. 세 번째 단계부터 다시 하세요");
  assert.equal(list.type, "list");
  assert.equal(list.ordered, true);
  assert.equal(list.start, 3);
  assert.deepEqual(list.numbers, [3]);
  assert.equal(textOf([list.items[0]]), "세 번째 단계부터 다시 하세요");
});

test("F17 하위 불릿이 끼어 있어도 단계 목록은 하나로 이어지고 각 단계 번호가 유지된다", () => {
  const blocks = tokenizeBlocks("1. 설치\n   - npm install\n2. 실행\n   - npm start\n3. 확인");
  assert.equal(blocks.length, 1);
  const [list] = blocks;
  assert.deepEqual(list.items.map((item, index) => `${list.numbers[index]}. ${textOf([item])}`), ["1. 설치", "2. 실행", "3. 확인"]);
  assert.deepEqual(list.children.map((sub) => sub.map((block) => textOf(block.items))), [["npm install"], ["npm start"], []]);
});

test("F17 1부터 이어지는 목록은 그대로 순서 목록이다", () => {
  const [list] = tokenizeBlocks("1. 하나\n2. 둘\n3. 셋");
  assert.equal(list.type, "list");
  assert.equal(list.ordered, true);
  assert.equal(list.items.length, 3);
});

