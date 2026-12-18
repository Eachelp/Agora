const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  ChatStore,
  STORE_SCHEMA_VERSION,
  defaultRoot,
  readJsonlTolerant,
} = require("../src/chat/chat-store");

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "codepet-store-"));
}

function makeStore(options = {}) {
  const root = options.root || makeRoot();
  const store = new ChatStore({ root, ...options });
  store.init();
  return store;
}

test("AGORA_HOME이 기본 루트를 대체하고 원본 CodePet 환경 변수는 무시한다", () => {
  const override = makeRoot();
  assert.equal(defaultRoot({ AGORA_HOME: override }), path.resolve(override));
  assert.equal(defaultRoot({ CODE_PET_HOME: override }), path.join(os.homedir(), ".agora"));
  assert.equal(defaultRoot({}), path.join(os.homedir(), ".agora"));
});

test("초기화가 디렉터리 구조와 config를 만든다", () => {
  const store = makeStore();
  assert.ok(fs.existsSync(path.join(store.root, "sessions")));
  assert.ok(fs.existsSync(path.join(store.root, "trash")));
  assert.ok(fs.existsSync(store.runtimeChatDir()));
  const config = JSON.parse(fs.readFileSync(store.configPath(), "utf8"));
  assert.equal(config.schemaVersion, STORE_SCHEMA_VERSION);
});

test("세션 생성/조회/이름변경/목록", () => {
  const store = makeStore();
  const meta = store.createSession({ title: "  테스트   방 " });
  assert.equal(meta.title, "테스트 방");
  assert.ok(fs.existsSync(store.attachmentsDir(meta.id)));

  const renamed = store.renameSession(meta.id, "새 이름");
  assert.equal(renamed.title, "새 이름");

  const list = store.listSessions();
  assert.equal(list.length, 1);
  assert.equal(list[0].title, "새 이름");
});

test("메시지 추가가 미리보기/자동 제목/updatedAt을 갱신한다", () => {
  let clock = 1000;
  const store = makeStore({ now: () => (clock += 1) });
  const meta = store.createSession({});
  store.appendEvent(meta.id, {
    kind: "message",
    message: { id: "m1", ts: 1, authorType: "user", author: "user", text: "안녕하세요 오늘 코드 리뷰 부탁해요" },
  });
  const session = store.getSession(meta.id);
  assert.equal(session.messages.length, 1);
  assert.ok(session.meta.title.startsWith("안녕하세요"));
  assert.equal(session.meta.autoTitle, false);
  assert.ok(session.meta.preview.includes("코드 리뷰"));
  assert.ok(session.meta.updatedAt > meta.updatedAt);
});

test("원자적 쓰기: 임시 파일이 남아도 원본 메타는 유효하다", () => {
  const store = makeStore();
  const meta = store.createSession({ title: "유지" });
  // 크래시 시나리오: 다른 프로세스가 남긴 임시 파일이 있어도 로드에 지장이 없어야 한다.
  fs.writeFileSync(path.join(store.sessionDir(meta.id), ".meta.json.999.1.tmp"), "{broken", "utf8");
  const reloaded = new ChatStore({ root: store.root }).init();
  assert.equal(reloaded.getSession(meta.id).meta.title, "유지");
});

test("찢긴 JSONL 마지막 줄은 버리고 나머지를 복구한다", () => {
  const store = makeStore();
  const meta = store.createSession({});
  store.appendEvent(meta.id, { kind: "message", message: { id: "m1", authorType: "user", author: "user", text: "hello" } });
  store.appendEvent(meta.id, { kind: "message", message: { id: "m2", authorType: "agent", author: "codex", text: "world" } });
  fs.appendFileSync(store.transcriptPath(meta.id), '{"v":1,"kind":"message","mess', "utf8");

  const events = readJsonlTolerant(store.transcriptPath(meta.id));
  assert.equal(events.length, 2);
  const messages = store.readMessages(meta.id);
  assert.deepEqual(messages.map((m) => m.id), ["m1", "m2"]);
});

test("index.json이 깨지면 메타에서 재구축한다", () => {
  const store = makeStore();
  const a = store.createSession({ title: "A" });
  const b = store.createSession({ title: "B" });
  fs.writeFileSync(store.indexPath(), "not json at all", "utf8");

  const reloaded = new ChatStore({ root: store.root }).init();
  const ids = reloaded.listSessions().map((entry) => entry.id).sort();
  assert.deepEqual(ids, [a.id, b.id].sort());
});

