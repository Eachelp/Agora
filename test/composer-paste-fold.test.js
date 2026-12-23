"use strict";

// 긴 글 붙여넣기 접기(6-12): 1,000자 이상이거나 20줄 이상인 글을 붙여 넣으면 입력창에 풀지 않고 입력창 위 칩으로 접어 두고,
// 보낼 때 쓴 본문 뒤에 [붙여넣은 글 N] 머리와 함께 붙인다. 실제 화면 선언을 격리된 컨텍스트에서 돌리고 DOM·IPC만 대체한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { rendererSection, rendererDeclarations } = require("./source-helpers.cjs");
const { FakeNode, makeDocument } = require("./question-fake-dom.cjs");

const LONG_A = "첫 번째 긴 글의 첫 줄입니다. 이 줄은 스무 자가 넘습니다.\n" + "가".repeat(1200);
const LONG_B = Array.from({ length: 25 }, (_, index) => "로그 " + index).join("\n");
const LONG_C = "세 번째 글\n" + "나".repeat(1000);

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function loadComposer() {
  const requests = [];
  const calls = { pasted: 0, pills: 0, focus: 0 };
  const input = new FakeNode("textarea");
  Object.assign(input, {
    selectionStart: 0,
    selectionEnd: 0,
    setSelectionRange(start, end) { input.selectionStart = start; input.selectionEnd = end; },
    focus() { calls.focus += 1; },
  });
  const context = {
    document: makeDocument(),
    activeSessionId: null,
    orchestration: null,
    pendingAttachments: [],
    isIndependentResponseMode: false,
    composerDrafts: new Map(),
    composerPastes: new Map(),
    composerInput: input,
    attachmentRow: new FakeNode("div"),
    // 첨부 칩을 그릴 때마다(실제로는 그림 미리보기를 받을 때마다) 센다.
    makeAttachmentPill: (attachment) => {
      calls.pills += 1;
      return Object.assign(new FakeNode("span"), { className: "attachment-pill", own: attachment.name });
    },
    window: {
      chatApi: {
        pathForFile: (file) => file.path || "",
        send: (...args) => {
          const request = deferred();
          requests.push({ args, ...request });
          return request.promise;
        },
        attachmentsAddPasted: async () => {
          calls.pasted += 1;
          return { pendingAttachments: [{ id: "shot", name: "캡처.png" }], errors: [] };
        },
      },
    },
    flashNotice() {}, closePopover() {}, closeMentionPopup() {}, settleConfirm() {}, parkApproval() {}, autoresize() {},
  };
  vm.createContext(context);
  vm.runInContext([
    rendererDeclarations("call", "pendingNotices", "switchActiveSession", "forgetRoom", "restoreFailedDraft"),
    rendererDeclarations(
      "renderPendingAttachments", "renderComposerPastes", "onComposerPaste", "foldedPasteText", "pastedAttachmentFiles", "pasteAttachments",
      "makePastePill", "makePasteOpenButton", "splitPastedTexts", "renderUserText", "removeComposerPaste", "expandComposerPaste", "withPastedTexts", "restoreFailedPastes", "sendCurrentMessage",
    ),
    rendererSection('composerInput.addEventListener("paste"', "// --- 멘션 자동완성 ---"),
  ].join("\n"), context);
  return { ui: context, requests, calls };
}

// applyFullState가 방을 옮길 때 하는 일: 방을 바꾸고, 그 방의 첨부를 채운 뒤 입력창 위 줄을 다시 그린다.
function enter(ui, sessionId, pendingAttachments = []) {
  ui.switchActiveSession(sessionId);
  ui.pendingAttachments = pendingAttachments;
  ui.renderPendingAttachments();
}

// 붙여넣기 이벤트를 보낸다. 기본 동작(입력창에 글자 붙여넣기)을 막았는지 돌려준다.
function paste(ui, text, files = []) {
  const clipboardData = { files, getData: (type) => (type === "text/plain" ? text : "") };
  return ui.composerInput.dispatch("paste", { clipboardData }).prevented === true;
}

