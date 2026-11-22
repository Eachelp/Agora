"use strict";

// 공급자 파일 목록과 id로 찾기. 이 순서가 공급자 목록(PROVIDER_DEFS)의 순서다.
// 공급자마다 다른 지식은 같은 폴더의 claude·codex·agy.js에 있고, 탐지 서비스(provider-capabilities.js)와
// 출력 해석기(chat/chat-events.js)가 이 목록으로 공급자 파일을 찾는다.
const claude = require("./claude");
const codex = require("./codex");
const agy = require("./agy");

const PROVIDERS = Object.freeze([claude, codex, agy]);

// 모르는 id(빈 값, 다른 이름, constructor 같은 객체 속성 이름 포함)는 null이다.
function providerModule(providerId) {
  return PROVIDERS.find((provider) => provider.definition.id === providerId) || null;
}

module.exports = { PROVIDERS, providerModule };
