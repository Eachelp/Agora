/* global questionCard */
// 채팅 화면의 시작 파일: DOM 요소와 상태 선언, 이벤트 연결, 상태 적용(applyFullState), 초기화를 맡는다.
// 함수는 src/renderer/chat/ 아래 파일에 있고 chat.html이 이 파일보다 먼저 싣는다. 구역 머리글 끝에 그 구역 함수가 있는 파일을 적었다.
const chatScroll = document.getElementById("chat-scroll");
const messageList = document.getElementById("message-list");
const typingRow = document.getElementById("typing-row");
const awaitingRow = document.getElementById("awaiting-row");
const questionRow = document.getElementById("question-row");
// 설정 '답변 대기 표시'. 끄면 대기 바와 참가자 칩의 대기 점을 그리지 않는다.
// 대기 상태 자체는 방(main)이 계속 갖고 있어 다시 켜면 그대로 보인다.
let showAwaiting = true;
const agentChips = document.getElementById("agent-chips");
const composerInput = document.getElementById("composer-input");
const composerBox = document.getElementById("composer-box");
const sendButton = document.getElementById("btn-send");
const stopButton = document.getElementById("btn-stop");
const interjectButton = document.getElementById("btn-interject");
const queueRow = document.getElementById("queue-row");
const attachButton = document.getElementById("btn-attach");
const mentionPopup = document.getElementById("mention-popup");
const attachmentRow = document.getElementById("attachment-row");
const btnModeSequential = document.getElementById("btn-mode-sequential");
const btnModeIndependent = document.getElementById("btn-mode-independent");
const responseModeBar = document.getElementById("response-mode-bar");

let isIndependentResponseMode = false;

if (btnModeSequential) {
  btnModeSequential.addEventListener("click", () => setResponseMode(false));
}
if (btnModeIndependent) {
  btnModeIndependent.addEventListener("click", () => setResponseMode(true));
}

// 입력창 기본 안내문. 오케스트레이터가 켜지면 바뀌고, 꺼지면 이 글로 되돌아간다.
const DEFAULT_COMPOSER_PLACEHOLDER = composerInput.placeholder;

// 방마다 도는 오케스트레이션(휘발성 실행 상태, 방 설정이 아니다). null이면 지금 돌고 있는
// 오케스트레이션이 없다 — room.orchestrationSnapshot()과 같은 모양: {active, round, executions, leadId}.
let orchestration = null;

const projectListEl = document.getElementById("project-list");
const newProjectButton = document.getElementById("btn-new-project");
const refreshProvidersButton = document.getElementById("btn-refresh-providers");
const doctorButton = document.getElementById("btn-doctor");
const sessionTitleEl = document.getElementById("session-title");
const workspaceButton = document.getElementById("btn-workspace");
const workspaceLabel = document.getElementById("workspace-label");
const permissionSelect = document.getElementById("permission-select");
const enforcementHint = document.getElementById("enforcement-hint");
const anchorMindStatusEl = document.getElementById("anchormind-status");
const discussionButton = document.getElementById("btn-discussion");
const workflowButton = document.getElementById("btn-workflow");
const orchestratorChip = document.getElementById("btn-orchestrator");
const chkKeepCalling = document.getElementById("chk-keep-calling");
const orchestrationStatusRow = document.getElementById("orchestration-status-row");
const usageButton = document.getElementById("btn-usage");
const usageFoldToggle = document.getElementById("btn-usage-fold");
const usageStripItems = document.getElementById("usage-strip-items");
const storeWarning = document.getElementById("store-warning");
const popover = document.getElementById("popover");
const popoverBackdrop = document.getElementById("popover-backdrop");
const appEl = document.querySelector(".app");
const sidebarEl = document.getElementById("sidebar");
const sidebarResizer = document.getElementById("sidebar-resizer");
const sidebarToggle = document.getElementById("sidebar-toggle");
const sidebarOpenButton = document.getElementById("sidebar-open");
const approvalBackdrop = document.getElementById("approval-backdrop");
const approvalSummary = document.getElementById("approval-summary");
const approvalDetail = document.getElementById("approval-detail");
const approvalScope = document.getElementById("approval-scope");
const approvalApprove = document.getElementById("approval-approve");
const approvalDeny = document.getElementById("approval-deny");
const confirmBackdrop = document.getElementById("confirm-backdrop");
const confirmMessage = document.getElementById("confirm-message");
const confirmOk = document.getElementById("confirm-ok");
const confirmCancel = document.getElementById("confirm-cancel");
const doctorBackdrop = document.getElementById("doctor-backdrop");
const doctorList = document.getElementById("doctor-list");
const doctorSummary = document.getElementById("doctor-summary");
const doctorRefresh = document.getElementById("doctor-refresh");
const doctorClose = document.getElementById("doctor-close");
const doctorDone = document.getElementById("doctor-done");

let providers = [];
let diagnostics = [];
let projects = [];
// V1.5 구조화 토론 Preset 목록. 정의는 main의 discussion-protocol.js가 갖고
// 렌더러는 fullState로 받은 요약본만 쓴다 — 하드코딩 중복을 두지 않는다.
let discussionPresets = [];
let activeProjectId = null;
let sessions = [];
// 트리 사이드바용: 프로젝트 id → 그 프로젝트의 세션 목록.
let sessionsByProject = {};
let activeSessionId = null;
let sessionMeta = null;
// 이름 편집 중인 대화 id. 값이 있으면 목록을 다시 그리지 않습니다.
let renamingSessionId = null;
// 편집 중에 들어온 갱신이 있었는지. 편집이 끝나면 그때 한 번만 다시 그립니다.
let renderSessionsPending = false;
// 사이드바 사용량 스트립 상태
let usageItems = [];
let usageLoadedAt = 0;
let usageLoading = false;
let usagePopoverOpen = false;
let agents = [];
let workflow = { decisions: [], tasks: [], roles: [], statuses: [] };
let chatMessages = [];
let pendingAttachments = [];
const approvalQueue = [];
let activeApproval = null;
// 실행 중 질문 카드(question-card.js). 지금 보는 방의 답 기다리는 질문만 입력창 위에 뜬다.
// 보내기·건너뛰기는 같은 실행으로 돌아가고, 처리되면 방이 알려 주는 대로 카드가 사라진다.
const questionCards = questionCard.createQuestionCards({
  container: questionRow,
  document,
  makeAgentAvatar,
  agentById,
  getSessionId: () => activeSessionId,
  answer: (question, answers) => window.chatApi.questionAnswer(question.sessionId, question.questionId, answers),
  skip: (question) => window.chatApi.questionCancel(question.sessionId, question.questionId),
  // 카드가 사라지면 키보드 초점을 입력창으로 돌려준다(눌렀던 버튼이 사라져 초점이 떨어지는 것을 막는다).
  focusComposer: () => composerInput.focus(),
  // 답을 기다리는 질문이 생기거나 사라지면 중지·잠깐 버튼과 '입력 중 / 답변 대기' 표시를 다시 맞춘다.
  onChange: () => {
    renderBusyControls();
    syncQuestionWaiting();
  },
});
const typingAgents = new Set();
let roomTurnState = { current: null, running: [], queue: [], deferred: [] };
const liveRuns = new Map(); // runId → { item, textEl, statusEl, text }
let mentionState = null;
let skillCatalog = null; // $ 목록의 스킬 { sessionId, at, skills } (renderer/chat/composer.js)
let noticeTimer = null;
// 방마다 쓰던 입력 초안. 방을 옮겨도 쓰던 글이 따라가거나 사라지지 않게 한다.
const composerDrafts = new Map();
// 방마다 입력창 위에 접어 둔 긴 붙여넣기 글(sessionId → [{ text }]). 보낼 때 본문 뒤에 붙는다(composer.js).
const composerPastes = new Map();
// 방 설정(sessionMeta)을 바꾸는 요청의 순번. 늦게 온 응답이 최신 설정을 덮지 않게 한다.
let sessionMetaRequest = 0;
// 창 안 확인창이 열려 있으면 그 결과를 돌려줄 함수.
let confirmResolve = null;

