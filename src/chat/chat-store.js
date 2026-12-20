const fs = require("node:fs");
const path = require("node:path");
const { defaultAgoraHome } = require("../app-paths");
const { layoutOf } = require("./chat-room-layout");

// .agora 저장소 스키마 버전. 더 새로운 버전이 만든 데이터를 만나면
// 데이터를 깨뜨리지 않도록 읽기 전용으로 동작합니다.
const STORE_SCHEMA_VERSION = 3;
const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const AUTO_TITLE_MAX_LENGTH = 30;
const DEFAULT_SESSION_TITLE = "새 채팅";
// 방 메타의 attention(끝남·실패·승인 대기·질문 대기). 승인·질문 대기는 떠 있는 카드를 따르는 상태라 다시 켤 때 걷는다.
const ATTENTION_KINDS = new Set(["done", "failed", "approval", "question"]);
const WAITING_ATTENTION = new Set(["approval", "question"]);

let tmpSeq = 0;
let idSeq = 0;

function defaultRoot(env = process.env) {
  return defaultAgoraHome(env);
}

// 같은 디렉터리의 임시 파일에 쓴 뒤 rename 하므로, 도중에 죽어도
// 원본 파일은 이전 상태 그대로 남습니다.
function writeJsonAtomic(file, value) {
  const dir = path.dirname(file);
  tmpSeq += 1;
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${tmpSeq}.tmp`);
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), "utf8");
  fs.renameSync(tmp, file);
}

function readJsonSafe(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

// 폴더째 지웁니다. Electron의 Windows rmSync는 읽기 전용 속성 파일에서 EPERM을 던지므로
// 속성을 풀고 한 번 더 시도합니다. 그래도 실패하면 호출한 쪽이 다룹니다.
function rmTreeForce(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    return;
  } catch {
    // 읽기 전용 속성 때문에 실패하면 아래에서 속성을 풀고 다시 지운다.
  }
  try {
    for (const rel of fs.readdirSync(dir, { recursive: true })) {
      // 폴더는 x(탐색) 비트를 지키고 쓰기만 열어 둔다. 0o666이면 POSIX에서 폴더에 못 들어가 다시 실패한다.
      // (Windows에서는 두 모드 모두 읽기 전용 속성만 푼다.)
      const entry = path.join(dir, rel);
      try { fs.chmodSync(entry, fs.lstatSync(entry).isDirectory() ? 0o777 : 0o666); } catch { /* 속성을 못 푼 항목도 아래에서 한 번 더 지워 본다. */ }
    }
  } catch {
    // 폴더를 훑지 못해도 아래에서 한 번 더 지워 보고, 실패는 호출한 쪽이 다룬다.
  }
  fs.rmSync(dir, { recursive: true, force: true });
}

// from에 있고 to에 없는 파일만 채웁니다. 파일 하나가 안 옮겨져도 나머지는 계속 옮깁니다.
function restoreMissingFiles(from, to) {
  let rels = [];
  try {
    rels = fs.readdirSync(from, { recursive: true });
  } catch {
    return;
  }
  for (const rel of rels) {
    const src = path.join(from, rel);
    const dst = path.join(to, rel);
    try {
      if (fs.statSync(src).isDirectory()) fs.mkdirSync(dst, { recursive: true });
      else if (!fs.existsSync(dst)) {
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
    } catch {
      // 옮기지 못한 파일은 건너뛰고 나머지를 계속 옮긴다.
    }
  }
}

// 마지막 줄이 찢겨 있어도(쓰던 중 종료) 나머지 이벤트는 살립니다.
function readJsonlTolerant(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const events = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // 찢긴 조각 뒤에 다음 기록이 같은 줄로 붙은 옛 파일이면 뒤쪽 온전한 기록만 건집니다.
      const tail = trimmed.lastIndexOf(RECORD_START);
      if (tail > 0) {
        try {
          events.push(JSON.parse(trimmed.slice(tail)));
        } catch {
          // 뒤쪽도 온전하지 않으면 이 줄은 건너뛴다.
        }
      }
      // 그 밖의 손상 라인은 건너뜁니다.
    }
  }
  return events;
}

const RECORD_START = '{"v":1,"ts":';

// 마지막 줄이 개행 없이 끊겨 있으면(전원 차단 등) 새 기록이 그 조각에 붙어 함께 사라집니다.
// 파일이 개행으로 끝나지 않으면 새 줄부터 시작합니다.
function appendJsonlLine(file, text) {
  let prefix = "";
  try {
    const fd = fs.openSync(file, "r");
    try {
      const { size } = fs.fstatSync(fd);
      if (size > 0) {
        const last = Buffer.alloc(1);
        fs.readSync(fd, last, 0, 1, size - 1);
        if (last[0] !== 0x0a) prefix = "\n";
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // 파일이 없거나 마지막 글자를 읽지 못하면 앞에 줄바꿈 없이 이어 쓴다.
  }
  fs.appendFileSync(file, `${prefix}${text}\n`, "utf8");
}

function newSessionId(now) {
  idSeq += 1;
  const rand = Math.random().toString(36).slice(2, 8);
  return `s${now.toString(36)}${String(idSeq % 1296).padStart(2, "0")}-${rand}`;
}

function sanitizeTitle(title) {
  const text = String(title || "").replace(/\s+/g, " ").trim();
  return text.slice(0, 80);
}

function autoTitleFrom(text) {
  const compact = String(text || "").replace(/\s+/g, " ").trim();
  if (!compact) return "";
  return compact.length > AUTO_TITLE_MAX_LENGTH
    ? `${compact.slice(0, AUTO_TITLE_MAX_LENGTH)}…`
    : compact;
}

function previewFrom(text) {
  const compact = String(text || "").replace(/\s+/g, " ").trim();
  return compact.slice(0, 60);
}

class ChatStore {
  constructor(options = {}) {
    this.root = options.root || defaultRoot(options.env);
    this.now = options.now || (() => Date.now());
    this.trashRetentionMs = Number.isFinite(options.trashRetentionMs)
      ? options.trashRetentionMs
      : TRASH_RETENTION_MS;
    this.readOnly = false;
    this.index = { schemaVersion: STORE_SCHEMA_VERSION, sessions: [] };
    this.config = { schemaVersion: STORE_SCHEMA_VERSION };
    this.initialized = false;
  }

  sessionsRoot() {
    return path.join(this.root, "sessions");
  }

  trashRoot() {
    return path.join(this.root, "trash");
  }

  sessionDir(id) {
    return path.join(this.sessionsRoot(), id);
  }

  attachmentsDir(id) {
    return path.join(this.sessionDir(id), "attachments");
  }

  // 실행 원본 출력(raw stdout)을 남기는 진단 폴더입니다.
  // transcript와 분리해 두어야 대화 기록 형식을 건드리지 않고 큰 로그를 보관할 수 있습니다.
  runLogsDir(id) {
    return path.join(this.sessionDir(id), "run-logs");
  }

  transcriptPath(id) {
    return path.join(this.sessionDir(id), "transcript.jsonl");
  }

  // CLI를 띄운 실행 1건당 한 줄 요약입니다(시작 전에 막힌 차례는 남지 않습니다). run-logs의 로그·지표와 달리 정리하지 않습니다.
  runSummaryPath(id) {
    return path.join(this.sessionDir(id), "runs.jsonl");
  }

  metaPath(id) {
    return path.join(this.sessionDir(id), "meta.json");
  }

  configPath() {
    return path.join(this.root, "config.json");
  }

  indexPath() {
    return path.join(this.root, "index.json");
  }

  // 채팅 전용(권한 chat) 모드에서 프로바이더 프로세스의 cwd로 쓰는 빈 디렉터리.
  // 홈 디렉터리를 노출하지 않기 위해 존재합니다.
  runtimeChatDir() {
    return path.join(this.root, "runtime", "chat");
  }

  init() {
    if (this.initialized) return this;
    fs.mkdirSync(this.sessionsRoot(), { recursive: true });
    fs.mkdirSync(this.trashRoot(), { recursive: true });
    fs.mkdirSync(this.runtimeChatDir(), { recursive: true });

    const config = readJsonSafe(this.configPath());
    if (config && typeof config === "object") {
      this.config = config;
      if (Number(config.schemaVersion) > STORE_SCHEMA_VERSION) {
        // 더 새로운 앱이 만든 저장소: 손대지 않고 읽기만 합니다.
        this.readOnly = true;
      }
    } else {
      this.config = { schemaVersion: STORE_SCHEMA_VERSION };
      this.persistConfig();
    }

    this.loadIndex();
    this.markInterruptedSessions();
    this.purgeTrash();
    this.initialized = true;
    return this;
  }

  persistConfig() {
    if (this.readOnly) return;
    try {
      writeJsonAtomic(this.configPath(), this.config);
    } catch {
      // 설정 저장에 실패해도 메모리의 값으로 계속하고 다음 저장 때 다시 쓴다.
    }
  }

  getConfig() {
    return this.config;
  }

  patchConfig(patch) {
    this.config = { ...this.config, ...patch, schemaVersion: STORE_SCHEMA_VERSION };
    this.persistConfig();
    return this.config;
  }

  loadIndex() {
    const index = readJsonSafe(this.indexPath());
    const valid =
      index &&
      typeof index === "object" &&
      Array.isArray(index.sessions) &&
      Number(index.schemaVersion) <= STORE_SCHEMA_VERSION;
    let folders = null;
    try {
      folders = fs.readdirSync(this.sessionsRoot());
    } catch {
      // 폴더 목록을 못 읽으면 어긋났는지 알 수 없으니 읽어 둔 색인을 그대로 쓴다.
    }
    if (valid && (!folders || this.indexMatchesFolders(index.sessions, folders))) {
      this.index = index;
      return;
    }
    this.rebuildIndex(valid ? index.sessions : [], folders || []);
  }

  // 만들기·지우기 도중 앱이 끝나거나 색인 저장이 실패하면 index.json이 세션 폴더와 어긋난다.
  // 폴더가 없는 항목이나, 색인에 없는데 메타가 온전한 폴더가 있으면 어긋난 것이다.
  indexMatchesFolders(sessions, folders) {
    const listed = new Set(folders);
    const indexed = new Set(sessions.map((entry) => entry?.id));
    return (
      [...indexed].every((id) => listed.has(id) || this.hasSessionFolder(id)) &&
      folders.every((id) => indexed.has(id) || !this.readMeta(id))
    );
  }

  // 폴더가 있는지는 폴더 목록과 견주지 않고 파일 시스템에 묻는다. Windows·macOS는 대소문자를 가리지 않아
  // 앱 밖에서 이름의 대소문자만 바뀐 폴더도 그 방으로 열린다. sessions 바로 아래 폴더 이름이 아닌 id는 거른다.
  hasSessionFolder(id) {
    return typeof id === "string" && path.dirname(this.sessionDir(id)) === this.sessionsRoot() && fs.existsSync(this.sessionDir(id));
  }

  // index.json은 캐시일 뿐이라, 없거나 깨졌거나 세션 폴더와 어긋나면 메타 파일에서 다시 만듭니다.
  // 메타를 읽지 못했거나 폴더 이름의 대소문자만 바뀐 방은, 폴더가 남아 있는 한 옛 색인 항목을 그대로 둡니다
  // (그 방이 목록에서 사라지지 않게).
  rebuildIndex(previous, folders) {
    const kept = new Map(previous.filter((entry) => this.hasSessionFolder(entry?.id)).map((entry) => [entry.id, entry]));
    const sessions = [];
    for (const id of new Set([...folders, ...kept.keys()])) {
      const meta = readJsonSafe(this.metaPath(id));
      if (meta && meta.id === id) sessions.push(this.indexEntryFrom(meta));
      else if (kept.has(id)) sessions.push(kept.get(id));
    }
    this.index = { schemaVersion: STORE_SCHEMA_VERSION, sessions };
    this.persistIndex();
  }

  indexEntryFrom(meta) {
    return {
      id: meta.id,
      title: meta.title || DEFAULT_SESSION_TITLE,
      createdAt: meta.createdAt || 0,
      updatedAt: meta.updatedAt || 0,
      preview: meta.preview || "",
      projectId: meta.projectId || null,
      workspace: meta.workspace || null,
      permissionMode: meta.permissionMode || "chat",
      status: meta.status || "idle",
      ...(ATTENTION_KINDS.has(meta.attention) ? { attention: meta.attention } : {}),
      ...layoutOf(meta),
    };
  }

  persistIndex() {
    if (this.readOnly) return;
    try {
      writeJsonAtomic(this.indexPath(), this.index);
    } catch {
      // 색인 저장에 실패해도 다음 저장 때 다시 쓴다(색인은 세션 폴더에서 다시 만들 수 있다).
    }
  }

  listSessions() {
    return [...this.index.sessions].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  hasSession(id) {
    return this.index.sessions.some((entry) => entry.id === id);
  }

  createSession(input = {}) {
    if (this.readOnly) throw new Error("저장소가 읽기 전용 상태입니다.");
    const now = this.now();
    const id = newSessionId(now);
    const meta = {
      schemaVersion: STORE_SCHEMA_VERSION,
      id,
      title: sanitizeTitle(input.title) || DEFAULT_SESSION_TITLE,
      autoTitle: !sanitizeTitle(input.title),
      createdAt: now,
      updatedAt: now,
      preview: "",
      projectId: input.projectId || null,
      workspace: input.workspace || null,
      permissionMode: input.permissionMode || "chat",
      agents: input.agents || {},
      discussion: { maxTurns: 9, ...(input.discussion || {}) },
      status: "idle",
    };
    fs.mkdirSync(this.attachmentsDir(id), { recursive: true });
    writeJsonAtomic(this.metaPath(id), meta);
    this.index.sessions.push(this.indexEntryFrom(meta));
    this.persistIndex();
    return meta;
  }

  readMeta(id) {
    const meta = readJsonSafe(this.metaPath(id));
    if (!meta || meta.id !== id) return null;
    if (Number(meta.schemaVersion) > STORE_SCHEMA_VERSION) {
      return { ...meta, readOnly: true };
    }
    // 예전 전문 실행이 남긴 professionalRun·pendingRecovery 필드는 있는 그대로 둔다.
    // 해석하지 않으며(그 실행은 지웠으므로 이 필드가 대화를 잠그면 안 된다), 지우지도
    // 않는다. updateMeta가 meta를 통째로 다시 저장하므로 값은 바뀌지 않은 채 함께
    // 다시 기록된다.
    return meta;
  }

  updateMeta(id, patch) {
    const meta = this.readMeta(id);
    if (!meta) return null;
    if (this.readOnly || meta.readOnly) return meta;
    const next = {
      ...meta,
      ...patch,
      id,
      schemaVersion: STORE_SCHEMA_VERSION,
      updatedAt: this.now(),
    };
    writeJsonAtomic(this.metaPath(id), next);
    const entryIndex = this.index.sessions.findIndex((entry) => entry.id === id);
    if (entryIndex >= 0) this.index.sessions[entryIndex] = this.indexEntryFrom(next);
    else this.index.sessions.push(this.indexEntryFrom(next));
    this.persistIndex();
    return next;
  }

  renameSession(id, title) {
    const clean = sanitizeTitle(title);
    if (!clean) return this.readMeta(id);
    return this.updateMeta(id, { title: clean, autoTitle: false });
  }

  appendEvent(id, event) {
    const meta = this.readMeta(id);
    if (!meta) return null;
    if (this.readOnly || meta.readOnly) return null;
    const entry = { v: 1, ts: this.now(), ...event };
    appendJsonlLine(this.transcriptPath(id), JSON.stringify(entry));

    const patch = {};
    if (entry.kind === "message" && entry.message && !entry.message.error) {
      const message = entry.message;
      if (message.authorType !== "system") patch.preview = previewFrom(message.text);
      if (message.authorType === "user" && meta.autoTitle) {
        const title = autoTitleFrom(message.text);
        if (title) {
          patch.title = title;
          patch.autoTitle = false;
        }
      }
    }
    this.updateMeta(id, patch);
    return entry;
  }

  readTranscript(id) {
    return readJsonlTolerant(this.transcriptPath(id));
  }

  readMessages(id) {
    return this.readTranscript(id)
      .filter((event) => event && event.kind === "message" && event.message)
      .map((event) => event.message);
  }

  // 질문 이벤트(user_question_* / user_answer_*)를 질문별 마지막 상태로 모은다. 다시 켠 뒤 기록·중단 표시에 쓴다.
  readUserQuestions(id) {
    const questions = new Map();
    for (const event of this.readTranscript(id)) {
      if (event?.question?.questionId && /^user_(question|answer)_/.test(event.kind || "")) {
        questions.set(event.question.questionId, event.question);
      }
    }
    return [...questions.values()];
  }

  getSession(id) {
    const meta = this.readMeta(id);
    if (!meta) return null;
    return { meta, messages: this.readMessages(id) };
  }

  setSessionStatus(id, status) {
    return this.updateMeta(id, { status });
  }

  // 사이드바의 주의 표시. updateMeta를 거치지 않는다: 그쪽은 updatedAt을 올려, 표시를 걷으려고 방을 여는 것만으로 목록 순서가 바뀐다.
  // 바뀐 것이 있으면 true. 모르는 값은 표시 없음으로 본다.
  setSessionAttention(id, attention) {
    const value = ATTENTION_KINDS.has(attention) ? attention : null;
    const meta = this.readMeta(id);
    if (!meta || this.readOnly || meta.readOnly) return false;
    if ((meta.attention || null) === value) return false;
    const next = { ...meta };
    if (value) next.attention = value;
    else delete next.attention;
    writeJsonAtomic(this.metaPath(id), next);
    const entryIndex = this.index.sessions.findIndex((entry) => entry.id === id);
    if (entryIndex >= 0) this.index.sessions[entryIndex] = this.indexEntryFrom(next);
    this.persistIndex();
    return true;
  }

  // 방 고정·보관·순서(pinned·archived·order). setSessionAttention처럼 updateMeta를 거치지 않는다: updatedAt이 올라
  // 고정만 해도 최근 갱신 순서가 바뀐다. 거짓·null은 칸을 지운다. 바뀐 것이 있으면 true.
  setSessionLayout(id, patch) {
    const meta = this.readMeta(id);
    if (!meta || this.readOnly || meta.readOnly) return false;
    const next = { ...meta };
    for (const [key, value] of Object.entries(patch)) {
      if (value) next[key] = value;
      else delete next[key];
    }
    if (Object.keys(patch).every((key) => (next[key] || null) === (meta[key] || null))) return false;
    writeJsonAtomic(this.metaPath(id), next);
    const entryIndex = this.index.sessions.findIndex((entry) => entry.id === id);
    if (entryIndex >= 0) this.index.sessions[entryIndex] = this.indexEntryFrom(next);
    this.persistIndex();
    return true;
  }

  // 앱이 실행 중 종료되면 status가 "running"으로 남습니다.
  // 다음 시작 때 중단됨으로 표시하고 시스템 메시지를 남깁니다.
  markInterruptedSessions() {
    if (this.readOnly) return;
    // 방은 아직 하나도 없으니 승인·질문 카드가 떠 있을 수 없다.
    for (const entry of this.index.sessions) if (WAITING_ATTENTION.has(entry.attention)) this.setSessionAttention(entry.id, null);
    for (const entry of this.index.sessions) {
      if (entry.status !== "running") continue;
      const meta = this.readMeta(entry.id);
      if (!meta || meta.readOnly || meta.status !== "running") continue;
      this.closeDanglingDiscussions(entry.id);
      this.appendEvent(entry.id, {
        kind: "message",
        message: {
          id: `interrupt-${entry.id}-${this.now()}`,
          ts: this.now(),
          authorType: "system",
          author: "system",
          text: "이전 실행이 앱 종료로 중단되었습니다.",
        },
      });
      this.updateMeta(entry.id, { status: "interrupted" });
    }
  }

  // 토론 도중 앱이 끝나면 결론(discussionMeta) 메시지가 남지 않아 '결론 종합하기' 버튼을 달 곳이 없다.
  // 시작 메시지에 남긴 discussionStart 표식 가운데 결론이 없는 토론을 '중단됨' 결론으로 닫는다.
  closeDanglingDiscussions(id) {
    const messages = this.readMessages(id);
    const closed = new Set(messages.map((message) => message.discussionMeta?.discussionId).filter(Boolean));
    messages.forEach((message, index) => {
      const start = message.discussionStart;
      if (!start?.discussionId || closed.has(start.discussionId)) return;
      // 끊긴 토론은 다음 토론이 시작되기 전(없으면 대화 끝)까지다.
      const next = messages.findIndex((later, laterIndex) => laterIndex > index && later.discussionStart);
      const last = messages[(next === -1 ? messages.length : next) - 1];
      this.appendEvent(id, {
        kind: "message",
        message: {
          id: `disc-cut-${start.discussionId}`,
          ts: this.now(),
          authorType: "system",
          author: "system",
          text: "앱이 종료되어 토론이 중간에 끊겼습니다. 여기까지의 발언으로 '결론 종합하기'를 쓸 수 있습니다.",
          discussionMeta: {
            discussionId: start.discussionId,
            startMessageId: start.startMessageId || null,
            endMessageId: last.id,
            concluded: false,
            completed: messages.slice(index + 1, (next === -1 ? messages.length : next)).filter((m) => m.authorType === "agent" && !m.error).length,
            budget: start.budget || null,
            incomplete: true,
            reason: "interrupted",
            failures: 0,
            participants: Array.isArray(start.participants) ? start.participants : [],
          },
        },
      });
    });
  }

  // 저장소 전체나 이 대화가 더 새로운 버전의 Agora 것이면 읽기 전용이다.
  isSessionReadOnly(id) {
    return Boolean(this.readOnly || this.readMeta(id)?.readOnly);
  }

  deleteSession(id) {
    if (this.isSessionReadOnly(id)) return false;
    const source = this.sessionDir(id);
    if (!fs.existsSync(source)) {
      this.index.sessions = this.index.sessions.filter((entry) => entry.id !== id);
      this.persistIndex();
      return false;
    }
    const target = path.join(this.trashRoot(), id);
    rmTreeForce(target);
    // 휴지통 시각은 옮기기 전에 원본 폴더에 적어 둡니다. 옮긴 뒤에 쓰다 실패하면
    // 휴지통 사본이 deletedAt=0이 되어 다음 시작 때 바로 영구 삭제되기 때문입니다.
    try {
      writeJsonAtomic(path.join(source, "trash.json"), { deletedAt: this.now() });
    } catch (error) {
      throw new Error(`휴지통 기록을 쓰지 못해 삭제하지 않았습니다: ${error.message || error}`);
    }
    try {
      try {
        fs.renameSync(source, target);
      } catch {
        // Windows에서 파일이 잠겨 rename이 실패하면 복사 후 삭제로 대체합니다.
        fs.cpSync(source, target, { recursive: true });
        rmTreeForce(source);
      }
    } catch (error) {
      // 전부 아니면 전혀: 절반만 지워진 원본을 사본으로 되살리고 휴지통 사본은 치웁니다.
      restoreMissingFiles(target, source);
      try { fs.rmSync(path.join(source, "trash.json"), { force: true }); } catch { /* 휴지통 표시 파일이 남아도 원본은 이미 되살렸다. */ }
      try { rmTreeForce(target); } catch { /* 지우다 만 휴지통 사본이 남아도 원본은 이미 되살렸다. */ }
      throw error;
    }
    this.index.sessions = this.index.sessions.filter((entry) => entry.id !== id);
    this.persistIndex();
    return true;
  }

  listTrash() {
    let ids = [];
    try {
      ids = fs.readdirSync(this.trashRoot());
    } catch {
      return [];
    }
    const entries = [];
    for (const id of ids) {
      const meta = readJsonSafe(path.join(this.trashRoot(), id, "meta.json"));
      const trashInfo = readJsonSafe(path.join(this.trashRoot(), id, "trash.json"));
      if (!meta) continue;
      entries.push({
        id,
        title: meta.title || DEFAULT_SESSION_TITLE,
        deletedAt: trashInfo?.deletedAt || 0,
      });
    }
    return entries.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
  }

  restoreSession(id) {
    if (this.readOnly) return null;
    const source = path.join(this.trashRoot(), id);
    const target = this.sessionDir(id);
    if (!fs.existsSync(source) || fs.existsSync(target)) return null;
    try {
      fs.renameSync(source, target);
    } catch {
      fs.cpSync(source, target, { recursive: true });
      fs.rmSync(source, { recursive: true, force: true });
    }
    fs.rmSync(path.join(target, "trash.json"), { force: true });
    const meta = this.readMeta(id);
    if (!meta) return null;
    this.index.sessions.push(this.indexEntryFrom(meta));
    this.persistIndex();
    return meta;
  }

  purgeTrash() {
    if (this.readOnly) return;
    const cutoff = this.now() - this.trashRetentionMs;
    for (const entry of this.listTrash()) {
      if ((entry.deletedAt || 0) < cutoff) {
        // 휴지통 정리는 덤입니다. 한 항목이 안 지워져도 저장소 시작을 막으면 안 됩니다.
        try {
          rmTreeForce(path.join(this.trashRoot(), entry.id));
        } catch (error) {
          console.error("[Agora] 휴지통 항목을 지우지 못했습니다:", entry.id, error && (error.message || error));
        }
      }
    }
  }

  sessionAttachmentsSize(id) {
    let total = 0;
    let files = [];
    try {
      files = fs.readdirSync(this.attachmentsDir(id));
    } catch {
      return 0;
    }
    for (const name of files) {
      try {
        const stat = fs.statSync(path.join(this.attachmentsDir(id), name));
        if (stat.isFile()) total += stat.size;
      } catch {
        // 사이에 지워진 첨부는 크기에 넣지 않는다.
      }
    }
    return total;
  }
}

module.exports = {
  ChatStore,
  STORE_SCHEMA_VERSION,
  DEFAULT_SESSION_TITLE,
  defaultRoot,
  writeJsonAtomic,
  readJsonlTolerant,
  appendJsonlLine,
  previewFrom,
};
