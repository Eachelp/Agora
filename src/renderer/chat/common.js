// 여러 화면 파일이 함께 쓰는 도우미: 참가자·공급자 찾기, 모델·노력 표기, 아바타, 알림, IPC 호출(call, requestSessionMeta), 선택 기능의 화면 파일 싣기(loadOptionalScript).
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function effortLabel(value) {
  return effortRules.LABELS[value] || value;
}

function agentById(id) {
  return agents.find((agent) => agent.id === id) || null;
}

function providerById(id) {
  return providers.find((provider) => provider.id === id) || null;
}

// 이 권한(주지 않으면 지금 방 권한)으로는 부를 수 없는 공급자면 그 권한 정보({ supported: false, reason, reasonShort })를 준다.
// CLI 모드 Gemini의 대화만이 그렇다(providers/agy.js). 설치·로그인 문제가 아니라 권한 때문이라고 말할 때 쓴다.
// 설치·로그인 문제가 있으면 그 까닭이 먼저라 null이다.
function roomPermissionBlock(agentId, mode = sessionMeta?.permissionMode || "chat") {
  const provider = providerById(agentId);
  if (!provider?.available || provider.authStatus === "unauthenticated") return null;
  const info = provider.permissions?.[mode];
  return info?.supported === false ? info : null;
}

// 결론 종합·쉽게 설명·토론 기록은 방 권한과 상관없이 대화만으로 돈다(chat/room/response-turn.js).
// 그 차례를 맡을 수 없는 참가자(CLI 모드 Gemini)를 그 대상으로 내놓지 않을 때 쓴다.
function chatOnlyBlock(agentId) {
  return roomPermissionBlock(agentId, "chat");
}

function modelOptionsForProvider(provider, includeDefault = false) {
  const raw = provider.modelOptions || (provider.models || []).map((id) => ({ id, label: id }));
  const options = raw
    .filter((model) => model?.id)
    .map((model) => ({ ...model, label: model.label || model.id }))
    .filter((model, index, list) => list.findIndex((entry) => entry.id === model.id) === index);
  if (includeDefault && !options.some((model) => model.id === "default")) {
    options.unshift({ id: "default", label: "공급자 기본값", efforts: [] });
  }
  return includeDefault ? options : options.filter((model) => model.id !== "default");
}

function effortOptionsForModel(provider, modelId) {
  const model = modelOptionsForProvider(provider, true).find((entry) => entry.id === modelId);
  const efforts = Array.isArray(model?.efforts) ? model.efforts : provider.efforts || [];
  return efforts.filter((effort) => effort !== "default");
}

// 저장된 모델이 노력 변형 id(gemini-3.8-flash-high)면 목록에 있는 접힌 베이스
// (gemini-3.8-flash) + 노력으로 옮긴다. 접기 전에 저장한 값이라 그대로 두면
// 목록에 없는 모델로 취급돼 맨 위에 "…(현재 설정)" 원시 id가 튀어나온다.
// 백엔드도 실행 시 같은 방식으로 되돌린다(effortModels). 베이스가 지금 목록에
// 없으면(그 모델이 안 잡힘) 저장값을 그대로 둔다 — 사용자의 선택을 임의로 바꾸지 않는다.
function foldSavedModel(options, savedModel, savedEffort = "default") {
  if (!savedModel || savedModel === "default") return { model: savedModel || "default", effort: savedEffort };
  if ((options || []).some((option) => option.id === savedModel)) return { model: savedModel, effort: savedEffort };
  for (const option of options || []) {
    const variants = option.effortModels || {};
    const effort = Object.keys(variants).find((key) => variants[key] === savedModel);
    if (effort) {
      return { model: option.id, effort: savedEffort && savedEffort !== "default" ? savedEffort : effort };
    }
  }
  return { model: savedModel, effort: savedEffort };
}

// 노력 변형 id(gemini-3.8-flash-high)를 사람이 읽기 좋은 라벨로. 접힐 짝(베이스)이
// 지금 목록에 없어 "저장된 값"으로 남을 때 원시 id 대신 이 라벨을 쓴다.
function effortVariantLabel(id) {
  const match = effortRules.VARIANT_ID.exec(String(id || ""));
  if (!match) return null;
  const ko = effortRules.LABELS[match[2]];
  return `${match[1]} (${ko})`;
}

