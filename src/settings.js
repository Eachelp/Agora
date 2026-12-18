/* global usageView, renderGeminiKey, registerGeminiKeyControls */
const api = window.settingsApi;
const rootElement = document.documentElement;
const toastElement = document.querySelector("#toast");
const fontSelect = document.querySelector("#font");
const fontSearch = document.querySelector("#font-search");
const fontSizeInput = document.querySelector("#font-size");
const fontSizeValue = document.querySelector("#font-size-value");

let state = null;
// 앱 안 CLI 로그인의 진행 상황(제공자별). 설정 창이 열려 있는 동안만 산다 — 창을
// 닫았다 열면 진행 중인 로그인은 계속 돌고, 다음 이벤트부터 패널이 다시 그려진다.
const loginStates = new Map();
let installedFonts = [];
let selectedFont = "";
let selectedFontSize = 12;
// 화면을 서버 값으로 마지막에 채운 시점의 설정값. 저장은 여기서 바뀐 항목만 보낸다(아래 changedSettings).
let loadedSettings = null;
let toastTimer = null;

const UI_THEME_FIELDS = Object.freeze([
  { key: "page", defaultValue: "#f6f8fc" },
  { key: "sidebar", defaultValue: "#eef2f8" },
  { key: "surface", defaultValue: "#ffffff" },
  { key: "ink", defaultValue: "#102342" },
  { key: "muted", defaultValue: "#64748b" },
  { key: "accent", defaultValue: "#173f78" },
  { key: "line", defaultValue: "#dbe3ef" },
]);

function $(selector) {
  return document.querySelector(selector);
}

function createElement(tagName, className, text) {
  const element = document.createElement(tagName);
  if (className) element.className = className;
  if (text !== undefined && text !== null) element.textContent = String(text);
  return element;
}

// 계정·사용량 카드의 공급자 표시. 채팅 창과 같은 공식 로고를 쓰고, 로고가 없는
// 공급자만 이름 첫 글자로 대신한다(예전에는 셋 다 "C · C · A" 글자 상자였다).
const PROVIDER_LOGOS = Object.freeze({
  claude: "./chat-assets/agent-claude.svg",
  codex: "./chat-assets/agent-codex.svg",
  agy: "./chat-assets/agent-agy.png",
});

function createProviderMark(provider) {
  const logo = PROVIDER_LOGOS[provider?.id];
  if (!logo) return createElement("span", "provider-mark", String(provider?.label || "?").slice(0, 1));
  const mark = createElement("span", "provider-mark");
  const image = document.createElement("img");
  image.src = logo;
  image.alt = "";
  image.draggable = false;
  mark.appendChild(image);
  return mark;
}

function quoteFontFamily(fontFamily) {
  if (!fontFamily) return null;
  const escaped = String(fontFamily)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"');
  return `"${escaped}"`;
}

function createFontOption(label, value, fontFamily = "") {
  const option = new Option(label, value);
  option.style.fontFamily = fontFamily ? quoteFontFamily(fontFamily) : "var(--font-body)";
  return option;
}

function isHexColor(value) {
  return /^#[0-9a-fA-F]{6}$/.test(String(value || "").trim());
}

function applyUiTheme(theme) {
  for (const field of UI_THEME_FIELDS) {
    const value = theme?.[field.key];
    if (isHexColor(value)) {
      rootElement.style.setProperty(`--${field.key}`, value);
      if (field.key === "surface") rootElement.style.setProperty("--surface-strong", value);
    } else {
      rootElement.style.removeProperty(`--${field.key}`);
      if (field.key === "surface") rootElement.style.removeProperty("--surface-strong");
    }
  }
}

function applyAppearance(appearance, fontFamily = appearance?.fontFamily || "") {
  const quotedFont = quoteFontFamily(fontFamily);
  if (quotedFont) {
    rootElement.style.setProperty("--user-font", quotedFont);
    rootElement.style.setProperty("--font-display", quotedFont);
  } else {
    rootElement.style.removeProperty("--user-font");
    rootElement.style.removeProperty("--font-display");
  }

  applyUiTheme(appearance?.uiTheme);

  const fontSize = Number(appearance?.fontSize);
  if (Number.isFinite(fontSize)) {
    rootElement.style.setProperty("--preview-font-size", `${fontSize}px`);
  } else {
    rootElement.style.removeProperty("--preview-font-size");
  }

  // 글꼴 미리보기 카드는 테마의 카드/글자 색을 따라갑니다.
  if (appearance?.uiTheme?.surface) {
    rootElement.style.setProperty("--preview-bg", appearance.uiTheme.surface);
  } else {
    rootElement.style.removeProperty("--preview-bg");
  }
  if (appearance?.uiTheme?.ink) {
    rootElement.style.setProperty("--preview-ink", appearance.uiTheme.ink);
  } else {
    rootElement.style.removeProperty("--preview-ink");
  }
}

