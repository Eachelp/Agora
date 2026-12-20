// 실행 중 화면: 실시간 초안·상태 이벤트, 실패 말풍선, 입력 중 표시, 실행 중 단추.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function renderFailedMessage(bubble, message) {
  bubble.classList.add("is-failed");

  const label = FAILURE_LABELS[message.failureKind] || FAILURE_LABELS.error;
  const headline = document.createElement("div");
  headline.className = "failure-headline";
  headline.textContent = label;
  bubble.append(headline);

  const detail = document.createElement("div");
  detail.className = "failure-detail";
  detail.textContent = message.text || "알 수 없는 오류";
  bubble.append(detail);

  if (message.partialText) {
    const partialWrap = document.createElement("details");
    partialWrap.className = "failure-partial";
    partialWrap.open = true;
    const summary = document.createElement("summary");
    summary.textContent = "중단 전까지 받은 출력";
    const partialText = document.createElement("div");
    partialText.className = "failure-partial-text";
    const shown = message.partialText.slice(-FAILED_PARTIAL_DISPLAY_CHARS);
    partialText.textContent = shown;
    partialWrap.append(summary, partialText);
    if (shown.length < message.partialText.length) {
      const trimmed = document.createElement("div");
      trimmed.className = "live-notice";
      trimmed.textContent = "출력이 길어 일부 내용을 접었습니다.";
      partialWrap.append(trimmed);
    }
    bubble.append(partialWrap);
  }

  const output = message.runOutput;
  if (output && (output.stdoutBytes || output.rawLogName || output.captureTruncated)) {
    const diag = document.createElement("div");
    diag.className = "failure-diagnostics";
    const parts = [];
    if (Number.isFinite(output.stdoutBytes)) {
      parts.push(`총 출력 ${formatBytes(output.stdoutBytes)}`);
    }
    if (output.captureTruncated) parts.push("중간 일부는 보존되지 않음");
    diag.textContent = parts.join(" · ");
    // 실패 문구가 "원본 로그를 확인해 주세요"라고 안내하면서 그 로그로 가는 길이
    // 화면에 없었다. 이름만 적어 두는 대신 보관 폴더를 여는 버튼을 준다.
    if (output.rawLogName) {
      if (parts.length > 0) diag.append(" · ");
      diag.append("원본 로그 보관됨: ");
      const openLog = document.createElement("button");
      openLog.type = "button";
      openLog.className = "failure-log-link";
      openLog.textContent = output.rawLogName;
      openLog.title = "이 로그가 보관된 폴더를 엽니다";
      openLog.addEventListener("click", async () => {
        if (!activeSessionId) return;
        await call(window.chatApi.openRunLogFolder(activeSessionId));
      });
      diag.append(openLog);
    }
    bubble.append(diag);
  }
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value}B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)}KB`;
  return `${(value / (1024 * 1024)).toFixed(1)}MB`;
}

function handleRunEvent(payload) {
  if (payload.sessionId !== activeSessionId) return;
  const { runId, agentId, kind } = payload;

  if (kind === "run-start") {
    const agent = agentById(agentId);
    const item = document.createElement("li");
    item.className = "message is-live";
    const avatar = makeAgentAvatar(agent || { id: agentId, name: agentId });
    const body = document.createElement("div");
    body.className = "body";
    const meta = document.createElement("div");
    meta.className = "meta";
    const nameEl = document.createElement("span");
    nameEl.className = "name";
    const liveMeta = [agent?.name || agentId, `@${agentId}`];
    liveMeta.push(payload.model || agent?.model || "모델 확인 중");
    liveMeta.push(effortLabel(payload.effort || agent?.effort || "추론 강도 확인 중"));
    const liveMetaText = liveMeta.join(" · ");
    nameEl.textContent = `${liveMetaText} · 응답 중`;
    meta.append(nameEl);
    const bubble = document.createElement("div");
    bubble.className = "bubble is-live-bubble";
    const statusEl = document.createElement("div");
    statusEl.className = "live-status";
    statusEl.textContent = "…";
    const textEl = document.createElement("div");
    textEl.className = "live-text";
    const noticeEl = document.createElement("div");
    noticeEl.className = "live-notice";
    noticeEl.hidden = true;
    const live = { item, statusEl, textEl, noticeEl, nameEl, agentId, metaText: liveMetaText, text: "", displayTrimmed: false, waiting: false, savedStatus: "",
      steps: [], stepsOpen: false, startedAt: Date.now(), endedAt: null, ok: true };
    bubble.append(makeStepsPanel(live), statusEl, textEl, noticeEl);
    body.append(meta, bubble);
    item.append(avatar, body);
    messageList.append(item);
    liveRuns.set(runId, live);
    syncLiveWaiting(live);
    scrollToBottom();
    return;
  }

  const live = liveRuns.get(runId);
  if (!live) return;
  if (kind === "status") {
    setLiveStatus(live, payload.label || "");
  } else if (kind === "delta") {
    live.text += payload.text || "";
    // 표시량이 너무 커지면 앞부분을 접습니다. 실행은 중단하지 않습니다.
    if (live.text.length > LIVE_DISPLAY_LIMIT_CHARS) {
      live.text = live.text.slice(live.text.length - LIVE_DISPLAY_TAIL_CHARS);
      live.displayTrimmed = true;
    }
    live.textEl.textContent = live.text;
    if (live.displayTrimmed && live.noticeEl) {
      live.noticeEl.hidden = false;
      live.noticeEl.textContent = "출력이 길어 일부 내용을 접었습니다. 실행은 계속 진행됩니다.";
    }
    setLiveStatus(live, "");
    scrollToBottom();
  } else if (kind === "step") {
    const stick = isNearBottom();
    addRunStep(live, payload.step);
    scrollToBottom(stick);
  } else if (kind === "run-discard") {
    // 결과 메시지 없이 끝난 실행(중지·취소·승인 뒤 재실행)의 초안은 그냥 거둔다.
    live.item.remove();
    liveRuns.delete(runId);
  } else if (kind === "run-end") {
    // 정식 메시지(성공 답변 또는 실패 기록)가 곧 도착해 이 초안을 대체합니다. 작업 시간은 여기까지 잰다.
    live.endedAt = Date.now();
    live.ok = Boolean(payload.ok);
    // 실패했다고 해서 여기서 지우면 중간 출력이 화면에서 사라지므로 그대로 둡니다.
    setLiveStatus(live, payload.ok ? "" : "실행이 끝났습니다. 결과를 정리합니다…");
  }
}

function setLiveStatus(live, text) {
  if (live.waiting) live.savedStatus = text;
  else live.statusEl.textContent = text;
}

function syncLiveWaiting(live) {
  const waiting = questionCards.isWaiting(live.agentId);
  if (waiting === live.waiting) return;
  live.waiting = waiting;
  if (waiting) {
    live.savedStatus = live.statusEl.textContent;
    live.statusEl.textContent = QUESTION_WAIT_STATUS;
  } else {
    live.statusEl.textContent = live.savedStatus;
  }
  live.nameEl.textContent = `${live.metaText} · ${waiting ? "답변 대기 중" : "응답 중"}`;
}

function syncQuestionWaiting() {
  for (const live of liveRuns.values()) syncLiveWaiting(live);
  renderTyping();
}

function renderTyping() {
  typingRow.textContent = "";
  const active = [...typingAgents].map(agentById).filter(Boolean);
  typingRow.hidden = active.length === 0;
  renderBusyControls();
  for (const agent of active) {
    const pill = document.createElement("span");
    pill.className = "typing-pill";
    pill.style.setProperty("--agent-color", agent.color);
    if (questionCards.isWaiting(agent.id)) {
      // 질문 카드에 답을 기다리는 중이면 움직이는 점 없이 사실대로 적는다.
      pill.classList.add("is-waiting");
      pill.title = "질문 카드에 답하면 이어서 합니다";
      pill.append(document.createTextNode(`${agent.name} 답변 대기 중`));
    } else {
      const dots = document.createElement("span");
      dots.className = "dots";
      dots.append(document.createElement("i"), document.createElement("i"), document.createElement("i"));
      pill.append(dots, document.createTextNode(`${agent.name} 입력 중`));
    }
    typingRow.append(pill);
  }
  renderAgents();
  scrollToBottom();
}

// 방이 바쁜지. 입력 중 표시만 보면 승인 카드를 기다리는 동안(실행도 입력 중 표시도 없다)
// 중지 버튼이 사라져 방을 빠져나올 길이 막힌다. 실행 중·대기 중인 턴과 승인 대기를 모두 센다.
function roomIsBusy() {
  const turns = roomTurnState || {};
  return typingAgents.size > 0
    || Boolean(turns.current)
    || (turns.running || []).length > 0
    || (turns.queue || []).length > 0
    || (turns.deferred || []).length > 0
    || approvalQueue.some((approval) => approval.sessionId === activeSessionId)
    || Boolean(activeApproval && activeApproval.sessionId === activeSessionId)
    // 질문 카드가 떠 있으면 방은 답을 기다리며 일하는 중이다. 중지·잠깐 버튼이 사라지면 안 된다.
    || questionCards.hasPending();
}

// 중지·잠깐 버튼과 대기 중인 발언 목록(각각 ×로 그 턴만 취소).
function renderBusyControls() {
  // 대기 줄(방금 보낸 메시지의 '대기 ×')이 생겨도 바닥을 보던 사람은 그 줄까지 본다. 다시 그리기 전에 잰다.
  const stick = isNearBottom();
  const busy = roomIsBusy();
  stopButton.hidden = !busy;
  interjectButton.hidden = !busy;
  const queued = [...(roomTurnState.queue || []), ...(roomTurnState.deferred || [])];
  queueRow.textContent = "";
  queueRow.hidden = queued.length === 0;
  for (const turn of queued) {
    const agent = agentById(turn.agentId);
    const name = agent?.name || turn.agentId;
    const pill = document.createElement("span");
    pill.className = "typing-pill";
    if (agent) pill.style.setProperty("--agent-color", agent.color);
    // 바로 답하기 대기: 앞선 하던 답변이 끝나면 일반 줄을 건너뛰고 바로 이어서 답한다.
    if (turn.fast) pill.title = `${name}의 하던 답변이 끝나면 바로 이어서 답합니다`;
    pill.append(document.createTextNode(`${name} 대기${turn.discussion ? " · 토론" : ""}`));
    const cancel = document.createElement("button");
    cancel.type = "button";
    cancel.className = "queue-cancel";
    cancel.textContent = "×";
    // claim된 지휘 AI 회신 턴·작업자 묶음 항목은 이 ×가 그 하나만이 아니라 오케스트레이션
    // 전체를 끝낸다(설계 §(8)). 눌렀을 때 뭐가 벌어지는지 다른 문구로 미리 알린다.
    cancel.title = turn.orchestration
      ? "오케스트레이션을 여기서 끝냅니다"
      : `${name}의 대기 중인 발언 취소`;
    cancel.setAttribute("aria-label", cancel.title);
    cancel.addEventListener("click", () => call(window.chatApi.turnCancel(activeSessionId, turn.turnId)));
    pill.append(cancel);
    queueRow.append(pill);
  }
  // 승인·질문 대기 상태가 바뀌는 길목이 모두 여기를 지나므로, 일시 정지 표시도 여기서 함께 맞춘다.
  renderOrchestrationStatus();
  scrollToBottom(stick);
}
