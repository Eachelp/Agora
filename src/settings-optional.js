/* global api, state, $, createElement, loginAction */
/* exported renderOptionalFeatures, optionalSettings */
// 설정 > 일반의 "선택 기능" 구역. settings.html이 settings.js보다 먼저 싣고, 함수와 표만 있어 싣는 순간 실행되는 코드는 없다.
// settings.js의 전역(api, state, $, createElement, loginAction)을 함께 쓴다. 설정 키·검사는 main의 optional-features.js가 맡는다.
// 기능은 아래 표에 한 줄씩 더한다. 스위치 줄은 늘 보이고, 입력 칸·안내·[연결 확인]은 스위치를 켠 동안에만 만든다(꺼져 있으면 화면에 없다).

const OPTIONAL_FEATURES = [
  {
    key: "memoryEmbed",
    title: "뜻으로 기억 찾기",
    help: "낱말이 달라도 뜻이 가까운 기억을 함께 고릅니다.",
    fields: [
      { key: "memoryEmbedUrl", label: "임베딩 서버 주소", placeholder: "http://127.0.0.1:11434/v1/embeddings" },
      { key: "memoryEmbedModel", label: "모델 이름", placeholder: "서버에 받아 둔 다국어 임베딩 모델 이름 (예: Ollama의 bge-m3)" },
    ],
    note: "이 PC에서 도는 임베딩 서버(예: Ollama)가 필요하고, 주소는 localhost·127.0.0.1·[::1]만 쓸 수 있습니다. 기억 본문과 질문은 그 서버로만 보내며, 모델은 Agora가 내려받지 않습니다. 0.2초 안에 답이 없거나 서버가 꺼져 있으면 그 턴은 낱말 검색만 합니다. AnchorMind를 켠 프로젝트에는 쓰이지 않습니다. [연결 확인]은 화면에 적은 주소와 모델로 한 번 묻습니다.",
    check: {
      run: (values) => api.embedCheck({ url: values.memoryEmbedUrl, model: values.memoryEmbedModel }),
      text: (response) => `연결됨 · ${response.dims}차원`,
    },
  },
  {
    key: "memoryConsolidate",
    title: "AI로 기억 정리",
    help: "겹치는 기억을 합치고 고치는 제안을 받습니다.",
    fields: [
      { key: "memoryConsolidateAgent", label: "정리 담당", options: [["", "고르세요"], ["claude", "Claude"], ["codex", "Codex"]] },
    ],
    note: "정리할 기억 내용이 고른 CLI로 보내지고, 실행마다 그 CLI 한도를 씁니다. 프로젝트 기록의 기억 탭에서 [지금 정리]를 누를 때만 실행하며, 도구 없이 대화만으로 돌고 180초까지 기다립니다. 제안은 직접 [적용]한 것만 반영됩니다.",
  },
  {
    key: "gitPanel",
    title: "변경 파일 패널",
    help: "작업 폴더의 변경 파일과 diff를 읽습니다.",
    fields: [],
    note: "작업 폴더가 git 저장소일 때만 보입니다. 파일을 바꾸는 git 명령은 쓰지 않습니다.",
  },
  {
    key: "memoryWorkEvidence",
    title: "기억의 작업 증거",
    help: "기억의 관련 파일이 바뀌었는지 알립니다.",
    fields: [],
    note: "내장 기억을 쓰고 작업 폴더가 git 저장소일 때만 쓰입니다. 기억을 저장할 때 그 차례에 AI가 바꾼 파일(최대 10개)의 내용 지문을 그 기억에 함께 적고, 기억이 골라질 때 그 파일의 내용이 달라졌으면 \"(관련 파일이 그 뒤 바뀜)\"을 프롬프트의 기억 줄과 기억 탭 카드에 답니다. 커밋 여부와 상관없이 파일 내용으로 견줍니다. 기억을 지우거나 신뢰를 바꾸지는 않으며, 0.2초 안에 확인하지 못하면 그 턴은 표시 없이 지나갑니다. 파일을 바꾸는 git 명령은 쓰지 않습니다.",
  },
  {
    key: "commandRunner",
    title: "명령 실행기",
    help: "패널에서 입력한 명령을 실행합니다.",
    fields: [],
    note: "에이전트 권한과 상관없이, 직접 입력한 명령을 이 방의 작업 폴더에서 실행합니다. 입력을 받는 프로그램(대화형)은 쓸 수 없습니다.",
  },
  {
    key: "browserPanel",
    title: "내장 브라우저",
    help: "패널에서 웹 페이지를 엽니다.",
    fields: [],
    note: "앱 안에서 웹 페이지를 엽니다. 로그인·쿠키는 앱을 끄면 지워지고, 다운로드·알림·카메라 같은 권한과 새 창은 막습니다.",
  },
  {
    key: "memorySync",
    title: "기억 동기화 폴더",
    help: "기억을 고른 폴더로 주고받습니다.",
    fields: [
      { key: "memorySyncFolder", label: "동기화 폴더", placeholder: "[폴더 고르기]로 고르세요", pick: true },
      { key: "memorySyncDevice", label: "기기 id", placeholder: "저장하면 정해집니다", readonly: true },
    ],
    note: "기억 본문이 고른 폴더에 저장됩니다. 그 폴더를 다른 PC와 함께 쓰는 방법(클라우드 폴더, git 저장소)은 직접 정하세요. 이름이 같은 프로젝트끼리 기억을 합칩니다. 처음 합치기 전에 이 PC의 기억 폴더를 memory/builtin-backup-날짜로 복사해 두며, 끄거나 지워도 폴더의 파일은 지우지 않습니다.",
  },
  {
    key: "memorySyncGit",
    title: "기억 동기화의 원격 git",
    help: "동기화 폴더의 git 저장소로 올리고 받습니다.",
    fields: [],
    note: "동기화 폴더가 git 저장소이고 원격(origin)을 직접 만들어 두었을 때만 씁니다. 로그인·인증은 git의 자격 증명 관리자가 맡고, Agora는 토큰을 읽지 않습니다. 기억 동기화 폴더를 먼저 켜야 하고, 그 폴더가 저장소의 맨 위 폴더여야 합니다. 쓴 뒤에 자기 기기 파일만 커밋해 git pull --rebase와 git push를 하고, 읽기 전에도 git pull --rebase를 합니다. 추적 브랜치는 폴더에서 git push -u로 한 번 직접 정해 두세요.",
  },
];