function showError(message) {
  clearTimeout(toastTimer);
  toastElement.textContent = String(message || "오류가 발생했습니다.");
  toastElement.hidden = false;
  toastTimer = setTimeout(() => {
    toastElement.hidden = true;
    toastElement.textContent = "";
  }, 4500);
}

function responseError(response, fallback) {
  return response?.error || fallback;
}

function setButtonBusy(button, busy, busyLabel = "처리 중…") {
  if (!button) return;
  if (busy) {
    button.dataset.label = button.textContent;
    button.dataset.wasDisabled = String(button.disabled);
    button.textContent = busyLabel;
    button.disabled = true;
    return;
  }
  if (button.dataset.label) {
    button.textContent = button.dataset.label;
    delete button.dataset.label;
  }
  button.disabled = button.dataset.wasDisabled === "true";
  delete button.dataset.wasDisabled;
}

function replaceOptions(select, options, selectedValue) {
  select.replaceChildren(...options);
  select.value = selectedValue || "";
}

function resolveInstalledFontFamily(fontFamily) {
  const requested = String(fontFamily || "").trim();
  if (!requested) return "";
  const exact = installedFonts.find(
    (font) => font.toLocaleLowerCase("en") === requested.toLocaleLowerCase("en")
  );
  if (exact) return exact;

  // 이전 버전은 Arial Bold처럼 개별 face 이름을 저장했습니다. 현재 목록은 CSS가 실제로
  // 인식하는 family 이름만 제공하므로, 남아 있는 style 꼬리표를 한 번 걷어내 이관합니다.
  const family = requested.replace(
    /\s+(?:Regular|Roman|Book|Medium|SemiBold|DemiBold|Bold|Light|Thin|Black|Italic)$/i,
    ""
  );
  return installedFonts.find(
    (font) => font.toLocaleLowerCase("en") === family.toLocaleLowerCase("en")
  ) || "";
}

function updateFontPreview() {
  $("#font-preview-name").textContent = selectedFont || "시스템 기본";
  fontSizeInput.value = String(selectedFontSize);
  fontSizeValue.value = `${selectedFontSize}px`;
  applyAppearance({ ...(state?.appearance || {}), fontSize: selectedFontSize }, selectedFont);
}

function renderFonts() {
  const query = fontSearch.value.trim().toLocaleLowerCase("ko");
  const filteredFonts = query
    ? installedFonts.filter((font) => font.toLocaleLowerCase("ko").includes(query))
    : installedFonts;
  const options = [createFontOption("시스템 기본", "")];

  if (selectedFont && !filteredFonts.includes(selectedFont)) {
    options.push(createFontOption(`${selectedFont} · 현재`, selectedFont, selectedFont));
  }
  options.push(...filteredFonts.map((font) => createFontOption(font, font, font)));
  if (query && filteredFonts.length === 0) {
    const empty = new Option("검색 결과 없음", "__empty__");
    empty.disabled = true;
    options.push(empty);
  }

  replaceOptions(fontSelect, options, selectedFont);
  $("#font-count").textContent = query
    ? `${filteredFonts.length} / ${installedFonts.length}개`
    : `${installedFonts.length}개`;
  updateFontPreview();
}

function renderGeneral({ resetAppearance = false } = {}) {
  if (!state) return;
  if (resetAppearance) {
    selectedFont = resolveInstalledFontFamily(state.appearance.fontFamily);
    selectedFontSize = Number(state.appearance.fontSize) || 12;
  }
  renderUiTheme(state.appearance.uiTheme);
  $("#autostart").checked = state.autoStart;
  $("#show-awaiting").checked = state.appearance?.showAwaiting !== false;
  $("#builtin-memory-enabled").checked = state.builtinMemory !== false;
  const anchorMind = state.anchorMind || {};
  $("#anchormind-enabled").checked = anchorMind.enabled === true;
  $("#anchormind-folder").value = anchorMind.folder || "";
  $("#anchormind-start").value = anchorMind.startCommand || "";
  $("#anchormind-stop").value = anchorMind.stopCommand || "";
  renderAnchorMindStatus(anchorMind.status);

  renderFonts();
  loadedSettings = currentSettings();
}

