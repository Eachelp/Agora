"use strict";

// 기억의 작업 증거(6-2b): 기억을 저장할 때 그 차례에 관찰된 변경 파일마다 내용 지문(sha1)을 레코드 출처(source.work = { files: { 경로: 지문 } })에 붙이고,
// 기억을 고를 때 그 파일들의 지금 지문과 견줘 달라졌으면 표시한다. 기억을 지우거나 신뢰를 바꾸지는 않고, 표시만 한다.
// 기준이 커밋(HEAD)이 아니라 저장할 때의 파일 내용이라, 에이전트가 커밋하지 않은 변경도 증거가 되고 커밋 기록이 바뀌어도(리베이스 등) 흔들리지 않는다.
// git(workspace-git.js)은 저장소 맨 위 폴더를 묻는 데만 쓴다. 파일은 직접 읽으므로 고를 때 git 프로세스는 (폴더마다 처음 한 번 말고는) 뜨지 않는다.
// 선택 기능(memoryWorkEvidence)이 꺼져 있으면 아무도 이 파일을 불러오지 않는다(project-memory.js가 켜졌을 때만 require한다).
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MAX_FILES = 10;
// 텔레메트리가 모으는 변경 파일의 상한(chat-run-telemetry.js MAX_CHANGED_FILES). 없어졌거나 너무 큰 파일은 빠지므로 그만큼 넉넉히 읽는다.
const MAX_TARGETS = 30;
// 한 번에 확인하는 기억 수: 기억 탭은 한 번에 최대 300건을 넘기고 검색 칸을 칠 때마다 다시 부르므로 파일 읽기를 묶어 둔다.
const MAX_CHECKED = 20;
const MAX_BYTES = 2 * 1024 * 1024;
const CHECK_MS = 200;
// 저장은 이 읽기를 기다린 뒤에 일어나므로 짧게 기다린다. 넘으면 칸 없이 저장한다.
const CAPTURE_MS = 1000;
const SHA1 = /^[0-9a-f]{40}$/;

const isRelative = (file) => typeof file === "string" && file.length > 0 && file.length <= 180 && !file.includes("\0")
  && !file.split("/").includes("..") && !path.posix.isAbsolute(file) && !path.win32.isAbsolute(file);

// 레코드에서 읽은 칸은 믿지 않는다(로그를 사람이 고쳤을 수 있다). 맞는 [경로, 지문] 쌍만 남기고, 하나도 없으면 null이다.
function cleanFiles(work) {
  const files = work?.files;
  if (!files || typeof files !== "object" || Array.isArray(files)) return null;
  const pairs = Object.entries(files).filter(([file, sha]) => isRelative(file) && typeof sha === "string" && SHA1.test(sha)).slice(0, MAX_FILES);
  return pairs.length ? pairs : null;
}

// 일반 파일의 내용 지문(줄바꿈 CRLF·LF 차이는 무시). 일반 파일이 아니거나(링크·폴더), 없거나, 너무 크거나, 읽을 수 없으면 null이다(고를 때 null은 지문이 달라진 것이다).
async function fingerprint(file) {
  try {
    const info = await fs.promises.lstat(file);
    if (!info.isFile() || info.size > MAX_BYTES) return null;
    // 줄바꿈 변환(autocrlf)을 켠 체크아웃·리베이스가 같은 내용을 CRLF로 다시 쓰면 바뀐 것으로 보지 않도록 CRLF를 LF로 맞춘 뒤 지문을 만든다.
    return crypto.createHash("sha1").update((await fs.promises.readFile(file)).toString("latin1").replace(/\r\n/g, "\n"), "latin1").digest("hex");
  } catch {
    return null;
  }
}

const within = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms, null); })]).finally(() => clearTimeout(timer));
};

// git은 createWorkspaceGit()의 것이다. 아래 둘은 던지지 않는다: 확인하지 못하면 붙이지도, 표시하지도 않는다.
function createWorkEvidence(git) {
  async function read(workspace, targets) {
    // 작업 폴더가 링크(junction·subst)여도 git이 알려 주는 실제 경로와 견주도록, 폴더 안의 경로는 실제 폴더 기준으로 옮긴다.
    const [root, base] = await Promise.all([git.repoRoot(workspace), fs.promises.realpath(workspace)]);
    const real = (target) => {
      const abs = path.resolve(workspace, target);
      const inner = path.relative(workspace, abs);
      return /^\.\.(?:[\\/]|$)/.test(inner) || path.isAbsolute(inner) ? abs : path.join(base, inner);
    };
    const files = [...new Set(targets.map((target) => path.relative(root, real(target)).split(path.sep).join("/")))].filter(isRelative);
    const prints = await Promise.all(files.map((file) => fingerprint(path.join(root, file))));
    const kept = files.flatMap((file, index) => (prints[index] ? [[file, prints[index]]] : [])).slice(0, MAX_FILES);
    return kept.length ? { files: Object.fromEntries(kept) } : null;
  }

  // 저장할 때: 이 차례에 관찰된 변경 파일(changedFiles, 작업 폴더 기준 또는 절대 경로)에서 { files } 또는 null.
  async function capture(workspace, changedFiles) {
    if (!workspace || !Array.isArray(changedFiles)) return null;
    const targets = changedFiles.filter((file) => typeof file === "string" && file).slice(0, MAX_TARGETS);
    if (!targets.length) return null;
    try {
      return await within(read(workspace, targets), CAPTURE_MS);
    } catch {
      return null;
    }
  }

  // 고를 때: records 가운데 그 파일의 내용이 저장할 때와 달라진 것의 id 집합. 한 번의 고르기 동안 같은 파일은 한 번만 읽는다.
  // 기억마다 따로 0.2초를 잰다. git이 없거나 저장소가 아니거나 0.2초 안에 끝나지 않은 기억은 바뀌지 않은 것으로 친다(표시 없이 지나간다).
  async function changedIds(workspace, records) {
    const checks = [];
    for (const record of workspace ? records : []) {
      const files = cleanFiles(record.source?.work);
      if (files) checks.push({ id: record.id, files });
      if (checks.length === MAX_CHECKED) break;
    }
    if (!checks.length) return new Set();
    const root = git.repoRoot(workspace, CHECK_MS).catch(() => null);
    const current = new Map();
    const changedAt = async (top, files) => {
      const now = await Promise.all(files.map(([file]) => {
        if (!current.has(file)) current.set(file, fingerprint(path.join(top, file)));
        return current.get(file);
      }));
      return files.some(([, sha], index) => now[index] !== sha);
    };
    const verdicts = await Promise.all(checks.map(({ files }) => within(root.then((top) => top && changedAt(top, files)), CHECK_MS)));
    return new Set(checks.filter((_, index) => verdicts[index] === true).map(({ id }) => id));
  }

  return { capture, changedIds };
}

module.exports = { createWorkEvidence };
