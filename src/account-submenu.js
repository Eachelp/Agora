// 트레이 메뉴의 공급자별 계정 하위 메뉴. 이 PC에 로그인된 계정 하나만 보이고, 다른 계정으로 바꾸려면
// [계정 변경]으로 공식 로그인을 다시 한다(그러면 지금 로그인이 그 자리에서 바뀐다). 저장해 둔 계정 사이를 오가는 전환은 없앴다.
function buildAccountSubmenu({ account = null, loginDisabledReason = "", onLogin }) {
  const current = account
    ? { label: `${account.email || account.label || "로그인됨"}${account.plan ? ` (${account.plan})` : ""}`, enabled: false }
    : { label: "로그인되어 있지 않음", enabled: false };
  return [
    current,
    { type: "separator" },
    loginDisabledReason
      ? { label: `로그인 — ${loginDisabledReason}`, enabled: false }
      : { label: account ? "계정 변경" : "로그인", click: onLogin },
  ];
}

module.exports = { buildAccountSubmenu };
