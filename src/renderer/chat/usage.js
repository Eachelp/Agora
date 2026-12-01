/* global usageView */
// 사용량: 사이드바 아래 사용량 띠와 사용량 팝오버.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

async function loadUsage({ force = false } = {}) {
  if (usageLoading) return;
  usageLoading = true;
  renderUsageStrip();
  try {
    const response = await window.chatApi.usage(force);
    if (response?.ok && Array.isArray(response.data)) {
      usageItems = response.data;
      usageLoadedAt = Date.now();
    }
  } catch {
    // 사용량 조회 실패는 대화를 막지 않습니다. 스트립에 "—"로만 남깁니다.
  } finally {
    usageLoading = false;
    renderUsageStrip();
    if (usagePopoverOpen) openUsagePopover();
  }
}

function refreshUsageIfStale() {
  if (usageLoading) return Promise.resolve();
  if (Date.now() - usageLoadedAt < USAGE_STALE_MS) return Promise.resolve();
  return loadUsage();
}

function makeStripHead(text) {
  const cell = document.createElement("span");
  cell.className = "usage-strip-head";
  cell.textContent = text;
  return cell;
}

// 칸 자체가 막대입니다. --fill(남은 %)만큼 채워지므로 숫자와 길이가 같은 뜻을 가집니다.
// span이면 두 열을 합친 막대 하나로 그립니다. 열 머리글 아래에 놓이지 않으므로 어느
// 창인지(주간 등)를 막대 안에 함께 적습니다.
function makeUsageCell(window, owner, extraClass = "", { span = false } = {}) {
  const cell = document.createElement("span");
  cell.className = ["usage-mini", window.tone, extraClass, span ? "is-span" : ""].filter(Boolean).join(" ");
  cell.style.setProperty("--fill", `${window.remaining}%`);
  if (span) {
    const name = document.createElement("span");
    name.className = "usage-mini-window";
    name.textContent = window.label;
    cell.append(name);
  }
  const value = document.createElement("strong");
  value.textContent = `${window.remaining}%`;
  cell.append(value);
  const text = `${owner} ${window.label} · 남음 ${window.remaining}%`;
  cell.title = window.resetText ? `${text} · ${usageView.resetLabel(window.resetText)}` : text;
  return cell;
}

function renderUsageStrip() {
  usageStripItems.textContent = "";
  if (usageItems.length === 0) {
    const empty = document.createElement("span");
    empty.className = "usage-strip-empty";
    empty.textContent = usageLoading ? "사용량 확인 중…" : "사용량 정보 없음";
    usageStripItems.append(empty);
    return;
  }

  const summaries = usageItems.map((item) => usageView.summarizeWindows(item)).filter(Boolean);
  // 창 이름은 머리글에 한 번만 적고 아래 칸에는 숫자만 남깁니다. 좁은 사이드바에서
  // 같은 라벨을 공급자마다 반복하면 정작 숫자가 들어갈 자리가 없습니다.
  const headers = summaries.find((summary) => summary.windows.length === 2)
    ?.windows.map((window) => window.label) || ["5시간", "주간"];
  usageStripItems.append(makeStripHead("사용량"), ...headers.map(makeStripHead));

  for (const summary of summaries) {
    const name = document.createElement("span");
    name.className = "usage-row-name";
    name.textContent = summary.label;
    usageStripItems.append(name);

    if (summary.error || summary.note) {
      const unknown = document.createElement("span");
      unknown.className = summary.note && !summary.error ? "usage-mini is-unknown is-note" : "usage-mini is-unknown";
      unknown.textContent = summary.error || summary.note;
      usageStripItems.append(unknown);
      continue;
    }

    // 한도 창이 하나뿐인 줄(주간만 주는 계정, Argon·Fable의 주간 전용 한도)은 한쪽 열에만
    // 두면 나머지 열이 비어 값이 빠진 것처럼 보입니다. 그 줄의 한도는 그것 하나뿐이므로
    // 두 열을 합친 막대 하나로 그립니다.
    if (summary.windows.length === 1) {
      usageStripItems.append(makeUsageCell(summary.windows[0], summary.label, "", { span: true }));
    } else {
      // 머리글(5시간/주간)과 일치하는 창을 찾아 알맞은 열에 넣습니다.
      for (const header of headers) {
        const window = summary.windows.find((w) => w.label === header);
        if (window) {
          usageStripItems.append(makeUsageCell(window, summary.label));
        } else {
          const emptyCell = document.createElement("span");
          emptyCell.className = "usage-mini usage-mini-empty";
          const emptyVal = document.createElement("span");
          emptyVal.className = "usage-mini-blank";
          emptyVal.textContent = "—";
          emptyCell.append(emptyVal);
          emptyCell.title = `${summary.label} ${header} 한도 없음`;
          usageStripItems.append(emptyCell);
        }
      }
    }

    // 모델 전용 한도(Claude Fable, AGY Argon)는 공급자 줄 바로 아래 들여 쓴 줄로 둡니다.
    // 창은 5시간·주간 순으로 정렬돼 오므로 둘 다 있으면 그대로 두 열에 놓이고, 하나뿐이면
    // 공급자 줄과 같은 규칙으로 두 열을 합칩니다.
    for (const scope of summary.scopes || []) {
      const scopeName = document.createElement("span");
      scopeName.className = "usage-row-name is-scope";
      scopeName.textContent = scope.label;
      scopeName.title = `${summary.label} ${scope.label} 전용 한도`;
      usageStripItems.append(scopeName);
      const owner = `${summary.label} ${scope.label}`;
      const span = scope.windows.length === 1;
      for (const window of scope.windows) {
        usageStripItems.append(makeUsageCell(window, owner, "is-scope", { span }));
      }
    }
  }
}

