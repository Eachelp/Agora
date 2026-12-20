"use strict";
// scripts/smoke.js의 화면 캡처(가짜 IPC)가 쓰는 고정 자료. 프로젝트 3개, 방 5개, 여러 종류의 메시지, 참가자 3명.
// 공급자 목록은 실제 탐지 코드(createCapabilityService)를 가짜 실행기로 돌려 만든다. 실행 파일을 찾거나 띄우지 않는다.
// Gemini는 기본값인 API 모드다(설정 값 없음, gemini-api.js). 가짜 키·가짜 모델 목록으로 만들고 Google을 부르지 않는다.
// 방 참가자는 실제 코드(roomAgentsFromCapabilities)로 만든다. API 모드를 끈 뒤의 화면(CLI 모드, 대화만 방)도 같은 길로 만든다.
// 시각은 고정값이라 다시 찍어도 같은 화면이 나온다(시간대는 이 PC의 것).
const path = require("node:path");

const SRC = path.join(__dirname, "..", "src");
const { createCapabilityService, toPublicProviders } = require(path.join(SRC, "providers", "provider-capabilities"));
const { toDiagnostics } = require(path.join(SRC, "providers", "provider-diagnostics"));
const { normalizeFontSize, normalizeUiTheme } = require(path.join(SRC, "appearance-settings"));
const { AGY_SELF_MANAGED_HINT } = require(path.join(SRC, "antigravity-account-switcher"));
const { createGeminiApiProvider } = require(path.join(SRC, "providers", "gemini-api"));
const { roomAgentsFromCapabilities } = require(path.join(SRC, "chat", "chat-agents"));
const { optionalState } = require(path.join(SRC, "optional-features"));

const T0 = Date.parse("2026-12-18T09:00:00+09:00");
const at = (minutes) => T0 + minutes * 60000;
const ROOM = "smoke-room-1";
const WORKSPACE = "D:\\Work\\agora-dev";

// 가짜 키와 가짜 모델 목록. 모드는 설정 값이 없을 때(undefined)이거나 사용자가 끈 뒤(false)다.
function geminiApi(mode) {
  const models = [
    { name: "models/gemini-3.8-flash", displayName: "Gemini 3.8 Flash", supportedGenerationMethods: ["generateContent"], thinking: true },
  ];
  return createGeminiApiProvider({
    credentials: { read: async () => "AIzaSmokeKey" },
    fetch: async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ models }) }),
    getMode: () => mode,
  });
}

// 세 CLI가 모두 깔려 있고 로그인된 것처럼 답하는 가짜 실행기로 실제 탐지를 돌린다.
async function providerRecords(mode) {
  const apiMode = geminiApi(mode);
  const bin = "C:\\smoke\\bin";
  const files = new Set(["claude", "codex", "agy"].map((name) => path.win32.join(bin, `${name}.exe`)));
  const service = createCapabilityService({
    platform: "win32",
    env: { PATH: bin, PATHEXT: ".exe", LOCALAPPDATA: "C:\\smoke\\local", APPDATA: "C:\\smoke\\roaming" },
    home: "C:\\smoke\\home",
    fs: {
      existsSync: (file) => files.has(file),
      statSync: (file) => {
        if (!files.has(file)) throw new Error("ENOENT");
        return { mtimeMs: T0, size: 1 };
      },
    },
    runCommand: async (file, args) => ({
      ok: true,
      stdout: args[0] === "--version" ? `${path.win32.basename(file, ".exe")} 9.9.9 (smoke)` : "",
      stderr: "",
    }),
    cache: { get: () => null, set: () => {} },
    apiMode,
  });
  const records = await service.discover();
  // main이 화면에 보내는 모양(ipc/providers.js): Gemini에는 API 모드 토글의 지금 값을 싣는다.
  const providers = toPublicProviders(records).map((provider) =>
    (provider.id === apiMode.providerId ? { ...provider, apiMode: { enabled: apiMode.modeEnabled() } } : provider));
  return { records, payload: { providers, diagnostics: toDiagnostics(records) } };
}

