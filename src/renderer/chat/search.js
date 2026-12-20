// 사이드바 검색: 입력이 멈춘 뒤 지난 대화를 찾아 결과 목록이 프로젝트 트리를 대신한다. Ctrl/⌘+K로 칸에 포커스, Esc로 비우고 닫는다.
// 찾는 일은 main(src/chat/chat-search.js)이 워커 스레드에서 한다. 결과를 누르면 그 방을 연다(그 메시지로 스크롤하지는 않는다).
// chat.html이 chat.js보다 먼저 싣는다. 함수 선언만 있고, 이어 주는 일은 chat.js의 bindSidebarSearch() 한 줄이다.

function buildSearchHit(hit, pick) {
  const item = document.createElement("li");
  item.className = "search-result";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "search-hit";
  const head = document.createElement("span");
  head.className = "search-hit-head";
  const title = document.createElement("span");
  title.className = "search-hit-title";
  title.textContent = hit.title;
  const time = document.createElement("span");
  time.className = "search-hit-time";
  time.textContent = formatRelativeTime(hit.ts);
  head.append(title, time);
  button.append(head);
  // 제목만 맞은 결과에는 글줄이 없다.
  if (hit.snippet) {
    const text = document.createElement("span");
    text.className = "search-hit-text";
    text.textContent = hit.snippet;
    button.append(text);
  }
  button.addEventListener("click", () => pick(hit.sessionId));
  item.append(button);
  return item;
}

function bindSidebarSearch() {
  const input = document.getElementById("chat-search");
  const results = document.getElementById("search-results");
  let timer = 0;
  // 답이 질의 순서대로 오지 않을 수 있다. 가장 나중에 보낸 질의의 답만 화면에 쓴다.
  let latest = 0;

  const showTree = () => {
    results.hidden = true;
    projectListEl.hidden = false;
  };
  const close = () => {
    latest += 1;
    clearTimeout(timer);
    input.value = "";
    results.textContent = "";
    showTree();
  };
  const pick = (sessionId) => {
    close();
    void selectSession(sessionId);
  };
  const run = async (query) => {
    const mine = ++latest;
    const found = await call(window.chatApi.sessionsSearch(query));
    if (!found || mine !== latest) return;
    results.textContent = "";
    if (found.results.length === 0) {
      const empty = document.createElement("li");
      empty.className = "search-empty";
      empty.textContent = "찾은 대화가 없습니다.";
      results.append(empty);
    }
    for (const hit of found.results) results.append(buildSearchHit(hit, pick));
    projectListEl.hidden = true;
    results.hidden = false;
  };

  input.addEventListener("input", () => {
    clearTimeout(timer);
    const query = input.value.trim();
    // 두 글자 미만이면 찾지 않고, 앞서 보던 결과도 걷는다.
    if (query.length < 2) {
      latest += 1;
      showTree();
      return;
    }
    timer = setTimeout(() => run(query), 250);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Escape" || event.isComposing) return;
    event.preventDefault();
    close();
    input.blur();
  });
  window.addEventListener("keydown", (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey || String(event.key).toLowerCase() !== "k") return;
    event.preventDefault();
    // 접힌 사이드바는 inert라 포커스가 들어가지 않는다. 저장된 접힘 상태는 건드리지 않고 펼친다.
    if (appEl.classList.contains("is-sidebar-collapsed")) setSidebarCollapsed(false, false);
    input.focus();
    input.select();
  });
}
