"use strict";

// 답 속 링크 열기(src/chat/chat-links.js): 웹은 http·https만, 파일은 realpath가 있는 보통 파일만.
// 문서·그림은 기본 앱으로 열고 그 밖(매크로 문서·실행 파일·스크립트)은 폴더에서 보기만 한다. UNC·다른 스킴은 열지 않는다.
// 렌더러는 답 속 file:// 주소를 그대로 보내고, 경로로 바꾸는 일은 main이 한다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const chatMarkdown = require("../src/chat-markdown");
const { createChatLinks } = require("../src/chat/chat-links");
const { registerAppChannels } = require("../src/chat/ipc/channels-app");

function fakeShell(openPathResult = "") {
  const calls = { external: [], opened: [], revealed: [] };
  return {
    calls,
    shell: {
      openExternal: async (url) => { calls.external.push(url); },
      openPath: async (target) => { calls.opened.push(target); return openPathResult; },
      showItemInFolder: (target) => { calls.revealed.push(target); },
    },
  };
}

function tempDir(t) {
  // native여야 8.3 짧은 이름(CI의 RUNNER~1)이 src의 fsp.realpath처럼 풀린다.
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "agora-links-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  return dir;
}

function touch(dir, name) {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "x");
  return file;
}

const fileUrl = (file) => pathToFileURL(file).href;

test("웹 링크는 http·https만 기본 브라우저로 연다", async () => {
  const { shell, calls } = fakeShell();
  const links = createChatLinks({ shell });
  await links.openWeb("https://example.com/a?b=1");
  await links.openWeb("http://example.com/");
  assert.deepEqual(calls.external, ["https://example.com/a?b=1", "http://example.com/"]);
});

test("웹 링크가 아닌 것은 어떤 스킴도 열지 않는다", async () => {
  const { shell, calls } = fakeShell();
  const links = createChatLinks({ shell });
  for (const bad of [
    "javascript:alert(1)", "file:///C:/Windows/System32/calc.exe", "mailto:a@b.c", "data:text/html,x",
    "ms-msdt:/id", "vscode://file/x", "ftp://example.com/", "\\\\server\\share\\a.pdf", "example.com", "", null, undefined, {},
  ]) {
    await assert.rejects(links.openWeb(bad), undefined, String(bad));
  }
  assert.deepEqual(calls.external, []);
});

test("문서와 그림은 실제 경로로 기본 앱에서 연다(확장자 대소문자 무관)", async (t) => {
  const dir = tempDir(t);
  const { shell, calls } = fakeShell();
  const links = createChatLinks({ shell });
  const names = [
    "a.pdf", "b.docx", "c.xlsx", "d.pptx", "e.hwp", "f.hwpx", "g.md", "h.txt", "i.csv", "j.json", "k.html",
    "l.png", "m.JPG", "n.jpeg", "o.gif", "p.webp", "q.PDF",
  ];
  for (const name of names) {
    await links.openFile(fileUrl(touch(dir, name)));
  }
  assert.deepEqual(calls.opened, names.map((name) => path.join(dir, name)));
  assert.deepEqual(calls.revealed, []);
});

test("매크로 문서·실행 파일·스크립트·모르는 확장자는 열지 않고 폴더에서 보여 준다", async (t) => {
  const dir = tempDir(t);
  const { shell, calls } = fakeShell();
  const links = createChatLinks({ shell });
  const names = ["a.docm", "b.xlsm", "c.pptm", "d.exe", "e.bat", "f.cmd", "g.ps1", "h.js", "i.vbs", "j.lnk", "k.msi", "l.sh", "m.zip", "n"];
  for (const name of names) {
    await links.openFile(fileUrl(touch(dir, name)));
  }
  assert.deepEqual(calls.revealed, names.map((name) => path.join(dir, name)));
  assert.deepEqual(calls.opened, []);
});

test("폴더·없는 파일·상대 경로·다른 스킴은 거절하고 아무것도 열지 않는다", async (t) => {
  const dir = tempDir(t);
  const { shell, calls } = fakeShell();
  const links = createChatLinks({ shell });
  fs.mkdirSync(path.join(dir, "sub.pdf"));
  for (const bad of [
    fileUrl(dir), fileUrl(path.join(dir, "sub.pdf")), fileUrl(path.join(dir, "없음.pdf")), "a.pdf", "../a.pdf", "./a.pdf",
    "file:///C:/a.pdf", "https://example.com/a.pdf", "", null, undefined, 3, `${fileUrl(path.join(dir, "a.pdf"))}%00.txt`,
    touch(dir, "a.pdf"), "file:///a%2Fb.pdf",
  ]) {
    await assert.rejects(links.openFile(bad), undefined, String(bad));
  }
  assert.deepEqual([calls.opened, calls.revealed], [[], []]);
});

test("네트워크 경로(UNC)는 열지 않는다", { skip: process.platform !== "win32" }, async () => {
  const { shell, calls } = fakeShell();
  const links = createChatLinks({ shell });
  for (const bad of ["file://server/share/a.pdf", "file:////server/share/a.pdf", "file://server/c$/a.pdf", "\\\\server\\share\\a.pdf"]) {
    await assert.rejects(links.openFile(bad), undefined, bad);
  }
  assert.deepEqual([calls.opened, calls.revealed], [[], []]);
});

