"use strict";
// Gemini API 참여자(@gemini-api)의 공급자 지식: 키, 모델 목록, 사고 단계, 탐지 레코드.
//
// AGY(Antigravity CLI)와는 다른 참여자다. AGY는 소비자 구독을 CLI로 부르고, 이쪽은 AI Studio API 키로
// Gemini API를 직접 부른다(Antigravity 약관이 소비자 구독을 다른 앱에서 감싸는 것을 막는다, agy-policy.js).
// 실행 파일이 없으므로 registry의 CLI 탐지를 거치지 않고, 탐지 서비스의 extraProviders로 목록에 더한다.
//
// 키는 아틀리에(AIG/atelier)가 Windows 자격 증명 관리자에 저장해 둔 것을 같이 읽는다. 사용자가 정했다(2026-11-30).
// Agora는 키를 쓰지 않고 읽기만 한다. 키 값은 로그·대화·설정 파일에 남기지 않는다.
const CREDENTIAL_TARGET = "atelier/gemini-api-key";
const GEMINI_API_ID = "gemini-api";
const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";
// 탐지가 CLI 목록과 함께 기다리므로 짧게 둔다(오프라인이면 이만큼 늦어진다).
const LIST_TIMEOUT_MS = 8000;
// 모델 목록은 자주 바뀌지 않는다. 탐지 때마다 묻지 않게 잠깐 들고 있는다.
const MODEL_CACHE_MS = 10 * 60 * 1000;

// Gemini 3부터 쓰는 공통 사고 단계. 표에 없는 모델에는 이것을 열고, 받지 않으면 API의 거절 문장을 그대로 보인다.
const GENERIC_THINKING_LEVELS = Object.freeze(["low", "medium", "high"]);

// 공통 단계와 다르게 받는 모델만 적는다. 아틀리에 gemini-adapter.js의 표를 옮겼다.
// https://ai.google.dev/gemini-api/docs/thinking (2026-09-20 확인)
const THINKING_LEVELS = Object.freeze({
  "gemini-3.6-flash": ["minimal", "low", "medium", "high"],
  "gemini-3.5-flash": ["minimal", "low", "medium", "high"],
  "gemini-3.5-flash-lite": ["minimal", "low", "medium", "high"],
  "gemini-3-flash-preview": ["minimal", "low", "medium", "high"],
  "gemini-3-pro-preview": ["low", "high"],
});

function thinkingEffortsForModel(model, info = {}) {
  if (THINKING_LEVELS[model]) return [...THINKING_LEVELS[model]];
  // 2.x는 thinkingLevel 대신 thinkingBudget을 받는다. 단계를 보내면 400이다.
  if (!model || /^gemini-[12]\./.test(model) || info.thinking === false) return [];
  return [...GENERIC_THINKING_LEVELS];
}

// 글을 내지 않는 계열. 이름에 이 말이 들어가면 대화 목록에서 뺀다.
const SKIP_MODEL_WORDS = Object.freeze([
  "embedding", "tts", "image", "nano-banana", "audio", "live", "transcribe", "robotics", "computer-use", "customtools",
  "aqa",
]);

// 자격 증명 저장소는 예전에 문자열도 JSON으로 감싸 저장했다("AIza…"). 그 꼴이면 풀어 준다.
function normalizeKey(raw) {
  let value = String(raw || "").trim();
  if (value.startsWith('"')) {
    try {
      const parsed = JSON.parse(value);
      if (typeof parsed === "string") value = parsed.trim();
    } catch {
      // JSON이 아니면 원문 그대로 둔다.
    }
  }
  return value;
}

// 이 키로 부를 수 있는 텍스트 모델. 이름을 코드에 적어 두지 않고 키에 묻는다.
async function listModels({ key, fetch: fetchImpl = globalThis.fetch, signal } = {}) {
  const models = [];
  let pageToken = "";
  for (let page = 0; page < 5; page += 1) {
    const query = new URLSearchParams({ pageSize: "1000", ...(pageToken ? { pageToken } : {}) });
    const response = await fetchImpl(`${ENDPOINT}?${query}`, { headers: { "x-goog-api-key": key }, signal });
    const text = await response.text();
    if (!response.ok) throw new Error(`Gemini HTTP ${response.status}: ${text.slice(0, 200)}`);
    const body = JSON.parse(text);
    for (const entry of body.models || []) {
      const id = String(entry?.name || "").replace(/^models\//, "");
      if (!id.startsWith("gemini-") || !(entry.supportedGenerationMethods || []).includes("generateContent")) continue;
      if (SKIP_MODEL_WORDS.some((word) => id.includes(word))) continue;
      if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/.test(id)) continue;
      models.push({ id, label: entry.displayName || id, thinking: entry.thinking === true });
    }
    pageToken = body.nextPageToken || "";
    if (!pageToken) break;
  }
  return models;
}

