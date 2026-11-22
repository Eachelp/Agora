const { createRunTelemetry } = require("./chat-run-telemetry");
const { createUsageCollector } = require("./chat-usage");
const { parseJsonLine } = require("../providers/output-events");
const { createClaudeLineParser, extractClaudeSessionId } = require("../providers/claude");
const { parseCodexLine } = require("../providers/codex");
const { parseAgyLine, extractAgyConversationId } = require("../providers/agy");

// 공급자 CLI 출력 한 줄을 공통 이벤트로 바꾸는 해석기를 만든다. 이벤트 모양과 만드는 도우미는 src/providers/output-events.js,
// 공급자별 해석은 같은 폴더의 claude·codex·agy.js에 있다. 여기서는 해석기에 사용량·텔레메트리·세션 id 알림을 붙인다.

// instrumentParser는 baseParser의 정규화 이벤트에 run telemetry를 붙인다. Stage C에서는
// 여기에 더해 provider CLI가 내보내는 native session/conversation id를 harness-level
// metadata로만 추출한다. 작은 provider-neutral seam이다: extractNativeId(각 provider가
// 실환경에서 확인된 위치만 읽는 추출기)가 값을 주면 onNativeId로 알린다(renderer/FSM/
// generic Evidence로는 노출하지 않는다). 추출기가 없으면 sniff 자체를 하지 않는다.
function instrumentParser(baseParser, { onNativeId = null, extractNativeId = null, usage = null } = {}) {
  const telemetry = createRunTelemetry();
  const notifyNativeId = typeof onNativeId === "function" ? onNativeId : null;
  const extract = typeof extractNativeId === "function" ? extractNativeId : null;
  const parser = (line) => {
    if (usage) usage.observeLine(line);
    if (notifyNativeId && extract) {
      const raw = parseJsonLine(line);
      if (raw) {
        const id = extract(raw);
        if (typeof id === "string" && id) {
          try { notifyNativeId(id); } catch { /* 세션 id를 알리는 콜백의 오류가 줄 해석을 멈추게 하지 않는다. */ }
        }
      }
    }
    const event = baseParser(line);
    if (!event) return null;
    telemetry.observe(event);
    return event;
  };
  parser.getTelemetry = () => telemetry.snapshot();
  // 실행 전체의 토큰 사용량(사용량 줄이 없었으면 null). 러너가 끝날 때 run-metrics에 싣는다.
  parser.getUsage = () => (usage ? usage.snapshot() : null);
  return parser;
}

function createLineParser(providerId, options = {}) {
  if (providerId === "claude") {
    return instrumentParser(createClaudeLineParser(), { onNativeId: options.onSessionId, extractNativeId: extractClaudeSessionId, usage: createUsageCollector("claude") });
  }
  if (providerId === "codex") return instrumentParser(parseCodexLine, { usage: createUsageCollector("codex") });
  if (providerId === "agy") {
    return instrumentParser(parseAgyLine, { onNativeId: options.onConversationId, extractNativeId: extractAgyConversationId, usage: createUsageCollector("agy") });
  }
  return null;
}

module.exports = {
  createLineParser,
};
