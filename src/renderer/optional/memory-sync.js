/* global call, memoryEl, memoryButton */
/* exported memorySyncTools */
// 프로젝트 기록 "기억" 탭의 [지금 동기화]와 상태 줄(선택 기능 기억 동기화 폴더, 6-4a). memory.js가 이 기능이 켜져 있을 때만 이 파일을 <script>로 싣는다.
// 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, 채팅 화면 묶음(common.js·memory.js)의 함수를 함께 쓴다.

// status는 마지막 동기화 결과 한 줄이다. show(text)는 동기화가 도는 동안이 아니면 상태 줄을 바꾼다. [지금 동기화]가 끝나면 refresh로 기억 목록을 다시 읽는다.
function memorySyncTools({ status, refresh }) {
  let busy = false;
  const line = memoryEl("p", "popover-hint", status);
  const run = memoryButton("지금 동기화", "button button-small", async () => {
    busy = true;
    run.disabled = true;
    line.textContent = "동기화하는 중입니다…";
    const result = await call(window.chatApi.memoriesSync());
    busy = false;
    run.disabled = false;
    line.textContent = result?.status || "동기화하지 못했습니다.";
    if (result) refresh();
  });
  const bar = memoryEl("div", "memory-scope");
  bar.append(run);
  const root = memoryEl("div", "memory-sync");
  root.append(bar, line);
  return { root, show: (text) => { if (!busy) line.textContent = text; } };
}
