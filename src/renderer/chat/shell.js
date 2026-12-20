/* global appearanceSettings */
// 화면 틀: 응답 방식, 사이드바 너비·접기, 화면 설정 적용, 방 바꾸기와 방별 상태(보류 안내, 실패한 글).
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function setResponseMode(independent) {
  isIndependentResponseMode = independent;
  if (btnModeSequential && btnModeIndependent) {
    btnModeSequential.classList.toggle("is-active", !independent);
    btnModeIndependent.classList.toggle("is-active", independent);
  }
}

function boundedDiscussionTurns(value, fallback = 15) {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) ? Math.min(50, Math.max(3, parsed)) : fallback;
}

function clampSidebarWidth(value) {
  const viewportMax = Math.max(SIDEBAR_MIN_WIDTH, Math.min(SIDEBAR_MAX_WIDTH, window.innerWidth * 0.46));
  return Math.round(Math.min(viewportMax, Math.max(SIDEBAR_MIN_WIDTH, Number(value) || 220)));
}

function applySidebarWidth(value, persist = true) {
  const width = clampSidebarWidth(value);
  appEl.style.setProperty("--sidebar-width", `${width}px`);
  sidebarResizer.setAttribute("aria-valuemin", String(SIDEBAR_MIN_WIDTH));
  sidebarResizer.setAttribute("aria-valuemax", String(clampSidebarWidth(SIDEBAR_MAX_WIDTH)));
  sidebarResizer.setAttribute("aria-valuenow", String(width));
  if (persist) localStorage.setItem(SIDEBAR_WIDTH_KEY, String(width));
}

// 접기 버튼은 사이드바 머리줄에, 펼치기 버튼은 대화 제목 앞에 있다. 접힌 사이드바는
// 폭만 0일 뿐 DOM에 남아 있어서 inert로 막지 않으면 Tab이 보이지 않는 목록 버튼으로
// 들어간다.
function setSidebarCollapsed(collapsed, persist = true) {
  appEl.classList.toggle("is-sidebar-collapsed", collapsed);
  sidebarEl.inert = collapsed;
  sidebarOpenButton.hidden = !collapsed;
  for (const button of [sidebarToggle, sidebarOpenButton]) {
    button.setAttribute("aria-expanded", String(!collapsed));
  }
  if (persist) localStorage.setItem(SIDEBAR_COLLAPSED_KEY, String(collapsed));
}

function finishSidebarResize(event) {
  if (!sidebarResizer.hasPointerCapture(event.pointerId)) return;
  sidebarResizer.releasePointerCapture(event.pointerId);
  appEl.classList.remove("is-resizing");
  const width = parseFloat(getComputedStyle(appEl).getPropertyValue("--sidebar-width"));
  applySidebarWidth(width, true);
}

function applyAppearance(appearance) {
  const root = document.documentElement;
  appearanceSettings.applyUserFont(root, appearance?.fontFamily);
  appearanceSettings.applyFontScale(root, appearance?.fontSize);
  appearanceSettings.applyUiTheme(root, appearance?.uiTheme);

  syncPanelFeatures(appearance);
  const nextShowAwaiting = appearance?.showAwaiting !== false;
  if (nextShowAwaiting !== showAwaiting) {
    showAwaiting = nextShowAwaiting;
    renderAgents();
  }
}

// 오른쪽 패널의 기능(선택 기능, 6-2a 변경 파일·6-3a 명령·6-3b 브라우저)은 설정이 켜진 동안에만 화면 파일을 싣는다. 꺼져 있으면 <script>를 넣지 않는다.
// 기능 파일은 패널 틀(side-panel.js) 다음에 실려야 해서 틀을 먼저 싣는다. 파일을 싣고 나면 그 파일의 setEnabled가 탭을 만들고 걷는다.
// 싣는 사이에 설정이 바뀌어도 마지막 값을 쓴다(wanted). 이 묶음의 파일은 함수 선언만 두므로 상태는 함수에 붙여 둔다.
// 화면 묶음을 vm에서 읽는 시험에는 window가 없어 globalThis로 부른다.
function loadPanelScript(name) {
  let script = document.getElementById(`${name}-script`);
  if (!script) {
    script = document.createElement("script");
    script.id = `${name}-script`;
    script.src = `./renderer/${name}.js`;
    // 동적으로 넣은 스크립트는 기본으로 먼저 끝나는 순서로 실행된다. 넣은 순서(표의 순서)로 실행해야 첫 탭이 늘 같다.
    script.async = false;
    script.loaded = new Promise((resolve) => script.addEventListener("load", resolve));
    document.head.append(script);
  }
  return script.loaded;
}

