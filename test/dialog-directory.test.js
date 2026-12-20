const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createChatFeature } = require("../src/chat/chat-ipc");
const { rememberLastDirectory } = require("../src/chat/dialog-directory");

// Electron 43부터 열기 대화 상자는 defaultPath가 없으면 늘 다운로드 폴더에서 열린다(OS가 마지막 폴더를 기억해 주지 않는다).
// 작업 폴더·첨부 파일 대화 상자는 앱을 켜 둔 동안 마지막으로 고른 곳의 위쪽 폴더에서 열려야 한다.
test("작업 폴더 대화 상자는 앞서 고른 폴더가 든 폴더에서 다시 열린다", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-dialog-dir-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const projects = path.join(root, "projects");
  fs.mkdirSync(path.join(projects, "alpha"), { recursive: true });

  const calls = [];
  const answers = [{ canceled: false, filePaths: [path.join(projects, "alpha")] }, { canceled: true, filePaths: [] }, { canceled: true, filePaths: [] }];
  const feature = createChatFeature({
    electron: {
      ipcMain: { handle() {}, on() {} },
      dialog: { async showOpenDialog(parent, options) { calls.push(options); return answers[calls.length - 1]; } },
      BrowserWindow: class BrowserWindow {},
      shell: {},
    },
    storeRoot: root,
    capabilities: { defs: [], getRecord: () => null, discover: async () => [] },
  });

  assert.equal(await feature.chooseWorkspace("첫째"), fs.realpathSync(path.join(projects, "alpha")));
  assert.equal(await feature.chooseWorkspace("둘째"), null);
  assert.equal(await feature.chooseWorkspace("셋째"), null);
  assert.equal(calls[0].defaultPath, undefined, "처음에는 기억한 폴더가 없다");
  assert.equal(calls[1].defaultPath, projects);
  assert.equal(calls[2].defaultPath, projects, "취소는 기억한 폴더를 바꾸지 않는다");
  assert.deepEqual(calls[1].properties, ["openDirectory"], "원래 옵션은 그대로 넘긴다");
});

// 내보내기의 저장 창(chat:sessions:export)도 같은 대화 상자 객체를 거친다. 열기 대화 상자와 달리 받은 그대로 넘긴다.
test("저장 대화 상자는 부모 창과 옵션을 그대로 넘기고 결과를 돌려준다", async () => {
  const calls = [];
  const answer = { canceled: false, filePath: "x.md" };
  const dialog = rememberLastDirectory({ async showSaveDialog(parent, options) { calls.push([parent, options]); return answer; } });
  const parent = {};
  const options = { defaultPath: "방-2026-12-20.md" };
  assert.equal(await dialog.showSaveDialog(parent, options), answer);
  assert.deepEqual(calls, [[parent, options]]);
});

// 설정 창의 선택 기능(기억 동기화 폴더)이 폴더를 고를 때는 설정 창을 부모로 쓴다(main.js의 registerOptionalChannels).
test("폴더 고르기는 부모 창을 받아 대화 상자에 넘기고, 안 주면 채팅 창을 쓴다", async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-dialog-parent-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const parents = [];
  const feature = createChatFeature({
    electron: {
      ipcMain: { handle() {}, on() {} },
      dialog: { async showOpenDialog(parent) { parents.push(parent); return { canceled: true, filePaths: [] }; } },
      BrowserWindow: class BrowserWindow {},
      shell: {},
    },
    storeRoot: root,
    capabilities: { defs: [], getRecord: () => null, discover: async () => [] },
  });
  const settingsWindow = { settingsWindow: true };
  assert.equal(await feature.chooseWorkspace("제목", settingsWindow), null);
  assert.equal(await feature.chooseWorkspace("제목"), null);
  assert.equal(parents[0], settingsWindow);
  assert.notEqual(parents[1], settingsWindow);
});
