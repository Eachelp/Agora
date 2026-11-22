"use strict";

// 입력창 붙여넣기 첨부(Ctrl+V): 캡처처럼 경로가 없는 그림은 내용을 보내 파일로 저장하고, 탐색기에서 복사한 파일은 끌어다 놓기와
// 같은 길로 첨부하며, 짧은 글자는 그대로 붙여 넣는다(긴 글을 칩으로 접는 것은 composer-paste-fold.test.js가 본다).
// 화면 코드는 실제 선언을 격리된 컨텍스트에서 돌리고 IPC만 대체한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { rendererSection, rendererDeclarations } = require("./source-helpers.cjs");

const image = (name, bytes) => ({ name, type: "image/png", arrayBuffer: async () => Uint8Array.from(bytes).buffer });
const fileAt = (name, filePath, type = "") => ({ name, type, path: filePath, arrayBuffer: async () => new ArrayBuffer(0) });
const clipboard = (files, text = "") => ({ files, getData: (type) => (type === "text/plain" ? text : "") });

function loadUi({ addDropped, addPasted } = {}) {
  const calls = { dropped: [], pasted: [], notices: [], renders: 0 };
  const listeners = {};
  const context = {
    activeSessionId: "room-a",
    pendingAttachments: [],
    composerPastes: new Map(),
    call: async (promise) => promise,
    flashNotice: (text) => calls.notices.push(text),
    renderPendingAttachments: () => { calls.renders += 1; },
    composerInput: { addEventListener: (type, handler) => { listeners[type] = handler; } },
    window: {
      chatApi: {
        pathForFile: (file) => file.path || "",
        attachmentsAddDropped: async (sessionId, paths) => {
          calls.dropped.push({ sessionId, paths });
          return addDropped ? addDropped(paths) : { pendingAttachments: [{ id: "drop" }], errors: [] };
        },
        attachmentsAddPasted: async (sessionId, images) => {
          calls.pasted.push({ sessionId, images });
          return addPasted ? addPasted(images) : { pendingAttachments: [{ id: "paste" }], errors: [] };
        },
      },
    },
  };
  vm.createContext(context);
  vm.runInContext([
    rendererDeclarations("onComposerPaste", "foldedPasteText", "pastedAttachmentFiles", "pasteAttachments"),
    rendererSection('composerInput.addEventListener("paste"', "// --- 멘션 자동완성 ---"),
  ].join("\n"), context);
  return { ui: context, calls, paste: listeners.paste };
}

// 붙여넣기 이벤트를 흉내 낸다. 기본 동작(글자 붙여넣기)을 막았는지 돌려준다.
function pasteEvent(paste, clipboardData) {
  let prevented = false;
  paste({ clipboardData, preventDefault: () => { prevented = true; } });
  return prevented;
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test("캡처 그림만 붙여 넣으면 글자 붙여넣기를 막고, 그림 내용을 보내 첨부한다", async () => {
  const { ui, calls, paste } = loadUi();
  assert.equal(pasteEvent(paste, clipboard([image("image.png", [137, 80, 78, 71])])), true);
  await settle();
  assert.equal(calls.pasted.length, 1);
  assert.equal(calls.pasted[0].sessionId, "room-a");
  const [sent] = calls.pasted[0].images;
  assert.equal(sent.type, "image/png");
  assert.deepEqual([...sent.data], [137, 80, 78, 71]);
  assert.equal(calls.dropped.length, 0);
  assert.deepEqual(ui.pendingAttachments, [{ id: "paste" }]);
  assert.equal(calls.renders, 1);
});

test("탐색기에서 복사한 파일은 경로로 끌어다 놓기와 같은 길을 타고, 그림과 함께 오면 둘 다 첨부한다", async () => {
  const { calls, paste } = loadUi();
  const files = [fileAt("메모.txt", "C:\\work\\메모.txt", "text/plain"), fileAt("사진.png", "C:\\work\\사진.png", "image/png"), image("image.png", [1])];
  assert.equal(pasteEvent(paste, clipboard(files)), true);
  await settle();
  // 화면 코드가 만든 배열은 다른 컨텍스트의 Array라 펼쳐서 견준다.
  assert.deepEqual(calls.dropped.map((entry) => [...entry.paths]), [["C:\\work\\메모.txt", "C:\\work\\사진.png"]]);
  assert.equal(calls.pasted[0].images.length, 1, "경로가 없는 그림만 내용으로 보낸다");
});

test("글자가 함께 오거나(엑셀·워드 복사) 첨부할 것이 없으면 글자 붙여넣기를 그대로 둔다", async () => {
  const { calls, paste } = loadUi();
  assert.equal(pasteEvent(paste, clipboard([image("image.png", [1])], "이름\t매출")), false);
  assert.equal(pasteEvent(paste, clipboard([], "그냥 글자")), false);
  assert.equal(pasteEvent(paste, clipboard([{ name: "x.bin", type: "application/octet-stream", arrayBuffer: async () => new ArrayBuffer(1) }])), false, "경로도 없고 그림도 아니면 받지 않는다");
  assert.equal(pasteEvent(paste, undefined), false);
  await settle();
  assert.deepEqual([calls.dropped.length, calls.pasted.length], [0, 0]);
});

test("첨부하지 못한 이유는 알림으로 보여 주고, 기다리는 사이 다른 대화로 옮겼으면 결과를 그리지 않는다", async () => {
  const failed = loadUi({ addPasted: () => ({ pendingAttachments: [], errors: [{ name: "캡처-20261122-101010.png", error: "파일이 너무 큽니다. (최대 20MiB)" }] }) });
  pasteEvent(failed.paste, clipboard([image("image.png", [1])]));
  await settle();
  assert.deepEqual(failed.calls.notices, ["캡처-20261122-101010.png: 파일이 너무 큽니다. (최대 20MiB)"]);

  let release;
  const moved = loadUi({ addPasted: () => new Promise((resolve) => { release = resolve; }) });
  pasteEvent(moved.paste, clipboard([image("image.png", [1])]));
  await settle();
  moved.ui.activeSessionId = "room-b";
  release({ pendingAttachments: [{ id: "late" }], errors: [] });
  await settle();
  assert.deepEqual(moved.ui.pendingAttachments, []);
  assert.equal(moved.calls.renders, 0);
});