// 대화에 먼저 내놓을 모델. 최신 Flash 계열이 빠르고 싸다. 없으면 목록의 첫 모델.
function pickDefaultModel(models) {
  const ids = models.map((model) => model.id);
  const flash = ids.filter((id) => /^gemini-\d+(\.\d+)?-flash$/.test(id))
    .sort((a, b) => parseFloat(b.slice(7)) - parseFloat(a.slice(7)));
  return flash[0] || ids[0] || null;
}

// 쓰기 권한 방에서도 읽기 도구만 준다(파일 수정은 Claude·Codex 몫). 방 권한은 참여자 모두가 같이 쓰므로
// 쓰기를 '미지원'으로 두면 쓰기 방에서 이 참여자를 부를 수 없게 된다.
const PERMISSIONS = Object.freeze({
  chat: Object.freeze({ supported: true, enforcement: "api-tools" }),
  "workspace-read": Object.freeze({ supported: true, enforcement: "api-tools" }),
  "workspace-write": Object.freeze({ supported: true, enforcement: "api-read-only" }),
});

function baseRecord() {
  return {
    id: GEMINI_API_ID,
    name: "Gemini API",
    color: "#4285f4",
    // "gemini"는 AGY가 쓴다(agy.js). 겹치지 않는 이름만 둔다.
    aliases: [GEMINI_API_ID, "제미나이"],
    commandPath: null,
    needsShell: false,
    version: null,
    efforts: [],
    allowCustomModel: false,
    supportsImages: true,
    permissions: PERMISSIONS,
    guiInstalled: false,
    // CLI가 아니라 API 키로 연결하는 레코드라는 표지. 키가 없을 때(status "absent")에도 남아 있어서
    // 진단·팝오버가 CLI 설치 대신 키 안내를 고르는 근거가 된다(provider-capabilities.js의 connectionOf).
    connection: "api-key",
    // 진단의 [키 발급 안내]가 여는 주소. 외부 주소 허용 목록에도 오른다(channels-app.js).
    installUrl: "https://aistudio.google.com/apikey",
    loginCommand: null,
  };
}

function absentRecord(reason) {
  return {
    ...baseRecord(),
    status: "absent",
    reason,
    models: [],
    modelOptions: [],
    authStatus: "unauthenticated",
    authReason: reason,
  };
}

function readyRecord(models) {
  const defaultId = pickDefaultModel(models);
  return {
    ...baseRecord(),
    status: "api",
    reason: "",
    models: models.map((model) => model.id),
    modelOptions: models.map((model) => ({
      id: model.id,
      label: model.label,
      isDefault: model.id === defaultId,
      efforts: thinkingEffortsForModel(model.id, model),
    })),
    authStatus: "authenticated",
    authReason: "",
  };
}

// 탐지 서비스가 부르는 extraProviders. 키를 읽고 모델 목록을 물어 레코드 하나를 돌려준다.
// 실패해도 CLI 탐지를 막지 않도록 언제나 레코드를 돌려주고, 목록 조회에는 시간 제한을 둔다.
function createGeminiApiProvider({ readKey, fetch: fetchImpl = globalThis.fetch, now = Date.now } = {}) {
  let cached = null;

  async function key() {
    if (typeof readKey !== "function") return "";
    try {
      return normalizeKey(await readKey(CREDENTIAL_TARGET));
    } catch {
      return "";
    }
  }

  async function records({ force = false } = {}) {
    if (!force && cached && now() - cached.at < MODEL_CACHE_MS) return [cached.record];
    const apiKey = await key();
    if (!apiKey) {
      return [absentRecord("Gemini API 키가 없습니다. 아틀리에의 설정 > 모델 연결에서 등록하면 같이 씁니다.")];
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), LIST_TIMEOUT_MS);
    try {
      const models = await listModels({ key: apiKey, fetch: fetchImpl, signal: controller.signal });
      const record = models.length ? readyRecord(models) : absentRecord("이 키로 부를 수 있는 Gemini 모델이 없습니다.");
      cached = { at: now(), record };
      return [record];
    } catch (error) {
      const message = error?.name === "AbortError" ? "응답 시간 초과" : (error?.message || String(error));
      // 키는 있지만 목록을 못 받았다. 다음 탐지 때 다시 묻는다.
      return [absentRecord(`Gemini 모델 목록을 받지 못했습니다: ${message.slice(0, 200)}`)];
    } finally {
      clearTimeout(timer);
    }
  }

  return { records, readKey: key };
}

module.exports = {
  CREDENTIAL_TARGET, ENDPOINT, GEMINI_API_ID, GENERIC_THINKING_LEVELS, PERMISSIONS,
  createGeminiApiProvider, listModels, normalizeKey, pickDefaultModel, thinkingEffortsForModel,
};