function syncPanelFeatures(appearance) {
  const wanted = (syncPanelFeatures.wanted ||= {});
  // 기능을 더할 때는 [설정 키, 파일 이름, 전역 이름] 한 줄을 더한다.
  for (const [key, file, name] of [["gitPanel", "git-panel", "gitPanel"], ["commandRunner", "command-panel", "commandPanel"], ["browserPanel", "browser-panel", "browserPanel"]]) {
    const on = appearance?.[key] === true;
    if (globalThis[name]) {
      globalThis[name].setEnabled(on);
      continue;
    }
    // 한 번도 켜지 않았으면 아무것도 싣지 않는다. 싣는 중이면 마지막 값만 갱신한다.
    if (!on && !(key in wanted)) continue;
    const loading = key in wanted;
    wanted[key] = on;
    if (!loading) void loadPanelScript("side-panel").then(() => loadPanelScript(file)).then(() => globalThis[name].setEnabled(wanted[key]));
  }
}

// 방을 옮길 때 그 방에 묶인 화면 상태를 함께 바꾼다. 쓰던 글은 방별로 보관한다.
// 이전 방의 팝오버·확인창은 닫는다. 남겨 두면 그 조작이 새 방에 적용된다.
function switchActiveSession(nextId) {
  if (activeSessionId === nextId) return;
  if (activeSessionId) {
    if (composerInput.value) composerDrafts.set(activeSessionId, composerInput.value);
    else composerDrafts.delete(activeSessionId);
  }
  closePopover();
  closeMentionPopup();
  settleConfirm(false);
  // 떠 있던 승인 카드는 그 방 것이다. 새 방에 남기지 않고 큐로 되돌린다.
  parkApproval();
  // 라운드·실행 횟수도 그 방 것이다. applyFullState가 뒤이어 새 방의 스냅숏으로
  // 채우는 경우(세션 선택·새로고침)는 덮어써 무해하지만, chat:sessions-changed처럼
  // 스냅숏 없이 방만 바뀌는 경로도 있어 여기서 먼저 비워야 이전 방 것이 잠깐이라도 새지 않는다.
  orchestration = null;
  activeSessionId = nextId;
  globalThis.sidePanel?.sync();
  composerInput.value = (nextId && composerDrafts.get(nextId)) || "";
  autoresize();
  // 접어 둔 글의 칩도 새 방 것으로 바로 바꾼다. 스냅숏 없이 방만 바뀌는 경로에서 이전 방 칩이 보이는 채로
  // Enter를 누르면 보이지 않는 새 방 칩의 글이 나가기 때문이다. 첨부 칩은 뒤이어 오는 새 방 스냅숏이 채운다.
  renderComposerPastes();
}

// 삭제한 방의 초안(쓰던 글, 접어 둔 붙여넣기 글)과 보류 안내를 지운다.
function forgetRoom(sessionId) {
  composerDrafts.delete(sessionId);
  composerPastes.delete(sessionId);
  pendingNotices.delete(sessionId);
}

function showPendingNotices() {
  const texts = pendingNotices.get(activeSessionId);
  if (!texts) return;
  pendingNotices.delete(activeSessionId);
  for (const text of texts) appendMessage({ authorType: "system", error: true, text, ts: Date.now() });
}

// 전송이 실패하면 보냈던 글을 그 방의 입력칸으로 되돌린다. 그사이 다른 방으로
// 옮겼으면 그 방의 초안에 넣어 두고, 같은 방에서 새로 쓴 글이 있으면 그 앞에
// 붙여 둘 다 남긴다.
function restoreFailedDraft(sessionId, draftText) {
  if (!draftText) return;
  const join = (current) => (current.trim() ? `${draftText}\n${current}` : draftText);
  if (sessionId === activeSessionId) {
    composerInput.value = join(composerInput.value);
    autoresize();
    return;
  }
  composerDrafts.set(sessionId, join(composerDrafts.get(sessionId) || ""));
}
