const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createChatFeature } = require("../src/chat/chat-ipc");
const { ChatStore } = require("../src/chat/chat-store");
const { MAX_SESSION_BYTES } = require("../src/chat/chat-attachments");

// 실제 createChatFeature IPC 핸들러를 쓰고 electron과 CLI 실행기만 가짜로 바꿉니다.
function rec(id) {
  return {
    id, name: id, color: "#333", aliases: [id], status: "cli", reason: "",
    commandPath: `C:\fake\${id}.exe`, needsShell: false, version: "1.0.0",
    models: ["default"], modelOptions: [{ id: "default", label: "default", efforts: [] }],
    efforts: [], allowCustomModel: false, supportsImages: id === "codex",
    permissions: {
      chat: { supported: true, enforcement: "tool-policy" },
      "workspace-read": { supported: true, enforcement: "tool-policy" },
      "workspace-write": { supported: true, enforcement: "sandbox" },
    },
    guiInstalled: false, authStatus: "authenticated", authReason: "", installUrl: null, loginCommand: null,
  };
}

const CLI_SESSION = "6b33e44c-41a4-4692-a633-2f52c6b99a41";
function startApp(root, dialogPaths = [], options = {}) {
  const handlers = new Map();
  const runs = [];
  const gates = [];
  const records = [rec("claude"), rec("codex"), rec("agy")];
  const feature = createChatFeature({
    electron: {
      ipcMain: { handle: (c, h) => handlers.set(c, h), on() {} },
      dialog: { async showOpenDialog() { return { canceled: false, filePaths: dialogPaths.slice() }; } },
      BrowserWindow: class {}, shell: {},
    },
    storeRoot: root,
    ...options,
    capabilities: {
      defs: records.map((r) => ({ id: r.id })),
      getRecord: (id) => records.find((r) => r.id === id) || null,
      discover: async () => records,
    },
    harnessAdapter: {
      runTurn: ({ invocation }) => {
        runs.push({ prompt: invocation.prompt, argv: invocation.argv });
        // Claude의 시작 줄: 이어받기를 켠 시험에서 세션 id를 알려 준다.
        invocation.parseLine(JSON.stringify({ type: "system", subtype: "init", session_id: CLI_SESSION }));
        let release;
        const gate = new Promise((r) => { release = r; });
        gates.push(release);
        return { promise: gate.then(() => ({ ok: true, text: "네." })), cancel: () => {} };
      },
    },
  });
  feature.registerIpcHandlers();
  return {
    runs, gates,
    invoke: (c, input = {}) => handlers.get(c)({}, input),
    quit: () => feature.shutdown(),
  };
}

const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));
async function waitFor(cond, ms = 3000) {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timeout");
    await tick(10);
  }
}