const roomAgents = (records) => roomAgentsFromCapabilities(records, {}, "chat").map((agent) => ({
  ...agent, awaitingUser: false, awaitingQuestion: null, awaitingOptions: [], awaitingMulti: false,
}));

const CLAUDE_REPLY = [
  "## 렌더링 점검 결과",
  "",
  "세 가지를 확인했습니다.",
  "",
  "| 항목 | 상태 | 비고 |",
  "|---|:---:|---|",
  "| 표 | 통과 | 열 정렬 유지 |",
  "| 코드 블록 | 통과 | `js` 언어 표시 |",
  "| 목록 | 확인 필요 | 세 단계 들여쓰기 |",
  "",
  "1. 표 머리줄이 굵게 보입니다.",
  "2. 코드 블록은 가로로 넘치면 스크롤됩니다.",
  "   - 하위 목록도 들여쓰기가 맞습니다.",
  "",
  "```js",
  "function lineCount(text) {",
  "  return text.split(\"\\n\").length - (text.endsWith(\"\\n\") ? 1 : 0);",
  "}",
  "```",
  "",
  "인라인 수식 $a^2 + b^2 = c^2$ 도 그려집니다.",
].join("\n");

const CODEX_REPLY = [
  "변경 제안입니다. **급한 것부터** 적었습니다.",
  "",
  "- [x] 표 셀 안의 `\\|` 처리",
  "- [ ] 주소 끝 구두점 정리",
  "",
  "```diff",
  "- const FENCE = /^```/;",
  "+ const FENCE = /^(`{3,}|~{3,})/;",
  "```",
  "",
  "> 인용: 펜스 길이는 여는 쪽과 같거나 길어야 닫힌다.",
].join("\n");

const messages = [
  { id: "m1", authorType: "user", author: "user", ts: at(0), text: "@claude @codex 채팅 화면에서 표·코드·목록이 제대로 보이는지 확인해 줘.",
    attachments: [{ id: "a1", name: "render-check.png", kind: "image", mime: "image/png", size: 48213 }] },
  { id: "m2", authorType: "agent", author: "claude", ts: at(1), text: CLAUDE_REPLY,
    agentMeta: { model: "opus", effort: "high", usage: { promptTokens: 1840, completionTokens: 512, totalTokens: 2352 } } },
  { id: "m3", authorType: "agent", author: "codex", ts: at(2), text: CODEX_REPLY, agentMeta: { effort: "medium" } },
  { id: "m4", authorType: "system", author: "system", ts: at(3), text: "@claude, @codex 토론을 시작합니다. (최대 9턴)" },
  { id: "m5", authorType: "agent", author: "claude", ts: at(4), text: "마크다운 보강은 1단계에 넣는 데 찬성합니다. 의존성이 없고 시험으로 고정하기 쉽습니다." },
  { id: "m6", authorType: "agent", author: "codex", ts: at(5), text: "동의합니다. 다만 표 열 정렬은 디자인 토대와 함께 보는 편이 낫습니다.\n\n**합의:** 1단계는 펜스와 표 셀만." },
  { id: "m7", authorType: "system", author: "system", ts: at(6), text: "참가자들이 합의하거나 결론에 도달해 토론을 마쳤습니다.",
    discussionMeta: { discussionId: "d1", startMessageId: "m4", endMessageId: "m6", concluded: true, completed: 2, budget: 9,
      incomplete: false, reason: "concluded", failures: [], participants: ["claude", "codex"] } },
  { id: "m8", authorType: "agent", author: "agy", ts: at(7), error: true, failureKind: "timeout",
    text: "응답이 없어 실행을 멈췄습니다.", partialText: "목록을 정리하는 중입니다. 첫째, 표는" },
  { id: "m9", authorType: "user", author: "user", ts: at(8), text: "@agy 위 표를 세 줄로 요약해 줘." },
];

// 내장 기억 방식이 켜진 프로젝트(기억하기 단추와 기억 탭이 보인다).
const memory = { memoryMode: "builtin", builtinMemoryOn: true };
const projects = [
  { id: "p-agora", name: "Agora 개선", workspace: WORKSPACE, createdAt: at(-900), updatedAt: at(8), ...memory },
  { id: "p-report", name: "연구 보고서", workspace: null, createdAt: at(-800), updatedAt: at(-60), ...memory },
  { id: "uncategorized", name: "분류되지 않음", workspace: null, createdAt: at(-1000), updatedAt: at(-1000), ...memory },
];

