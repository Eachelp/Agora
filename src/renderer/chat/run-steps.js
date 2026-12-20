// 출처: CodePet src/chat-run-steps-ui.js (0954842), MIT — 단계 줄 구성과 최근 3단계·접기 방식을 가져왔고, 번역 함수와 아이콘은 떼어 낸 채 Agora 화면에 맞춰 다시 썼다.
// 작업 단계 표시: 실행 중인 에이전트가 읽는 파일·도는 명령을 최근 3단계로 보이고(펼칠 수 있다),
// 답이 오면 닫힌 "N단계 작업함 · 시간"으로 접는다. 단계는 main(chat-run-steps.js)이 비밀값을 가려 보낸 것을 그대로 그린다.
// chat.html이 live-runs.js 앞에 싣는다. 함수 선언만 있고, 단계 상태는 실시간 초안(live-runs.js의 live)이 들고 있다.
// 단계 목록은 이 창의 메모리에만 있다. 방을 옮기거나 다시 열면 사라진다.

function stepVerb(type) {
  const verbs = { read: "읽음", edit: "수정", write: "작성", command: "실행", search: "검색", web: "웹", plan: "계획", agent: "하위 작업" };
  return verbs[type] || "도구";
}

function makeStepRow(step) {
  const row = document.createElement("li");
  row.className = `run-step-item is-${step.status}`;
  row.dataset.stepId = step.id;
  row.dataset.stepStatus = step.status;
  const mark = document.createElement("span");
  mark.className = "run-step-status";
  mark.title = step.status === "failed" ? "실패" : step.status === "done" ? "완료" : "실행 중";
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", mark.title);
  const verb = document.createElement("span");
  verb.className = "run-step-verb";
  verb.textContent = stepVerb(step.type);
  row.append(mark, verb);
  const shown = step.target || step.tool || "";
  if (shown) {
    const target = document.createElement("span");
    target.className = "run-step-target";
    target.textContent = shown;
    target.title = shown;
    row.append(target);
  }
  if (step.detail) {
    const detail = document.createElement("span");
    detail.className = "run-step-detail";
    detail.textContent = step.detail;
    row.append(detail);
  }
  return row;
}

// 실시간 초안 말풍선 맨 위에 둘 단계 상자를 만들고 live에 붙인다. 단계가 올 때까지 숨겨져 있다.
function makeStepsPanel(live) {
  const panel = document.createElement("div");
  panel.className = "run-steps-live";
  panel.hidden = true;
  live.stepsPanel = panel;
  live.stepsList = document.createElement("ul");
  live.stepsList.className = "run-steps-list";
  live.stepsToggle = document.createElement("button");
  live.stepsToggle.type = "button";
  live.stepsToggle.className = "run-steps-toggle";
  live.stepsToggle.hidden = true;
  live.stepsToggle.addEventListener("click", () => {
    live.stepsOpen = !live.stepsOpen;
    renderLiveSteps(live);
  });
  panel.append(live.stepsList, live.stepsToggle);
  return panel;
}

// 같은 id의 단계는 그 줄을 갱신하고, 한 실행에서 400개를 넘으면 오래된 것부터 버린다.
function addRunStep(live, step) {
  const at = live.steps.findIndex((known) => known.id === step.id);
  if (at >= 0) live.steps[at] = step;
  else if (live.steps.push(step) > 400) live.steps.shift();
  renderLiveSteps(live);
}

function renderLiveSteps(live) {
  const { steps } = live;
  const folded = steps.length > 3 && !live.stepsOpen;
  live.stepsPanel.hidden = steps.length === 0;
  live.stepsList.textContent = "";
  for (const step of folded ? steps.slice(-3) : steps) live.stepsList.append(makeStepRow(step));
  live.stepsToggle.hidden = steps.length <= 3;
  live.stepsToggle.textContent = live.stepsOpen ? "접기" : `전체 보기 (${steps.length}단계)`;
  live.stepsToggle.setAttribute("aria-expanded", String(live.stepsOpen));
}

function formatWorkTime(ms) {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) return `${Math.floor(minutes / 60)}시간 ${minutes % 60}분`;
  return minutes ? `${minutes}분 ${seconds % 60}초` : `${seconds}초`;
}

// 정식 답이 도착해 초안을 대신할 때, 그 실행의 단계를 닫힌 목록으로 접어 답 위에 둘 요소를 만든다(단계가 없으면 null).
// 끝나지 않은 채 남은 단계(취소·시간 초과·끝 신호 생략)는 실행 결과대로 닫아 도는 표시가 남지 않게 한다.
function makeDoneSteps(live) {
  if (live.steps.length === 0) return null;
  const closed = live.ok === false ? "failed" : "done";
  const steps = live.steps.map((step) => (step.status === "running" ? { ...step, status: closed } : step));
  const failedCount = steps.filter((step) => step.status === "failed").length;
  const details = document.createElement("details");
  details.className = "run-steps-done";
  const summary = document.createElement("summary");
  summary.className = "run-steps-done-summary";
  summary.textContent = `${steps.length}단계 작업함 · ${formatWorkTime((live.endedAt ?? Date.now()) - live.startedAt)}`;
  if (failedCount > 0) {
    const pill = document.createElement("span");
    pill.className = "run-steps-fail-pill";
    pill.textContent = `실패 ${failedCount}건`;
    summary.append(pill);
  }
  const list = document.createElement("ul");
  list.className = "run-steps-list";
  for (const step of steps) list.append(makeStepRow(step));
  details.append(summary, list);
  return details;
}