const SIDEBAR_WIDTH_KEY = "agora.chat.sidebarWidth";
const SIDEBAR_COLLAPSED_KEY = "agora.chat.sidebarCollapsed";
const DOCTOR_SEEN_KEY = "agora.chat.doctorSeen.v1";
const DISCUSSION_LENGTH_KEY = "agora.chat.discussionLength";
const DISCUSSION_CUSTOM_TURNS_KEY = "agora.chat.discussionCustomTurns";
const DISCUSSION_MODE_KEY = "agora.chat.discussionMode";
const DISCUSSION_PRESET_KEY = "agora.chat.discussionPreset";
const DISCUSSION_CYCLES_KEY = "agora.chat.discussionCycles";
// V1.5 토론 길이 선택지. "manual"(직접 중단할 때까지)도 무한이 아니라
// 실행 상한 50턴을 가진다 — Runtime에 무한루프를 만들지 않는다.
const DISCUSSION_LENGTH_PRESETS = Object.freeze({
  short: 9,
  normal: 15,
  long: 30,
  manual: 50,
});
const SIDEBAR_MIN_WIDTH = 180;
const SIDEBAR_MAX_WIDTH = 420;

applySidebarWidth(localStorage.getItem(SIDEBAR_WIDTH_KEY), false);
setSidebarCollapsed(localStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "true", false);

// 누른 버튼은 곧 사라지므로 초점을 반대편 버튼으로 넘긴다. 그러지 않으면 키보드
// 사용자의 초점이 body로 떨어져 처음부터 다시 Tab을 눌러야 한다.
sidebarToggle.addEventListener("click", () => {
  setSidebarCollapsed(true);
  sidebarOpenButton.focus();
});

sidebarOpenButton.addEventListener("click", () => {
  setSidebarCollapsed(false);
  sidebarToggle.focus();
});

sidebarResizer.addEventListener("pointerdown", (event) => {
  if (appEl.classList.contains("is-sidebar-collapsed")) return;
  event.preventDefault();
  sidebarResizer.setPointerCapture(event.pointerId);
  appEl.classList.add("is-resizing");
});

sidebarResizer.addEventListener("pointermove", (event) => {
  if (!sidebarResizer.hasPointerCapture(event.pointerId)) return;
  applySidebarWidth(event.clientX - appEl.getBoundingClientRect().left, false);
});

sidebarResizer.addEventListener("pointerup", finishSidebarResize);
sidebarResizer.addEventListener("pointercancel", finishSidebarResize);
// 접힌 동안 리사이저는 숨는다(펼치기는 #sidebar-open이 맡는다). 그래서 여기서는
// 펼친 상태만 다룬다.
sidebarResizer.addEventListener("keydown", (event) => {
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    setSidebarCollapsed(true);
    sidebarOpenButton.focus();
    return;
  }
  if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
  event.preventDefault();
  const current = parseFloat(getComputedStyle(appEl).getPropertyValue("--sidebar-width"));
  applySidebarWidth(current + (event.key === "ArrowRight" ? 12 : -12));
});

window.addEventListener("resize", () => {
  const current = parseFloat(getComputedStyle(appEl).getPropertyValue("--sidebar-width"));
  applySidebarWidth(current, false);
});

const ENFORCEMENT_LABEL = {
  sandbox: "샌드박스",
  "tool-policy": "도구 정책",
  "prompt-only": "프롬프트 안내만",
  "api-tools": "API 읽기 도구", "api-read-only": "API 읽기 전용",
  unavailable: "미지원",
};

const AGENT_VISUALS = Object.freeze({
  // 작업용 채팅에서는 캐릭터 그림 대신 각 공급자의 공식 로고를 사용합니다.
  claude: { icon: "./chat-assets/agent-claude.svg", background: "#fff4ed" },
  codex: { icon: "./chat-assets/agent-codex.svg", background: "#f2f4f6" },
  agy: { icon: "./chat-assets/agent-agy.png", background: "#eef4ff" },
});

// 지금 열지 않은 방에 온 시스템 안내. 버리면 사용자가 그 방에 가도 영영 알 수 없으므로
// 두었다가 그 방이 열릴 때(applyFullState) 보여 주고 비운다.
const pendingNotices = new Map();

// --- 세션 사이드바 --- 함수: renderer/chat/sidebar.js, project-settings.js

// 프로젝트별 접힘 상태입니다. 기본은 펼침이고, 사용자가 접은 프로젝트만 기억합니다.
const PROJECT_TREE_CLOSED_KEY = "agora.chat.projectTreeClosed";

const closedProjects = readClosedProjects();

// 현재 보고 있는 채팅이 접힌 프로젝트 안에 있으면 어디에 있는지 알 수 없습니다.
// 편집기들이 하는 것처럼, 선택된 항목은 항상 드러냅니다(이후 수동으로 접는 것은 그대로 유지).
let revealedSessionId = null;