// 기억 탭(chat:memories:list)의 고정 자료: 사용자 등급·사용자 발언 근거·AI 추정·고정·잠든 기억이 하나씩, 출처와 이전 판이 있는 것도 있다.
const memoryRow = (id, type, trust, text, extra = {}) => ({
  id, type, trust, text, status: "active", pinned: false, createdAt: at(-60 * 24 * 12), updatedAt: at(-60 * 24 * 12), supersedes: null,
  source: { sessionId: null, messageId: null, author: "user" }, dormant: false, uses: 0, history: [], ...extra,
});
const memories = {
  mode: "builtin", readOnly: false, deletedCount: 2, pinnedCount: 1,
  records: [
    memoryRow("mem-1", "preference", "user", "답변은 존댓말로, 결론부터 쓴다.", { pinned: true, uses: 4 }),
    memoryRow("mem-2", "decision", "grounded", "배포는 금요일 오후에만 한다. 긴급 수정은 승인을 받은 뒤에 한다.", {
      uses: 2, source: { sessionId: ROOM, messageId: "m2", author: "claude", quote: "배포는 금요일 오후에만 하자" },
      history: [{ text: "배포는 목요일 오후에만 한다.", trust: "agent", createdAt: at(-60 * 24 * 20) }],
    }),
    memoryRow("mem-3", "fact", "agent", "릴리스 노트는 매주 월요일에 공유 폴더에 올라온다.", { source: { sessionId: null, messageId: null, author: "codex" } }),
    memoryRow("mem-4", "procedure", "user", "시험과 앱 띄우기는 격리 도구를 거쳐서만 돌린다.", { uses: 1 }),
    memoryRow("mem-5", "summary", "agent", "토론 요약: 마크다운 보강은 1단계에 넣고, 표 열 정렬은 디자인 토대와 함께 본다.", {
      dormant: true, source: { sessionId: null, messageId: null, author: "import", file: "p-agora.md" },
    }),
  ],
};

const room = (id, projectId, title, minutes, extra = {}) => ({ id, projectId, title, updatedAt: at(minutes), status: "idle", ...extra });
const sessionsByProject = {
  "p-agora": [
    room(ROOM, "p-agora", "채팅 화면 점검", 8, { status: "running", waitingQuestion: true }),
    room("smoke-room-2", "p-agora", "릴리스 노트 초안", -30),
    room("smoke-room-3", "p-agora", "기억 설계 토론", -120),
  ],
  "p-report": [room("smoke-room-4", "p-report", "문헌 정리", -60)],
  uncategorized: [room("smoke-room-5", "uncategorized", "새 채팅", -300)],
};

const usage = [
  { id: "claude", label: "Claude", gauges: [
    { label: "5시간", usedPercent: 42, resetText: "오후 2:00 초기화" },
    { label: "주간", usedPercent: 18, resetText: "12/22 09:00 초기화" },
  ] },
  { id: "codex", label: "Codex", gauges: [
    { label: "5시간", usedPercent: 76, resetText: "오전 11:30 초기화" },
    { label: "주간", usedPercent: 91, resetText: "12/20 18:00 초기화" },
  ] },
  { id: "agy", label: "AGY", note: "API 모드", gauges: [] },
];

// 사용자 지정 7색(smoke --theme custom). 기본과 7칸 모두 다른 색이다(test/smoke-layout.test.js가 확인한다).
const CUSTOM_UI_THEME = Object.freeze({
  page: "#fdf6e3", sidebar: "#f1e7cf", surface: "#fffdf6", ink: "#2b2118", muted: "#7a6a55", accent: "#0f766e", line: "#e3d5b8",
});
const baseAppearance = { fontFamily: "", fontSize: normalizeFontSize(), showAwaiting: true };