// 화면에 있는 칸의 값. 스위치가 꺼져 칸이 없으면 서버가 보낸 값 그대로다(바뀐 것으로 치지 않는다).
function optionalSettings() {
  const values = {};
  for (const feature of OPTIONAL_FEATURES) {
    values[feature.key] = $(`#optional-${feature.key}`)?.checked ?? (state?.[feature.key] === true);
    for (const { key } of feature.fields) values[key] = $(`#optional-${key}`)?.value ?? state?.[key] ?? "";
  }
  return values;
}

// 폴더 칸: 입력 칸 옆에 [폴더 고르기]를 둔다. 손으로 경로를 적어도 된다.
function createFolderPicker(input) {
  const button = createElement("button", "button", "폴더 고르기");
  button.id = `${input.id}-pick`;
  button.type = "button";
  button.addEventListener("click", async () => {
    const response = await loginAction({}, button, api.syncFolder);
    if (response?.folder) input.value = response.folder;
  });
  const row = createElement("div", "color-input-wrapper");
  row.append(input, button);
  return row;
}

function createOptionalDetail(feature) {
  const detail = createElement("div");
  const grid = createElement("div", "color-grid optional-fields");
  for (const { key, label, placeholder, options, pick, readonly } of feature.fields) {
    // options가 있으면 목록에서 고르는 칸이다. readonly는 앱이 정해 보여 주기만 하는 칸이다(저장할 때 main이 받지 않는다).
    const input = createElement(options ? "select" : "input");
    input.id = `optional-${key}`;
    if (options) input.append(...options.map(([value, text]) => Object.assign(createElement("option", "", text), { value })));
    else {
      input.type = "text";
      input.placeholder = placeholder;
      if (readonly) input.readOnly = true;
    }
    input.value = state?.[key] ?? "";
    const caption = createElement("label", "color-label", label);
    caption.htmlFor = input.id;
    const field = createElement("div", "color-field");
    field.append(caption, pick ? createFolderPicker(input) : input);
    grid.append(field);
  }
  if (feature.check) {
    const status = createElement("span", "count-label", "확인 전");
    status.id = `optional-${feature.key}-status`;
    status.setAttribute("aria-live", "polite");
    const button = createElement("button", "text-button", "연결 확인");
    button.id = `optional-${feature.key}-check`;
    button.type = "button";
    button.addEventListener("click", async () => {
      const response = await loginAction(optionalSettings(), button, feature.check.run);
      status.textContent = response ? feature.check.text(response) : "연결하지 못했습니다";
    });
    const row = createElement("div", "color-input-wrapper");
    row.append(status, button);
    const field = createElement("div", "color-field");
    field.append(createElement("span", "color-label", "연결 상태"), row);
    grid.append(field);
  }
  if (feature.fields.length || feature.check) detail.append(grid);
  detail.append(createElement("p", "inline-note", feature.note));
  return detail;
}

function renderOptionalFeatures() {
  $("#optional-features").replaceChildren(...OPTIONAL_FEATURES.map((feature) => {
    const toggle = createElement("input");
    toggle.id = `optional-${feature.key}`;
    toggle.type = "checkbox";
    toggle.checked = state?.[feature.key] === true;
    const label = createElement("label", "switch-row");
    label.htmlFor = toggle.id;
    const text = createElement("span");
    text.append(createElement("strong", "", feature.title), createElement("small", "", feature.help));
    const knob = createElement("i");
    knob.setAttribute("aria-hidden", "true");
    label.append(text, toggle, knob);
    const grid = createElement("div", "control-grid");
    grid.append(label);
    const wrap = createElement("div");
    wrap.append(grid);
    let detail = null;
    const syncDetail = () => {
      detail?.remove();
      detail = toggle.checked ? createOptionalDetail(feature) : null;
      if (detail) wrap.append(detail);
    };
    toggle.addEventListener("change", syncDetail);
    syncDetail();
    return wrap;
  }));
}