function mkRoot(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-regress-att-")));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// F64: 같은 내용을 다시 붙였다가 ×로 지워도 이미 보낸 메시지의 사본은 남아야 합니다.
test("F64: 보류 첨부 제거가 이미 보낸 메시지와 같은 사본을 지우지 않는다", async (t) => {
  const root = mkRoot(t);
  const txt = path.join(root, "notes.txt");
  fs.writeFileSync(txt, "SECRET-CONTENT-123\n");
  const app = startApp(root, [txt]);
  t.after(() => app.quit());
  const sessionId = (await app.invoke("chat:state")).activeSessionId;
  const id = (await app.invoke("chat:attachments:add", { sessionId })).attachments[0].id;
  await app.invoke("chat:send", { sessionId, text: "@claude @codex 이 메모 읽어줘", attachmentIds: [id] });
  await waitFor(() => app.runs.length >= 1);
  // 첫 턴이 도는 동안 둘째 턴(codex)은 큐에서 기다립니다. 같은 파일을 다시 붙였다가 ×로 지웁니다.
  const again = await app.invoke("chat:attachments:add-dropped", { sessionId, paths: [txt] });
  assert.equal(again.attachments[0].id, id);
  await app.invoke("chat:attachments:remove", { sessionId, attachmentId: id });
  const copy = path.join(root, "sessions", sessionId, "attachments", `${id}.txt`);
  assert.equal(fs.existsSync(copy), true, "보낸 메시지가 쓰는 사본이 남아 있어야 한다");
  app.gates[0]();
  await waitFor(() => app.runs.length >= 2);
  assert.match(app.runs[1].prompt, /SECRET-CONTENT-123/, "대기 중이던 턴도 첨부 내용을 받아야 한다");
  app.gates[1]();
  await tick(50);
});

test("F64: 보낸 적 없는 보류 첨부를 ×로 지우면 사본도 지워진다", async (t) => {
  const root = mkRoot(t);
  const txt = path.join(root, "notes.txt");
  fs.writeFileSync(txt, "아직 안 보냄\n");
  const app = startApp(root, [txt]);
  t.after(() => app.quit());
  const sessionId = (await app.invoke("chat:state")).activeSessionId;
  const id = (await app.invoke("chat:attachments:add", { sessionId })).attachments[0].id;
  const copy = path.join(root, "sessions", sessionId, "attachments", `${id}.txt`);
  assert.equal(fs.existsSync(copy), true);
  await app.invoke("chat:attachments:remove", { sessionId, attachmentId: id });
  assert.equal(fs.existsSync(copy), false);
});

// 같은 파일을 다시 붙이면 사본을 새로 쓰지 않으므로, 한 번에 여러 개를 붙일 때도 방 용량에 다시 더하지 않는다.
test("이미 저장된 첨부를 다른 파일과 함께 다시 붙여도 방 용량을 두 번 세지 않는다", async (t) => {
  const root = mkRoot(t);
  const a = path.join(root, "a.txt");
  const b = path.join(root, "b.txt");
  fs.writeFileSync(a, "aaaa");
  fs.writeFileSync(b, "bbbbbbbb");
  const app = startApp(root);
  t.after(() => app.quit());
  const sessionId = (await app.invoke("chat:state")).activeSessionId;
  assert.equal((await app.invoke("chat:attachments:add-dropped", { sessionId, paths: [a] })).attachments.length, 1);
  // 방에 남은 용량이 b 크기(8바이트)만큼뿐인 상태를 만든다. a는 이미 저장돼 그 안에 들어 있다.
  const original = ChatStore.prototype.sessionAttachmentsSize;
  ChatStore.prototype.sessionAttachmentsSize = () => MAX_SESSION_BYTES - 8;
  t.after(() => { ChatStore.prototype.sessionAttachmentsSize = original; });
  const added = await app.invoke("chat:attachments:add-dropped", { sessionId, paths: [a, b] });
  assert.deepEqual(added.errors, []);
  assert.equal(added.attachments.length, 2);
});

// F159: 인라인 첨부 인코딩. codex는 '대화만' 모드에서 작은 텍스트를 프롬프트에 그대로 싣는다.
async function promptWithAttachment(t, fileName, bytes) {
  const root = mkRoot(t);
  const file = path.join(root, fileName);
  fs.writeFileSync(file, bytes);
  const app = startApp(root, [file]);
  t.after(() => app.quit());
  const sessionId = (await app.invoke("chat:state")).activeSessionId;
  const id = (await app.invoke("chat:attachments:add", { sessionId })).attachments[0].id;
  await app.invoke("chat:send", { sessionId, text: "@codex 요약해 줘", attachmentIds: [id] });
  await waitFor(() => app.runs.length >= 1);
  app.gates[0]();
  await tick(50);
  return app.runs[0].prompt;
}

// "이름,매출\n홍길동,100\n" 을 CP949로 인코딩한 바이트
const CP949_CSV = Buffer.from("c0ccb8a72cb8c5c3e20ac8abb1e6b5bf2c3130300a", "hex");

test("F159: CP949 CSV 첨부가 깨지지 않고 전달된다", async (t) => {
  const prompt = await promptWithAttachment(t, "sales.csv", CP949_CSV);
  assert.match(prompt, /이름,매출/);
  assert.match(prompt, /홍길동,100/);
  assert.equal(prompt.includes("\uFFFD"), false);
});

test("F159: UTF-16LE(BOM) 텍스트 첨부에 NUL이 섞이지 않고 전달된다", async (t) => {
  const bytes = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("파일 목록\r\nreport.txt\r\n", "utf16le")]);
  const prompt = await promptWithAttachment(t, "files.txt", bytes);
  assert.match(prompt, /파일 목록/);
  assert.match(prompt, /report\.txt/);
  assert.equal(prompt.includes("\u0000"), false);
});