// 만들기·지우기 도중 앱이 끝나거나 색인 저장이 실패하면, 읽을 수는 있지만 세션 폴더와 어긋난 index.json이 남는다.
test("index.json이 세션 폴더와 어긋나면 다시 만들되, 폴더는 건드리지 않고 메타를 못 읽는 방도 목록에 남긴다", () => {
  const store = makeStore();
  const a = store.createSession({ title: "A" });
  const b = store.createSession({ title: "B" });
  const c = store.createSession({ title: "C" });
  const d = store.createSession({ title: "D" });
  // B: 폴더와 메타는 온전한데 색인에서 빠졌다. D: 색인에는 있는데 폴더가 없다. C: 색인에는 있고 메타가 깨졌다.
  const index = JSON.parse(fs.readFileSync(store.indexPath(), "utf8"));
  index.sessions = index.sessions.filter((entry) => entry.id !== b.id);
  fs.writeFileSync(store.indexPath(), JSON.stringify(index), "utf8");
  fs.writeFileSync(store.metaPath(c.id), "{broken", "utf8");
  fs.rmSync(store.sessionDir(d.id), { recursive: true, force: true });

  const reloaded = new ChatStore({ root: store.root }).init();
  const ids = reloaded.listSessions().map((entry) => entry.id).sort();
  assert.deepEqual(ids, [a.id, b.id, c.id].sort());
  assert.equal(reloaded.listSessions().find((entry) => entry.id === b.id).title, "B");
  const saved = JSON.parse(fs.readFileSync(store.indexPath(), "utf8"));
  assert.deepEqual(saved.sessions.map((entry) => entry.id).sort(), ids);
  for (const id of [a.id, b.id, c.id]) assert.ok(fs.existsSync(store.sessionDir(id)), id);
  assert.equal(fs.readFileSync(store.metaPath(c.id), "utf8"), "{broken");
});

// Windows·macOS는 대소문자를 가리지 않아, 앱 밖(사용자·동기화 도구·백업 복원)에서 폴더 이름의 대소문자만 바뀌어도 그 방은 그대로 열린다.
test("세션 폴더 이름의 대소문자만 바뀐 방은 색인을 다시 만들 때도 목록에서 빠지지 않는다", (t) => {
  const store = makeStore();
  const a = store.createSession({ title: "A" });
  const b = store.createSession({ title: "B" });
  const c = store.createSession({ title: "C" });
  fs.renameSync(store.sessionDir(b.id), store.sessionDir(b.id.toUpperCase()));
  if (!fs.existsSync(store.sessionDir(b.id))) {
    t.skip("대소문자를 가리는 파일 시스템에서는 이름이 바뀐 폴더를 그 방으로 열 수 없다");
    return;
  }
  const all = [a.id, b.id, c.id].sort();
  const listed = () => new ChatStore({ root: store.root }).init().listSessions().map((entry) => entry.id).sort();
  const saved = () => JSON.parse(fs.readFileSync(store.indexPath(), "utf8"));

  // 어긋난 곳이 없으니 색인을 그대로 쓴다.
  assert.deepEqual(listed(), all);
  assert.deepEqual(saved().sessions.map((entry) => entry.id).sort(), all);

  // 다른 까닭(C가 빠지고 null 항목이 끼었다)으로 다시 만들어도 B는 남는다.
  const index = saved();
  index.sessions = [...index.sessions.filter((entry) => entry.id !== c.id), null];
  fs.writeFileSync(store.indexPath(), JSON.stringify(index), "utf8");
  assert.deepEqual(listed(), all);
  assert.deepEqual(saved().sessions.map((entry) => entry.id).sort(), all);
  assert.deepEqual(listed(), all);
});

test("세션 폴더 목록을 읽지 못하면 읽어 둔 index.json을 그대로 쓴다", () => {
  const store = makeStore();
  const a = store.createSession({ title: "A" });
  const before = fs.readFileSync(store.indexPath(), "utf8");
  const readdirSync = fs.readdirSync;
  fs.readdirSync = function patched(target, ...rest) {
    if (path.resolve(String(target)) === path.resolve(store.sessionsRoot())) {
      throw Object.assign(new Error("EPERM: operation not permitted, scandir"), { code: "EPERM" });
    }
    return readdirSync.call(fs, target, ...rest);
  };
  try {
    const reloaded = new ChatStore({ root: store.root }).init();
    assert.deepEqual(reloaded.listSessions().map((entry) => entry.id), [a.id]);
  } finally {
    fs.readdirSync = readdirSync;
  }
  assert.equal(fs.readFileSync(store.indexPath(), "utf8"), before);
});

test("더 새로운 스키마의 저장소는 읽기 전용으로 열린다", () => {
  const root = makeRoot();
  const store = makeStore({ root });
  const meta = store.createSession({ title: "미래" });
  const config = JSON.parse(fs.readFileSync(store.configPath(), "utf8"));
  fs.writeFileSync(store.configPath(), JSON.stringify({ ...config, schemaVersion: STORE_SCHEMA_VERSION + 5 }), "utf8");

  const reloaded = new ChatStore({ root }).init();
  assert.equal(reloaded.readOnly, true);
  assert.throws(() => reloaded.createSession({}));
  // 읽기는 계속 가능하다.
  assert.equal(reloaded.getSession(meta.id).meta.title, "미래");
  // 쓰기는 거부된다.
  assert.equal(reloaded.appendEvent(meta.id, { kind: "message", message: { text: "x" } }), null);
});