// 프로젝트에 새 채팅을 만들고 바로 입력할 수 있게 한다. 사이드바의 +, 목록의
// '새 채팅' 줄, Ctrl/⌘+N이 전부 여기로 온다.
let creatingChat = false;

// --- 헤더 --- 함수: renderer/chat/header.js, anchormind.js, memory.js

// 방 머리줄의 AnchorMind 기억 상태. 앱 전체 스위치와 이 프로젝트의 스위치가 모두 켜졌을 때만 보인다(값이 없으면 꺼짐).
// 기억하기 버튼은 방식이 끔이 아닐 때 보이고, 메시지는 다시 그리지 않으므로 목록의 is-memory 표시를 CSS가 본다(memory.js).
let anchorMindStatus = null;
const ANCHORMIND_STATE_LABELS = Object.freeze({
  connected: "기억 · 연결됨",
  starting: "기억 · 켜는 중",
  off: "기억 · 꺼짐",
  error: "기억 · 오류",
});

orchestratorChip.addEventListener("click", () => openOrchestratorPopover(orchestratorChip));

if (chkKeepCalling) {
  chkKeepCalling.addEventListener("change", () => {
    void requestSessionMeta((sessionId) => window.chatApi.keepCallingSet(sessionId, chkKeepCalling.checked));
  });
}

// --- 에이전트 칩 + 팝오버 --- 함수: renderer/chat/agents.js, popover.js, workflow-popover.js, anchormind.js

const POPOVER_VARIANTS = ["is-project-settings", "is-new-project", "is-workflow", "is-menu", "is-usage", "is-agent", "is-orchestrator", "is-remember"];

popoverBackdrop.addEventListener("click", closePopover);

confirmOk.addEventListener("click", () => settleConfirm(true));
confirmCancel.addEventListener("click", () => settleConfirm(false));
confirmBackdrop.addEventListener("click", (event) => {
  if (event.target === confirmBackdrop) settleConfirm(false);
});
// Escape는 확인만 닫는다. 창 전체 단축키(팝오버 닫기·새 채팅)까지 전달하지 않는다.
confirmBackdrop.addEventListener("keydown", (event) => {
  if (event.key === "Escape") settleConfirm(false);
  event.stopPropagation();
});
// 모델 팝오버는 바깥 클릭이 실제 입력창까지 닿게 한다. 배경막에서 focus()만
// 호출하면 Windows IME가 실제 클릭으로 포커스를 바꾼 것으로 인식하지 못할 수 있다.
document.addEventListener("pointerdown", (event) => {
  if (popover.hidden || !popover.classList.contains("is-agent") || popover.contains(event.target)) return;
  if (event.target === composerInput && document.activeElement === composerInput) composerInput.blur();
  closePopover();
}, true);
window.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !popover.hidden) closePopover();
  // Ctrl/⌘+N — 지금 프로젝트에 새 채팅. 이름을 고치는 중에는 그 편집이 우선이다.
  if ((event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey
    && String(event.key).toLowerCase() === "n" && activeProjectId && !renamingSessionId) {
    event.preventDefault();
    void createChatIn(activeProjectId);
  }
  // F2로 현재 대화 이름을 바로 고칩니다. 사이드바가 접혀 있으면 상단 제목에서 편집합니다.
  if (event.key === "F2" && activeSessionId && !renamingSessionId) {
    event.preventDefault();
    if (appEl.classList.contains("is-sidebar-collapsed")) startHeaderRename();
    else startSessionRename(activeSessionId);
  }
});

// 창 크기가 바뀌면 기준 버튼과 어긋나므로 닫습니다.
window.addEventListener("resize", () => {
  if (!popover.hidden) closePopover();
});

// AnchorMind 기억 유형. 사람이 고르는 것은 다섯 가지이고, episode(요약)는 기록관만 남겨 목록에서 보이기만 한다.
const ANCHORMIND_TYPE_LABELS = Object.freeze({
  fact: "사실",
  decision: "결정",
  procedure: "절차",
  error: "에러",
  preference: "선호",
  episode: "요약",
});
// AnchorMind는 episode 밖의 기억을 300자에서 잘라 저장한다. 화면도 그 길이까지만 받는다.
const ANCHORMIND_MAX_CHARS = 300;

const WORKFLOW_STATUS_LABELS = Object.freeze({
  todo: "할 일",
  in_progress: "진행 중",
  review: "검토 중",
  done: "완료",
  blocked: "막힘",
});

// 결정·작업 탭의 동작은 목록을 새로 그리려고 팝오버를 다시 만든다. 그때 보던 탭과 아직 저장하지 않은 입력을 이어 주고,
// 응답을 기다리는 사이 사용자가 팝오버를 닫았다면 다시 열지 않는다.
let workflowView = null;
let workflowResume = null;