test("F159: UTF-16BE(BOM)와 UTF-8(BOM) 텍스트도 바르게 전달된다", async (t) => {
  const be = Buffer.from("가나다 abc", "utf16le").swap16();
  const p1 = await promptWithAttachment(t, "be.txt", Buffer.concat([Buffer.from([0xfe, 0xff]), be]));
  assert.match(p1, /가나다 abc/);
  const p2 = await promptWithAttachment(t, "bom.txt", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("한글 utf8", "utf8")]));
  assert.match(p2, /한글 utf8/);
  assert.equal(p2.includes("\uFEFF"), false);
});

test("F159: 평범한 UTF-8 첨부는 그대로 전달된다", async (t) => {
  const prompt = await promptWithAttachment(t, "plain.txt", Buffer.from("안녕하세요 hello\n", "utf8"));
  assert.match(prompt, /안녕하세요 hello/);
});

// 입력창 붙여넣기: 캡처처럼 경로가 없는 그림은 내용을 받아 임시 파일로 쓴 뒤 파일 첨부와 같은 검사·저장을 거친다.
const pngBytes = (seed) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, seed, 1, 2, 3]);
const pasteTemps = () => fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith("agora-paste-"));

test("붙여 넣은 캡처 그림은 '캡처-날짜.png' 이름의 그림 첨부가 되고 임시 파일은 남지 않는다", async (t) => {
  const root = mkRoot(t);
  const app = startApp(root);
  t.after(() => app.quit());
  const sessionId = (await app.invoke("chat:state")).activeSessionId;
  const before = pasteTemps();
  const result = await app.invoke("chat:attachments:add-pasted", {
    sessionId,
    images: [{ type: "image/png", data: pngBytes(1) }, { type: "image/png", data: pngBytes(2) }],
  });
  assert.deepEqual(result.errors, []);
  assert.match(result.attachments[0].name, /^캡처-\d{8}-\d{6}\.png$/);
  assert.match(result.attachments[1].name, /^캡처-\d{8}-\d{6}-2\.png$/);
  assert.deepEqual(result.attachments.map((entry) => [entry.kind, entry.mime]), [["image", "image/png"], ["image", "image/png"]]);
  assert.deepEqual(result.pendingAttachments.map((entry) => entry.id), result.attachments.map((entry) => entry.id));
  const copy = path.join(root, "sessions", sessionId, "attachments", `${result.attachments[0].id}.png`);
  assert.deepEqual([...fs.readFileSync(copy)], [...pngBytes(1)], "보낸 내용 그대로 방의 첨부 폴더에 사본이 생긴다");
  assert.deepEqual(pasteTemps(), before, "임시 파일은 지운다");
});

test("붙여 넣은 것이 그림이 아니거나 비었거나 너무 크거나 실행 파일이면 첨부하지 않고 이유를 알린다", async (t) => {
  const root = mkRoot(t);
  const app = startApp(root);
  t.after(() => app.quit());
  const sessionId = (await app.invoke("chat:state")).activeSessionId;
  const result = await app.invoke("chat:attachments:add-pasted", {
    sessionId,
    images: [
      { type: "text/plain", data: Uint8Array.from([65]) },
      { type: "image/png", data: new Uint8Array(0) },
      { type: "image/png", data: "바이트가 아님" },
      { type: "image/png", data: new Uint8Array(20 * 1024 * 1024 + 1) },
      { type: "image/png", data: Uint8Array.from([0x4d, 0x5a, 0x90, 0x00]) },
    ],
  });
  assert.equal(result.attachments.length, 0);
  assert.deepEqual(result.errors.map((entry) => entry.error), [
    "그림만 붙여 넣을 수 있습니다.",
    "그림만 붙여 넣을 수 있습니다.",
    "그림만 붙여 넣을 수 있습니다.",
    "파일이 너무 큽니다. (최대 20MiB)",
    "실행 파일 형식은 첨부할 수 없습니다.",
  ]);
  assert.deepEqual(result.pendingAttachments, []);
  // 목록이 아니면 아무것도 하지 않는다.
  assert.deepEqual((await app.invoke("chat:attachments:add-pasted", { sessionId, images: null })).attachments, []);
});