const chips = (ui) => ui.attachmentRow.byClass("is-paste");
const labels = (ui) => chips(ui).map((chip) => chip.byClass("attachment-name")[0].textContent);
// 화면 코드가 만든 배열은 다른 컨텍스트의 Array라 펼쳐서 견준다.
const pasteTexts = (ui, sessionId) => [...(ui.composerPastes.get(sessionId) || [])].map((item) => item.text);
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("1,000자 이상이거나 20줄 이상인 글만 칩으로 접고, 쓰던 본문은 건드리지 않는다", () => {
  const { ui } = loadComposer();
  enter(ui, "room-a");
  ui.composerInput.value = "쓰던 본문";
  assert.equal(paste(ui, "가".repeat(999)), false, "999자는 입력창에 그대로 붙여 넣는다");
  assert.equal(paste(ui, Array(19).fill("줄").join("\n")), false, "19줄은 입력창에 그대로 붙여 넣는다");
  assert.equal(paste(ui, " \n".repeat(600)), false, "공백뿐인 글은 접지 않는다");
  assert.equal(ui.attachmentRow.hidden, true);

  assert.equal(paste(ui, "가".repeat(1000)), true);
  assert.equal(paste(ui, Array(20).fill("줄").join("\r\n") + "\r\n"), true);
  assert.equal(ui.composerInput.value, "쓰던 본문");
  assert.equal(ui.attachmentRow.hidden, false);
  assert.deepEqual(labels(ui), ["붙여넣은 글 1 · 1,000자 · \"" + "가".repeat(20) + "…\"", "붙여넣은 글 2 · 39자 · \"줄\""]);
  assert.equal(chips(ui)[0].byClass("attachment-icon")[0].getAttribute("aria-hidden"), "true", "'글' 표시는 화면 읽기에서 뺀다(첨부 칩과 같다)");
  assert.equal(pasteTexts(ui, "room-a")[1], Array(20).fill("줄").join("\n"), "줄바꿈은 \\n으로 맞추고 끝 줄바꿈은 뗀다");

  assert.equal(paste(ui, "😀".repeat(30) + "\n" + "가".repeat(1000)), true);
  assert.equal(labels(ui)[2], "붙여넣은 글 3 · 1,061자 · \"" + "😀".repeat(20) + "…\"", "첫머리는 글자 단위로 잘라 이모지가 반쪽이 되지 않는다");
});

test("글자와 그림이 함께 오면(엑셀·워드 복사) 글자 규칙을 따르고, 그림만이면 첨부해 첨부 칩 뒤에 글 칩을 두며, 칩을 다뤄도 첨부 칩은 다시 그리지 않는다", async () => {
  const { ui, calls } = loadComposer();
  enter(ui, "room-a");
  const image = { name: "image.png", type: "image/png", arrayBuffer: async () => new ArrayBuffer(1) };
  const table = Array.from({ length: 30 }, (_, index) => "행" + index + "\t" + index * 10).join("\n");
  assert.equal(paste(ui, table, [image]), true);
  assert.equal(paste(ui, "", [image]), true);
  await settle();
  assert.equal(calls.pasted, 1, "그림만 온 붙여넣기만 첨부한다");
  assert.deepEqual(ui.attachmentRow.children.map((child) => child.className), ["attachment-pill", "attachment-pill is-paste"]);
  assert.deepEqual(pasteTexts(ui, "room-a"), [table]);

  const pills = calls.pills;
  paste(ui, LONG_C);
  chips(ui)[0].byClass("attachment-remove")[0].click();
  assert.equal(calls.pills, pills, "칩을 접거나 빼도 첨부 칩(그림 미리보기)은 다시 그리지 않는다");
  assert.deepEqual(ui.attachmentRow.children.map((child) => child.className), ["attachment-pill", "attachment-pill is-paste"]);
  assert.deepEqual(pasteTexts(ui, "room-a"), [LONG_C]);
});