// --- 토론 팝오버 ---
workflowButton.addEventListener("click", () => openWorkflowPopover(workflowButton));
discussionButton.addEventListener("click", () => {
  openPopover(discussionButton, (root) => {
    const head = document.createElement("div");
    head.className = "popover-head";
    const title = document.createElement("strong");
    title.textContent = "에이전트 토론";
    head.append(title);
    root.append(head);

    const desc = document.createElement("p");
    desc.className = "popover-status";
    desc.textContent = "한 턴씩 차례로 말하고, 합의·결론·패스가 이어지면 스스로 끝냅니다.";
    root.append(desc);

    // V1.5: 자유토론과 구조화 토론을 한 팝오버에서 고른다. 구조화 토론은
    // Preset이 임시 역할과 발언 순서를 정하고, 길이는 cycle 수가 정한다.
    const modeSelect = document.createElement("select");
    for (const [value, label] of [
      ["free", "자유토론"],
      ["structured", "구조화 토론"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      modeSelect.append(option);
    }
    const savedMode = localStorage.getItem(DISCUSSION_MODE_KEY);
    modeSelect.value =
      savedMode === "structured" && discussionPresets.length > 0 ? "structured" : "free";
    if (discussionPresets.length === 0) modeSelect.disabled = true;
    root.append(makeField("토론 방식", modeSelect));

    const availableAgents = agents.filter((agent) => agent.available && agent.enabled);

    const checkboxes = [];
    const checkboxFields = [];
    for (const agent of availableAgents) {
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      checkbox.checked = true;
      checkbox.dataset.agentId = agent.id;
      checkboxes.push(checkbox);
      const field = makeField(`@${agent.id} (${agent.name})`, checkbox);
      checkboxFields.push(field);
      root.append(field);
    }

    // --- 구조화 토론 설정 ---
    const presetSelect = document.createElement("select");
    for (const preset of discussionPresets) {
      const option = document.createElement("option");
      option.value = preset.id;
      option.textContent = `${preset.name} (${preset.stepNames.join(" → ")})`;
      presetSelect.append(option);
    }
    const savedPreset = localStorage.getItem(DISCUSSION_PRESET_KEY);
    if (savedPreset && discussionPresets.some((preset) => preset.id === savedPreset)) {
      presetSelect.value = savedPreset;
    }
    const presetField = makeField("Preset", presetSelect);

    // cycle 상한은 preset의 step 수에 따라 다르다(전체 hard ceiling 50턴 공유,
    // 4-step preset이면 12 cycle). preset을 바꾸면 선택지를 다시 만든다.
    const cycleSelect = document.createElement("select");
    const rebuildCycleOptions = () => {
      const preset = discussionPresets.find((entry) => entry.id === presetSelect.value);
      const maxCycles = Number.isInteger(preset?.maxCycles) && preset.maxCycles >= 1
        ? preset.maxCycles
        : 12;
      const previous = Number.parseInt(cycleSelect.value, 10);
      const saved = Number.parseInt(localStorage.getItem(DISCUSSION_CYCLES_KEY), 10);
      cycleSelect.replaceChildren();
      for (let cycles = 1; cycles <= maxCycles; cycles += 1) {
        const option = document.createElement("option");
        option.value = String(cycles);
        option.textContent = `${cycles} 사이클`;
        cycleSelect.append(option);
      }
      const wanted = Number.isInteger(previous) ? previous : saved;
      cycleSelect.value = String(
        Number.isInteger(wanted) && wanted >= 1 && wanted <= maxCycles
          ? wanted
          : Math.min(3, maxCycles)
      );
    };
    rebuildCycleOptions();
    const cycleField = makeField("반복", cycleSelect);

    const slotWrap = document.createElement("div");
    let slotSelects = [];
    const rebuildSlots = () => {
      slotWrap.replaceChildren();
      slotSelects = [];
      const preset = discussionPresets.find((entry) => entry.id === presetSelect.value);
      if (!preset) return;
      for (let slot = 0; slot < preset.slotCount; slot += 1) {
        const select = document.createElement("select");
        for (const agent of availableAgents) {
          const option = document.createElement("option");
          option.value = agent.id;
          option.textContent = `@${agent.id} (${agent.name})`;
          select.append(option);
        }
        if (availableAgents.length > 0) {
          select.value = availableAgents[slot % availableAgents.length].id;
        }
        slotSelects.push(select);
        slotWrap.append(makeField(preset.slotLabels[slot] || `역할 ${slot + 1}`, select));
      }
    };
    presetSelect.addEventListener("change", () => {
      rebuildSlots();
      rebuildCycleOptions();
    });
    rebuildSlots();

    root.append(presetField, cycleField, slotWrap);

    // V1.5: 토론 길이를 고를 수 있다. 저장된 선택이 없으면 기존 기본(9턴)
    // 그대로다. "직접 중단할 때까지"도 상한 50턴 안에서만 돈다.
    const lengthSelect = document.createElement("select");
    for (const [value, label] of [
      ["short", "짧게 (9턴)"],
      ["normal", "보통 (15턴)"],
      ["long", "길게 (30턴)"],
      ["custom", "직접 설정"],
      ["manual", "직접 중단할 때까지 (최대 50턴)"],
    ]) {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      lengthSelect.append(option);
    }
    const savedLength = localStorage.getItem(DISCUSSION_LENGTH_KEY);
    lengthSelect.value =
      savedLength && (savedLength === "custom" || DISCUSSION_LENGTH_PRESETS[savedLength])
        ? savedLength
        : "short";

    const customInput = document.createElement("input");
    customInput.type = "number";
    customInput.min = "3";
    customInput.max = "50";
    customInput.value = String(
      boundedDiscussionTurns(localStorage.getItem(DISCUSSION_CUSTOM_TURNS_KEY))
    );
    const customField = makeField("발언 수 (3~50)", customInput);

    const lengthField = makeField("토론 길이", lengthSelect);
    root.append(lengthField, customField);

    // 자유토론에는 참가자 체크박스·길이를, 구조화 토론에는 Preset·반복·역할
    // 배정을 보여 준다(제안서 §11.1: 자유토론에서 cycle UI를 숨긴다).
    const syncModeFields = () => {
      const structured = modeSelect.value === "structured";
      for (const field of checkboxFields) field.hidden = structured;
      lengthField.hidden = structured;
      customField.hidden = structured || lengthSelect.value !== "custom";
      presetField.hidden = !structured;
      cycleField.hidden = !structured;
      slotWrap.hidden = !structured;
    };
    modeSelect.addEventListener("change", syncModeFields);
    lengthSelect.addEventListener("change", syncModeFields);
    syncModeFields();

    const startBtn = document.createElement("button");
    startBtn.type = "button";
    startBtn.className = "button button-primary popover-submit";
    startBtn.textContent = "토론 시작";
    startBtn.addEventListener("click", async () => {
      if (modeSelect.value === "structured") {
        const preset = discussionPresets.find((entry) => entry.id === presetSelect.value);
        if (!preset) {
          flashNotice("구조화 토론 Preset을 선택해야 합니다.");
          return;
        }
        const roleAssignments = slotSelects.map((select) => select.value);
        if (new Set(roleAssignments).size < 2) {
          flashNotice("구조화 토론에는 서로 다른 참가자가 두 명 이상 필요합니다.");
          return;
        }
        const cycleBudget = Number.parseInt(cycleSelect.value, 10);
        localStorage.setItem(DISCUSSION_MODE_KEY, "structured");
        localStorage.setItem(DISCUSSION_PRESET_KEY, preset.id);
        localStorage.setItem(DISCUSSION_CYCLES_KEY, String(cycleBudget));
        closePopover();
        await call(
          window.chatApi.discussionStart(activeSessionId, undefined, {
            presetId: preset.id,
            cycleBudget,
            roleAssignments,
          })
        );
        return;
      }
      const agentIds = checkboxes
        .filter((checkbox) => checkbox.checked)
        .map((checkbox) => checkbox.dataset.agentId);
      if (agentIds.length < 2) {
        flashNotice("토론에는 두 명 이상을 선택해야 합니다.");
        return;
      }
      const lengthChoice = lengthSelect.value;
      const turnBudget =
        lengthChoice === "custom"
          ? boundedDiscussionTurns(customInput.value)
          : DISCUSSION_LENGTH_PRESETS[lengthChoice] || DISCUSSION_LENGTH_PRESETS.short;
      localStorage.setItem(DISCUSSION_MODE_KEY, "free");
      localStorage.setItem(DISCUSSION_LENGTH_KEY, lengthChoice);
      if (lengthChoice === "custom") {
        localStorage.setItem(DISCUSSION_CUSTOM_TURNS_KEY, String(turnBudget));
      }
      closePopover();
      await call(window.chatApi.discussionStart(activeSessionId, agentIds, { turnBudget }));
    });
    root.append(startBtn);
  });
});

// --- 워크스페이스 / 권한 ---
// 워크스페이스는 프로젝트 단위 설정이므로 이 칩은 현재 폴더를 보여 주기만 합니다.
// 변경은 프로젝트 설정(사이드바의 ⋯) 한 곳에서만 합니다 — 채팅 화면에서
// 클릭·우클릭으로 프로젝트 전체 설정이 바뀌던 숨은 경로를 없앴습니다.
workspaceButton.addEventListener("click", () => {
  const project = activeProjectEntry();
  if (!project) return;
  const anchor = projectListEl.querySelector(`[data-project-settings="${CSS.escape(project.id)}"]`);
  if (anchor) openProjectSettings(anchor, project);
  else flashNotice("워크스페이스는 프로젝트 설정(⋯)에서 변경할 수 있습니다.");
});

permissionSelect.addEventListener("change", () => {
  const mode = permissionSelect.value;
  void requestSessionMeta((sessionId) => window.chatApi.permissionSet(sessionId, mode));
});

// --- 메시지 렌더링 (모든 텍스트는 textContent로만 삽입) --- 함수: renderer/chat/messages.js

// 연달아 붙은 시스템 알림 묶음에서 최근 몇 개만 남기고 접습니다.
// 스크린샷처럼 "시작 → 취소"가 번갈아 반복되면 같은 문장이 아니라서 위의 ×N 병합으로는
// 줄지 않고, 정작 대화가 화면 밖으로 밀려납니다.
const SYSTEM_RUN_VISIBLE = 3;
let systemToggle = null;

// --- 실시간 실행 이벤트 (스트리밍/상태) --- 함수: renderer/chat/live-runs.js
// 실패한 실행을 그리는 부분입니다. 오류 문구만 남기지 않고,
// 실패 원인 구분과 마지막까지 받은 중간 출력, 진단 정보를 함께 보여줍니다.
const FAILURE_LABELS = {
  "output-limit": "출력 상한 초과로 중단",
  timeout: "시간 초과로 중단",
  error: "실행 오류",
};

const FAILED_PARTIAL_DISPLAY_CHARS = 20000;

// 화면 표시 한도입니다. provider 출력 한도나 프로세스 수집 한도와 별개이며,
// 이 한도를 넘어도 실행은 그대로 계속되고 최종 답변을 계속 기다립니다.
const LIVE_DISPLAY_LIMIT_CHARS = 200000;
const LIVE_DISPLAY_TAIL_CHARS = 120000;

// 질문 카드가 답을 기다리는 동안은 에이전트가 쓰는 중이 아니라 사용자를 기다리는 중이다. 그동안 진행 글을 멈추고
// 사실대로 알린 뒤, 카드가 처리되면 원래 표시로 돌린다(기다리는 사이 온 상태 글은 돌아올 때 보여 준다).
const QUESTION_WAIT_STATUS = "질문에 답하면 이어서 합니다";

// --- 타이핑 표시 --- 함수: renderer/chat/live-runs.js

// --- 첨부 (작성 중) --- 함수: renderer/chat/composer.js

attachButton.addEventListener("click", async () => {
  const sessionId = activeSessionId;
  const result = await call(window.chatApi.attachmentsAdd(sessionId));
  if (!result) return;
  if (sessionId !== activeSessionId) return;
  pendingAttachments = result.pendingAttachments || pendingAttachments;
  for (const failure of result.errors || []) {
    flashNotice(`${failure.name}: ${failure.error}`);
  }
  renderPendingAttachments();
});

composerBox.addEventListener("dragover", (event) => {
  event.preventDefault();
  composerBox.classList.add("is-dragover");
});
composerBox.addEventListener("dragleave", () => composerBox.classList.remove("is-dragover"));
composerBox.addEventListener("drop", async (event) => {
  event.preventDefault();
  composerBox.classList.remove("is-dragover");
  const paths = [...(event.dataTransfer?.files || [])]
    .map((file) => window.chatApi.pathForFile(file))
    .filter(Boolean);
  if (paths.length === 0) return;
  const sessionId = activeSessionId;
  const result = await call(window.chatApi.attachmentsAddDropped(sessionId, paths));
  if (!result) return;
  if (sessionId !== activeSessionId) return;
  pendingAttachments = result.pendingAttachments || pendingAttachments;
  for (const failure of result.errors || []) {
    flashNotice(`${failure.name}: ${failure.error}`);
  }
  renderPendingAttachments();
});

// Ctrl+V: 캡처 그림·복사한 파일은 첨부하고, 긴 글은 입력창 위 칩으로 접고, 나머지 글자는 그대로 붙여 넣는다.
composerInput.addEventListener("paste", onComposerPaste);

// --- 멘션 자동완성 --- 함수: renderer/chat/composer.js

// --- 입력창 --- 함수: renderer/chat/composer.js

composerInput.addEventListener("input", () => {
  autoresize();
  updateMentionPopup();
});

composerInput.addEventListener("click", updateMentionPopup);

composerInput.addEventListener("keydown", (event) => {
  // 캐럿만 옮겨졌을 수 있으니 확정 키 전에 현재 캐럿 기준으로 팝업을 다시 맞춘다(어긋나면 닫혀 Enter는 전송으로 간다).
  if (mentionState && (event.key === "Tab" || event.key === "Enter")) updateMentionPopup();
  if (mentionState && !mentionPopup.hidden) {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveMentionSelection(1);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      moveMentionSelection(-1);
      return;
    }
    if (event.key === "Tab" || (event.key === "Enter" && mentionEnterPicks())) {
      event.preventDefault();
      acceptMention(mentionState.index);
      return;
    }
    if (event.key === "Escape") {
      event.preventDefault();
      closeMentionPopup();
      return;
    }
  }
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendCurrentMessage();
  }
});