test("붙여 넣은 그림은 형식 표에 직접 적힌 형식만 받고, 받지 못할 것(10개 넘는 것, 20MiB 넘는 것)은 임시 파일로 쓰기 전에 거른다", async (t) => {
  const root = mkRoot(t);
  const app = startApp(root);
  t.after(() => app.quit());
  const sessionId = (await app.invoke("chat:state")).activeSessionId;
  const inherited = await app.invoke("chat:attachments:add-pasted", {
    sessionId,
    images: ["constructor", "__proto__", "toString"].map((type) => ({ type, data: pngBytes(9) })),
  });
  assert.equal(inherited.attachments.length, 0);
  assert.deepEqual(inherited.errors.map((entry) => entry.error), Array(3).fill("그림만 붙여 넣을 수 있습니다."));
  assert.ok(inherited.errors.every((entry) => /^캡처-\d{8}-\d{6}(-\d+)?\.png$/.test(entry.name)), "물려받은 함수 이름이 파일 이름에 들어가면 안 된다");

  const written = [];
  const writeFileSync = fs.writeFileSync;
  fs.writeFileSync = function (file, ...rest) {
    if (String(file).includes("agora-paste-")) written.push(path.basename(String(file)));
    return writeFileSync.call(this, file, ...rest);
  };
  const images = Array.from({ length: 12 }, (_, index) => ({ type: "image/png", data: pngBytes(index) }));
  images[3] = { type: "image/png", data: new Uint8Array(20 * 1024 * 1024 + 1) };
  let result;
  try {
    result = await app.invoke("chat:attachments:add-pasted", { sessionId, images });
  } finally {
    fs.writeFileSync = writeFileSync;
  }
  assert.equal(written.length, 9, "앞 10개 가운데 너무 큰 1개를 뺀 9개만 임시 파일로 쓴다");
  assert.equal(result.attachments.length, 9);
  assert.deepEqual(result.errors.map((entry) => entry.error), [
    "파일이 너무 큽니다. (최대 20MiB)",
    "한 번에 최대 10개까지 첨부할 수 있습니다. (2개 제외)",
  ]);
});

test("붙여 넣은 그림을 쓰다 예외가 나도 임시 폴더를 지우고, 임시 폴더를 지우지 못해도 이미 들인 첨부 결과는 돌려준다", async (t) => {
  const root = mkRoot(t);
  const app = startApp(root);
  t.after(() => app.quit());
  const sessionId = (await app.invoke("chat:state")).activeSessionId;
  const before = pasteTemps();
  const writeFileSync = fs.writeFileSync;
  fs.writeFileSync = function (file, ...rest) {
    if (String(file).includes("agora-paste-")) throw Object.assign(new Error("디스크 공간이 부족합니다"), { code: "ENOSPC" });
    return writeFileSync.call(this, file, ...rest);
  };
  let failed;
  try {
    failed = await app.invoke("chat:attachments:add-pasted", { sessionId, images: [{ type: "image/png", data: pngBytes(1) }] });
  } finally {
    fs.writeFileSync = writeFileSync;
  }
  assert.deepEqual([failed.ok, failed.error], [false, "디스크 공간이 부족합니다"]);
  assert.deepEqual(pasteTemps(), before, "예외가 나도 임시 폴더를 지운다");

  const rmSync = fs.rmSync;
  const warn = console.warn;
  const warnings = [];
  fs.rmSync = function (target, ...rest) {
    if (String(target).includes("agora-paste-")) throw Object.assign(new Error("다른 프로그램이 쓰는 중입니다"), { code: "EBUSY" });
    return rmSync.call(this, target, ...rest);
  };
  console.warn = (...args) => warnings.push(args.join(" "));
  let result;
  try {
    result = await app.invoke("chat:attachments:add-pasted", { sessionId, images: [{ type: "image/png", data: pngBytes(2) }] });
  } finally {
    fs.rmSync = rmSync;
    console.warn = warn;
    for (const name of pasteTemps()) if (!before.includes(name)) fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
  }
  assert.equal(result.ok, true, "임시 폴더를 지우지 못한 것 때문에 실패로 돌려주면 안 된다");
  assert.deepEqual([result.attachments.length, result.pendingAttachments.length], [1, 1]);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /임시 폴더를 지우지 못했습니다/);
});