function createUsageGaugeRow(gauge) {
  const remaining = usageView.remainingPercent(gauge);
  const row = document.createElement("div");
  row.className = "usage-gauge";

  const head = document.createElement("div");
  head.className = "usage-gauge-head";
  const label = document.createElement("span");
  label.textContent = gauge.label;
  const value = document.createElement("strong");
  value.textContent = `${remaining}%`;
  head.append(label, value);

  // 막대도 "남은 양"으로 채웁니다. 숫자와 막대가 같은 방향을 가리켜야 한눈에 읽힙니다.
  const track = document.createElement("div");
  track.className = "usage-track";
  const fill = document.createElement("i");
  fill.className = usageView.usageTone(gauge.usedPercent);
  fill.style.width = `${remaining}%`;
  track.append(fill);
  row.append(head, track);

  // 초기화 시각을 모르면 줄을 아예 만들지 않습니다. (빈 "—"가 줄줄이 남지 않도록)
  if (gauge.resetText) {
    const reset = document.createElement("small");
    reset.textContent = usageView.resetLabel(gauge.resetText);
    row.append(reset);
  }
  return row;
}

function openUsagePopover() {
  usagePopoverOpen = true;
  openPopover(usageButton, (target) => {
    target.classList.add("is-usage");

    const title = document.createElement("strong");
    title.className = "project-popover-title";
    title.textContent = "남은 사용량";
    target.append(title);

    if (usageItems.length === 0) {
      const empty = document.createElement("p");
      empty.className = "usage-empty";
      empty.textContent = usageLoading ? "확인 중…" : "사용량을 불러오지 못했습니다.";
      target.append(empty);
    }

    for (const item of usageItems) {
      const card = document.createElement("section");
      card.className = "usage-card";
      const heading = document.createElement("h3");
      heading.textContent = item.label;
      card.append(heading);

      if (item.error) {
        const error = document.createElement("p");
        error.className = "usage-empty";
        error.textContent = item.error;
        const diagnose = document.createElement("button");
        diagnose.type = "button";
        diagnose.className = "usage-diagnose";
        diagnose.textContent = "환경 진단";
        diagnose.addEventListener("click", () => {
          closePopover();
          openDoctor();
        });
        error.append(" ", diagnose);
        card.append(error);
      } else if (item.note) {
        // 고장이 아닌 상태 안내(AGY의 "API 모드")는 문구만 둔다. 고칠 것이 없으므로 환경 진단 단추를 달지 않는다.
        const note = document.createElement("p");
        note.className = "usage-empty usage-note";
        note.textContent = item.note;
        card.append(note);
      } else if (!item.gauges?.length) {
        const error = document.createElement("p");
        error.className = "usage-empty";
        error.textContent = "한도 정보 없음";
        card.append(error);
      } else {
        for (const gauge of item.gauges) card.append(createUsageGaugeRow(gauge));
      }
      target.append(card);
    }

    const actions = document.createElement("div");
    actions.className = "usage-popover-actions";
    const refresh = document.createElement("button");
    refresh.type = "button";
    refresh.className = "button button-small";
    refresh.textContent = usageLoading ? "확인 중…" : "새로고침";
    refresh.disabled = usageLoading;
    refresh.addEventListener("click", () => {
      // 완료되면 loadUsage가 열려 있는 팝오버를 그대로 다시 그립니다.
      void loadUsage({ force: true });
    });
    const detail = document.createElement("button");
    detail.type = "button";
    detail.className = "button button-small";
    detail.textContent = "설정에서 보기";
    detail.addEventListener("click", () => {
      closePopover();
      window.chatApi.openSettings("usage");
    });
    actions.append(refresh, detail);
    target.append(actions);
  });
}

function applyUsageFold() {
  usageButton.hidden = !usageOpen;
  usageFoldToggle.setAttribute("aria-expanded", String(usageOpen));
  usageFoldToggle.classList.toggle("is-open", usageOpen);
}