// 목록에 없는 저장 모델을 드롭다운에 끼워 넣을 때의 라벨. 노력 변형이면 접힌
// 모양으로, 아니면 id 그대로. 값(option.value)은 그대로 둬 실행에 쓰인다.
function strayModelLabel(id, note = "현재 설정") {
  const pretty = effortVariantLabel(id);
  return pretty ? `${pretty} · ${note}` : `${id} (${note})`;
}

function makeAgentAvatar(agent, className = "avatar") {
  const visual = AGENT_VISUALS[agent?.id];
  const avatar = document.createElement("span");
  avatar.className = className;
  avatar.style.setProperty("--agent-color", agent?.color || "#52525b");
  avatar.style.setProperty("--agent-bg", visual?.background || agent?.color || "#e4e4e7");
  if (visual?.icon) {
    const logo = document.createElement("img");
    logo.className = "agent-logo";
    logo.src = visual.icon;
    logo.alt = `${agent.name} 공식 로고`;
    logo.draggable = false;
    avatar.append(logo);
  } else {
    // 로고가 없는 참여자(예: 저장된 대화에 남은 옛 @gemini-api 발화)는 이름 첫 글자. 바탕 층(::before) 위로 올려야 보인다.
    const initial = document.createElement("span");
    initial.className = "agent-initial";
    initial.textContent = (agent?.name || agent?.id || "?").slice(0, 1).toUpperCase();
    avatar.append(initial);
  }
  return avatar;
}

// 저장소 경고(읽기 전용·손상)는 자동으로 숨지 않는다. 문구를 dataset에 따로 두어, 알림이 겹쳐도 원래 문구로 돌아간다.
function showPersistentWarning(text) {
  storeWarning.dataset.persistent = text;
  storeWarning.textContent = text;
  storeWarning.classList.add("is-error");
  storeWarning.hidden = false;
  clearTimeout(noticeTimer);
}

function flashNotice(text, isError = true) {
  const persistent = storeWarning.dataset.persistent;
  storeWarning.textContent = text;
  storeWarning.classList.toggle("is-error", isError);
  storeWarning.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => {
    if (persistent) {
      // 저장소 경고(읽기 전용·손상)는 원래 내용으로 복원하고 자동으로 숨기지 않는다.
      storeWarning.textContent = persistent;
      storeWarning.classList.add("is-error");
    } else {
      storeWarning.hidden = true;
    }
  }, 5000);
}

async function call(promise) {
  try {
    const result = await promise;
    if (result && result.ok === false) {
      if (result.error) flashNotice(result.error);
      return null;
    }
    return result;
  } catch (error) {
    flashNotice(error?.message || String(error));
    return null;
  }
}

// 선택 기능의 화면 파일(src는 chat.html 기준 경로)을 켜진 뒤에만 싣는다. 패널은 shell.js, 기억 탭은 memory.js가 부른다.
// 같은 파일은 한 번만 넣고(싣는 중에 또 부르면 같은 약속을 돌려준다), 못 불러오면 failure 글의 오류로 거절하고 기록을 지워 다음 호출이 다시 시도하게 한다.
// 넣은 순서대로 실행한다(async = false). 이 묶음의 파일은 함수 선언만 두므로 상태는 함수에 붙여 둔다.
function loadOptionalScript(src, failure) {
  const pending = (loadOptionalScript.pending ||= {});
  pending[src] ||= new Promise((resolve, reject) => {
    const script = document.createElement("script");
    script.src = src;
    script.async = false;
    script.addEventListener("load", resolve);
    script.addEventListener("error", () => { delete pending[src]; reject(new Error(failure)); });
    document.head.append(script);
  });
  return pending[src];
}

// 방 설정(참가자 모델·권한)을 바꾸고 응답을 화면에 적용한다. 기다리는 사이 방을
// 옮겼거나 더 나중 요청을 보냈으면 이 응답은 화면에 쓰지 않는다. 늦게 온 응답이
// 다른 방이나 더 최신 설정을 덮지 않게 하기 위해서다. 저장 성공 여부는 호출한
// 쪽이 알 수 있게 결과를 그대로 돌려준다.
async function requestSessionMeta(send) {
  const sessionId = activeSessionId;
  const request = ++sessionMetaRequest;
  const result = await call(send(sessionId));
  if (sessionId === activeSessionId && request === sessionMetaRequest) {
    if (result?.meta) sessionMeta = result.meta;
    renderHeader();
  }
  return result;
}