function currentSettings() {
  return {
    fontFamily: selectedFont || null,
    fontSize: selectedFontSize,
    autoStart: $("#autostart").checked,
    uiTheme: readUiTheme(),
    showAwaiting: $("#show-awaiting").checked,
    builtinMemory: $("#builtin-memory-enabled").checked,
    // 기억 애드온은 칸 넷을 한 묶음으로 보낸다. main이 저장된 값에 덮어 합쳐 화면에 없는 lastConsolidateAt을 지킨다.
    anchorMind: {
      enabled: $("#anchormind-enabled").checked,
      folder: $("#anchormind-folder").value,
      startCommand: $("#anchormind-start").value,
      stopCommand: $("#anchormind-stop").value,
    },
  };
}

// 화면 값 전체를 보내면 아직 불러오지 못한 기본값(글꼴 없음·체크 꺼짐)이나 트레이에서 바뀌기 전 값이
// 실제 설정을 덮어쓴다. 사용자가 바꾼 항목만 보낸다.
function changedSettings(current, loaded) {
  return Object.fromEntries(
    Object.entries(current).filter(([key, value]) => JSON.stringify(value) !== JSON.stringify(loaded[key]))
  );
}

function renderUiTheme(theme = {}) {
  for (const field of UI_THEME_FIELDS) {
    const value = isHexColor(theme[field.key]) ? theme[field.key].toLowerCase() : field.defaultValue;
    $(`#ui-${field.key}-color`).value = value;
    $(`#ui-${field.key}-picker`).value = value;
  }
}

function readUiTheme() {
  return Object.fromEntries(
    UI_THEME_FIELDS.map((field) => [field.key, $(`#ui-${field.key}-color`).value.trim()])
  );
}

// 기억 애드온 상태. 알약에는 상태 이름만 두고, 이유와 경고는 main이 만든 문장 그대로 아래 안내 줄에 보인다.
const ANCHORMIND_STATE_TEXT = Object.freeze({ connected: "연결됨", starting: "켜는 중", off: "꺼짐", error: "오류" });

function renderAnchorMindStatus(status) {
  const state = status?.state || "off";
  const version = state === "connected" ? status.serverVersion : "";
  $("#anchormind-status").textContent = [ANCHORMIND_STATE_TEXT[state], version].filter(Boolean).join(" · ");
  const note = $("#anchormind-note");
  note.textContent = [status?.reason, status?.versionWarning, status?.deprecationWarning].filter(Boolean).join(" ");
  note.hidden = !note.textContent;
}

function accountInitial(account, provider) {
  const source = account.email || account.label || provider.label || "C";
  return source.trim().slice(0, 1).toLocaleUpperCase("ko") || "C";
}

function createEmptyState(title) {
  const empty = createElement("div", "empty-state");
  empty.appendChild(createElement("strong", "", title));
  return empty;
}

function setLoginState(providerId, patch) {
  loginStates.set(providerId, { ...(loginStates.get(providerId) || {}), ...patch });
}

function startedLoginState() {
  return {
    running: true, urls: [], tail: [], prompt: false, ok: null, draft: "", sent: false,
    cancelled: false, timedOut: false, error: "",
  };
}

// 설정 창을 닫았다 다시 열어도 진행 중인 로그인은 계속 돈다. main이 알려 주는 진행 중 로그인으로
// 패널(주소 열기·코드 입력·취소)을 되살린다. 이미 화면이 아는 로그인은 건드리지 않는다.
function adoptRunningLogins(data) {
  for (const [providerId, login] of Object.entries(data?.logins || {})) {
    if (loginStates.get(providerId)?.running) continue;
    setLoginState(providerId, { ...startedLoginState(), urls: login.urls || [], prompt: Boolean(login.prompt) });
  }
}

// 로그인 진행 조작과 기억 애드온 조작이 같이 쓴다. request는 부를 설정 API이고, 실패는 토스트로만 알린다.
async function loginAction(input, sourceButton, request = api.account) {
  setButtonBusy(sourceButton, true);
  try {
    const response = await request(input);
    if (!response?.ok) throw new Error(responseError(response, "작업에 실패했습니다."));
    return response;
  } catch (error) {
    showError(error.message || String(error));
    return null;
  } finally {
    setButtonBusy(sourceButton, false);
  }
}

