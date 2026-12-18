"use strict";
// Gemini(@agy)의 "API 모드": AI Studio API 키로 Gemini REST API를 직접 부른다. 키, 모델 목록, 사고 단계, 탐지 레코드.
//
// Gemini의 기본은 이 API 모드다(사용자 결정 2026-12-18). API 모드인 동안 탐지 서비스가 agy 정의 자리에 이 모듈의 레코드를
// 둔다(provider-capabilities.js의 apiMode). 그동안 agy 실행 파일은 한 번도 띄우지 않는다(사용량 조회도). 참여자 Gemini의
// 팝오버에서 API 모드를 끄면 Antigravity CLI(agy)를 사용자의 Antigravity 로그인으로 부르는 CLI 모드가 된다. CLI 모드는
// 도구를 쓰는 읽기·쓰기 방에서만 부른다(대화만 방은 막는다, agy-policy.js).
//
// 키를 읽는 순서: Agora가 저장한 키(AGORA_CREDENTIAL_TARGET) → 없으면 아틀리에(AIG/atelier)가 저장한 키(사용자 결정, 2026-11-30).
// Agora는 자기 항목에만 쓰고 지운다. 아틀리에 항목은 다른 앱 것이라 읽기만 한다. 키 값은 로그·대화·설정 파일·화면 응답에 남기지 않는다.
// 자격 증명 저장소는 호출자(main.js)가 넣어 준다. 이 모듈은 credential-store를 직접 부르지 않아 시험이 실제 저장소에 닿지 않는다.
const AGORA_CREDENTIAL_TARGET = "agora/gemini-api-key";
const ATELIER_CREDENTIAL_TARGET = "atelier/gemini-api-key";
// 자격 증명 항목의 사용자 이름. Windows 저장소의 기본값("antigravity")을 쓰지 않는다.
const CREDENTIAL_USERNAME = "agora";
// API 모드를 두는 참여자. 화면 이름은 Gemini, 색·로고·별칭은 AGY 정의를 그대로 쓴다.
const API_MODE_PROVIDER_ID = "agy";
const ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/models";
// 키 발급 주소. 진단의 [키 발급 안내]가 열고, 외부 주소 허용 목록에도 오른다(channels-app.js).
const KEY_URL = "https://aistudio.google.com/apikey";
// 탐지가 CLI 목록과 함께 기다리므로 짧게 둔다(오프라인이면 이만큼 늦어진다). 키 저장 전 확인도 같은 시간을 쓴다.
const LIST_TIMEOUT_MS = 8000;
// 모델 목록은 자주 바뀌지 않는다. 탐지 때마다 묻지 않게 잠깐 들고 있는다.
const MODEL_CACHE_MS = 10 * 60 * 1000;
const NO_KEY_REASON = "Gemini API 키가 없습니다. 설정 > 계정에서 키를 넣으세요. 아틀리에에 등록한 키가 있으면 같이 씁니다.";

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

// 참여자 정의(agy.js의 definition)에서 id·이름·색·별칭을 받아 API 모드 레코드의 바탕을 만든다.
function baseRecord(def) {
  return {
    id: def.id,
    name: def.name,
    color: def.color,
    aliases: [...(def.aliases || [def.id])],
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
    installUrl: KEY_URL,
    loginCommand: null,
  };
}

function absentRecord(def, reason) {
  return {
    ...baseRecord(def),
    status: "absent",
    reason,
    models: [],
    modelOptions: [],
    authStatus: "unauthenticated",
    authReason: reason,
  };
}