composerInput.addEventListener("blur", () => {
  setTimeout(closeMentionPopup, 120);
});

// Windows IME focus hardening.
//
// 계측으로 확인한 사실: 창이 blur될 때 Chromium은 focus된 요소에 DOM blur
// 이벤트만 보내고 document.activeElement는 그 요소로 남겨 둔다. 그래서 다른
// 창에 갔다가 돌아와 composer를 다시 클릭해도 이미 activeElement라서 focus
// 전환이 전혀 일어나지 않는다(복귀 후 클릭에 mousedown/click만 있고 focus
// 이벤트 없음). IME 입력 컨텍스트가 갱신될 계기가 없는 상태가 이렇게 만들어진다.
//
// 그래서 창이 blur되면 DOM focus를 실제로 놓고, 복귀 시 창 활성화가 끝난 다음
// 프레임에 되돌려 준다. 이렇게 해야 진짜 focus 전환이 생겨 IME 입력 컨텍스트가
// 새로 만들어진다. focus()를 반복 호출하는 방식은 전환 없이 같은 상태를 덮어쓸
// 뿐이라 쓰지 않는다.
//
// 주의: 보고된 증상(조합 문자열이 화면 좌상단 흰 상자에 표시)은 자동화
// 하네스에서 재현되지 않았다. 이 코드는 위에서 측정한 stale focus 상태를
// 제거하는 hardening이며, 그 증상의 확정된 원인 수정으로 단정하지 않는다.
let imeRefocusTarget = null;

