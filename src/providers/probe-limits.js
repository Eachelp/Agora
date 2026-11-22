"use strict";

// CLI 탐지가 함께 쓰는 시간 제한. 탐지 서비스(provider-capabilities.js)와 공급자 파일의 모델 목록 조회(agy.js)가
// 같은 값을 쓰도록 한 곳에 둔다. 공급자 파일은 탐지 서비스를 가져오지 않으므로(탐지 서비스가 공급자 파일을 가져온다) 따로 뗐다.
const PROBE_TIMEOUT_MS = 5000;
const MODEL_PROBE_TIMEOUT_MS = 15000;

module.exports = { PROBE_TIMEOUT_MS, MODEL_PROBE_TIMEOUT_MS };