// 계정 그룹 제목 아래의 로그인 패널. 예전에는 [계정 추가]가 터미널 창을 열어
// 사용자가 그 창에서 로그인을 마쳐야 했다. 이제 CLI는 앱이 뒤에서 돌리고,
// 브라우저 열기·인증 코드 붙여넣기·취소만 여기서 한다.
function createLoginPanel(provider, login) {
  const panel = createElement("section", "login-panel");
  panel.dataset.provider = provider.id;
  panel.appendChild(createElement(
    "strong",
    "",
    login.running
      ? `${provider.label} 로그인 진행 중`
      : login.ok
        ? `${provider.label} 로그인 완료`
        : `${provider.label} 로그인이 끝나지 않았습니다`
  ));

  if (login.running) {
    panel.appendChild(createElement(
      "p",
      "login-hint",
      "브라우저에서 로그인을 마쳐 주세요. 브라우저가 자동으로 열리지 않았다면 아래 버튼으로 여세요."
    ));
    const row = createElement("div", "login-row");
    const url = login.urls?.[login.urls.length - 1] || "";
    const open = createElement("button", "button", "브라우저 열기");
    open.type = "button";
    open.disabled = !url;
    open.title = url ? url : "로그인 주소를 아직 받지 못했습니다";
    open.addEventListener("click", () =>
      loginAction({ provider: provider.id, action: "login-open-url", url }, open)
    );
    const cancel = createElement("button", "button", "취소");
    cancel.type = "button";
    cancel.addEventListener("click", () =>
      loginAction({ provider: provider.id, action: "login-cancel" }, cancel)
    );
    row.append(open, cancel);
    panel.appendChild(row);

    // Claude는 브라우저가 보여 주는 인증 코드를 CLI에 넘겨야 끝난다. 다른 CLI도
    // 입력을 기다리는 프롬프트를 내면 같은 칸을 쓴다.
    if (provider.id === "claude" || login.prompt) {
      const codeRow = createElement("div", "login-row");
      const input = document.createElement("input");
      input.type = "text";
      input.placeholder = "브라우저에 표시된 인증 코드를 붙여 넣으세요";
      input.value = login.draft || "";
      input.setAttribute("aria-label", `${provider.label} 인증 코드`);
      input.addEventListener("input", () => setLoginState(provider.id, { draft: input.value }));
      const send = createElement("button", "button button-primary", "코드 보내기");
      send.type = "button";
      const submit = async () => {
        const text = input.value.trim();
        if (!text) return;
        const response = await loginAction({ provider: provider.id, action: "login-input", text }, send);
        if (response) {
          setLoginState(provider.id, { draft: "", sent: true });
          renderAccounts();
        }
      };
      send.addEventListener("click", submit);
      input.addEventListener("keydown", (event) => {
        if (event.key !== "Enter") return;
        event.preventDefault();
        submit();
      });
      codeRow.append(input, send);
      panel.appendChild(codeRow);
      if (login.sent) {
        panel.appendChild(createElement("p", "login-hint", "코드를 보냈습니다. 확인이 끝나면 계정 목록이 갱신됩니다."));
      }
    }
    return panel;
  }

  if (login.ok) {
    panel.appendChild(createElement(
      "p",
      "login-hint",
      "로그인한 계정으로 바뀌었습니다."
    ));
  } else {
    const reason = login.timedOut
      ? "시간이 다 되어 중단했습니다. 다시 시도해 주세요."
      : login.cancelled
        ? "취소했습니다."
        : (login.tail || []).slice(-3).join("\n") || login.error || "";
    if (reason) panel.appendChild(createElement("pre", "login-log", reason));
  }
  const row = createElement("div", "login-row");
  if (!login.ok && !login.cancelled) {
    const retry = createElement("button", "button", "다시 시도");
    retry.type = "button";
    retry.addEventListener("click", () => runAccountAction({ provider: provider.id, action: "login" }, retry));
    row.appendChild(retry);
  }
  const close = createElement("button", "text-button", "닫기");
  close.type = "button";
  close.addEventListener("click", () => {
    loginStates.delete(provider.id);
    renderAccounts();
  });
  row.appendChild(close);
  panel.appendChild(row);
  return panel;
}

