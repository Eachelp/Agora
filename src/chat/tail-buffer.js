"use strict";
// tail buffer가 유지하는 머리 부분 비율. 초반 지시/헤더와 최신 출력이 모두
// 진단에 필요하므로 양쪽을 남기고 중간만 버립니다.
const CAPTURE_HEAD_RATIO = 0.25;
const CAPTURE_ELLIPSIS = "\n[...중략: 출력이 길어 중간 일부를 보존하지 않았습니다...]\n";

// 앞/뒤를 남기고 중간을 버리는 누적 버퍼입니다.
// stdout 전체를 메모리에 들고 있지 않으면서도 최종 답변(보통 마지막에 옵니다)과
// 초반 컨텍스트를 함께 보존합니다.
function createTailBuffer(limitBytes) {
  const limit = Number.isFinite(limitBytes) && limitBytes > 0 ? limitBytes : null;
  const headLimit = limit ? Math.max(1, Math.floor(limit * CAPTURE_HEAD_RATIO)) : null;
  const tailLimit = limit ? Math.max(1, limit - headLimit) : null;
  let head = "";
  let tail = "";
  let totalChars = 0;
  let dropped = false;

  return {
    push(text) {
      if (!text) return;
      totalChars += text.length;
      if (!limit) {
        head += text;
        return;
      }
      if (head.length < headLimit) {
        const room = headLimit - head.length;
        head += text.slice(0, room);
        text = text.slice(room);
        if (!text) return;
      }
      tail += text;
      if (tail.length > tailLimit) {
        tail = tail.slice(tail.length - tailLimit);
        dropped = true;
      }
    },
    get truncated() {
      return dropped;
    },
    get totalChars() {
      return totalChars;
    },
    toString() {
      if (!limit) return head;
      if (!dropped) return head + tail;
      return head + CAPTURE_ELLIPSIS + tail;
    },
  };
}

module.exports = { createTailBuffer, CAPTURE_HEAD_RATIO, CAPTURE_ELLIPSIS };
