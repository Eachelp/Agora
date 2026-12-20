"use strict";

// 기억 동기화의 원격 git(6-4b, 선택 기능). 동기화 폴더가 사용자가 만든 git 저장소일 때, 자기 기기 파일만 커밋하고
// `git pull --rebase`로 받고 `git push`로 올린다. 읽기 전에는 커밋해 둔 뒤 `git pull --rebase`만 한다.
// 인증은 git의 자격 증명 관리자가 맡는다: 인증 창이 필요하면 기다리지 않고 실패로 알린다. Agora는 토큰을 읽지 않는다.
// 강제 올리기·브랜치 만들기·원격 바꾸기·저장소 만들기는 부르지 않는다(COMMANDS가 부르는 명령의 전부이고, 시험이 인자를 이 목록과 견준다).
// 설정에서 켜져 있을 때만 불러온다(channels-memory-sync.js). 출처 일부: 6-2a src/chat/workspace-git.js의 실행기.

const { execFile } = require("node:child_process");
const fs = require("node:fs");

const TIMEOUT_MS = 30000;
const MAX_BYTES = 256 * 1024;
// 인증 창(터미널·자격 증명 관리자)을 띄우지 않고, 판단에 쓰는 오류 글을 번역되지 않은 영어로 고정한다.
const ENV = Object.freeze({ GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", LC_ALL: "C" });

// 폴더(-C)와 경로를 글자 그대로 읽는 규칙은 모든 명령 앞에 붙는다. files는 폴더 기준 경로(/ 구분)다.
const COMMANDS = Object.freeze({
  top: ["rev-parse", "--show-toplevel"],
  add: (files) => ["add", "--", ...files],
  staged: (files) => ["diff", "--cached", "--quiet", "--", ...files],
  // 경로를 주면 그 파일만 커밋한다(사용자가 따로 스테이징해 둔 다른 파일은 들어가지 않는다).
  commit: (device, files) => ["commit", "-m", `agora memory ${device}`, "--", ...files],
  pull: ["pull", "--rebase"],
  abort: ["rebase", "--abort"],
  push: ["push"],
});

// git이 낸 오류 글을 상태 줄의 한 줄로. 원문(원격 주소가 든 글일 수 있다)은 상태 줄에 싣지 않는다.
const REASONS = [
  [/not a git repository/i, "동기화 폴더가 git 저장소가 아닙니다."],
  [/author identity unknown|unable to auto-detect email|empty ident name/i, "git에 사용자 이름과 이메일이 없어 커밋하지 못했습니다. git config user.name·user.email을 정해 주세요."],
  [/no tracking information|no upstream branch|no configured push destination|no such remote|does not appear to be a git repository/i, "원격(origin)이나 추적 브랜치가 없습니다. 동기화 폴더에서 git으로 원격을 연결하고 push -u로 추적 브랜치를 한 번 정해 주세요."],
  [/authentication failed|could not read (username|password)|terminal prompts disabled|permission denied|access rights|invalid (username|credentials)|access denied/i, "원격 인증에 실패했습니다. git의 자격 증명 관리자에 한 번 로그인해 두세요(Agora는 로그인 창을 띄우지 않습니다)."],
  [/unstaged changes|uncommitted changes|local changes would be overwritten/i, "동기화 폴더에 커밋하지 않은 다른 변경이 있어 받지 못했습니다. 그 변경을 커밋하거나 되돌려 주세요."],
];
const CONFLICT = /could not apply|CONFLICT/i;
// 비어 있는 원격(첫 기기가 처음 올리기 전): 받을 것이 없을 뿐이라 올리기는 계속한다.
const EMPTY_REMOTE = /no such ref was fetched|couldn't find remote ref/;

function explain(error, stderr) {
  if (error.killed) return `git이 ${TIMEOUT_MS / 1000}초 안에 끝나지 않았습니다. 로그인 창이 필요한 상태일 수 있습니다.`;
  if (error.code === "ENOENT") return "git을 찾을 수 없습니다. git을 설치하거나 PATH를 확인해 주세요.";
  return REASONS.find(([pattern]) => pattern.test(stderr))?.[1] || `git이 실패했습니다(종료 코드 ${error.code}). 동기화 폴더에서 git으로 직접 확인해 주세요.`;
}

// 이 PC의 파일 이름 비교: Windows는 대소문자를 가리지 않는다.
const fold = process.platform === "win32" ? (text) => text.toLowerCase() : (text) => text;

// execFileImpl은 시험이 가짜 실행기를 넣는 자리다.
function createSyncGit(execFileImpl = execFile) {
  // 던지는 오류는 상태 줄에 쓸 글(message)이고, 종료 코드(code)와 git의 오류 글(stderr)을 함께 단다.
  const run = (folder, command) => new Promise((resolve, reject) => {
    execFileImpl("git", ["-C", folder, "--literal-pathspecs", ...command],
      { timeout: TIMEOUT_MS, maxBuffer: MAX_BYTES, windowsHide: true, encoding: "utf8", env: { ...process.env, ...ENV } },
      (error, stdout, stderr) => (error ? reject(Object.assign(new Error(explain(error, String(stderr || ""))), { code: error.code, killed: error.killed === true, stderr: String(stderr || "") })) : resolve(String(stdout))));
  });

  // 폴더가 저장소의 맨 위 폴더가 아니면(다른 저장소 안의 하위 폴더이면) 그 저장소에 커밋·올리기가 가지 않게 여기서 막는다.
  async function ensureTop(folder) {
    const [top, here] = await Promise.all([run(folder, COMMANDS.top).then((out) => fs.promises.realpath(out.trim())), fs.promises.realpath(folder)]);
    if (fold(top) !== fold(here)) throw new Error("동기화 폴더가 git 저장소의 맨 위 폴더가 아닙니다. 저장소의 맨 위 폴더를 동기화 폴더로 고르세요.");
  }

  // 자기 기기 파일의 바뀐 것을 커밋한다. 이번에 쓴 것만이 아니라 폴더에 있는 자기 파일 전부를 보므로, 전에 커밋하지 못한 것도 이때 나간다.
  async function commitOwn(folder, device, files) {
    if (!files.length) return;
    await run(folder, COMMANDS.add(files));
    const changed = await run(folder, COMMANDS.staged(files)).then(() => false, (error) => {
      if (error.code === 1) return true;
      throw error;
    });
    if (changed) await run(folder, COMMANDS.commit(device, files));
  }

  async function pull(folder) {
    try {
      await run(folder, COMMANDS.pull);
    } catch (error) {
      if (EMPTY_REMOTE.test(error.stderr)) return;
      // 리베이스가 충돌로 멈췄거나 시간 초과로 도중에 죽었으면 되돌린다. 그 밖의 실패에는 부르지 않는다(사용자가 직접 하던 리베이스를 건드리지 않는다).
      if (!CONFLICT.test(error.stderr) && !error.killed) throw error;
      await run(folder, COMMANDS.abort).catch(() => {});
      if (error.killed) throw error;
      throw new Error("받은 파일을 합치다 충돌이 나서 되돌렸습니다. 같은 기기 id를 두 곳에서 쓰고 있지 않은지 확인해 주세요.");
    }
  }

  return {
    // 읽기 전: 자기 파일의 못 올린 변경을 커밋해 두고 원격에서 받는다.
    async pull(folder, device, files) {
      await ensureTop(folder);
      await commitOwn(folder, device, files);
      await pull(folder);
    },
    // 쓴 뒤: 커밋하고, 받고, 올린다.
    async push(folder, device, files) {
      await ensureTop(folder);
      await commitOwn(folder, device, files);
      await pull(folder);
      await run(folder, COMMANDS.push);
    },
  };
}

module.exports = { createSyncGit };