function createProviderGroup(provider) {
  const group = createElement("section", "provider-group");
  const heading = createElement("header", "provider-heading");
  const title = createElement("div", "provider-title");
  title.append(
    createProviderMark(provider),
    createElement("h2", "", provider.label)
  );

  // 공급자마다 이 PC에 로그인된 계정 하나만 다룬다. 다른 계정은 공식 로그인을 다시 해서 바꾸고,
  // 그러면 지금 로그인이 그 자리에서 바뀐다(계정 전환·저장 계정은 없앴다).
  // AGY처럼 Agora가 로그인을 건드리지 않는 공급자(selfManagedHint)는 버튼 없이 안내만 보이고 계정은 읽기 전용이다.
  const signedIn = Boolean(provider.accounts?.length);
  const selfManaged = Boolean(provider.selfManagedHint);
  const addButton = createElement("button", "button", signedIn ? "계정 변경" : "로그인");
  addButton.type = "button";
  addButton.title = provider.loginDisabledReason
    || (signedIn ? "새 계정으로 로그인하면 지금 계정은 이 PC에서 로그아웃됩니다" : "");
  addButton.addEventListener("click", () =>
    runAccountAction({ provider: provider.id, action: "login" }, addButton)
  );
  heading.append(...(selfManaged ? [title] : [title, addButton]));
  group.appendChild(heading);
  if (selfManaged) group.appendChild(createElement("p", "login-hint", provider.selfManagedHint));
  const login = loginStates.get(provider.id);
  if (login && !selfManaged) group.appendChild(createLoginPanel(provider, login));
  addButton.disabled = Boolean(login?.running) || Boolean(provider.loginDisabledReason);

  const list = createElement("div", "stack-list");
  if (!signedIn) {
    list.appendChild(createEmptyState(provider.loginDisabledReason || provider.accountsNote || "로그인되어 있지 않음"));
    group.appendChild(list);
    return group;
  }

  for (const account of provider.accounts) {
    const row = createElement("article", "list-row");
    const identity = createElement("div", "list-identity");
    identity.appendChild(
      createElement("span", "account-avatar", accountInitial(account, provider))
    );

    const copy = createElement("div", "list-copy");
    const titleRow = createElement("span");
    titleRow.appendChild(createElement("strong", "", account.email || account.label));
    if (account.active) titleRow.appendChild(createElement("span", "active-chip", "현재"));
    copy.appendChild(titleRow);
    if (account.plan) copy.appendChild(createElement("small", "", account.plan));
    identity.appendChild(copy);
    if (selfManaged) {
      row.append(identity);
      list.appendChild(row);
      continue;
    }

    const actions = createElement("div", "list-actions");
    const accountLabel = account.email || account.label || provider.label;
    const logoutButton = createElement("button", "button danger-button", "로그아웃");
    logoutButton.type = "button";
    logoutButton.title = "이 PC에서 공식 로그아웃 명령을 실행합니다";
    logoutButton.addEventListener("click", () => {
      if (!window.confirm(
        `이 PC에서 "${accountLabel}" 계정을 로그아웃할까요?\n` +
        `${provider.label} CLI의 공식 로그아웃 명령을 실행합니다.`
      )) return;
      runAccountAction({ provider: provider.id, action: "logout" }, logoutButton);
    });
    actions.appendChild(logoutButton);
    row.append(identity, actions);
    list.appendChild(row);
  }
  group.appendChild(list);
  return group;
}

function renderAccounts() {
  const root = $("#provider-groups");
  root.replaceChildren();
  for (const provider of state?.providers || []) {
    root.appendChild(createProviderGroup(provider));
  }
  // Gemini API 키 줄(settings-gemini-key.js). 그 파일 없이 이 파일만 싣는 시험에서도 돌게 있는지 본다.
  if (typeof renderGeminiKey === "function") renderGeminiKey();
}

// 게이지 계산 규칙(남은 %, 경고 임계값, 초기화 시각)은 채팅 화면과 공유합니다. → src/usage-view.js
function createUsageGauge(gauge) {
  const remaining = usageView.remainingPercent(gauge);
  const container = createElement("div", "usage-gauge");
  const row = createElement("div", "usage-row");
  row.append(
    createElement("span", "", gauge.label),
    createElement("strong", "", `${remaining}%`)
  );
  // 숫자와 막대가 모두 "남은 양"을 가리킵니다. 색만 사용량 기준으로 경고/위험을 표시합니다.
  const track = createElement("div", "usage-track");
  const fill = createElement("i", usageView.usageTone(gauge.usedPercent));
  fill.style.width = `${remaining}%`;
  track.appendChild(fill);
  container.append(row, track);
  if (gauge.resetText) {
    container.append(createElement("small", "", usageView.resetLabel(gauge.resetText)));
  }
  return container;
}

function renderUsage() {
  const root = $("#usage-cards");
  root.replaceChildren();
  for (const item of state?.usage || []) {
    const card = createElement("article", "usage-card");
    const heading = createElement("header", "usage-card-heading");
    heading.append(
      createProviderMark(item),
      createElement("h2", "", item.label)
    );
    card.appendChild(heading);

    if (item.error) {
      card.appendChild(createElement("p", "usage-error", item.error));
    } else if (item.note) {
      // 고장이 아닌 상태 안내(AGY의 "API 모드"). 오류 문구와 같은 흐린 글씨로 두되 오류로 표시하지 않는다.
      card.appendChild(createElement("p", "usage-note", item.note));
    } else if (!item.gauges?.length) {
      card.appendChild(createElement("p", "usage-error", "한도 정보 없음"));
    } else {
      for (const gauge of item.gauges) card.appendChild(createUsageGauge(gauge));
    }
    root.appendChild(card);
  }
}

