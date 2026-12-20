"use strict";

// 변경 파일 패널(6-2a)의 git 읽기: 작업 폴더의 변경 파일 목록과 파일 하나의 diff. 저장소를 바꾸는 git 명령은 부르지 않는다.
// 기억의 작업 증거(6-2b)도 같은 읽기 도구로 HEAD와 그 뒤 바뀐 파일을 본다.
// 선택 기능이 꺼져 있으면 아무도 이 파일을 불러오지 않는다(channels-git.js·project-memory.js가 켜졌을 때만 require한다).
// 출처 일부: CodePet src/chat/chat-workspace-git.js (0954842), MIT — 상태·numstat 해석.

const { execFile } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const TIMEOUT_MS = 5000;
const MAX_BYTES = 256 * 1024;

// 부르는 git 명령은 이 여섯 가지뿐이다(시험이 실행 인자를 이 목록과 견준다). head·since는 작업 증거(6-2b)가 쓴다. 폴더(-C)와 경로를 글자 그대로 읽는 규칙은 모두 앞에 붙는다.
// 하위 폴더가 작업 폴더여도 status·numstat의 경로는 저장소 맨 위 기준이라, 맨 위 폴더(--show-toplevel)를 받아 그 뒤 명령의 폴더로 쓴다.
// diff 둘은 저장소 설정이 정한 외부 diff·textconv 프로그램을 돌리지 않게 막는다.
const COMMANDS = Object.freeze({
  inside: ["rev-parse", "--is-inside-work-tree", "--show-toplevel"],
  status: ["status", "--porcelain=v1", "-z", "--untracked-files=all"],
  numstat: ["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", "HEAD"],
  diff: (file) => ["diff", "--no-ext-diff", "--no-textconv", "--no-color", "HEAD", "--", file],
  head: ["rev-parse", "--verify", "HEAD"],
  since: (head, files) => ["diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", head, "HEAD", "--", ...files],
});

// 이 PC의 파일 이름 비교: Windows는 대소문자를 가리지 않는다.
const fold = process.platform === "win32" ? (text) => text.toLowerCase() : (text) => text;

// 출력이 상한에서 잘렸으면 마지막 항목은 중간에서 끊겼을 수 있어 버린다.
const wholeEntries = (stdout, truncated) => (truncated ? stdout.slice(0, stdout.lastIndexOf("\0") + 1) : stdout).split("\0");

// XY 두 글자를 한 글자로: ? 추적 안 함, U 충돌, R 이름 바꿈, A 추가, D 삭제, M 수정.
function statusLetter(xy) {
  if (xy === "??") return "?";
  if (/U/.test(xy) || xy === "AA" || xy === "DD") return "U";
  if (xy.includes("R")) return "R";
  if (/[AC]/.test(xy)) return "A";
  return xy.includes("D") ? "D" : "M";
}

// status --porcelain=v1 -z: "XY 경로\0" 항목. 이름 바꿈·복사는 원래 경로가 한 항목 더 뒤따른다.
function parseStatus(stdout, truncated) {
  const parts = wholeEntries(stdout, truncated);
  const files = [];
  for (let i = 0; i < parts.length; i += 1) {
    if (parts[i].length < 4) continue;
    const xy = parts[i].slice(0, 2);
    files.push({ path: parts[i].slice(3), status: statusLetter(xy) });
    if (/[RC]/.test(xy)) i += 1;
  }
  return files;
}

// diff --numstat -z: "더한\t뺀\t경로\0". 이름 바꿈은 경로 칸이 비고 원래·새 경로가 뒤따른다. 바이너리는 "-"라 null이다.
function parseNumstat(stdout, truncated) {
  const parts = wholeEntries(stdout, truncated);
  const stats = new Map();
  for (let i = 0; i < parts.length; i += 1) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(parts[i]);
    if (!match) continue;
    const file = match[3] || parts[(i += 2)];
    stats.set(file, { added: match[1] === "-" ? null : Number(match[1]), removed: match[2] === "-" ? null : Number(match[2]) });
  }
  return stats;
}

