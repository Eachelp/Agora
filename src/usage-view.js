// 사용량 게이지 표시 규칙을 채팅 화면과 설정 화면이 공유하기 위한 순수 헬퍼입니다.
// DOM을 만들지 않고 값만 계산하므로 Node에서 그대로 단위 테스트할 수 있습니다.
(function attachUsageView(global) {
  const WARN_THRESHOLD = 70;
  const DANGER_THRESHOLD = 90;

  function clampPercent(value) {
    return Math.min(100, Math.max(0, Number(value) || 0));
  }

  // 사용자에게는 "얼마나 썼는지"보다 "얼마나 남았는지"가 바로 읽힙니다.
  function remainingPercent(gauge) {
    return Math.round(100 - clampPercent(gauge?.usedPercent));
  }

  function usageTone(usedPercent) {
    const used = clampPercent(usedPercent);
    if (used >= DANGER_THRESHOLD) return "is-danger";
    if (used >= WARN_THRESHOLD) return "is-warn";
    return "";
  }

  // 모든 공급자의 초기화 시각을 같은 형태로 보여줍니다: "8/29 01:18 (3시간 37분 후 초기화)".
  // 공급자는 모두 ISO 날짜만 보내고, 표시 문자열은 여기서만 만듭니다.
  // ISO가 아닌 값(예: main이 정한 "이미 초기화됨")은 그대로 통과시킵니다.
  function resetLabel(value) {
    if (!value) return "—";
    const date = new Date(value);
    if (Number.isNaN(date.getTime()) || !/^\d{4}-\d{2}-\d{2}T/.test(String(value))) {
      return String(value);
    }

    const diffMinutes = Math.round((date.getTime() - Date.now()) / 60000);
    let relative;
    if (diffMinutes <= 0) {
      relative = "곧 초기화";
    } else {
      const days = Math.floor(diffMinutes / 1440);
      const hours = Math.floor((diffMinutes % 1440) / 60);
      const minutes = diffMinutes % 60;
      const parts = [];
      if (days > 0) parts.push(`${days}일`);
      if (hours > 0) parts.push(`${hours}시간`);
      if (minutes > 0 && days === 0) parts.push(`${minutes}분`);
      relative = `${parts.join(" ") || "1분 미만"} 후 초기화`;
    }

    const pad = (n) => String(n).padStart(2, "0");
    return `${date.getMonth() + 1}/${date.getDate()} ${pad(date.getHours())}:${pad(date.getMinutes())} (${relative})`;
  }

  // 한 공급자에 여러 창(5시간·주간 등)이 있을 때 가장 먼저 바닥나는 창을 고릅니다.
  function tightestGauge(gauges) {
    if (!Array.isArray(gauges) || gauges.length === 0) return null;
    return gauges.reduce((worst, gauge) =>
      clampPercent(gauge?.usedPercent) > clampPercent(worst?.usedPercent) ? gauge : worst
    );
  }

  // 공급자마다 창 이름 표기가 조금씩 달라(5시간 한도 / 5시간 / Five Hour) 좁은
  // 사이드바에서는 짧은 이름으로 통일해 보여 줍니다.
  function shortWindowLabel(label) {
    const value = String(label || "").trim();
    if (/(?:^|[^0-9])5[\s-]*(?:시간|h(?![a-z])|hours?)|five[_\s-]?hour/i.test(value)) return "5시간";
    if (/주간|일주일|7\s*일|week|seven[_\s-]?day/i.test(value)) return "주간";
    return value;
  }

  // 사이드바 스트립용: 공급자 하나를 5시간·주간 두 칸으로 정리합니다.
  // 조회에 실패한 공급자도 자리를 지켜 무엇이 빠졌는지 드러나게 합니다.
  function summarizeWindows(item) {
    if (!item) return null;
    const base = { id: item.id, label: item.label, windows: [] };
    if (item.error) return { ...base, error: item.error };
    // 고장이 아닌 상태 안내(AGY의 "API 모드"). 막대 없이 문구만 보이고 오류로 다루지 않는다.
    if (item.note) return { ...base, note: item.note };

    const gauges = Array.isArray(item.gauges) ? item.gauges : [];
    if (gauges.length === 0) return { ...base, error: "한도 정보 없음" };

    // 공급자 전체에 걸리는 기본 창만 칸에 넣습니다. "Claude / GPT · 주간"처럼 범위가 붙은
    // 게이지는 다른 모델군의 한도라, 기본 창이 없다고 대신 넣으면 엉뚱한 값이 보입니다.
    // 그런 게이지는 상세 보기(팝오버)에만 나옵니다.
    const primary = gauges.filter((g) => !String(g?.label || "").includes("·"));
    const pick = (target) =>
      primary.find((g) => g.label === target) ||
      primary.find((g) => shortWindowLabel(g.label) === target) ||
      null;
    const selected = [pick("5시간"), pick("주간")].filter(Boolean);
    const toWindow = (gauge, label) => ({
      label,
      remaining: remainingPercent(gauge),
      tone: usageTone(gauge.usedPercent),
      resetText: gauge.resetText || "",
    });

    // 모델 전용 한도(Claude Fable, AGY Argon)는 공급자 줄 아래 하위 줄로 보여 줍니다.
    // 공급자 쪽에서 scope·window를 붙여 보낸 게이지만 다루고, 라벨 문구로 추측하지 않습니다.
    const scopes = [];
    for (const gauge of gauges) {
      if (!gauge?.scope || (gauge.window !== "5시간" && gauge.window !== "주간")) continue;
      let entry = scopes.find((scope) => scope.label === gauge.scope);
      if (!entry) {
        entry = { label: gauge.scope, windows: [] };
        scopes.push(entry);
      }
      if (!entry.windows.some((window) => window.label === gauge.window)) {
        entry.windows.push(toWindow(gauge, gauge.window));
      }
    }
    for (const entry of scopes) {
      entry.windows.sort((a, b) => Number(a.label !== "5시간") - Number(b.label !== "5시간"));
    }

    return {
      ...base,
      windows: selected.map((gauge) => toWindow(gauge, shortWindowLabel(gauge.label))),
      scopes,
    };
  }

  const api = {
    WARN_THRESHOLD,
    DANGER_THRESHOLD,
    clampPercent,
    remainingPercent,
    usageTone,
    resetLabel,
    shortWindowLabel,
    tightestGauge,
    summarizeWindows,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  } else {
    global.usageView = api;
  }
})(typeof window !== "undefined" ? window : globalThis);