function renderAll(options = {}) {
  renderGeneral(options);
  renderAccounts();
  renderUsage();
}

async function runAccountAction(input, sourceButton) {
  const busyLabel = input.action === "logout" ? "로그아웃 중…" : "시작 중…";
  setButtonBusy(sourceButton, true, busyLabel);
  try {
    const response = await api.account(input);
    if (!response?.ok) {
      // 일부는 이미 적용된 실패(예: AGY 로그인 정보는 지웠지만 재시작 실패)는 최신 목록을 함께 보낸다.
      if (response?.data) {
        state = response.data;
        renderAccounts();
        renderUsage();
      }
      throw new Error(responseError(response, "계정 작업에 실패했습니다."));
    }
    state = response.data;
    // 시작 직후부터 패널을 보여 준다. 주소·종료는 onAccountLogin 이벤트로 온다. 이 응답은 main이
    // 계정 목록을 읽느라 늦게 도착할 수 있어, 그 사이 이벤트로 이미 받은 주소를 지우면 안 된다.
    if (input.action === "login" && response.login?.running && !loginStates.get(input.provider)?.running) {
      setLoginState(input.provider, startedLoginState());
    }
    renderAccounts();
    renderUsage();
  } catch (error) {
    showError(error.message || String(error));
  } finally {
    setButtonBusy(sourceButton, false);
  }
}

function activateSection(button, { focus = false } = {}) {
  const sectionId = button.dataset.section;
  for (const navButton of document.querySelectorAll(".nav-item")) {
    const active = navButton === button;
    navButton.classList.toggle("is-active", active);
    navButton.setAttribute("aria-selected", String(active));
    navButton.tabIndex = active ? 0 : -1;
  }
  for (const panel of document.querySelectorAll(".panel")) {
    const active = panel.id === sectionId;
    panel.classList.toggle("is-active", active);
    panel.hidden = !active;
  }
  $("#section-label").textContent = button.dataset.label;
  if (focus) button.focus();
  $(".workspace").scrollTo({ top: 0, behavior: "smooth" });
}

function registerNavigation() {
  const buttons = [...document.querySelectorAll(".nav-item")];
  buttons.forEach((button, index) => {
    button.addEventListener("click", () => activateSection(button));
    button.addEventListener("keydown", (event) => {
      if (!["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "Home", "End"].includes(event.key)) {
        return;
      }
      event.preventDefault();
      let targetIndex = index;
      if (event.key === "ArrowDown" || event.key === "ArrowRight") {
        targetIndex = (index + 1) % buttons.length;
      } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
        targetIndex = (index - 1 + buttons.length) % buttons.length;
      } else if (event.key === "Home") {
        targetIndex = 0;
      } else if (event.key === "End") {
        targetIndex = buttons.length - 1;
      }
      activateSection(buttons[targetIndex], { focus: true });
    });
  });
  api.onNavigate((section) => {
    const target = buttons.find((button) => button.dataset.section === section);
    if (target) activateSection(target);
  });
  // 앱 안 CLI 로그인의 진행 상황. 출력 조각마다 다시 그리면 코드 입력칸의 포커스가
  // 날아가므로, 화면이 달라지는 사건(시작·주소·프롬프트 등장·종료)에만 그린다.
  const wipeButton = $("#wipe-all");
  if (wipeButton) {
    wipeButton.addEventListener("click", async () => {
      if (!window.confirm(
        "이 PC에 저장된 모든 로그인과 계정 정보를 지웁니다.\n" +
        "Claude·Codex는 공식 로그아웃을 하고, Agora에 저장한 Gemini API 키를 지웁니다.\n" +
        "AGY(agy) 로그인은 Agora가 건드리지 않습니다. 터미널에서 agy를 실행해 /logout으로 직접 로그아웃하세요.\n" +
        "아틀리에가 저장한 Gemini 키는 그대로 남고, Gemini의 API 모드는 그 키를 계속 씁니다.\n" +
        "되돌릴 수 없습니다.\n\n계속할까요?"
      )) return;
      setButtonBusy(wipeButton, true, "지우는 중…");
      try {
        const response = await api.wipeAll();
        if (response?.data) {
          state = response.data;
          loginStates.clear();
          renderAccounts();
          renderUsage();
        }
        if (!response?.ok) throw new Error(responseError(response, "일부 계정을 지우지 못했습니다."));
        showError("Claude·Codex 로그아웃과 정리를 마쳤습니다. AGY는 agy 안에서 /logout으로 로그아웃하세요.");
      } catch (error) {
        showError(error.message || String(error));
      } finally {
        setButtonBusy(wipeButton, false);
      }
    });
  }
  api.onAccountLogin?.((event) => {
    if (!event?.provider) return;
    const current = loginStates.get(event.provider) || {};
    if (event.type === "started") {
      setLoginState(event.provider, startedLoginState());
    } else if (event.type === "url") {
      setLoginState(event.provider, { running: true, urls: [...(current.urls || []), event.url] });
    } else if (event.type === "output") {
      if (current.prompt || !event.prompt) return;
      setLoginState(event.provider, { prompt: true });
    } else if (event.type === "exit") {
      setLoginState(event.provider, {
        running: false,
        ok: Boolean(event.ok),
        cancelled: Boolean(event.cancelled),
        timedOut: Boolean(event.timedOut),
        tail: Array.isArray(event.tail) ? event.tail : [],
        error: event.error || "",
      });
      if (event.data) {
        state = event.data;
        renderUsage();
      }
    } else {
      return;
    }
    renderAccounts();
  });
}