// 시간 초과 말고는 git 실행기가 낸 오류 그대로 던진다(종료 코드는 호출한 쪽이 보고 가른다).
function failure(error, timeout) {
  return error.killed ? new Error(`git이 ${timeout / 1000}초 안에 끝나지 않았습니다.`) : error;
}

// 새 파일의 앞 256KB를 "모두 추가된 줄"인 diff 글로 바꾼다. 읽기 전에 작업 폴더(boundary, 실제 경로) 밖으로 풀리는 경로(링크)를 막는다.
async function readNewFile(root, boundary, file) {
  try {
    const real = await fs.promises.realpath(path.join(root, file));
    const inside = path.relative(boundary, real);
    if (!inside || inside === ".." || inside.startsWith(`..${path.sep}`) || path.isAbsolute(inside)) throw new Error("작업 폴더 밖으로 이어지는 파일은 열지 않습니다.");
    const stat = await fs.promises.stat(real);
    if (!stat.isFile()) throw new Error("파일이 아니라서 열지 않습니다.");
    const handle = await fs.promises.open(real, "r");
    try {
      const buffer = Buffer.alloc(Math.min(stat.size, MAX_BYTES));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      const head = buffer.subarray(0, bytesRead);
      if (head.includes(0)) return { kind: "binary" };
      const lines = head.toString("utf8").split("\n");
      if (lines.at(-1) === "") lines.pop();
      return { kind: "text", diff: lines.length ? `@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join("\n")}` : "", truncated: stat.size > MAX_BYTES };
    } finally {
      await handle.close();
    }
  } catch (error) {
    throw error.code === "ENOENT" ? new Error("파일을 찾지 못했습니다. 새로 고친 뒤 다시 눌러 주세요.") : error;
  }
}

