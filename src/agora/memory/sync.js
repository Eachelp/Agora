"use strict";

// 기억 동기화 폴더(6-4a, 선택 기능). 이 PC의 내장 기억을 <폴더>/agora-memory/<범위 키>/<기기 id>.json 한 파일로 쓰고,
// 같은 폴더의 다른 기기 파일을 읽어 레코드마다 "마지막 바뀐 때가 늦은 것이 이긴다"로 로컬 저장소에 합친다(store.importRecords).
// 로컬 로그 형식은 그대로이고, 자기 파일은 읽지 않으며, 다른 기기 파일은 쓰거나 지우지 않는다. 설정에서 켜져 있을 때만 불러온다.
// 폴더는 NAS·클라우드일 수 있어 폴더 입출력은 비동기로 한다(응답 없는 경로가 앱 전체를 멈추지 않게).

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { scopeOf } = require("./store");

const fsp = fs.promises;
const DIR = "agora-memory";
const FILE_LIMIT = 8 * 1024 * 1024;
const BACKUP_PREFIX = "builtin-backup-";

// 개인 범위는 "user", 프로젝트 범위는 이름(NFKC, 앞뒤 공백 없이, 소문자)의 sha256 앞 16자다. 이름이 같은 프로젝트끼리 합치려고 id가 아니라 이름을 쓴다.
const projectKey = (name) => crypto.createHash("sha256").update(name.normalize("NFKC").trim().toLowerCase()).digest("hex").slice(0, 16);

// 이 PC에서 동기화할 범위들. 이름이 같은 프로젝트가 둘 이상이면 그 이름은 동기화하지 않고 duplicated에 이름만 돌려준다.
function localScopes(projects) {
  const groups = new Map();
  for (const { id, name } of projects) {
    const scope = scopeOf(id);
    const key = typeof name === "string" && name.trim() ? projectKey(name) : null;
    if (scope && key) groups.set(key, [...(groups.get(key) || []), { scope, name }]);
  }
  const scopes = [{ key: "user", scope: "user" }];
  const duplicated = [];
  for (const [key, list] of groups) {
    if (list.length === 1) scopes.push({ key, scope: list[0].scope });
    else duplicated.push(list[0].name);
  }
  return { scopes, duplicated };
}

// 처음 합치기 전에 로컬 기억 폴더를 통째로 memory/builtin-backup-<날짜>로 복사한다. 그런 폴더가 이미 있으면 한 번 한 것이다.
// 복사가 중간에 끊기면 그 폴더를 지워 "했다"는 표시가 남지 않게 하고, 던져서 합치기를 막는다.
function backupOnce(store, at) {
  const memoryDir = path.dirname(store.dir);
  if (fs.existsSync(memoryDir) && fs.readdirSync(memoryDir).some((name) => name.startsWith(BACKUP_PREFIX))) return;
  const backup = path.join(memoryDir, `${BACKUP_PREFIX}${new Date(at).toISOString().slice(0, 10)}`);
  try {
    fs.mkdirSync(backup, { recursive: true });
    if (fs.existsSync(store.dir)) fs.cpSync(store.dir, backup, { recursive: true });
  } catch (error) {
    fs.rmSync(backup, { recursive: true, force: true });
    throw error;
  }
}

// 파일의 레코드 배열. 8MB를 넘거나 읽지 못하거나 JSON·모양이 틀리거나 새 판이면 null이다(건너뛴다).
async function readSnapshot(file) {
  try {
    if ((await fsp.stat(file)).size > FILE_LIMIT) return null;
    const data = JSON.parse(await fsp.readFile(file, "utf8"));
    return data?.v === 1 && Array.isArray(data.records) ? data.records : null;
  } catch {
    return null;
  }
}

async function mergeScope(store, { key, scope }, root, device, result) {
  if (store.isReadOnly(scope)) return; // 더 새로운 앱이 쓴 범위는 읽지도 쓰지도 않는다(writeScopes도 같다).
  const dir = path.join(root, key);
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  const others = entries.filter((entry) => entry.isFile() && entry.name.endsWith(".json") && entry.name !== `${device}.json`).map((entry) => entry.name).sort();
  for (const name of others) {
    const records = await readSnapshot(path.join(dir, name));
    if (!records) {
      result.skipped += 1;
      continue;
    }
    const done = store.importRecords(scope, records);
    result.merged += done.applied;
    result.rejected += done.rejected;
  }
}

// 저장소가 계산한 "superseded"는 저장 상태가 아니라 active다(대체 관계는 supersedes 칸이 가진다). 받는 쪽이 다시 계산한다.
const stored = (record) => ({ ...record, status: record.status === "superseded" ? "active" : record.status });
const byAge = (a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1);