function readyRecord(def, models) {
  const defaultId = pickDefaultModel(models);
  return {
    ...baseRecord(def),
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

// 오류 문장에 키가 섞여 나가지 않게 지운다(HTTP 응답 본문을 오류에 싣는 곳이 있다).
function scrubKey(message, key) {
  const text = String(message || "");
  return key ? text.split(key).join("(키)") : text;
}

async function listModelsWithTimeout(key, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LIST_TIMEOUT_MS);
  try {
    return await listModels({ key, fetch: fetchImpl, signal: controller.signal });
  } catch (error) {
    const message = error?.name === "AbortError" ? "응답 시간 초과" : (error?.message || String(error));
    throw new Error(scrubKey(message, key).slice(0, 200));
  } finally {
    clearTimeout(timer);
  }
}

// credentials: { read(target), write(target, value, username), delete(target) }. 호출자가 넣는다(main.js는 credential-store).
// getMode·setMode: API 모드 켜짐 여부를 앱 설정에 읽고 쓴다(main.js의 settings.json geminiApiMode). 기본은 API 모드라서
// 값이 없으면(새 프로필, 값을 저장한 적 없는 기존 프로필) 켜짐이고, 직접 끈 false만 꺼짐(AGY CLI 모드)이다.
function createGeminiApiProvider({
  credentials = null, fetch: fetchImpl = globalThis.fetch, now = Date.now, getMode = () => false, setMode = () => {},
} = {}) {
  const modeOn = () => getMode() !== false;
  let cached = null;
  // 마지막으로 모델 목록을 받은 레코드. 조회가 잠깐 실패해도(서버 오류·오프라인) 이 목록으로 계속 부를 수 있게 둔다.
  // 키를 저장하거나 지울 때만 버린다(invalidate는 다시 탐지할 때마다 불리므로 여기서 버리지 않는다).
  let lastGood = null;
  // 키 출처("agora" | "atelier" | "none"). 설정 창을 그릴 때마다 저장소를 두 번 읽지 않게 들고 있다가 저장·지우기에 비운다.
  let knownSource = null;
  // 마지막으로 키를 찾은 항목. 다음에는 그 항목부터 읽어 아틀리에 키를 쓰는 사람도 차례마다 저장소를 한 번만 읽는다.
  // 저장·지우기 때 비우고, 그 항목에 키가 없어졌으면 처음 순서(Agora → 아틀리에)로 다시 찾는다.
  let lastTarget = null;

  async function readTarget(target) {
    if (typeof credentials?.read !== "function") return "";
    try {
      return normalizeKey(await credentials.read(target));
    } catch {
      return "";
    }
  }

  // 지금 쓸 키와 그 출처. Agora 항목이 먼저다.
  async function resolveKey() {
    const order = [AGORA_CREDENTIAL_TARGET, ATELIER_CREDENTIAL_TARGET];
    if (lastTarget) order.sort((a, b) => (a === lastTarget ? -1 : b === lastTarget ? 1 : 0));
    for (const target of order) {
      const key = await readTarget(target);
      if (key) {
        lastTarget = target;
        return { key, source: target === AGORA_CREDENTIAL_TARGET ? "agora" : "atelier" };
      }
    }
    lastTarget = null;
    return { key: "", source: "none" };
  }

  async function readKey() {
    const { key, source } = await resolveKey();
    knownSource = source;
    return key;
  }

  // 화면에 보내는 키 상태. 키 값은 싣지 않는다. refresh면 들고 있던 출처를 버리고 다시 읽는다(아틀리에 키는 밖에서 바뀔 수 있다).
  async function keyStatus({ refresh = false } = {}) {
    if (refresh || !knownSource) await readKey();
    return { source: knownSource };
  }

  function invalidate() {
    cached = null;
    knownSource = null;
    lastTarget = null;
  }

  // 탐지 서비스가 API 모드인 정의 자리에서 부른다(provider-capabilities.js). 언제나 레코드를 돌려주고 던지지 않는다.
  async function record(def, { force = false } = {}) {
    if (!force && cached && now() - cached.at < MODEL_CACHE_MS) return { ...cached.record };
    const apiKey = await readKey();
    if (!apiKey) return absentRecord(def, NO_KEY_REASON);
    try {
      const models = await listModelsWithTimeout(apiKey, fetchImpl);
      const next = models.length ? readyRecord(def, models) : absentRecord(def, "이 키로 부를 수 있는 Gemini 모델이 없습니다.");
      cached = { at: now(), record: next };
      if (next.status === "api") lastGood = next;
      return { ...next };
    } catch (error) {
      // 키는 있지만 목록을 못 받았다. 다음 탐지 때 다시 묻는다. 그동안은 마지막으로 받은 목록이 있으면 그것을 쓴다.
      if (lastGood) {
        return { ...lastGood, catalogStale: true, reason: `Gemini 모델 목록을 새로 받지 못해 마지막으로 받은 목록을 씁니다: ${error.message}` };
      }
      return absentRecord(def, `Gemini 모델 목록을 받지 못했습니다: ${error.message}`);
    }
  }

  // 설정 창의 [저장]: 입력한 키로 모델 목록을 먼저 받아 본 뒤 Agora 항목에 저장한다. 실패하면 저장하지 않고 까닭을 던진다.
  async function saveKey(raw) {
    const key = normalizeKey(raw);
    if (!key) throw new Error("키를 입력하세요.");
    if (/\s/.test(key) || key.length > 200) throw new Error("키 형식이 올바르지 않습니다.");
    if (typeof credentials?.write !== "function") throw new Error("이 PC에서는 키를 저장할 수 없습니다.");
    let models;
    try {
      models = await listModelsWithTimeout(key, fetchImpl);
    } catch (error) {
      throw new Error(`키를 확인하지 못해 저장하지 않았습니다: ${error.message}`);
    }
    if (!models.length) throw new Error("이 키로 부를 수 있는 Gemini 모델이 없어 저장하지 않았습니다.");
    try {
      await credentials.write(AGORA_CREDENTIAL_TARGET, key, CREDENTIAL_USERNAME);
      lastGood = null;
    } catch (error) {
      throw new Error(`키를 저장하지 못했습니다: ${scrubKey(error?.message || String(error), key)}`);
    } finally {
      invalidate();
    }
    return { source: "agora", modelCount: models.length };
  }

  // 설정 창의 [지우기]와 "이 PC에서 모든 로그인 지우기": Agora 항목만 지운다. 아틀리에 항목은 건드리지 않는다.
  async function clearKey() {
    if (typeof credentials?.delete !== "function") throw new Error("이 PC에서는 저장한 키를 지울 수 없습니다.");
    lastGood = null;
    try {
      await credentials.delete(AGORA_CREDENTIAL_TARGET);
    } catch (error) {
      throw new Error(`저장한 키를 지우지 못했습니다: ${error?.message || String(error)}`);
    } finally {
      invalidate();
    }
  }

  return {
    providerId: API_MODE_PROVIDER_ID,
    // 탐지 서비스가 정의마다 묻는다: 이 정의를 지금 API로 부르는가.
    isEnabled: (providerId) => providerId === API_MODE_PROVIDER_ID && modeOn(),
    modeEnabled: modeOn,
    setModeEnabled: (enabled) => setMode(Boolean(enabled)),
    record,
    readKey,
    keyStatus,
    saveKey,
    clearKey,
    invalidate,
  };
}

module.exports = {
  AGORA_CREDENTIAL_TARGET, API_MODE_PROVIDER_ID, ATELIER_CREDENTIAL_TARGET, ENDPOINT, GENERIC_THINKING_LEVELS, KEY_URL,
  NO_KEY_REASON, PERMISSIONS,
  createGeminiApiProvider, listModels, normalizeKey, pickDefaultModel, thinkingEffortsForModel,
};