test("연결된 네트워크 드라이브처럼 실제 경로가 UNC로 풀리면 열지 않는다", { skip: process.platform !== "win32" }, async (t) => {
  const dir = tempDir(t);
  const named = touch(dir, "a.pdf");
  const fsp = require("node:fs/promises");
  const realpath = fsp.realpath;
  fsp.realpath = async () => "\\\\server\\share\\a.pdf";
  t.after(() => { fsp.realpath = realpath; });
  const { shell, calls } = fakeShell();
  await assert.rejects(createChatLinks({ shell }).openFile(fileUrl(named)), /내 컴퓨터/);
  assert.deepEqual([calls.opened, calls.revealed], [[], []]);
});

test("이름은 문서인데 실제 파일이 실행 파일인 링크는 열지 않고 폴더에서 보여 준다", async (t) => {
  // 심볼릭 링크는 권한 없는 Windows에서 못 만들므로, realpath가 실행 파일로 풀리는 상황을 대신 만든다.
  const dir = tempDir(t);
  const target = touch(dir, "real.exe");
  const named = touch(dir, "report.pdf");
  const fsp = require("node:fs/promises");
  const realpath = fsp.realpath;
  fsp.realpath = async (value) => (value === named ? target : realpath(value));
  t.after(() => { fsp.realpath = realpath; });
  const { shell, calls } = fakeShell();
  await createChatLinks({ shell }).openFile(fileUrl(named));
  assert.deepEqual([calls.opened, calls.revealed], [[], [target]]);
});

test("기본 앱이 열지 못했다고 하면 그 오류를 올린다", async (t) => {
  const dir = tempDir(t);
  const { shell } = fakeShell("연결된 앱이 없습니다");
  await assert.rejects(createChatLinks({ shell }).openFile(fileUrl(touch(dir, "a.pdf"))), /열 수 없습니다/);
});

test("IPC 채널은 main에서 판정하고 { ok, error } 모양으로 답한다", async (t) => {
  const dir = tempDir(t);
  const { shell, calls } = fakeShell();
  const handlers = new Map();
  const wrap = (handler) => async (_event, input) => {
    try { return { ok: true, ...((await handler(input || {})) || {}) }; } catch (error) { return { ok: false, error: error.message }; }
  };
  registerAppChannels({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), on() {} }, wrap, shell });
  const invoke = (channel, input) => handlers.get(channel)({}, input);

  assert.deepEqual(await invoke("chat:link:open-web", { url: "https://example.com/" }), { ok: true });
  assert.equal((await invoke("chat:link:open-web", { url: "javascript:1" })).ok, false);
  assert.deepEqual(await invoke("chat:link:open-file", { href: fileUrl(touch(dir, "a.pdf")) }), { ok: true });
  assert.deepEqual(await invoke("chat:link:open-file", { href: fileUrl(touch(dir, "b.exe")) }), { ok: true });
  assert.equal((await invoke("chat:link:open-file", { href: "a.pdf" })).ok, false);
  assert.deepEqual(calls.external, ["https://example.com/"]);
  assert.deepEqual([calls.opened, calls.revealed], [[path.join(dir, "a.pdf")], [path.join(dir, "b.exe")]]);
});

// 답의 file:// 주소가 토큰이 되고 IPC를 지나 열리는 길 전체. file:///home/u/a.pdf처럼 슬래시 셋으로 시작하는 POSIX 주소는
// 토큰의 path에서 맨 앞 /가 떨어져 나가므로, 렌더러가 주소(href)를 그대로 보내야 macOS·Linux에서도 열린다.
test("답 속 file:// 칩의 주소가 토큰에서 IPC까지 지나 파일을 연다", async (t) => {
  const dir = tempDir(t);
  const { shell, calls } = fakeShell();
  const handlers = new Map();
  const wrap = (handler) => async (_event, input) => {
    try { return { ok: true, ...((await handler(input || {})) || {}) }; } catch (error) { return { ok: false, error: error.message }; }
  };
  registerAppChannels({ ipcMain: { handle: (channel, fn) => handlers.set(channel, fn), on() {} }, wrap, shell });
  const file = touch(dir, "report.pdf");
  const [token] = chatMarkdown.tokenizeInline(`[보고서](${fileUrl(file)})`);
  assert.equal(token.type, "file");
  assert.deepEqual(await handlers.get("chat:link:open-file")({}, { href: token.href }), { ok: true });
  assert.deepEqual(calls.opened, [file]);
  // 이 컴퓨터의 파일이 아닌 주소는 열지 않는다: Windows에서는 POSIX 주소, POSIX에서는 다른 호스트의 주소.
  const foreign = process.platform === "win32" ? "file:///home/u/a.pdf" : "file://server/share/a.pdf";
  assert.equal((await handlers.get("chat:link:open-file")({}, { href: foreign })).ok, false);
  assert.deepEqual(calls.opened, [file]);
});

test("preload는 두 채널을 열고, 렌더러는 그 메서드를 부른다", () => {
  const { readSource } = require("./source-helpers.cjs");
  const preload = readSource("src/chat-preload.js");
  assert.match(preload, /LINK_OPEN_WEB: "chat:link:open-web"/);
  assert.match(preload, /LINK_OPEN_FILE: "chat:link:open-file"/);
  assert.match(preload, /openLink: \(url\) => ipcRenderer\.invoke\(INVOKE\.LINK_OPEN_WEB, \{ url \}\)/);
  assert.match(preload, /openFile: \(href\) => ipcRenderer\.invoke\(INVOKE\.LINK_OPEN_FILE, \{ href \}\)/);
  const renderer = readSource("src/renderer/chat/messages.js");
  assert.match(renderer, /chatApi\.openLink\(token\.href\)/);
  assert.match(renderer, /chatApi\.openFile\(token\.href\)/);
});
