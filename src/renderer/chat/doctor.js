// 에이전트 환경 진단 창.
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, chat.js의 상태를 함께 쓴다.

function doctorStatus(diagnostic) {
  // API 키로 부르는 참여자(provider-diagnostics.js의 connection)는 CLI 설치·로그인이 아니라 키 하나만 본다.
  // 키가 없으면 CLI가 없는 공급자처럼 error로 둔다(사이드바 "환경 진단" 단추의 확인 필요 수에 든다).
  // 준비됨 설명은 참여자 팝오버(agents.js)의 상태 줄과 같은 말을 쓴다.
  if (diagnostic.connection === "api-key") {
    if (diagnostic.installed === true) {
      return { tone: "ready", label: "준비됨", detail: "API 키 확인됨 · 읽기 전용(파일 수정은 Claude·Codex)" };
    }
    return { tone: "error", label: "키 필요", detail: diagnostic.message || "API 키를 확인할 수 없습니다." };
  }
  if (diagnostic.installed !== true) {
    return {
      tone: "error",
      label: diagnostic.errorCode === "gui-only" ? "CLI 필요" : diagnostic.installed === null ? "실행 오류" : "설치 필요",
      detail: diagnostic.message || "CLI를 사용할 수 없습니다.",
    };
  }
  // 설치돼 있지만 Agora가 이용 정책 때문에 부르지 않는다(AGY, agy-policy.js). 고칠 일이 아니라 알림만 한다.
  if (diagnostic.errorCode === "policy-paused") {
    return { tone: "warning", label: "일시 중지", detail: diagnostic.message || "이용 정책 때문에 일시 중지했습니다." };
  }
  if (diagnostic.loggedIn === false) {
    return { tone: "error", label: "로그인 필요", detail: diagnostic.message || "로그인이 필요합니다." };
  }
  if (diagnostic.loggedIn === null) {
    return { tone: "warning", label: "CLI 확인됨", detail: diagnostic.message || "로그인 상태는 자동 확인할 수 없습니다." };
  }
  return { tone: "ready", label: "준비됨", detail: diagnostic.version || "CLI와 로그인을 확인했습니다." };
}

// 사이드바 하단 "환경 진단" 버튼에 확인이 필요한 에이전트 수를 표시합니다.
// AGY가 로그인 풀렸을 때처럼, 문제를 알아채는 곳과 고치는 버튼을 같은 자리에 둡니다.
function renderProviderHealth() {
  const attention = diagnostics.filter((diagnostic) => doctorStatus(diagnostic).tone === "error");
  doctorButton.classList.toggle("has-issue", attention.length > 0);
  doctorButton.dataset.issueCount = attention.length > 0 ? String(attention.length) : "";
  doctorButton.title = attention.length > 0
    ? `${attention.map((diagnostic) => diagnostic.name).join(", ")} 확인 필요 · 클릭해 진단`
    : "설치와 로그인 상태를 확인합니다";
}

function renderDoctor() {
  doctorList.textContent = "";
  const readyCount = diagnostics.filter((diagnostic) => doctorStatus(diagnostic).tone === "ready").length;
  const attentionCount = diagnostics.length - readyCount;
  doctorSummary.textContent = attentionCount > 0
    ? `${readyCount}개 준비됨 · ${attentionCount}개 확인이 필요해요.`
    : `${readyCount}개 에이전트가 모두 준비됐어요.`;

  for (const diagnostic of diagnostics) {
    const status = doctorStatus(diagnostic);
    const item = document.createElement("article");
    item.className = `doctor-item is-${status.tone}`;

    const marker = document.createElement("span");
    marker.className = "doctor-marker";
    marker.setAttribute("aria-hidden", "true");

    const body = document.createElement("div");
    body.className = "doctor-item-body";
    const title = document.createElement("div");
    title.className = "doctor-item-title";
    const name = document.createElement("strong");
    name.textContent = diagnostic.name;
    const badge = document.createElement("span");
    badge.className = "doctor-badge";
    badge.textContent = status.label;
    title.append(name, badge);
    const detail = document.createElement("p");
    detail.textContent = status.detail;
    body.append(title, detail);

    const actions = document.createElement("div");
    actions.className = "doctor-item-actions";
    if (diagnostic.connection === "api-key" && diagnostic.installed !== true) {
      // 키는 설정 > 계정의 Gemini API 키 줄에서 넣는다. 발급 안내는 그 옆에 남긴다.
      const keyButton = document.createElement("button");
      keyButton.className = "button button-small button-primary";
      keyButton.type = "button";
      keyButton.textContent = "키 입력";
      keyButton.addEventListener("click", () => {
        closeDoctor();
        window.chatApi.openSettings("accounts");
      });
      actions.append(keyButton);
    }
    if (diagnostic.installed !== true && diagnostic.installUrl) {
      const install = document.createElement("button");
      install.className = "button button-small";
      install.type = "button";
      // API 키로 부르는 참여자의 installUrl은 키 발급 주소다.
      install.textContent = diagnostic.connection === "api-key" ? "키 발급 안내" : "설치 안내";
      install.addEventListener("click", () => call(window.chatApi.openExternal(diagnostic.installUrl)));
      actions.append(install);
    } else if (diagnostic.loggedIn === false && diagnostic.loginCommand) {
      // 로그인은 설정의 계정 탭에서 앱 안으로 진행한다(터미널을 열지 않는다).
      // 명령 복사는 그 흐름이 막혔을 때의 대비책으로 남긴다.
      const login = document.createElement("button");
      login.className = "button button-small button-primary";
      login.type = "button";
      login.textContent = "로그인";
      login.title = "설정의 계정 탭에서 브라우저로 로그인합니다";
      login.addEventListener("click", () => {
        closeDoctor();
        window.chatApi.openSettings("accounts");
      });
      const copy = document.createElement("button");
      copy.className = "button button-small";
      copy.type = "button";
      copy.textContent = "명령 복사";
      copy.title = `터미널에서 직접 실행할 명령: ${diagnostic.loginCommand}`;
      copy.addEventListener("click", async () => {
        try {
          await navigator.clipboard.writeText(diagnostic.loginCommand);
          flashNotice(`${diagnostic.loginCommand} 명령을 복사했습니다.`, false);
        } catch {
          flashNotice(`터미널에서 ${diagnostic.loginCommand} 명령을 실행해 주세요.`);
        }
      });
      actions.append(login, copy);
    }
    item.append(marker, body, actions);
    doctorList.append(item);
  }
}

function openDoctor({ firstRun = false } = {}) {
  renderDoctor();
  doctorBackdrop.hidden = false;
  if (firstRun) doctorBackdrop.dataset.firstRun = "true";
  doctorDone.focus();
}

function closeDoctor() {
  doctorBackdrop.hidden = true;
  delete doctorBackdrop.dataset.firstRun;
  localStorage.setItem(DOCTOR_SEEN_KEY, "true");
}
