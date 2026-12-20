"use strict";

// 공급자(CLI) 목록을 화면에 보내고, 앱을 켜 둔 동안 버전·로그인·모델 목록을 주기적으로 다시 확인한다.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const { toPublicProviders } = require("../../providers/provider-capabilities");
const { toDiagnostics } = require("../../providers/provider-diagnostics");

// 앱을 켜 둔 동안 CLI 버전·로그인·모델 목록을 다시 확인하는 간격입니다.
// (버전 확인은 가볍고, 모델 카탈로그는 캐시 TTL이 지났을 때만 다시 조회합니다.)
const PROVIDER_RECHECK_INTERVAL_MS = 60 * 60 * 1000;

function createProviderUpdates(ctx) {
  // renderer로 가는 공급자 목록은 전부 여기서 만든다(첫 화면 상태·broadcast·재탐지).
  function providersPayload(records) {
    const providers = toPublicProviders(records, { claudeObservations: ctx.claudeObservations() });
    // API 모드를 둘 수 있는 참여자(Gemini)에는 토글의 지금 값을 싣는다. 팝오버가 이 칸이 있을 때만 토글을 그린다.
    const apiModeId = ctx.geminiApi?.providerId;
    return {
      providers: apiModeId
        ? providers.map((provider) => (provider.id === apiModeId ? { ...provider, apiMode: { enabled: ctx.geminiApi.modeEnabled() } } : provider))
        : providers,
      diagnostics: toDiagnostics(records),
    };
  }

  // API 모드를 지금 설정대로 다시 만들어 방과 화면에 알린다(토글, 키 저장·지우기). 모드가 꺼져 있으면 키가 바뀌어도
  // AGY CLI 레코드는 그대로이므로 모델 목록 캐시만 비운다.
  async function refreshApiProvider({ modeChanged = false } = {}) {
    const api = ctx.geminiApi;
    if (!api) return null;
    api.invalidate();
    if (!modeChanged && !api.modeEnabled()) return null;
    const records = await ctx.ensureCapabilityService().refreshProvider(api.providerId, { force: true });
    if (!ctx.shuttingDown) publishProviders(records);
    return records;
  }

  // 앱 안 로그인·로그아웃이 끝나면 그 공급자만 다시 확인한다. 로그아웃된 CLI는 참가자에서 빠지므로, 이것이 없으면
  // 다시 로그인해도 다음 재탐지(새로고침·60분·재시작)까지 돌아오지 않는다. Claude는 로그인한 계정에 따라 모델 목록이
  // 다르다(로그아웃 중에는 별칭뿐이고 고정 id가 빠진다). 로그인이 바뀌면 그 목록을 다시 조회한다. 다른 공급자는 다시 조회하지 않는다.
  async function refreshProviderLogin(providerId) {
    if (ctx.shuttingDown) return;
    try {
      const records = await ctx.ensureCapabilityService().refreshProvider(providerId, providerId === "claude" ? { force: true } : undefined);
      if (!ctx.shuttingDown) publishProviders(records);
    } catch (error) {
      console.warn("[agora] 로그인 상태 재확인 실패:", error?.message || error);
    }
  }

  // Gemini 팝오버의 "API 모드" 토글. 어느 방에서든 Gemini가 답하는 중이면 바꾸지 않는다(답 도중에 실행 방식이 바뀐다).
  async function setApiMode(enabled) {
    const api = ctx.geminiApi;
    if (!api) throw new Error("이 앱에서는 Gemini API 모드를 쓸 수 없습니다.");
    const busy = [...ctx.rooms.values()].some((room) => room.state().typing.includes(api.providerId));
    if (busy) throw new Error("Gemini가 답하는 중에는 API 모드를 바꿀 수 없습니다. 답이 끝난 뒤 다시 바꿔 주세요.");
    if (api.modeEnabled() !== Boolean(enabled)) api.setModeEnabled(Boolean(enabled));
    const records = await refreshApiProvider({ modeChanged: true });
    return providersPayload(records);
  }

  // 모델 목록이 바뀌면 방 참가자의 모델 해석(fable → 실제 옵션 등)도 다시 계산하고
  // 화면에 새 목록을 밀어 넣습니다. 열려 있는 모델 선택은 다시 열어야 반영됩니다.
  function publishProviders(records, { modelsChanged = false } = {}) {
    for (const sessionId of ctx.rooms.keys()) ctx.refreshRoomAgents(sessionId);
    ctx.broadcast("chat:providers", { ...providersPayload(records), modelsChanged });
  }

  // discover()가 캐시로 응답해 둔 오래된 모델 카탈로그를 뒤에서 다시 조회합니다.
  // 시작(chat:state)을 막지 않으려고 기다리지 않고, 실제로 바뀌었을 때만 알립니다.
  async function refreshStaleModelCatalogs(service) {
    if (typeof service?.refreshStaleCatalogs !== "function") return;
    if (typeof service.hasStaleCatalogs === "function" && !service.hasStaleCatalogs()) return;
    try {
      const result = await service.refreshStaleCatalogs();
      if (result?.changed && !ctx.shuttingDown) publishProviders(result.records, { modelsChanged: true });
    } catch (error) {
      console.warn("[agora] 모델 목록 갱신 실패:", error?.message || error);
    }
  }

  // 앱을 켜 둔 채 CLI를 업데이트하거나 로그인이 바뀐 경우를 잡기 위해 주기적으로
  // 버전·로그인을 다시 확인합니다. 캐시가 유효하면 카탈로그 조회는 생기지 않습니다.
  async function recheckProviders() {
    if (ctx.shuttingDown) return;
    const service = ctx.ensureCapabilityService();
    if (typeof service?.discover !== "function") return;
    try {
      const before = JSON.stringify(providersPayload(await service.discover()));
      const records = await service.discover({ recheck: true });
      if (ctx.shuttingDown) return;
      if (JSON.stringify(providersPayload(records)) !== before) publishProviders(records);
      await refreshStaleModelCatalogs(service);
    } catch (error) {
      console.warn("[agora] CLI 재확인 실패:", error?.message || error);
    }
  }

  function startProviderRecheck() {
    // 종료 뒤에 들어온 요청이 타이머를 되살리면, shutdown()은 이미 한 번
    // 지웠으므로 아무도 걷어 가지 않는 interval이 남는다.
    if (ctx.shuttingDown) return;
    if (ctx.providerRecheckTimer || !Number.isFinite(PROVIDER_RECHECK_INTERVAL_MS)) return;
    ctx.providerRecheckTimer = setInterval(() => {
      recheckProviders();
    }, PROVIDER_RECHECK_INTERVAL_MS);
    if (typeof ctx.providerRecheckTimer.unref === "function") ctx.providerRecheckTimer.unref();
  }

  return { providersPayload, publishProviders, refreshApiProvider, refreshProviderLogin, setApiMode, refreshStaleModelCatalogs, startProviderRecheck };
}

module.exports = { createProviderUpdates };