window.addEventListener("blur", () => {
  const active = document.activeElement;
  if (active === composerInput) {
    imeRefocusTarget = active;
    active.blur();
  } else {
    imeRefocusTarget = null;
  }
});

window.addEventListener("focus", () => {
  const target = imeRefocusTarget;
  imeRefocusTarget = null;
  if (!target || target.disabled) return;
  requestAnimationFrame(() => {
    // 사용자가 복귀 직후 다른 곳을 눌렀다면 그 focus를 빼앗지 않습니다.
    const active = document.activeElement;
    if (active && active !== document.body) return;
    if (target.disabled) return;
    target.focus();
  });
});

// 알려진 상위 계층(Electron/Chromium + Windows 한국어 IME) 동작:
// 조합 중에 창이 blur되면 조합 중이던 마지막 음절이 commit되지 않고
// compositionend 직후 deleteContentBackward로 삭제된다. 이미 확정된 문자열은
// 그대로 남는다. Agora 코드가 없는 최소 Electron textarea에서도 동일하게
// 재현되므로 앱 계층 결함이 아니며, 여기서 문자열을 되살리는 보정은 하지 않는다
// (강제 복원은 조합 상태와 어긋날 수 있어 더 나쁜 실패를 만든다).
sendButton.addEventListener("click", sendCurrentMessage);
stopButton.addEventListener("click", () => call(window.chatApi.stop(activeSessionId)));
// 잠깐: 중지와 같이 진행 중인 응답·대기 턴을 모두 멈추되, 발언권을 사용자에게 돌리고 다음 메시지 전까지 AI끼리의 호출도 막는다.
interjectButton.addEventListener("click", () => call(window.chatApi.turnInterject(activeSessionId)));

newProjectButton.addEventListener("click", async () => {
  openNewProjectPopover(newProjectButton);
});

// 재탐지 버튼은 글자 없는 아이콘이라, 도는 동안 aria-busy로 아이콘을 돌려
// 눌렸다는 것과 아직 끝나지 않았다는 것을 보여 주고 중복 실행을 막는다.
refreshProvidersButton.addEventListener("click", async () => {
  if (refreshProvidersButton.getAttribute("aria-busy") === "true") return;
  refreshProvidersButton.setAttribute("aria-busy", "true");
  try {
    const result = await call(window.chatApi.providersRefresh());
    if (result?.providers) {
      providers = result.providers;
      diagnostics = result.diagnostics || diagnostics;
      flashNotice("CLI 탐지를 새로 고쳤습니다.", false);
      renderHeader();
      if (!doctorBackdrop.hidden) renderDoctor();
    }
  } finally {
    refreshProvidersButton.removeAttribute("aria-busy");
  }
});

doctorButton.addEventListener("click", () => openDoctor());
doctorClose.addEventListener("click", closeDoctor);
doctorDone.addEventListener("click", closeDoctor);
doctorBackdrop.addEventListener("click", (event) => {
  if (event.target === doctorBackdrop) closeDoctor();
});
doctorRefresh.addEventListener("click", async () => {
  doctorRefresh.disabled = true;
  doctorRefresh.textContent = "진단 중…";
  const result = await call(window.chatApi.providersRefresh());
  if (result?.providers) providers = result.providers;
  if (result?.diagnostics) diagnostics = result.diagnostics;
  renderDoctor();
  renderHeader();
  doctorRefresh.disabled = false;
  doctorRefresh.textContent = "다시 진단";
});

sessionTitleEl.addEventListener("click", startHeaderRename);

// --- 타이틀바 ---
document.getElementById("btn-settings").addEventListener("click", () => window.chatApi.openSettings());
document.getElementById("btn-minimize").addEventListener("click", () => window.chatApi.minimize());
document.getElementById("btn-maximize").addEventListener("click", () => window.chatApi.maximize());
document.getElementById("btn-close").addEventListener("click", () => window.chatApi.close());
window.chatApi.onMaximizedState((isMaximized) => {
  document.querySelector(".icon-maximize").style.display = isMaximized ? "none" : "";
  document.querySelector(".icon-restore").style.display = isMaximized ? "" : "none";
});

