"use strict";

// 방 고정·순서·보관(4단계 H4). 방 메타와 색인 항목에 pinned·archived·order 칸을 두고,
// 사이드바에 보낼 방 순서와 끌어서 바꾼 순서를 한 곳에서 정한다. 순서 바꾸기 규칙은 CodePet 것을 따른다.
// 출처: CodePet src/chat-sidebar-layout.js reorder (0954842), MIT

// 색인·메타에 두는 칸. 참인 칸만 둬서 칸을 안 쓴 방의 색인은 옛 모양 그대로다.
// 보관한 방은 고정으로 보지 않는다(보관하면 고정이 풀리는 규칙이 어긋난 파일도 여기서 바로잡는다).
function layoutOf(meta) {
  return {
    ...(meta.pinned === true && meta.archived !== true ? { pinned: true } : {}),
    ...(meta.archived === true ? { archived: true } : {}),
    ...(Number.isFinite(meta.order) ? { order: meta.order } : {}),
  };
}

const placed = (entry) => Number.isFinite(entry.order);

// 보관한 방은 맨 끝, 고정한 방은 맨 위. 같은 칸 안에서는 손으로 놓지 않은 방(새 방)이 먼저 최근 갱신 순이고,
// 그 뒤에 손으로 놓은 방이 order 순이다. 새 방이 놓아 둔 방들 밑으로 가라앉지 않게 한다.
function compareRooms(a, b) {
  return (
    Number(Boolean(a.archived)) - Number(Boolean(b.archived)) ||
    Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) ||
    Number(placed(a)) - Number(placed(b)) ||
    (placed(a) ? a.order - b.order : 0) ||
    (b.updatedAt || 0) - (a.updatedAt || 0)
  );
}

function orderRooms(entries) {
  return [...entries].sort(compareRooms);
}

// 보이는 순서의 id 목록에서 id를 targetId 앞(before)이나 뒤로 옮긴 목록. 같은 방이거나 목록에 없으면 null.
function reorderIds(list, { id, targetId, before }) {
  if (id === targetId || typeof before !== "boolean" || !list.includes(id) || !list.includes(targetId)) return null;
  const next = list.filter((entry) => entry !== id);
  next.splice(next.indexOf(targetId) + (before ? 0 : 1), 0, id);
  return next;
}

module.exports = { layoutOf, orderRooms, reorderIds };