function registerAppearanceControls() {
  fontSearch.addEventListener("input", renderFonts);
  fontSelect.addEventListener("change", () => {
    if (fontSelect.value === "__empty__") return;
    selectedFont = fontSelect.value;
    updateFontPreview();
  });
  fontSizeInput.addEventListener("input", () => {
    selectedFontSize = Number(fontSizeInput.value) || 12;
    updateFontPreview();
  });
  $("#save").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    if (!loadedSettings) {
      showError("설정을 아직 불러오는 중이에요. 잠시 뒤에 다시 눌러 주세요.");
      return;
    }
    const changes = changedSettings(currentSettings(), loadedSettings);
    if (Object.keys(changes).length === 0) {
      showError("바뀐 설정이 없어요.");
      return;
    }
    setButtonBusy(button, true, "적용 중…");
    try {
      const response = await api.save(changes);
      if (!response?.ok) throw new Error(responseError(response, "설정을 적용하지 못했습니다."));
      state = response.data;
      renderAll({ resetAppearance: true });
      applyAppearance(state.appearance, selectedFont);
    } catch (error) {
      showError(error.message || String(error));
    } finally {
      setButtonBusy(button, false);
    }
  });
}

// 고른 폴더는 칸에만 채우고, 저장은 다른 설정처럼 [변경 사항 적용]이 한다. 연결 확인은 적용한(저장된) 설정으로 한다.
function registerAnchorMindControls() {
  $("#anchormind-check").addEventListener("click", async (event) => {
    const response = await loginAction({ action: "check" }, event.currentTarget, api.anchorMind);
    if (response) renderAnchorMindStatus(response.status);
  });
  $("#anchormind-folder-pick").addEventListener("click", async (event) => {
    const response = await loginAction({ action: "choose-folder" }, event.currentTarget, api.anchorMind);
    if (response?.folder) $("#anchormind-folder").value = response.folder;
  });
}

function registerProviderControls() {
  $("#refresh-accounts").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    setButtonBusy(button, true, "확인 중…");
    try {
      const response = await api.get();
      if (!response?.ok) throw new Error(responseError(response, "계정을 확인하지 못했습니다."));
      state = response.data;
      adoptRunningLogins(state);
      renderAccounts();
      renderUsage();
    } catch (error) {
      showError(error.message || String(error));
    } finally {
      setButtonBusy(button, false);
    }
  });

  $("#refresh-usage").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    setButtonBusy(button, true, "확인 중…");
    try {
      const response = await api.usage();
      if (!response?.ok) throw new Error(responseError(response, "사용량을 확인하지 못했습니다."));
      state = response.data;
      adoptRunningLogins(state);
      renderAccounts();
      renderUsage();
    } catch (error) {
      showError(error.message || String(error));
    } finally {
      setButtonBusy(button, false);
    }
  });
}

function registerAppearanceUpdates() {
  api.onAppearance((appearance) => {
    if (Number.isFinite(Number(appearance?.fontSize))) {
      selectedFontSize = Number(appearance.fontSize);
      fontSizeInput.value = String(selectedFontSize);
      fontSizeValue.value = `${selectedFontSize}px`;
    }
    applyAppearance(appearance, appearance?.fontFamily || selectedFont);
    if (appearance?.uiTheme) renderUiTheme(appearance.uiTheme);
    if (state) state.appearance = { ...state.appearance, ...appearance };
  });
}