// --- 상태 적용 ---
function applyFullState(full) {
  if (full.providers) providers = full.providers;
  if (full.diagnostics) diagnostics = full.diagnostics;
  if (full.discussionPresets) discussionPresets = full.discussionPresets;
  if (full.projects) projects = full.projects;
  if (full.workflow) workflow = full.workflow;
  if (Object.hasOwn(full, "activeProjectId")) activeProjectId = full.activeProjectId;
  if (full.sessions) sessions = full.sessions;
  if (full.sessionsByProject) sessionsByProject = full.sessionsByProject;
  if (Object.hasOwn(full, "activeSessionId")) switchActiveSession(full.activeSessionId);

  // 세션을 안 옮겨도(새로고침, 처음 열 때) 그 방의 오케스트레이션 스냅숏으로 맞춘다. 다른
  // 방의 상태가 잠깐이라도 비치면 안 되므로 full.session이 없으면(방이 없음) 바로 비운다.
  orchestration = full.session?.orchestration || null;

  if (full.session) {
    sessionMeta = full.session.meta;
    agents = full.session.agents || [];
    typingAgents.clear();
    for (const agentId of full.session.typing || []) typingAgents.add(agentId);
    roomTurnState = full.session.turnState || { current: null, queue: [], deferred: [] };
    pendingAttachments = full.session.pendingAttachments || [];
    // 창이 닫혀 있던 사이 온 승인 요청도 여기서 되살아난다(이미 아는 요청은 건너뛴다).
    for (const approval of full.session.pendingApprovals || []) addApproval(approval);
    // 답을 기다리던 질문도 같은 방식으로 되살아난다(처리된 기록은 카드가 아니라 대화에 한 줄로 남아 있다).
    questionCards.replaceAll(full.session.userQuestions || []);
    renderAllMessages(full.session.messages);
    showPendingNotices();
    scrollToBottom(true);
  }

  if (full.error) {
    showPersistentWarning(`저장소 문제: ${full.error} — 대화가 저장되지 않을 수 있습니다.`);
  } else if (full.readOnly) {
    showPersistentWarning("이 .agora 저장소는 더 새로운 버전이 만든 것이라 읽기 전용으로 열렸습니다.");
  } else {
    delete storeWarning.dataset.persistent;
  }

  // renderSessions는 트리 전체를 다시 그리므로 한 번만 호출합니다.
  renderProjects();
  renderHeader();
  renderAgents();
  renderTyping();
  renderPendingAttachments();
  showNextApproval();
  syncComposerLock();
}

// --- 이벤트 구독 --- 도구 승인 카드 함수: renderer/chat/approvals.js
window.chatApi.onMessage(({ sessionId, message }) => {
  if (sessionId !== activeSessionId) return;
  appendMessage(message);
});
window.chatApi.onTyping(({ sessionId, agentId, busy }) => {
  if (sessionId !== activeSessionId) return;
  if (busy) typingAgents.add(agentId);
  else typingAgents.delete(agentId);
  renderTyping();
});
window.chatApi.onTurnState(({ sessionId, ...state }) => {
  if (sessionId !== activeSessionId) return;
  roomTurnState = {
    current: state.current || null,
    // 독립 발언은 여러 담당자가 동시에 돈다. current 하나만 받으면 나머지가
    // 화면 판단에서 사라진다.
    running: Array.isArray(state.running) ? state.running : [],
    queue: Array.isArray(state.queue) ? state.queue : [],
    deferred: Array.isArray(state.deferred) ? state.deferred : [],
  };
  renderHeader();
  renderBusyControls();
});
// 라운드·실행 횟수와 지휘 AI. 큐·타이핑과 같은 전환 지점마다 함께 나오지만(§(5)), 바로
// 반영되게 따로도 구독한다.
window.chatApi.onOrchestration(({ sessionId, orchestration: next }) => {
  if (sessionId !== activeSessionId) return;
  orchestration = next || null;
  renderOrchestrationStatus();
});
// room이 요청자 없이 meta를 바꿀 때(예: 지휘 AI를 못 쓰게 돼 오케스트레이터 모드가 스스로 꺼질 때)
// 머리줄 칩·입력창 안내문이 낡은 상태로 멈춰 있지 않게 최신 meta로 다시 그린다.
window.chatApi.onMeta?.(({ sessionId, meta }) => {
  if (sessionId !== activeSessionId || !meta) return;
  sessionMeta = meta;
  renderHeader();
});
window.chatApi.onUserQuestion?.(({ sessionId, question }) => {
  if (sessionId !== activeSessionId) return;
  // 카드가 뜨면 입력 영역이 커져 대화 영역이 줄어든다. 스크롤 위치는 그대로라 가장 새 줄이 아래로 밀려나므로,
  // 바닥을 보던 사람(카드가 뜨기 전에 잰다)은 다시 바닥에 붙인다. 위로 올려 읽던 사람은 건드리지 않는다.
  const stick = isNearBottom();
  questionCards.apply(question);
  scrollToBottom(stick);
});
window.chatApi.onReset(({ sessionId }) => {
  if (sessionId !== activeSessionId) return;
  // 방을 비우면 방이 질문 기록도 지운다(알림은 reset 하나뿐이다).
  questionCards.replaceAll([]);
  renderAllMessages([]);
  chatMessages = [];
  typingAgents.clear();
  // 세션 비우기 시 백엔드도 대기를 지웠지만 agents emit이 따로 오지 않을 수
  // 있어, 화면의 대기 배지를 로컬에서도 즉시 내린다.
  for (const agent of agents) {
    agent.awaitingUser = false;
    agent.awaitingQuestion = null;
    agent.awaitingMulti = false;
  }
  renderAgents();
  roomTurnState = { current: null, running: [], queue: [], deferred: [] };
  // Stage C — 방 reset(중지/초기화) 시 이 방의 남은 승인 카드를 모두 제거한다(late accept 방지 UX).
  // 다른 방의 요청은 그 방에서 답해야 하므로 남긴다.
  for (let i = approvalQueue.length - 1; i >= 0; i -= 1) {
    if (approvalQueue[i].sessionId === sessionId) approvalQueue.splice(i, 1);
  }
  if (activeApproval && activeApproval.sessionId === sessionId) {
    activeApproval = null;
    approvalBackdrop.hidden = true;
  }
  showNextApproval();
  syncComposerLock();
  renderTyping();
  // 방 비우기는 room 쪽에서도 오케스트레이션을 끝내지만(stopAllSilently), 그 안내가 이 reset보다
  // 늦게 와도 화면에 죽은 라운드·실행 횟수가 남지 않게 여기서도 바로 지운다.
  orchestration = null;
  renderOrchestrationStatus();
});
window.chatApi.onSystemNotice(({ text, sessionId }) => {
  if (sessionId && sessionId !== activeSessionId) {
    const texts = pendingNotices.get(sessionId) || [];
    if (!texts.includes(text)) pendingNotices.set(sessionId, [...texts, text]);
    return;
  }
  appendMessage({ authorType: "system", error: true, text, ts: Date.now() });
});
window.chatApi.onRunEvent(handleRunEvent);
window.chatApi.onSessionsChanged((payload) => {
  if (payload.projects) projects = payload.projects;
  if (payload.workflow) workflow = payload.workflow;
  if (Object.hasOwn(payload, "activeProjectId")) activeProjectId = payload.activeProjectId;
  sessions = payload.sessions || sessions;
  // 초기 chat:state(CLI 탐지 포함)가 느릴 때 이 이벤트가 먼저 도착합니다.
  // 트리 데이터를 함께 받지 않으면 그 사이 사이드바가 "채팅 없음"으로 그려집니다.
  if (payload.sessionsByProject) sessionsByProject = payload.sessionsByProject;
  if (Object.hasOwn(payload, "activeSessionId")) switchActiveSession(payload.activeSessionId);
  renderProjects();
  renderMemoryButtons();
  const entry = activeSessionEntry();
  if (entry && sessionMeta && entry.title !== sessionMeta.title) {
    sessionMeta = { ...sessionMeta, title: entry.title };
    renderHeader();
  }
  // 방이 바뀌었으면 새 방의 대기 승인을 올린다(이전 방 카드는 switchActiveSession이 내렸다).
  // 질문 카드는 지금 방 것만 그린다(새 방의 질문은 곧 오는 상태 스냅숏이 채운다).
  questionCards.render();
  showNextApproval();
  syncComposerLock();
});
window.chatApi.onWorkflowChanged(({ projectId, workflow: nextWorkflow }) => {
  if (projectId !== activeProjectId || !nextWorkflow) return;
  workflow = nextWorkflow;
});
window.chatApi.onAgents(({ sessionId, agents: nextAgents }) => {
  if (sessionId !== activeSessionId) return;
  agents = nextAgents || [];
  renderAgents();
  renderHeader();
});
// 시작 뒤 백그라운드로 CLI 버전·모델 목록이 갱신되면 main이 새 목록을 밀어 줍니다.
// 열려 있는 모델 선택(팝오버·프로젝트 설정)은 다시 열어야 새 목록을 봅니다.
window.chatApi.onProviders?.((payload) => {
  if (!payload) return;
  if (Array.isArray(payload.providers)) providers = payload.providers;
  if (Array.isArray(payload.diagnostics)) diagnostics = payload.diagnostics;
  renderHeader();
  if (!doctorBackdrop.hidden) renderDoctor();
  if (payload.modelsChanged) {
    flashNotice("모델 목록을 새로 불러왔습니다. 모델 선택을 다시 열면 반영됩니다.", false);
  }
});
// 기억(AnchorMind) 상태는 시작할 때 한 번 묻고, 그 뒤로는 바뀔 때마다 main이 밀어 준다.
window.chatApi.onAnchorMindStatus?.((status) => {
  anchorMindStatus = status;
  renderAnchorMindStatus();
});
call(window.chatApi.anchorMindStatus?.()).then((result) => {
  if (!result) return;
  anchorMindStatus = result.status;
  renderAnchorMindStatus();
});

