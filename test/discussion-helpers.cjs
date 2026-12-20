"use strict";

// 자유 토론은 CONCLUDE가 제안이고 나머지 전원의 AGREE로 끝난다. 모든 턴에 같은 답을 돌려주는 가짜 러너가
// 토론을 끝내려면, 제안이 걸려 있다는 프롬프트 줄이 보일 때만 동의하고 아니면 결론을 제안하면 된다.
const AGREE = "[[CODEPET_DISCUSSION:AGREE]]";
const CONCLUDE = "[[CODEPET_DISCUSSION:CONCLUDE]]";
const PROPOSAL_LINE = "결론 제안이 동의를 기다립니다";

const consensusReply = (prompt) => (String(prompt).includes(PROPOSAL_LINE) ? `동의 ${AGREE}` : `의견 ${CONCLUDE}`);

module.exports = { AGREE, CONCLUDE, PROPOSAL_LINE, consensusReply };
