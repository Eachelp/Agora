const { maskCode } = require("../chat-markdown");

const MENTION_PATTERN = /@([\p{L}\p{N}_-]+)/gu;

function maskNonCallingText(text) {
  // NFC로 정규화한 뒤 마스킹한다. 별칭 리터럴("팀"/"실행"/"기획자" 등)은
  // NFC 형태라, 입력이 NFD(결합 자모 분해 — macOS 붙여넣기 등)이면 토큰
  // 비교가 실패해 멘션이 조용히 누락된다. 모든 파서(parseMentions/
  // hasLegacyRoleMention)가 이 함수의 결과를 대상으로 매칭하므로 여기서
  // 한 번 정규화하면 일관되게 인식된다. 코드 펜스는 화면과 같은 규칙으로 가린다.
  return maskCode(String(text || "").normalize("NFC"), " ");
}

// "@codex야" 처럼 한국어 조사가 붙어도 별칭을 인식합니다.
// 별칭 뒤에 영문/숫자가 이어지면(@claudette) 다른 이름으로 보고 제외합니다.
function tokenMatchesAlias(token, alias) {
  const lowered = token.toLowerCase();
  if (!lowered.startsWith(alias.toLowerCase())) return false;
  const rest = token.slice(alias.length);
  return rest === "" || !/^[a-z0-9_-]/i.test(rest);
}

function parseMentions(text, agents, groupAliases = []) {
  const source = maskNonCallingText(text);
  const mentioned = [];
  const seen = new Set();

  const add = (agent) => {
    if (!seen.has(agent.id)) {
      seen.add(agent.id);
      mentioned.push(agent.id);
    }
  };

  for (const match of source.matchAll(MENTION_PATTERN)) {
    const previous = match.index > 0 ? source[match.index - 1] : "";
    // 이메일/식별자 안의 @는 호출이 아닙니다. 독립된 @멘션만 허용합니다.
    if (previous && /[\p{L}\p{N}_@-]/u.test(previous)) continue;
    const token = match[1];
    if (groupAliases.some((alias) => tokenMatchesAlias(token, alias))) {
      // 그룹 별칭은 지금 쓸 수 있는 참가자만 부른다. 이름으로 부른 참가자는 그대로 담아 부르는 쪽이 못 쓰는 이유를 알린다.
      for (const agent of agents) {
        if (agent.available !== false && agent.enabled !== false) add(agent);
      }
      continue;
    }
    for (const agent of agents) {
      if ((agent.aliases || []).some((alias) => tokenMatchesAlias(token, alias))) {
        add(agent);
        break;
      }
    }
  }
  return mentioned;
}

// STAGE 줄(지휘 AI의 단계 계획) 한 줄에서 참가자를 읽는다. `@claude @agy`가 기본 형식이고, @가 하나도 없으면
// `claude agy`처럼 이름만 쓴 줄도 별칭으로 읽는다. 알아보지 못한 이름은 unknown으로 돌려 안내할 수 있게 한다.
// 그룹 별칭(@all)은 단계에 쓸 수 없으므로 알 수 없는 이름과 같이 취급한다.
function resolveStageTargets(content, agents) {
  const source = maskNonCallingText(content);
  const tokens = [];
  for (const match of source.matchAll(MENTION_PATTERN)) {
    const previous = match.index > 0 ? source[match.index - 1] : "";
    if (previous && /[\p{L}\p{N}_@-]/u.test(previous)) continue;
    tokens.push(match[1]);
  }
  if (tokens.length === 0) {
    for (const word of source.split(/[\s,;]+/)) {
      const cleaned = word.replace(/^[^\p{L}\p{N}_-]+|[^\p{L}\p{N}_-]+$/gu, "");
      if (cleaned) tokens.push(cleaned);
    }
  }
  const ids = [];
  const unknown = [];
  for (const token of tokens) {
    const agent = agents.find((entry) => (entry.aliases || []).some((alias) => tokenMatchesAlias(token, alias)));
    if (!agent) unknown.push(token);
    else if (!ids.includes(agent.id)) ids.push(agent.id);
  }
  return { ids, unknown };
}

// 그룹 별칭(@all·@모두 …)이 호출로 들어 있는가. parseMentions가 같은 마스킹·별칭 규칙으로 읽는다.
function hasGroupMention(text, groupAliases = []) {
  const source = maskNonCallingText(text);
  for (const match of source.matchAll(MENTION_PATTERN)) {
    const previous = match.index > 0 ? source[match.index - 1] : "";
    if (previous && /[\p{L}\p{N}_@-]/u.test(previous)) continue;
    if (groupAliases.some((alias) => tokenMatchesAlias(match[1], alias))) return true;
  }
  return false;
}

// 옛 역할 호출(@기획자·@검토자·@구현자·@기록자·@팀)을 알아보는 안내용 감지.
// 호출은 지원하지 않으므로 어느 역할인지는 필요 없고 있었는지만 본다.
// "팀"은 @팀장·@팀원 같은 흔한 단어를 삼키지 않게 정확 일치만 인정한다.
// 영어 별칭(@planner·@team 등)은 평범한 핸들일 수 있어 감지하지 않는다.
const LEGACY_ROLE_ALIASES = Object.freeze([
  "기획자", "구현자", "검토자", "검수자", "기록자",
]);
const LEGACY_TEAM_ALIASES = Object.freeze(["팀"]);

function hasLegacyRoleMention(text) {
  const source = maskNonCallingText(text);
  for (const match of source.matchAll(MENTION_PATTERN)) {
    const previous = match.index > 0 ? source[match.index - 1] : "";
    if (previous && /[\p{L}\p{N}_@-]/u.test(previous)) continue;
    const token = match[1];
    if (LEGACY_TEAM_ALIASES.some((alias) => alias === token.toLowerCase())) return true;
    if (LEGACY_ROLE_ALIASES.some((alias) => tokenMatchesAlias(token, alias))) return true;
  }
  return false;
}

// text에서 fromId를 부른 자리마다 별칭만 toId의 첫 별칭으로 바꾼다(한도에 걸린 참가자 대신 다른 참가자에게 같은 요청을 보낼 때).
// 호출을 읽는 규칙은 parseMentions와 같고(코드·이메일 속 @는 건드리지 않는다), 조사는 남긴다. 글은 NFC로 돌려준다.
function retargetMention(text, agents, fromId, toId) {
  const source = maskNonCallingText(text);
  const original = String(text || "").normalize("NFC");
  const from = agents.find((agent) => agent.id === fromId);
  const to = agents.find((agent) => agent.id === toId);
  const replacement = to?.aliases?.[0] || toId;
  let result = "";
  let cursor = 0;
  for (const match of source.matchAll(MENTION_PATTERN)) {
    const previous = match.index > 0 ? source[match.index - 1] : "";
    if (previous && /[\p{L}\p{N}_@-]/u.test(previous)) continue;
    const alias = (from?.aliases || []).find((candidate) => tokenMatchesAlias(match[1], candidate));
    if (!alias) continue;
    result += original.slice(cursor, match.index) + `@${replacement}${match[1].slice(alias.length)}`;
    cursor = match.index + match[0].length;
  }
  return result + original.slice(cursor);
}

module.exports = {
  hasGroupMention,
  hasLegacyRoleMention,
  parseMentions,
  resolveStageTargets,
  retargetMention,
  tokenMatchesAlias,
  maskNonCallingText,
};