approvalApprove.addEventListener("click", () => answerApproval("approve"));
approvalDeny.addEventListener("click", () => answerApproval("deny"));
window.chatApi.onApprovalRequest((payload) => {
  addApproval(payload);
  showNextApproval();
  syncComposerLock();
});
// 승인 id에 방 id가 들어 있어 전역에서 유일하다. 다른 방 것이어도 그 카드는 거둔다.
window.chatApi.onApprovalResolved(({ approvalId }) => {
  dismissApproval(approvalId);
  syncComposerLock();
});
// main이 저장된 화면 설정을 밀어 주는 것은 창이 처음 뜰 때뿐이라, 새로고침하면 기본 색으로 돌아간다.
// 시작할 때 직접 가져오되, 그 사이 더 새 값이 밀려왔다면 그것을 덮지 않는다.
let appearancePushed = false;
window.chatApi.onAppearance((appearance) => {
  appearancePushed = true;
  applyAppearance(appearance);
});
call(window.chatApi.appearanceGet()).then((result) => {
  if (!appearancePushed && result?.appearance) applyAppearance(result.appearance);
});

// --- 사용량 (사이드바 스트립 + 팝오버) --- 함수: renderer/chat/usage.js
const USAGE_STALE_MS = 60000;

usageButton.addEventListener("click", () => {
  if (usagePopoverOpen) {
    closePopover();
    return;
  }
  openUsagePopover();
  void refreshUsageIfStale();
});

// 사용량은 항상 떠 있는 대신 접기/펼치기입니다. 기본은 접힘이고, 펼친 상태를 기억합니다.
// 접혀 있는 동안에는 사용량 조회 자체를 하지 않아 시작이 가볍습니다.
const USAGE_FOLD_KEY = "agora.chat.usageOpen";
let usageOpen = localStorage.getItem(USAGE_FOLD_KEY) === "true";

usageFoldToggle.addEventListener("click", () => {
  usageOpen = !usageOpen;
  localStorage.setItem(USAGE_FOLD_KEY, String(usageOpen));
  applyUsageFold();
  if (usageOpen) void refreshUsageIfStale();
});
applyUsageFold();

// 다른 창에서 사용량을 쓰고 돌아왔을 수 있으므로 포커스 복귀 때 한 번 확인합니다. (60초 스로틀)
// 접혀 있고 팝오버도 닫혀 있으면 확인할 필요가 없습니다.
window.addEventListener("focus", () => {
  if (usageOpen || usagePopoverOpen) void refreshUsageIfStale();
});



// 창을 줄이거나 질문 카드 영역이 커져 대화 영역이 작아지면 스크롤 위치는 그대로라 가장 새 줄(입력 중 표시,
// 대기 중인 메시지 표시)이 보이는 부분 아래로 밀려난다. 바닥을 보던 사람은 크기가 바뀔 때 바닥에 다시 붙이고,
// 위로 올려 읽던 사람은 건드리지 않는다. 바닥이었는지는 사용자 자신의 스크롤로만 기억한다.
let pinnedToBottom = true;
let pinnedClientHeight = chatScroll.clientHeight;
chatScroll.addEventListener("scroll", () => {
  // 대화 영역 높이가 바뀌며 생긴 스크롤은 사용자가 한 것이 아니다.
  if (chatScroll.clientHeight !== pinnedClientHeight) {
    pinnedClientHeight = chatScroll.clientHeight;
    return;
  }
  pinnedToBottom = isNearBottom();
});
if (typeof ResizeObserver === "function") {
  new ResizeObserver(() => {
    pinnedClientHeight = chatScroll.clientHeight;
    if (pinnedToBottom) chatScroll.scrollTop = chatScroll.scrollHeight;
  }).observe(chatScroll);
}

// --- 초기화 ---
bindSidebarSearch(); bindRoomMenu();
(async () => {
  if (usageOpen) void loadUsage();
  const full = await call(window.chatApi.state());
  if (full) {
    applyFullState(full);
    if (localStorage.getItem(DOCTOR_SEEN_KEY) !== "true") openDoctor({ firstRun: true });
  }
  composerInput.focus();
})();
