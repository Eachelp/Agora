/* global call, memoryEl, memoryButton, liftPopoverIntoView */
/* exported memoryConsolidateTools */
// 프로젝트 기록 "기억" 탭의 [지금 정리](선택 기능 AI 기억 정리, 6-1b). memory.js가 이 기능이 켜져 있을 때만 이 파일을 <script>로 싣는다.
// 함수 선언만 있어 싣는 순간 실행되는 코드는 없고, 채팅 화면 묶음(common.js·memory.js)의 함수를 함께 쓴다.

// 제안 카드: 합치기·고치기 하나. 원래 기억을 함께 보여 줘서 적용 전에 사람이 바뀌는 글을 확인한다.
function memoryConsolidateCard(proposal, { onApply, onDiscard }) {
  const card = memoryEl("article", "workflow-card");
  const apply = memoryButton("적용", "button button-primary button-small", async () => {
    apply.disabled = true;
    if (await onApply(proposal)) onDiscard(card);
    else apply.disabled = false;
  });
  const actions = memoryEl("div", "workflow-card-actions");
  actions.append(memoryButton("버림", "button button-small", () => onDiscard(card)), apply);
  card.append(
    memoryEl("div", "workflow-card-title", proposal.op === "merge" ? `합치기 · ${proposal.from.length}건` : "고치기"),
    memoryEl("div", "workflow-card-text", proposal.text),
    memoryEl("div", "workflow-card-meta memory-detail", proposal.from.map((text) => `원래 기억 · ${text}`).join("\n")),
    actions
  );
  return card;
}

// [지금 정리]·[중지] 줄과 제안 목록. 범위(scope)마다 하나를 만들고, 제안을 적용하면 refresh로 기억 목록을 다시 읽는다.
function memoryConsolidateTools({ project, scope, refresh }) {
  const status = memoryEl("p", "popover-hint");
  const proposals = memoryEl("div", "memory-list");
  const stop = memoryButton("중지", "button button-danger button-small", () => call(window.chatApi.memoriesConsolidateStop()));
  stop.hidden = true;
  let offered = false; // 이번 정리가 제안을 냈는가(카드를 다 처리하면 안내를 바꾼다)
  const discard = (card) => {
    card.remove();
    if (offered && proposals.children.length === 0) status.textContent = "제안을 모두 처리했습니다.";
  };
  const apply = async (proposal) => {
    if (!(await call(window.chatApi.memoriesConsolidateApply(project.id, scope, proposal.id)))) return false;
    refresh();
    return true;
  };
  const run = memoryButton("지금 정리", "button button-small", async () => {
    run.disabled = true;
    stop.hidden = false;
    proposals.textContent = "";
    offered = false;
    status.textContent = "정리 담당이 기억을 살펴보는 중입니다…";
    const result = await call(window.chatApi.memoriesConsolidate(project.id, scope));
    run.disabled = false;
    stop.hidden = true;
    const found = result?.proposals || [];
    status.textContent = !result ? "정리하지 못했습니다."
      : result.cancelled ? "정리를 중지했습니다."
        : result.groups === 0 ? "정리할 것이 없습니다."
          : found.length === 0 ? (result.rejected ? `제안 ${result.rejected}건은 검증을 통과하지 못했습니다.` : "합치거나 고칠 기억이 없다고 봤습니다.")
            : `제안 ${found.length}건 · 적용한 것만 반영됩니다`;
    offered = found.length > 0;
    proposals.append(...found.map((proposal) => memoryConsolidateCard(proposal, { onApply: apply, onDiscard: discard })));
    liftPopoverIntoView(); // 제안 카드가 늘면 팝오버가 열 때보다 자란다
  });
  const bar = memoryEl("div", "memory-scope");
  bar.append(run, stop);
  const root = memoryEl("div", "memory-consolidate");
  root.append(bar, status, proposals);
  return root;
}
