// 팝오버 공통 도우미: 열고 닫기, 위치 잡기, 메뉴, 앱 안 확인 창, 입력 칸 만들기.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function closePopover() {
  // 초점이 팝오버 안에 있거나 갈 곳을 잃었을 때(메뉴 항목이 다른 팝오버로 바뀌며 사라진 뒤 Esc) 연 단추로 돌려준다.
  // 다른 곳(입력창 등)이 이미 초점을 가졌으면 건드리지 않는다.
  const active = document.activeElement;
  const returnTo = popover.contains(active) || active === document.body ? popoverOpener : null;
  popoverOpener = null;
  popover.hidden = true;
  popover.textContent = "";
  popover.classList.remove(...POPOVER_VARIANTS);
  popoverBackdrop.hidden = true;
  popoverBackdrop.classList.remove("is-pass-through");
  usagePopoverOpen = false;
  if (returnTo?.isConnected) returnTo.focus();
}

// 버튼 대신 커서 좌표에도 띄울 수 있도록 위치 계산을 rect 기준으로 분리했습니다.
// (세션 우클릭 메뉴가 이 형태를 씁니다.)
function openPopoverAt(rect, build) {
  // 같은 자리에서 다시 그릴 때(프로젝트 기록 갱신 등)는 이미 팝오버 안에 있는 초점을 연 단추로 잘못 적지 않는다.
  if (popover.hidden) popoverOpener = document.activeElement;
  popover.textContent = "";
  popover.classList.remove(...POPOVER_VARIANTS);
  popoverBackdrop.classList.remove("is-pass-through");
  build(popover);
  popover.hidden = false;
  popoverBackdrop.hidden = false;
  // 메뉴는 첫 항목에 초점을 준다. #popover가 body 끝에 있어, 초점이 여는 단추에 남으면 Tab이 메시지·입력창을 다 지나야 메뉴에 닿는다.
  if (popover.classList.contains("is-menu")) popover.querySelector(".popover-menu-item")?.focus({ preventScroll: true });
  // 위치 계산 전에 이전 위치를 지워 크기를 정확히 측정합니다.
  popover.style.top = "0px";
  popover.style.left = "0px";
  popover.style.bottom = "auto";
  popover.style.maxHeight = "";

  const margin = 8;
  const popRect = popover.getBoundingClientRect();
  const viewportWidth = window.innerWidth;
  const viewportHeight = window.innerHeight;

  // 가로: 기준 버튼 왼쪽에 맞추되 화면 밖으로 나가지 않게 합니다.
  const left = Math.max(
    margin,
    Math.min(rect.left, viewportWidth - popRect.width - margin)
  );

  // 세로: 버튼 아래를 우선하고, 자리가 부족하면 위쪽에 붙입니다.
  // 양쪽 모두 부족하면(내용이 화면보다 긴 경우) 위에서 여백만큼 띄우고
  // 팝오버 내부 스크롤(CSS max-height)로 나머지를 처리합니다.
  const spaceBelow = viewportHeight - rect.bottom - margin;
  const spaceAbove = rect.top - margin;
  popover.style.left = `${left}px`;
  if (popRect.height > spaceBelow && popRect.height <= spaceAbove) {
    // 입력창 아래 도구 줄의 칩처럼 창 아래쪽 단추는 팝오버가 위로 열린다. 아래 끝을 단추 위에 붙이고 높이를 위쪽 빈자리로 묶어,
    // 열린 뒤 내용이 자라도(알림·긴 목록) 단추를 덮거나 창 아래로 나가지 않고 위로 자라게 한다.
    popover.style.top = "auto";
    popover.style.bottom = `${viewportHeight - rect.top + 6}px`;
    popover.style.maxHeight = `${spaceAbove - 6}px`;
    return;
  }
  popover.style.top = `${popRect.height <= spaceBelow ? rect.bottom + 6 : Math.max(margin, viewportHeight - popRect.height - margin)}px`;
}

function openPopover(anchor, build) {
  openPopoverAt(anchor.getBoundingClientRect(), build);
}

// 자리는 열 때 한 번만 잡히므로, 열린 뒤 내용이 자라(탭을 옮기거나 목록을 읽어 와서) 창 아래로 넘치면 넘친 만큼 위로 올린다.
function liftPopoverIntoView() {
  const box = popover.getBoundingClientRect();
  const over = box.bottom - (window.innerHeight - 8);
  if (over > 0) popover.style.top = `${Math.max(8, box.top - over)}px`;
}

// 커서 좌표를 rect처럼 다룹니다. 폭·높이가 0이라 팝오버가 클릭 지점에 딱 붙습니다.
function pointRect(event) {
  return {
    left: event.clientX,
    right: event.clientX,
    top: event.clientY,
    bottom: event.clientY,
  };
}

// 팝오버를 단순 메뉴로 채웁니다. items: { label, hint?, danger?, run }
function buildPopoverMenu(target, items) {
  target.classList.add("is-menu");
  for (const item of items) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = item.danger ? "popover-menu-item is-danger" : "popover-menu-item";
    const label = document.createElement("span");
    label.textContent = item.label;
    button.append(label);
    if (item.hint) {
      const hint = document.createElement("kbd");
      hint.className = "popover-menu-hint";
      hint.textContent = item.hint;
      button.append(hint);
    }
    button.addEventListener("click", () => item.run());
    target.append(button);
  }
}

// 운영체제 확인창(window.confirm) 대신 쓰는 창 안 확인. Windows에서 네이티브
// 확인창을 닫고 돌아오면 입력칸에 파란 테두리는 보이는데 키 입력이 들어가지
// 않는 상태가 남을 수 있다(도구 자동 승인 재체크에서 겪은 증상). 사용자가
// 창 밖을 한 번 눌렀다 돌아와야 풀렸으므로, 채팅 창의 확인은 모두 이 창으로 받는다.
function confirmInApp(message) {
  settleConfirm(false);
  const returnFocus = document.activeElement;
  confirmMessage.textContent = message;
  confirmBackdrop.hidden = false;
  confirmCancel.focus();
  return new Promise((resolve) => {
    confirmResolve = (value) => {
      confirmResolve = null;
      confirmBackdrop.hidden = true;
      if (returnFocus?.isConnected && !returnFocus.disabled && typeof returnFocus.focus === "function") {
        returnFocus.focus();
      }
      resolve(value);
    };
  });
}

function settleConfirm(value) {
  confirmResolve?.(value);
}

function makeField(labelText, control) {
  const field = document.createElement("label");
  field.className = "popover-field";
  const label = document.createElement("span");
  label.textContent = labelText;
  field.append(label, control);
  return field;
}