test("더 새로운 스키마의 세션 메타는 세션 단위로 읽기 전용이 된다", () => {
  const store = makeStore();
  const meta = store.createSession({ title: "future-session" });
  const raw = JSON.parse(fs.readFileSync(store.metaPath(meta.id), "utf8"));
  fs.writeFileSync(
    store.metaPath(meta.id),
    JSON.stringify({ ...raw, schemaVersion: STORE_SCHEMA_VERSION + 1 }),
    "utf8"
  );
  const read = store.readMeta(meta.id);
  assert.equal(read.readOnly, true);
  assert.equal(store.appendEvent(meta.id, { kind: "message", message: { text: "x" } }), null);
});

test("더 새로운 스키마의 세션은 휴지통으로 옮기지 않는다", () => {
  const store = makeStore();
  const meta = store.createSession({ title: "future-session" });
  const raw = JSON.parse(fs.readFileSync(store.metaPath(meta.id), "utf8"));
  fs.writeFileSync(store.metaPath(meta.id), JSON.stringify({ ...raw, schemaVersion: STORE_SCHEMA_VERSION + 1 }), "utf8");

  assert.equal(store.deleteSession(meta.id), false);
  assert.ok(fs.existsSync(store.metaPath(meta.id)));
  assert.equal(fs.existsSync(path.join(store.trashRoot(), meta.id)), false);
  assert.equal(store.hasSession(meta.id), true);
});

test("소프트 삭제는 trash로 이동하고 복원할 수 있다", () => {
  const store = makeStore();
  const meta = store.createSession({ title: "삭제 대상" });
  store.appendEvent(meta.id, { kind: "message", message: { id: "m1", authorType: "user", author: "user", text: "내용" } });

  assert.equal(store.deleteSession(meta.id), true);
  assert.equal(store.listSessions().length, 0);
  assert.ok(fs.existsSync(path.join(store.trashRoot(), meta.id, "transcript.jsonl")));
  assert.equal(store.listTrash()[0].id, meta.id);

  const restored = store.restoreSession(meta.id);
  assert.equal(restored.id, meta.id);
  assert.equal(store.listSessions().length, 1);
  assert.equal(store.readMessages(meta.id).length, 1);
});

test("보존 기간이 지난 휴지통 항목은 정리된다", () => {
  let clock = 1_000_000;
  const store = makeStore({ now: () => clock, trashRetentionMs: 1000 });
  const meta = store.createSession({});
  store.deleteSession(meta.id);
  clock += 5000;
  store.purgeTrash();
  assert.equal(store.listTrash().length, 0);
  assert.ok(!fs.existsSync(path.join(store.trashRoot(), meta.id)));
});

test("running 상태 세션은 재시작 시 interrupted로 표시된다", () => {
  const root = makeRoot();
  const store = makeStore({ root });
  const meta = store.createSession({});
  store.setSessionStatus(meta.id, "running");

  const reloaded = new ChatStore({ root }).init();
  const session = reloaded.getSession(meta.id);
  assert.equal(session.meta.status, "interrupted");
  const last = session.messages.at(-1);
  assert.equal(last.authorType, "system");
  assert.ok(last.text.includes("중단"));
});

test("세션 메타 patch가 워크스페이스/권한/에이전트 설정을 저장한다", () => {
  const store = makeStore();
  const meta = store.createSession({});
  store.updateMeta(meta.id, {
    workspace: "D:/work/project",
    permissionMode: "workspace-read",
    agents: { claude: { enabled: false, model: "fable", effort: "high" } },
  });
  const reloaded = new ChatStore({ root: store.root }).init();
  const loaded = reloaded.getSession(meta.id).meta;
  assert.equal(loaded.workspace, "D:/work/project");
  assert.equal(loaded.permissionMode, "workspace-read");
  assert.equal(loaded.agents.claude.model, "fable");
  assert.equal(reloaded.listSessions()[0].permissionMode, "workspace-read");
});

test("세션의 프로젝트 연결은 메타데이터와 목록에 함께 보존된다", () => {
  const store = makeStore();
  const meta = store.createSession({ projectId: "project-123" });

  assert.equal(store.readMeta(meta.id).projectId, "project-123");
  assert.equal(store.listSessions()[0].projectId, "project-123");

  const reloaded = new ChatStore({ root: store.root }).init();
  assert.equal(reloaded.getSession(meta.id).meta.projectId, "project-123");
  assert.equal(reloaded.listSessions()[0].projectId, "project-123");
});