// execFileImpl은 시험이 가짜 실행기를 넣는 자리다.
function createWorkspaceGit(execFileImpl = execFile) {
  // 폴더 → { root, boundary, files: Map(경로 → 상태 글자) }. diff는 가장 최근에 낸 목록에 있는 경로만 받는다.
  const listed = new Map();

  const run = (folder, command, timeout = TIMEOUT_MS) => new Promise((resolve, reject) => {
    execFileImpl("git", ["--no-optional-locks", "-c", "core.quotepath=off", "-c", "core.fsmonitor=false", "-C", folder, "--literal-pathspecs", ...command],
      { timeout, maxBuffer: MAX_BYTES, windowsHide: true, encoding: "utf8" },
      (error, stdout) => {
        if (!error) return resolve({ stdout: String(stdout), truncated: false });
        if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ stdout: String(stdout || ""), truncated: true });
        return reject(failure(error, timeout));
      });
  });

  // 종료 코드(숫자)는 git이 돌고 나서 거절한 것이고, 글자 코드(ENOENT 등)는 git을 띄우지 못한 것이다. 시간 초과는 코드 없는 오류라 그대로 던진다.
  async function status(folder) {
    let inside;
    try {
      inside = await run(folder, COMMANDS.inside);
    } catch (error) {
      if (typeof error.code === "number") return { kind: "not-repo" };
      if (typeof error.code === "string") return { kind: "no-git" };
      throw error;
    }
    const [flag, root] = inside.stdout.split("\n");
    if (flag !== "true" || !root) return { kind: "not-repo" };
    const [changes, counts] = await Promise.all([run(root, COMMANDS.status), run(root, COMMANDS.numstat).catch((error) => ({ error }))]);
    // 첫 커밋 전의 저장소는 HEAD가 없어 numstat이 종료 코드로 거절한다.
    if (counts.error) {
      if (typeof counts.error.code === "number") return { kind: "no-commit" };
      throw counts.error;
    }
    // status·numstat은 저장소 전체를 내므로, 하위 폴더가 작업 폴더면 그 안의 파일만 남긴다(경로는 저장소 맨 위 기준 그대로).
    const [realRoot, boundary] = await Promise.all([fs.promises.realpath(root), fs.promises.realpath(folder)]);
    const scope = path.relative(realRoot, boundary).split(path.sep).join("/");
    const stats = parseNumstat(counts.stdout, counts.truncated);
    const files = parseStatus(changes.stdout, changes.truncated)
      .filter((file) => !scope || fold(file.path).startsWith(`${fold(scope)}/`))
      .map((file) => ({ ...file, added: stats.get(file.path)?.added ?? null, removed: stats.get(file.path)?.removed ?? null }));
    listed.set(folder, { root, boundary, files: new Map(files.map((file) => [file.path, file.status])) });
    return { kind: "ok", files, truncated: changes.truncated || counts.truncated };
  }

  async function diff(folder, file) {
    const known = listed.get(folder);
    const code = typeof file === "string" ? known?.files.get(file) : undefined;
    if (!code) throw new Error("변경 목록에 없는 파일입니다. 새로 고친 뒤 다시 눌러 주세요.");
    if (code === "?") return readNewFile(known.root, known.boundary, file);
    const { stdout, truncated } = await run(known.root, COMMANDS.diff(file));
    return /^Binary files .* differ$/m.test(stdout) ? { kind: "binary" } : { kind: "text", diff: stdout, truncated };
  }

  // 작업 증거(6-2b). 저장소 맨 위 폴더는 폴더마다 처음 한 번만 묻는다. 아래 둘은 git이 없거나 저장소가 아니거나 시간이 지나면 던진다.
  const tops = new Map();
  function top(folder, timeout) {
    if (!tops.has(folder)) {
      // 동시에 여럿이 물어도 git은 한 번만 부르도록 약속(Promise)을 둔다. 실패한 답은 두지 않는다.
      tops.set(folder, run(folder, COMMANDS.inside, timeout).then(({ stdout }) => {
        const [flag, root] = stdout.split("\n");
        if (flag !== "true" || !root) throw new Error("git 작업 트리가 아닙니다.");
        return root;
      }).catch((error) => {
        tops.delete(folder);
        throw error;
      }));
    }
    return tops.get(folder);
  }
  const stateOf = (root, files, timeout) => run(root, [...COMMANDS.status, "--", ...files], timeout);

  // 기억에 적을 { head, files }: files는 targets(작업 폴더 기준 또는 절대 경로) 가운데 저장소 안에 있고 커밋 전 변경이 없는 것(맨 위 기준 상대 경로, 최대 limit개)이다.
  // 기준이 HEAD뿐이라 저장할 때 이미 있던 변경은 늘 "그 뒤 바뀜"으로 보이기 때문에 뺀다. 남는 파일이 없으면 null이다.
  async function workHead(folder, targets, limit) {
    const root = await top(folder);
    const files = [...new Set(targets.map((target) => path.relative(root, path.resolve(folder, target)).split(path.sep).join("/")))]
      .filter((file) => file && file !== ".." && !file.startsWith("../") && !path.isAbsolute(file));
    if (!files.length) return null;
    const [head, state] = await Promise.all([run(root, COMMANDS.head), stateOf(root, files)]);
    const dirty = new Set(parseStatus(state.stdout, state.truncated).map((file) => fold(file.path)));
    const clean = files.filter((file) => !dirty.has(fold(file))).slice(0, limit);
    return clean.length ? { head: head.stdout.trim(), files: clean } : null;
  }

  // 그 HEAD 뒤 이 파일들 가운데 바뀐 것이 있는가: 커밋된 변경(since)과 작업 트리의 변경(status). 경로를 붙여 물으므로 출력이 있으면 바뀐 것이다.
  async function workChanged(folder, { head, files }, timeout) {
    const root = await top(folder, timeout);
    const [committed, state] = await Promise.all([run(root, COMMANDS.since(head, files), timeout), stateOf(root, files, timeout)]);
    return committed.stdout.length > 0 || parseStatus(state.stdout, state.truncated).length > 0;
  }

  return { status, diff, workHead, workChanged };
}

module.exports = { createWorkspaceGit, parseStatus, parseNumstat };