// 대화 기록에는 첨부의 이름만 남는다. 매번 새로 시작하는 AGY나 그 파일을 받은 적 없는 참가자는 다음 메시지에서 경로를 알아야 다시 연다.
async function readRoomWithImage(t, options) {
  const root = mkRoot(t);
  const workspace = path.join(root, "ws");
  fs.mkdirSync(workspace);
  const image = path.join(root, "그림.png");
  fs.writeFileSync(image, pngBytes(7));
  const app = startApp(root, [workspace], options);
  t.after(() => app.quit());
  const { session } = await app.invoke("chat:projects:create", { name: "첨부" });
  const sessionId = session.meta.id;
  await app.invoke("chat:projects:workspace:choose", { projectId: session.meta.projectId });
  await app.invoke("chat:permission:set", { sessionId, mode: "workspace-read" });
  const { id } = (await app.invoke("chat:attachments:add-dropped", { sessionId, paths: [image] })).attachments[0];
  const dir = path.join(root, "sessions", sessionId, "attachments");
  const say = async (text, attachmentIds = []) => {
    const index = app.runs.length;
    await app.invoke("chat:send", { sessionId, text, attachmentIds });
    await waitFor(() => app.runs.length > index);
    app.gates[index]();
    await tick(60);
    const { prompt, argv } = app.runs[index];
    return { prompt, argv, opensDir: argv.some((arg, at) => arg === "--add-dir" && argv[at + 1] === dir) };
  };
  return { app, root, sessionId, say, id, copy: path.join(dir, `${id}.png`) };
}
const EARLIER = /앞선 메시지에 첨부된 파일/;

test("AGY는 첨부한 이미지를 경로로 받고, 다음 메시지에서도 그 경로와 폴더를 다시 받는다", async (t) => {
  const { root, sessionId, say, id, copy } = await readRoomWithImage(t);
  const first = await say("@agy 이 그림 봐 줘", [id]);
  assert.ok(first.prompt.includes(`첨부 파일 "그림.png" 경로: ${copy}`), first.prompt.slice(-400));
  assert.doesNotMatch(first.prompt, EARLIER, "이번 첨부를 지난 첨부로 또 적지 않는다");
  assert.equal(first.opensDir, true);

  const next = await say("@agy 아까 그 그림에서 색만 다시 말해 줘");
  assert.match(next.prompt, EARLIER);
  assert.ok(next.prompt.includes(copy));
  assert.equal(next.opensDir, true);
  // 이 파일을 받은 적 없는 참가자도 같은 안내를 받는다.
  const other = await say("@claude 너도 그 그림 봐 줘");
  assert.ok(other.prompt.includes(copy));
  assert.equal(other.opensDir, true);

  const messages = new ChatStore({ root }).init().readMessages(sessionId);
  const answers = messages.filter((message) => message.authorType === "agent");
  assert.deepEqual(answers.map((message) => (message.deliveries || []).map((entry) => entry.method)), [["path"], [], []], "전달 표시는 그 차례의 첨부만 말한다");
});

test("지난 첨부의 사본이 없거나 대화 전용 방이면 경로를 적지 않는다", async (t) => {
  const { app, sessionId, say, id, copy } = await readRoomWithImage(t);
  await say("@claude 이 그림 봐 줘", [id]);
  await app.invoke("chat:permission:set", { sessionId, mode: "chat" });
  for (const name of ["claude", "codex"]) assert.doesNotMatch((await say(`@${name} 다시`)).prompt, EARLIER);
  await app.invoke("chat:permission:set", { sessionId, mode: "workspace-read" });
  fs.rmSync(copy);
  const gone = await say("@claude 또 다시");
  assert.doesNotMatch(gone.prompt, EARLIER);
  assert.equal(gone.opensDir, false);
});

test("이어받은 Claude 차례도 지난 첨부의 경로와 폴더를 받고, 첨부가 이어받기를 끊지 않는다", async (t) => {
  const { say, id, copy } = await readRoomWithImage(t, { cliSessionsOn: () => true });
  await say("@claude 이 그림 봐 줘", [id]);
  const next = await say("@claude 색만 다시");
  assert.equal(next.argv[next.argv.indexOf("--resume") + 1], CLI_SESSION);
  assert.ok(next.prompt.includes(copy));
  assert.equal(next.opensDir, true);
});