// 이 기기가 아는 범위별 레코드 전부를 자기 파일 하나로 쓴다. 순서가 정해져 있고 쓴 때를 적지 않아, 바뀐 것이 없으면 파일을 다시 쓰지 않는다.
async function writeScopes(store, scopes, root, device, result) {
  for (const { key, scope } of scopes) {
    if (store.isReadOnly(scope)) continue;
    const records = store.list(scope).sort(byAge).map(stored);
    const dir = path.join(root, key);
    const file = path.join(dir, `${device}.json`);
    const text = JSON.stringify({ v: 1, records }, null, 2);
    const written = await fsp.readFile(file, "utf8").catch(() => null);
    // 쓴 적 없는 빈 범위는 파일을 만들지 않는다. 이미 있으면 빈 목록으로도 다시 쓴다(완전히 지운 기억이 폴더의 자기 파일에 남지 않게).
    // 폴더가 git이면 Windows의 줄바꿈 변환(core.autocrlf)이 받은 파일을 CRLF로 바꿔 둘 수 있어, 그것만 다른 것은 바뀐 것으로 보지 않는다.
    if (written === null ? !records.length : written.replaceAll("\r\n", "\n") === text) continue;
    await fsp.mkdir(dir, { recursive: true });
    const tmp = path.join(dir, `.${device}.${process.pid}.tmp`);
    try {
      await fsp.writeFile(tmp, text, "utf8");
      await fsp.rename(tmp, file);
    } catch (error) {
      await fsp.rm(tmp, { force: true });
      throw error;
    }
    result.written += 1;
  }
}

// 폴더에 있는 자기 기기 파일(git에 넘기는 경로, 항상 /). 이번에 쓴 것만이 아니라 있는 것 전부라서, 전에 커밋하지 못한 것도 나간다.
async function ownFiles(scopes, folder, device) {
  const found = [];
  for (const { key } of scopes) {
    const file = `${DIR}/${key}/${device}.json`;
    if (await fsp.stat(path.join(folder, file)).catch(() => null)) found.push(file);
  }
  return found;
}

// mode "all"은 읽어서 합친 뒤 쓰고(켤 때·앱을 켤 때·[지금 동기화]), "write"는 쓰기만 한다(기억이 바뀐 뒤 30초).
// projects는 { id, name }들(분류되지 않음 제외). 던지는 것은 폴더가 없거나 접근할 수 없는 경우, 백업을 못 한 경우다.
// git(6-4b)은 있을 때만 쓴다(sync-git.js의 createSyncGit()): 읽기 전에 받고 쓴 뒤에 올린다. 그 실패는 던지지 않고 result.git(실패한 이유 한 줄)에 담아
// 폴더 동기화는 그대로 끝낸다. 첫 실패 뒤의 git 단계는 건너뛴다.
async function syncMemory({ store, projects, folder, device, mode = "all", now = Date.now, git }) {
  if (!(await fsp.stat(folder).catch(() => null))?.isDirectory()) throw Object.assign(new Error("동기화 폴더를 찾을 수 없습니다."), { code: "ENOENT" });
  const root = path.join(folder, DIR);
  const { scopes, duplicated } = localScopes(projects);
  const result = { merged: 0, rejected: 0, skipped: 0, written: 0, duplicated, ...(git ? { git: "" } : {}) };
  const viaGit = async (step) => {
    if (result.git !== "") return;
    try {
      await git[step](folder, device, await ownFiles(scopes, folder, device));
    } catch (error) {
      result.git = error.message;
    }
  };
  if (mode === "all") {
    if (git) await viaGit("pull");
    backupOnce(store, now());
    for (const scope of scopes) await mergeScope(store, scope, root, device, result);
  }
  await writeScopes(store, scopes, root, device, result);
  if (git) await viaGit("push");
  return result;
}

// 기억 탭 상태 줄의 한 줄.
function describeSync(result, mode, at) {
  const time = new Date(at).toTimeString().slice(0, 5);
  return [
    mode === "all" ? `동기화함 ${time} · 가져옴 ${result.merged}건 · 쓴 파일 ${result.written}개` : `폴더에 씀 ${time} · 쓴 파일 ${result.written}개`,
    ...(result.skipped ? [`건너뛴 파일 ${result.skipped}개(깨졌거나 8MB 초과)`] : []),
    ...(result.rejected ? [`받지 않은 기억 ${result.rejected}건`] : []),
    ...(result.duplicated.length ? [`이름이 같아 건너뛴 프로젝트: ${result.duplicated.join(", ")}`] : []),
    // result.git: 없으면 원격 git을 쓰지 않은 것, ""이면 성공, 그 밖은 실패한 이유다.
    ...(result.git === undefined ? [] : [result.git ? `원격 git: ${result.git}` : "원격 git 반영함"]),
  ].join(" · ");
}

module.exports = { syncMemory, describeSync };
