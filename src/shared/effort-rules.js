// 노력(추론 강도) 단계 규칙. 메인 프로세스(require)와 채팅 화면(chat.html의 <script>)이 함께 쓴다.
// 새 노력 단계를 더하거나 이름을 바꿀 때는 이 파일만 고친다. 시험 effort-rules가 다른 파일에 단계 목록이나
// 한글 이름을 다시 적지 못하게 막고, AGY 모델 목록 캐시는 이 목록이 바뀌면 저절로 무효화된다.
// 화면에서는 최상위 effortRules를 다음 스크립트들이 함께 쓴다(이 파일은 chat.js보다 먼저 실린다).
const effortRules = (() => {
  // agy가 모델 id 끝에 붙여 보고하는 노력 단계(낮은 것부터). CLI의 --effort는 max도 받지만 max 변형을
  // 보고하는 모델은 아직 없고, -max는 모델 이름의 일부일 수도 있어 넣지 않는다.
  const VARIANT_EFFORTS = Object.freeze(["low", "medium", "high", "xhigh"]);
  // 화면에 보이는 노력 이름.
  const LABELS = Object.freeze({
    default: "모델 고정",
    minimal: "최소",
    low: "낮음",
    medium: "중간",
    high: "높음",
    xhigh: "매우 높음",
    max: "최대",
    ultra: "극대",
  });
  const alternatives = VARIANT_EFFORTS.join("|");
  // 노력 변형 id: "gemini-3.8-flash-high" → 베이스 "gemini-3.8-flash", 노력 "high". 대소문자를 가린다.
  const VARIANT_ID = new RegExp("^(.+)-(" + alternatives + ")$");
  const VARIANT_SUFFIX = new RegExp("-(" + alternatives + ")$", "i");
  // 라벨 끝의 노력 표기("… (높음)", "… (xhigh)"). 대소문자를 가리지 않고, 한글 이름 사이 공백은 없어도 된다.
  const LABEL_SUFFIX = new RegExp(
    "\\s*[(（]\\s*(?:" +
      VARIANT_EFFORTS.flatMap((effort) => [LABELS[effort].split(" ").join("\\s*"), effort]).join("|") +
      ")\\s*[)）]\\s*$",
    "i"
  );
  return Object.freeze({
    VARIANT_EFFORTS,
    LABELS,
    VARIANT_ID,
    // 모델 id 끝의 노력 접미사를 대소문자와 상관없이 읽어 소문자로 돌려준다. 없으면 null.
    variantSuffix: (model) => String(model).match(VARIANT_SUFFIX)?.[1]?.toLowerCase() || null,
    // 라벨 끝의 노력 표기를 지운다.
    stripLabelSuffix: (label) => String(label || "").replace(LABEL_SUFFIX, ""),
  });
})();

if (typeof module !== "undefined" && module.exports) module.exports = effortRules;