function registerTitlebarControls() {
  $("#btn-minimize").addEventListener("click", () => api.minimize());
  $("#btn-maximize").addEventListener("click", () => api.maximize());
  $("#btn-close").addEventListener("click", () => api.close());

  api.onMaximizedState((isMaximized) => {
    const btn = $("#btn-maximize");
    const maxIcon = btn.querySelector(".icon-maximize");
    const restoreIcon = btn.querySelector(".icon-restore");
    if (isMaximized) {
      if (maxIcon) maxIcon.style.display = "none";
      if (restoreIcon) restoreIcon.style.display = "block";
      btn.setAttribute("aria-label", "이전 크기로 복원");
    } else {
      if (maxIcon) maxIcon.style.display = "block";
      if (restoreIcon) restoreIcon.style.display = "none";
      btn.setAttribute("aria-label", "최대화");
    }
  });
}

function registerColorPickerControls() {
  for (const field of UI_THEME_FIELDS) {
    const picker = $(`#ui-${field.key}-picker`);
    const input = $(`#ui-${field.key}-color`);
    picker.addEventListener("input", () => {
      input.value = picker.value;
      updateLiveUiTheme();
    });
    input.addEventListener("input", () => {
      const value = input.value.trim();
      if (isHexColor(value)) picker.value = value;
      updateLiveUiTheme();
    });
  }

  function updateLiveUiTheme() {
    for (const field of UI_THEME_FIELDS) {
      const value = $(`#ui-${field.key}-color`).value.trim();
      if (isHexColor(value)) {
        rootElement.style.setProperty(`--${field.key}`, value);
        if (field.key === "surface") rootElement.style.setProperty("--surface-strong", value);
      } else {
        rootElement.style.removeProperty(`--${field.key}`);
        if (field.key === "surface") rootElement.style.removeProperty("--surface-strong");
      }
    }
  }

  // 빠른 테마 프리셋: 7개 색 입력 필드를 한 번에 채우고 라이브 반영합니다.
  // 저장은 기존 저장 버튼이 담당하므로 별도 저장 로직을 두지 않습니다.
  const THEME_PRESETS = {
    "agora-blue": {
      page: "#f4f7fb", sidebar: "#eaf2f9", surface: "#ffffff",
      ink: "#102a43", muted: "#657d94", accent: "#0b67a1", line: "#d5e1ec",
    },
    "deep-navy": {
      page: "#f5f7fb", sidebar: "#e9edf5", surface: "#ffffff",
      ink: "#0f172a", muted: "#64748b", accent: "#1e3a8a", line: "#dbe2ee",
    },
    "aubergine": {
      page: "#faf6fb", sidebar: "#f1e8f2", surface: "#ffffff",
      ink: "#2a1730", muted: "#7c6a80", accent: "#7c3aed", line: "#e8dcec",
    },
    "emerald": {
      page: "#f3faf6", sidebar: "#e6f3ec", surface: "#ffffff",
      ink: "#0f2a1f", muted: "#5c7d6c", accent: "#059669", line: "#d3e7db",
    },
    "charcoal": {
      page: "#f6f6f7", sidebar: "#ececee", surface: "#ffffff",
      ink: "#1f2124", muted: "#6b6f76", accent: "#27272a", line: "#dcdde0",
    },
  };

  for (const presetButton of document.querySelectorAll(".theme-preset")) {
    presetButton.addEventListener("click", () => {
      const preset = THEME_PRESETS[presetButton.dataset.preset];
      if (!preset) return;
      for (const field of UI_THEME_FIELDS) {
        const value = preset[field.key];
        if (!value) continue;
        $(`#ui-${field.key}-color`).value = value;
        $(`#ui-${field.key}-picker`).value = value;
      }
      updateLiveUiTheme();
    });
  }
}

async function initialize() {
  registerTitlebarControls();
  registerColorPickerControls();
  registerNavigation();
  registerAppearanceControls();
  registerAnchorMindControls();
  registerProviderControls();
  if (typeof registerGeminiKeyControls === "function") registerGeminiKeyControls();
  registerAppearanceUpdates();

  try {
    const [fontResponse, settingsResponse] = await Promise.all([api.fonts(), api.get()]);
    installedFonts = fontResponse?.ok && Array.isArray(fontResponse.data)
      ? fontResponse.data
      : [];
    if (!settingsResponse?.ok) {
      throw new Error(responseError(settingsResponse, "설정을 불러오지 못했습니다."));
    }
    state = settingsResponse.data;
    adoptRunningLogins(state);
    selectedFont = resolveInstalledFontFamily(state.appearance.fontFamily);
    selectedFontSize = Number(state.appearance.fontSize) || 12;
    renderAll({ resetAppearance: true });
    applyAppearance(state.appearance, selectedFont);
  } catch (error) {
    showError(error.message || String(error));
  }
}

initialize();