const ACCOUNT = { label: "smoke@example.com", active: true, email: "smoke@example.com", hasAuth: true };
const settings = {
  autoStart: false,
  logins: {},
  providers: [
    { id: "claude", label: "Claude", accounts: [{ ...ACCOUNT, key: "claude-1", plan: "max" }], accountsNote: "" },
    { id: "codex", label: "Codex", accounts: [{ ...ACCOUNT, key: "codex-1", plan: "plus" }], accountsNote: "" },
    { id: "agy", label: "AGY", accounts: [], selfManagedHint: AGY_SELF_MANAGED_HINT,
      accountsNote: "표시할 계정 정보가 없습니다. 로그인 여부는 agy에서 확인하세요." },
  ],
  usage,
  geminiKey: { source: "agora" },
  anchorMind: { enabled: false, folder: "", startCommand: "", stopCommand: "",
    status: { enabled: false, state: "off", reason: null, serverVersion: null, versionWarning: null, deprecationWarning: null } },
  // 선택 기능은 모두 꺼진 기본값(main의 getSettingsData가 보내는 것과 같은 길)이다.
  ...optionalState({}),
};

// 채널 이름 → 처리기. 여기 없는 채널은 smoke.js가 { ok: true }로 답한다.
async function createFixtures(theme = "default") {
  // dark도 사용자 7색을 저장해 둔 채 어둡게로 찍는다(어두운 토큰이 7색에 덮이지 않는지 화면으로 본다).
  const appearance = {
    ...baseAppearance,
    colorScheme: theme === "dark" ? "dark" : "light",
    uiTheme: theme === "default" ? normalizeUiTheme() : { ...CUSTOM_UI_THEME },
  };
  const settingsData = { ...settings, appearance };
  const { records, payload: providerPayload } = await providerRecords(undefined);
  const agents = roomAgents(records);
  // API 모드를 끈 뒤(CLI 모드): 이 방은 대화만이라 Gemini가 빠진다.
  const cli = await providerRecords(false);
  const cliAgents = roomAgents(cli.records);
  const awaiting = { awaitingUser: true, awaitingQuestion: "어느 브랜치에 올릴까요?", awaitingOptions: ["stage/1.6.1", "main"] };
  const state = {
    error: null,
    ...providerPayload,
    projects,
    activeProjectId: "p-agora",
    sessions: sessionsByProject["p-agora"],
    sessionsByProject,
    activeSessionId: ROOM,
    readOnly: false,
    session: {
      meta: { id: ROOM, title: "채팅 화면 점검", projectId: "p-agora", workspace: WORKSPACE, permissionMode: "chat", agents: {},
        status: "running", readOnly: false, orchestrator: { enabled: false, leadId: null }, keepCalling: false },
      agents,
      messages,
      typing: [],
      turnState: { current: null, queue: [], deferred: [] },
      orchestration: null,
      pendingApprovals: [],
      pendingQuestions: [],
      userQuestions: [],
      pendingAttachments: [],
    },
  };
  // 메시지만 찍은 뒤 main이 밀어 주는 이벤트로 보낸다: 답변 대기, 실행 중 질문 카드, 입력 중 표시, 실시간 초안.
  const run = (kind, extra = {}) => ["chat:run-event", { sessionId: ROOM, runId: "run-agy", agentId: "agy", kind, ...extra }];
  const liveEvents = [
    ["chat:agents", { sessionId: ROOM, agents: agents.map((agent) => (agent.id === "codex" ? { ...agent, ...awaiting } : agent)) }],
    ["chat:user-question", { sessionId: ROOM, question: {
      questionId: "q1", sessionId: ROOM, agentId: "claude", runId: "run-q1", turnId: "turn-q1", status: "pending", createdAt: at(9),
      questions: [{ question: "릴리스 노트에 어떤 범위를 넣을까요?", options: ["버그 수정만", "새 기능까지"], multiSelect: false }],
    } }],
    ["chat:typing", { sessionId: ROOM, agentId: "agy", busy: true }],
    run("run-start"),
    run("status", { label: "생각 중" }),
    run("delta", { text: "요약하면 다음과 같습니다.\n1. 표와 코드 블록은 통과했습니다." }),
  ];
  // 작업 단계 표시: 단계가 쌓이는 실행 중 초안과, 그 뒤에 답이 온 실행(단계가 닫힌 목록으로 접힌다).
  const stepRun = (runId, kind, extra = {}) => ["chat:run-event", { sessionId: ROOM, runId, agentId: runId === "run-steps" ? "codex" : "claude", kind, ...extra }];
  const step = (runId, id, type, target, status, detail = null) => stepRun(runId, "step", { step: { id, type, tool: null, target, detail, status } });
  const stepEvents = [
    // 질문에 답해 카드가 사라진 뒤 이어서 일하는 모습(카드가 남아 있으면 대화 영역이 좁아 두 말풍선이 한 화면에 안 든다).
    ["chat:user-question", { sessionId: ROOM, question: { ...liveEvents.find(([channel]) => channel === "chat:user-question")[1].question, status: "answered" } }],
    stepRun("run-steps", "run-start", { model: "opus", effort: "high" }),
    step("run-steps", "s1", "read", "src/renderer/chat/live-runs.js", "done"),
    step("run-steps", "s2", "search", "createStepTracker", "done"),
    step("run-steps", "s3", "edit", "src/chat.css", "done"),
    step("run-steps", "s4", "command", "node --test test/run-steps-ui.test.js test/chat-run-steps.test.js test/chat-run-telemetry.test.js test/chat-agent-runner-telemetry.test.js", "running"),
    stepRun("run-steps-done", "run-start", { model: "opus", effort: "high" }),
    step("run-steps-done", "d1", "read", "src/chat/room/response-turn.js", "done"),
    step("run-steps-done", "d2", "command", "npm test", "failed", "종료 코드 1"),
    step("run-steps-done", "d3", "edit", "src/chat/chat-run-steps.js", "done"),
    stepRun("run-steps-done", "run-end", { ok: true }),
    ["chat:message", { sessionId: ROOM, message: { id: "m9", authorType: "agent", author: "claude", runId: "run-steps-done", ts: at(10),
      text: "시험이 한 번 실패해서 단계 형식을 고친 뒤 다시 통과했습니다.", agentMeta: { model: "opus", effort: "high" } } }],
  ];
  // 코드 강조: 한 화면에 들어가도록 언어마다 한 줄짜리 블록(json·diff는 시험이 본다).
  const CODE_REPLY = [
    "```ts",
    "const count = (text: string) => text.split(\"\\n\").length; // 1 이상",
    "```",
    "",
    "```python",
    "total = sum(i for i in items if i is not None) or 0  # 합계",
    "```",
    "",
    "```bash",
    "if [ -f package.json ]; then npm test; fi  # 시험",
    "```",
    "",
    "```css",
    ".code-block { margin: 8px 0; color: #9ece6a; /* 강조 */ }",
    "```",
    "",
    "```html",
    "<a href=\"https://example.com\" target=\"_blank\">링크</a> <!-- 바깥 글 -->",
    "```",
    "",
    "```sql",
    "SELECT name FROM rooms WHERE id = 10 -- 열 번째 방",
    "```",
  ].join("\n");
  const codeEvents = [["chat:message", { sessionId: ROOM, message: { id: "m10", authorType: "agent", author: "claude", ts: at(11), text: CODE_REPLY } }]];
  // 스킬 공유: 입력창 $ 목록이 읽는 가짜 스킬(실제 사용자 폴더는 읽지 않는다)과, 스킬이 붙은 사용자 메시지.
  const skills = [
    { name: "review", description: "변경된 코드를 읽고 버그와 빠진 시험을 찾아 알려 준다. 사용자가 코드 검토, 리뷰, PR 점검, 바뀐 부분 확인을 요청하거나 이거 괜찮은지 봐 줘 처럼 말할 때 쓴다. 정확성 문제를 먼저 찾고 취향 차이는 뒤로 미루며, 고칠 곳은 파일과 줄로 알려 준다", provider: "claude" },
    { name: "tdd", description: "실패하는 시험을 먼저 쓰고 통과시키는 순서로 기능을 만든다", provider: "claude" },
    { name: "mattpocock-skills:diagnosing-bugs", description: "고치기 어려운 버그와 느려진 곳을 재현부터 좁혀 간다", provider: "claude" },
    { name: "deploy-checklist", description: "배포 전에 확인할 것을 순서대로 짚는다", provider: "codex" },
    { name: "translate-ko", description: "영어 문서를 한국어 말투에 맞춰 옮긴다", provider: "agy" },
  ];
  const skillEvents = [
    ["chat:message", { sessionId: ROOM, message: { id: "m10", authorType: "user", author: "user", ts: at(11),
      text: "@claude $review 지금 바꾼 부분을 봐 줘", skills: [skills[0]] } }],
  ];
  // 한도 넘기기 제안: 이름으로 부른 참가자가 한도에 걸린 방. 요청, 한도 오류 말풍선, 그 뒤의 제안(단추가 달린 알림).
  const limitEvents = [
    ["chat:message", { sessionId: ROOM, message: { id: "m-limit-1", authorType: "user", author: "user", ts: at(12), text: "@claude 위 표를 세 줄로 요약해 줘." } }],
    ["chat:message", { sessionId: ROOM, message: { id: "m-limit-2", authorType: "agent", author: "claude", ts: at(12), error: true, failureKind: "error",
      text: "사용 한도에 도달했습니다. 약 2시간 후 다시 시도할 수 있습니다. 다른 담당자에게 보내거나 리셋 후 다시 보내 주세요." } }],
    ["chat:message", { sessionId: ROOM, message: { id: "m-limit-3", authorType: "system", author: "system", ts: at(12),
      text: "Claude가 한도에 걸렸습니다. @codex에게 넘길까요?", limitHandoff: { fromAgentId: "claude", toAgentId: "codex", requestId: "m-limit-1" } } }],
  ];
  // 변경 파일 패널(선택 기능): 목록·diff와 git 폴더가 아닌 방. smoke-room-3은 git 폴더가 아닌 프로젝트의 방인 셈이다.
  const gitFiles = [
    { path: "src/renderer/chat/header.js", status: "M", added: 12, removed: 3 },
    { path: "src/chat/chat-ipc.js", status: "M", added: 2, removed: 0 },
    { path: "src/chat/workspace-git.js", status: "?", added: null, removed: null },
    { path: "src/renderer/chat/some/very/long/directory/name/that/should/shrink/before/the/file/name/with-a-long-file-name.js", status: "M", added: 1, removed: 1 },
    { path: "docs/오래된 메모.md", status: "D", added: 0, removed: 18 },
    { path: "build/icon.ico", status: "M", added: null, removed: null },
  ];
  const gitDiff = [
    "@@ -41,7 +41,9 @@ function renderHeader() {",
    "   const entry = activeSessionEntry();",
    "   sessionTitleEl.textContent = sessionMeta?.title || entry?.title || \"세션\";",
    "-  const workspace = activeProjectEntry()?.workspace || null;",
    "+  const project = activeProjectEntry();",
    "+  const workspace = project?.workspace || null;",
    "   workspaceLabel.textContent = workspace ? baseName(workspace) : \"워크스페이스 없음\";",
    "+  workspaceButton.title = workspace ? workspace + \" · 프로젝트 설정(⋯)에서 변경합니다. 이 줄은 일부러 길게 써서 가로 스크롤이 생기는지 본다\" : \"\";",
    "@@ -90,3 +92,4 @@ function renderHeader() {",
    "   renderProviderHealth();",
    "+  renderMemoryButtons();",
    "   const discussable = agents.length > 1;",
    "",
  ].join("\n");
  // 명령 실행기(선택 기능): 가짜 main이 실행 중 상태를 보내고 곧이어 출력과 종료 코드를 chat:command:update로 보낸다.
  const commandOutput = [
    "> agora@1.11.0 test",
    "> node --test",
    "",
    "✔ 기억 선택: 낱말이 겹치지 않아도 뜻이 가까운 기억을 고른다 (1.2ms)",
    "✔ 명령 실행기: 한글 출력이 깨지지 않는다 (48ms)",
    "✔ 패널: 탭이 둘이면 탭 줄이 보인다 (0.8ms)",
    "D:\\Projects\\Agora\\src\\renderer\\chat\\some\\very\\long\\directory\\name\\that\\should\\wrap\\inside\\the\\panel\\output.js",
    "ℹ tests 3",
    "ℹ pass 3",
    "ℹ fail 0",
  ].join("\n");
  const handlers = {
    "chat:command:run": (event, input) => {
      const send = (snapshot) => event.sender.isDestroyed() || event.sender.send("chat:command:update", snapshot);
      const snapshot = { sessionId: input.sessionId, command: input.command, running: true, text: "", omitted: false, exit: null };
      send(snapshot);
      setTimeout(() => send({ ...snapshot, running: false, text: commandOutput, exit: { code: 0, signal: null, stopped: false, ms: 1840 } }), 100);
      return { ok: true };
    },
    "chat:git:status": (_event, input) => (input?.sessionId === "smoke-room-3" ? { ok: true, kind: "not-repo" } : { ok: true, kind: "ok", truncated: false, files: gitFiles }),
    "chat:git:diff": (_event, input) => (input?.path === "build/icon.ico" ? { ok: true, kind: "binary" } : { ok: true, kind: "text", diff: gitDiff, truncated: false }),
    "chat:skills:list": () => ({ ok: true, skills }),
    "chat:state": () => ({ ok: true, ...state }),
    "chat:providers:refresh": () => ({ ok: true, ...providerPayload }),
    "chat:gemini-api-mode:set": () => ({ ok: true, ...cli.payload }),
    "chat:appearance:get": () => ({ ok: true, appearance }),
    "chat:usage": () => ({ ok: true, data: usage }),
    "chat:anchormind:status": () => ({ ok: true, status: settings.anchorMind.status }),
    "chat:memories:list": () => ({ ok: true, ...memories }),
    // AI 기억 정리(선택 기능): 기본은 꺼짐이고, 켠 장면이 memories.consolidate를 잠시 켠다. 제안은 합치기 하나와 고치기 하나.
    "chat:memories:consolidate": () => ({ ok: true, groups: 2, rejected: 0, proposals: [
      { id: "prop-1", op: "merge", text: "배포는 금요일 오후에만 하고, 긴급 수정은 승인을 받은 뒤에 한다.",
        from: ["배포는 금요일 오후에만 한다.", "긴급 수정은 승인을 받은 뒤에 배포한다."] },
      { id: "prop-2", op: "correct", text: "릴리스 노트는 매주 월요일에 공유 폴더에 올라온다.", from: ["릴리스 노트는 월요일 공유 폴더에 올라옴"] },
    ] }),
    // 사이드바 검색 장면: 제목만 맞은 방, 글이 맞은 방, 아주 긴 제목.
    "chat:sessions:search": () => ({ ok: true, results: [
      { sessionId: "smoke-room-3", title: "기억 설계 토론", snippet: "", ts: at(-120) },
      { sessionId: "smoke-room-3", title: "기억 설계 토론", snippet: "…기억을 프로젝트별로 나누고, 요약은 기록 담당이 토론이 끝난 뒤에 남기기로 했습니다.", ts: at(-125) },
      { sessionId: ROOM, title: "채팅 화면 점검", snippet: "…프로젝트 기록의 기억 탭에서 자세히를 눌러 근거를 펼쳐 봅니다.", ts: at(-4) },
      { sessionId: "smoke-room-2", title: "릴리스 노트 초안과 배포 순서를 정리한 아주 긴 제목의 방", snippet: "…기억 애드온 연결은 설정 창의 기억 칸에서 확인합니다.", ts: at(-40) },
    ] }),
    "settings:get": () => ({ ok: true, data: settingsData }),
    "settings:usage": () => ({ ok: true, data: settingsData }),
    "settings:embed-check": () => ({ ok: true, dims: 1024 }),
    "settings:fonts": () => ({ ok: true, data: ["Malgun Gothic", "Segoe UI"] }),
  };
  // API 모드를 끈 뒤 main이 밀어 주는 참가자 목록.
  const cliModeEvents = [["chat:agents", { sessionId: ROOM, agents: cliAgents }]];
  return { handlers, memories, liveEvents, stepEvents, codeEvents, cliModeEvents, skillEvents, limitEvents };
}

module.exports = { CUSTOM_UI_THEME, createFixtures };