test("보내면 본문 뒤에 [붙여넣은 글 N]을 붙인 차례대로 잇고, 칩을 바로 비워 다시 눌러도 같은 글이 또 가지 않는다", async () => {
  const { ui, requests } = loadComposer();
  enter(ui, "room-a");
  ui.composerInput.value = "앞부분 ";
  paste(ui, LONG_A);
  ui.composerInput.value = "앞부분 이어서 쓴 본문";
  paste(ui, LONG_B);
  const sent = ui.sendCurrentMessage();
  assert.equal(requests[0].args[1], "앞부분 이어서 쓴 본문\n\n[붙여넣은 글 1]\n" + LONG_A + "\n\n[붙여넣은 글 2]\n" + LONG_B);
  assert.deepEqual([chips(ui).length, ui.attachmentRow.hidden], [0, true]);
  await ui.sendCurrentMessage();
  assert.equal(requests.length, 1, "보내는 중에 다시 눌러도 접어 둔 글을 또 보내지 않는다");
  requests[0].resolve({});
  await sent;
  assert.equal(ui.composerPastes.has("room-a"), false);

  paste(ui, LONG_C);
  const only = ui.sendCurrentMessage();
  assert.equal(requests[1].args[1], "[붙여넣은 글 1]\n" + LONG_C, "본문 없이 접어 둔 글만 보낼 수 있다");
  requests[1].resolve({});
  await only;
});

test("전송이 실패하면 칩은 보낸 방으로 돌아가 그사이 접은 글 앞에 서고, 방마다 따로 남으며, 지운 방의 칩은 버린다", async () => {
  const { ui, requests } = loadComposer();
  enter(ui, "room-a");
  paste(ui, LONG_A);
  const sent = ui.sendCurrentMessage();
  enter(ui, "room-b");
  paste(ui, LONG_B);
  requests[0].resolve({ ok: false });
  await sent;
  assert.deepEqual(labels(ui), ["붙여넣은 글 1 · " + LONG_B.length + "자 · \"로그 0\""], "다른 방의 칩이 섞이면 안 된다");
  enter(ui, "room-a");
  assert.deepEqual(pasteTexts(ui, "room-a"), [LONG_A]);
  assert.equal(chips(ui).length, 1);

  paste(ui, LONG_B);
  const again = ui.sendCurrentMessage();
  paste(ui, LONG_C);
  requests[1].resolve({ ok: false });
  await again;
  assert.deepEqual(pasteTexts(ui, "room-a"), [LONG_A, LONG_B, LONG_C]);
  assert.equal(chips(ui).length, 3);

  ui.forgetRoom("room-b");
  assert.equal(ui.composerPastes.has("room-b"), false);
  assert.equal(ui.composerPastes.has("room-a"), true);
});

test("칩을 누르면 글을 입력창의 캐럿 자리에 펼치고(고른 글자는 지우지 않는다), ×는 입력창을 건드리지 않고 칩만 빼며, 초점은 입력창으로 돌아온다", () => {
  const { ui, calls } = loadComposer();
  enter(ui, "room-a");
  paste(ui, LONG_A);
  paste(ui, LONG_B);
  ui.composerInput.value = "앞뒤";
  ui.composerInput.setSelectionRange(0, 1);
  const focused = calls.focus;
  chips(ui)[1].byClass("paste-open")[0].click();
  assert.equal(ui.composerInput.value, "앞" + LONG_B + "뒤");
  assert.equal(ui.composerInput.selectionStart, 1 + LONG_B.length);
  assert.deepEqual(pasteTexts(ui, "room-a"), [LONG_A]);
  assert.equal(chips(ui).length, 1);
  assert.equal(calls.focus, focused + 1, "누른 칩이 사라져도 초점은 입력창으로 돌아온다");

  chips(ui)[0].byClass("attachment-remove")[0].click();
  assert.equal(ui.composerInput.value, "앞" + LONG_B + "뒤");
  assert.deepEqual([chips(ui).length, ui.attachmentRow.hidden, ui.composerPastes.has("room-a")], [0, true, false]);
  assert.equal(calls.focus, focused + 2);
});

