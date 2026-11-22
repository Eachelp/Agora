"use strict";

// Claude 별칭(fable·opus·sonnet·haiku)이 실제로 가리킨 모델을 기록한다.
// 응답에서 확인한 모델을 config에 남기고, 모델 표시명을 만들 때 읽는다.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const {
  claudeResolvedModelLabel,
  claudeObservationContext,
} = require("../../providers/provider-capabilities");

const CLAUDE_MODEL_ALIASES = Object.freeze(["fable", "opus", "sonnet", "haiku"]);

function normalizeClaudeResolvedModels(value) {
  const result = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return result;
  for (const alias of CLAUDE_MODEL_ALIASES) {
    const entry = value[alias];
    const resolvedModel = typeof entry === "string" ? entry : entry?.model;
    if (claudeResolvedModelLabel(alias, resolvedModel)) {
      result[alias] = {
        model: resolvedModel,
        observedAt: Number.isFinite(entry?.observedAt) ? entry.observedAt : 0,
        // 확인할 때의 CLI 버전·API 공급자. 이 둘이 없는 예전 기록도 그대로 읽는다.
        ...claudeObservationContext(entry && typeof entry === "object" ? entry : {}),
      };
    }
  }
  return result;
}

// v1.1 계열부터 Claude 응답에는 실제 resolved model이 저장됩니다. 기존 사용자도
// 업데이트 직후 버전 표기를 바로 볼 수 있도록 최근 대화에서 alias별 마지막 관측값을
// 한 번 복구해 config에 넣습니다. 이후에는 새 Claude 응답이 올 때 증분 갱신합니다.
function hydrateClaudeResolvedModels(chatStore) {
  if (!chatStore) return {};
  const config = chatStore.getConfig() || {};
  const current = normalizeClaudeResolvedModels(config.claudeResolvedModels);
  // 기존 transcript 전체 스캔은 업데이트 뒤 딱 한 번만 합니다. 사용하지 않은 alias가
  // 영원히 비어 있다고 매 시작마다 모든 대화를 다시 읽으면 시작 시간이 계속 늘어납니다.
  if (config.claudeResolvedModelsHydrated !== 1) {
    const missing = new Set(CLAUDE_MODEL_ALIASES.filter((alias) => !current[alias]));
    for (const session of chatStore.listSessions()) {
      const messages = chatStore.readMessages(session.id);
      for (let i = messages.length - 1; i >= 0 && missing.size > 0; i -= 1) {
        const message = messages[i];
        if (message?.authorType !== "agent" || message?.author !== "claude") continue;
        const alias = String(message.agentMeta?.model || "").trim().toLowerCase();
        const resolvedModel = String(message.agentMeta?.resolvedModel || "").trim();
        if (!missing.has(alias) || !claudeResolvedModelLabel(alias, resolvedModel)) continue;
        current[alias] = { model: resolvedModel, observedAt: Number(message.ts) || 0 };
        missing.delete(alias);
      }
      if (missing.size === 0) break;
    }
    if (!chatStore.readOnly) {
      chatStore.patchConfig({
        claudeResolvedModels: current,
        claudeResolvedModelsHydrated: 1,
      });
    }
  }
  return current;
}

function createClaudeModelRecords(ctx) {
  function rememberClaudeResolvedModel(message) {
    if (!ctx.store || message?.authorType !== "agent" || message?.author !== "claude") return false;
    const alias = String(message.agentMeta?.model || "").trim().toLowerCase();
    const resolvedModel = String(message.agentMeta?.resolvedModel || "").trim();
    if (!claudeResolvedModelLabel(alias, resolvedModel)) return false;
    // 별칭이 가리키는 모델은 CLI 버전·API 공급자에 따라 바뀐다. 표시할 때 이 확인값을
    // 아직 믿어도 되는지 따질 수 있게 확인한 때의 맥락을 함께 남긴다. 모델이 같아도
    // 맥락이 바뀌었으면 다시 저장해야 새 CLI에서도 확인값으로 인정된다.
    const record = ctx.ensureCapabilityService()?.getRecord?.("claude");
    const context = claudeObservationContext({
      cliVersion: record?.version,
      apiProvider: record?.authApiProvider,
    });
    const current = normalizeClaudeResolvedModels(ctx.store.getConfig()?.claudeResolvedModels);
    const previous = current[alias];
    if (
      previous?.model === resolvedModel
      && previous.cliVersion === context.cliVersion
      && previous.apiProvider === context.apiProvider
    ) return false;
    current[alias] = { model: resolvedModel, observedAt: Number(message.ts) || Date.now(), ...context };
    if (!ctx.store.readOnly) ctx.store.patchConfig({ claudeResolvedModels: current });
    return true;
  }

  // 실행에서 확인해 저장해 둔 { 별칭: { model, cliVersion?, apiProvider? } }. 표시명에
  // 어떻게 반영할지는 provider-capabilities의 toPublicProvider가 정한다.
  function claudeObservations() {
    return normalizeClaudeResolvedModels(ctx.store?.getConfig()?.claudeResolvedModels);
  }

  return { rememberClaudeResolvedModel, claudeObservations };
}

module.exports = { createClaudeModelRecords, hydrateClaudeResolvedModels };
