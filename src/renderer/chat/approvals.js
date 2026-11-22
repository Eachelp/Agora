// 도구 실행 승인 카드와, 승인을 기다리는 동안의 입력창 잠금.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function lockComposer(locked) {
  composerInput.disabled = locked;
  sendButton.disabled = locked;
  attachButton.disabled = locked;
  composerInput.placeholder = locked
    ? "도구 실행 권한 요청에 답한 뒤 입력할 수 있습니다"
    : "질문이나 작업을 입력하세요  (@로 대상 지정 · Enter 전송)";
  sendButton.textContent = "전송";
  if (locked) composerInput.blur();
}

function syncComposerLock() {
  lockComposer(Boolean(activeApproval));
  // 승인 대기도 방이 바쁜 상태다. 중지·잠깐 버튼이 같은 상태를 보게 함께 맞춘다.
  renderBusyControls();
}

// 승인 카드는 그 요청이 속한 방에서만 뜬다. 큐는 방 구분 없이 모으고, 지금 방 것만 꺼낸다.
function showNextApproval() {
  if (activeApproval) return;
  const index = approvalQueue.findIndex((approval) => approval.sessionId === activeSessionId);
  if (index < 0) return;
  [activeApproval] = approvalQueue.splice(index, 1);
  const agent = agentById(activeApproval.agentId);
  approvalSummary.textContent = `${agent?.name || activeApproval.agentId}: ${activeApproval.summary}`;
  approvalDetail.textContent = activeApproval.detail || "세부 정보가 없습니다.";
  // 승인하면 어디까지 풀리는지 먼저 보인다. 폴더 요청은 그 폴더만, 좁힐 수 없는 요청은 전부 풀린다.
  const grant = activeApproval.grant || { kind: "all" };
  const folder = grant.kind === "folder";
  if (approvalScope) {
    approvalScope.textContent = folder
      ? `승인하면 이 폴더만 더 열고 이 턴을 다시 실행합니다: ${grant.dir}`
      : "이 요청은 좁혀서 허락할 수 없습니다. 승인하면 이 턴은 파일·명령 확인이 모두 꺼진 채로 다시 실행되어, "
        + "작업 폴더 밖의 파일도 고치거나 지울 수 있습니다.";
    approvalScope.classList.toggle("is-warning", !folder);
  }
  approvalApprove.textContent = folder ? "이 폴더만 열고 다시 실행" : "모든 제한을 풀고 다시 실행";
  approvalBackdrop.hidden = false;
  syncComposerLock();
}

async function answerApproval(decision) {
  if (!activeApproval) return;
  const current = activeApproval;
  activeApproval = null;
  approvalBackdrop.hidden = true;
  await call(window.chatApi.approvalRespond(current.sessionId, current.approvalId, decision));
  syncComposerLock();
  composerInput.focus();
  showNextApproval();
}

// 같은 요청이 이벤트와 상태 스냅숏으로 두 번 와도 카드는 하나만 만든다.
function addApproval(payload) {
  if (!payload?.approvalId || !payload.sessionId) return;
  if (activeApproval?.approvalId === payload.approvalId) return;
  if (approvalQueue.some((approval) => approval.approvalId === payload.approvalId)) return;
  approvalQueue.push(payload);
}

// 방을 떠날 때 떠 있던 카드를 큐 앞으로 되돌린다. 그 방으로 돌아오면 다시 뜬다.
function parkApproval() {
  if (!activeApproval) return;
  approvalQueue.unshift(activeApproval);
  activeApproval = null;
  approvalBackdrop.hidden = true;
  syncComposerLock();
}

// Stage C — same-turn 승인 카드가 turn 종료/취소/서버 resolved로 무효화되면 dismiss한다
// (native protocol id 노출 없음; Agora approvalId만 사용). late accept를 UX에서도 막는다.
function dismissApproval(approvalId) {
  const idx = approvalQueue.findIndex((a) => a.approvalId === approvalId);
  if (idx >= 0) approvalQueue.splice(idx, 1);
  if (activeApproval && activeApproval.approvalId === approvalId) {
    activeApproval = null;
    approvalBackdrop.hidden = true;
    syncComposerLock();
    showNextApproval();
  }
}