test("스냅숏 없이 방만 바뀌어도 칩은 새 방 것으로 바뀌고, 손에 남은 옛 칩을 눌러도 새 방 입력창에 글을 풀지 않는다", () => {
  const { ui } = loadComposer();
  enter(ui, "room-b");
  paste(ui, LONG_B);
  enter(ui, "room-a");
  paste(ui, LONG_A);
  const stale = chips(ui)[0];
  // chat:sessions-changed는 새 방 스냅숏 없이 방만 바꾼다(applyFullState를 거치지 않는다).
  ui.switchActiveSession("room-b");
  assert.deepEqual(labels(ui), ["붙여넣은 글 1 · " + LONG_B.length + "자 · \"로그 0\""], "보이는 칩과 Enter로 나갈 글이 같은 방 것이어야 한다");
  stale.byClass("paste-open")[0].click();
  assert.equal(ui.composerInput.value, "");
  assert.deepEqual(pasteTexts(ui, "room-a"), [LONG_A]);
  stale.byClass("attachment-remove")[0].click();
  assert.equal(ui.composerPastes.has("room-a"), false, "×는 그 칩의 방에서 뺀다");
  assert.equal(chips(ui).length, 1, "다른 방의 칩을 빼도 지금 방 칩은 그대로다");
});

test("보낸 메시지에서도 붙여넣은 글은 칩으로 접혀 있고, 누르면 그 자리에서 펼치고 다시 누르면 접는다", () => {
  const { ui } = loadComposer();
  ui.renderTextWithMentions = (container, text) => { container.append(Object.assign(new FakeNode("span"), { className: "drawn", own: text })); };
  const drawn = (node) => node.byClass("drawn").map((entry) => entry.own);
  const draw = (body, pastes) => {
    const bubble = new FakeNode("div");
    ui.renderUserText(bubble, ui.withPastedTexts(body, pastes.map((text) => ({ text }))));
    return bubble;
  };

  const bubble = draw("이 로그 봐 줘", [LONG_A, LONG_B]);
  assert.deepEqual(drawn(bubble), ["이 로그 봐 줘"], "처음에는 쓴 본문만 보인다");
  assert.deepEqual(bubble.byClass("attachment-name").map((name) => name.textContent.split(" · ")[0]), ["붙여넣은 글 1", "붙여넣은 글 2"]);
  const [, open] = bubble.byClass("paste-open");
  const [first, second] = bubble.byClass("pasted-text");
  open.click();
  assert.deepEqual(drawn(second), [LONG_B], "보낸 글 그대로 펼친다");
  assert.deepEqual([first.hidden, second.hidden, open.getAttribute("aria-expanded")], [true, false, "true"]);
  open.click();
  open.click();
  assert.deepEqual([second.hidden, drawn(second).length], [false, 1], "다시 펼쳐도 글을 두 번 그리지 않는다");
  open.click();
  assert.deepEqual([second.hidden, open.getAttribute("aria-expanded")], [true, "false"]);

  const only = draw("", [LONG_C]);
  only.byClass("paste-open")[0].click();
  assert.deepEqual(drawn(only.byClass("pasted-text")[0]), [LONG_C], "본문 없이 붙여넣은 글만 보낸 메시지");
  const plain = draw("[붙여넣은 글 1]은 글 속의 말이다\n\n둘째 문단", []);
  assert.deepEqual([drawn(plain), plain.byClass("paste-open").length], [["[붙여넣은 글 1]은 글 속의 말이다\n\n둘째 문단"], 0], "보통 글은 접지 않는다");
});
