"use strict";

// 기억의 작업 증거(6-2b): 기억을 저장할 때 그 차례에 관찰된 변경 파일과 그때의 HEAD를 레코드 출처(source.work = { head, files })에 붙이고,
// 기억을 고를 때 그 파일들이 그 HEAD 뒤 바뀌었는지 git(workspace-git.js)으로 읽는다. 기억을 지우거나 신뢰를 바꾸지는 않고, 표시만 한다.
// 선택 기능(memoryWorkEvidence)이 꺼져 있으면 아무도 이 파일을 불러오지 않는다(project-memory.js가 켜졌을 때만 require한다).
const path = require("node:path");

const MAX_FILES = 10;
// 텔레메트리가 모으는 변경 파일의 상한(chat-run-telemetry.js MAX_CHANGED_FILES). 커밋 전 변경이 있는 파일은 빠지므로 그보다 넉넉히 묻는다.
const MAX_TARGETS = 30;
const CHECK_MS = 200;
const HEAD = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

const isRelative = (file) => typeof file === "string" && file.length > 0 && file.length <= 180 && !file.includes("\0")
  && !file.split("/").includes("..") && !path.posix.isAbsolute(file) && !path.win32.isAbsolute(file);

// 레코드에서 읽은 칸은 믿지 않는다(로그를 사람이 고쳤을 수 있고, git 인자로 가므로 HEAD는 16진수만 받는다). 모양이 틀리면 null이다.
function cleanWork(work) {
  if (typeof work?.head !== "string" || !HEAD.test(work.head) || !Array.isArray(work.files)) return null;
  const files = work.files.filter(isRelative).slice(0, MAX_FILES);
  return files.length ? { head: work.head, files } : null;
}

const within = (promise, ms) => {
  let timer;
  return Promise.race([promise, new Promise((resolve) => { timer = setTimeout(resolve, ms, null); })]).finally(() => clearTimeout(timer));
};

// git은 createWorkspaceGit()의 것이다. 아래 둘은 던지지 않는다: 확인하지 못하면 붙이지도, 표시하지도 않는다.
function createWorkEvidence(git) {
  // 저장할 때: 이 차례에 관찰된 변경 파일(changedFiles, 작업 폴더 기준 또는 절대 경로)에서 { head, files } 또는 null.
  async function capture(workspace, changedFiles) {
    if (!workspace || !Array.isArray(changedFiles)) return null;
    const targets = changedFiles.filter((file) => typeof file === "string" && file).slice(0, MAX_TARGETS);
    if (!targets.length) return null;
    try {
      return cleanWork(await git.workHead(workspace, targets, MAX_FILES));
    } catch {
      return null;
    }
  }

  // 고를 때: records 가운데 그 파일이 그 HEAD 뒤 바뀐 것의 id 집합. 같은 HEAD·같은 파일 묶음은 git을 한 번만 묻는다(한 번의 고르기 동안).
  // git이 없거나, HEAD가 사라졌거나(리베이스 등), 0.2초 안에 다 끝나지 않으면 모두 바뀌지 않은 것으로 친다(그 턴은 표시 없이 지나간다).
  async function changedIds(workspace, records) {
    const groups = new Map();
    for (const record of workspace ? records : []) {
      const work = cleanWork(record.source?.work);
      if (!work) continue;
      const key = [work.head, ...work.files].join("\0");
      if (!groups.has(key)) groups.set(key, { work, ids: [] });
      groups.get(key).ids.push(record.id);
    }
    if (!groups.size) return new Set();
    const list = [...groups.values()];
    // ponytail: 묶음마다 git을 따로 묻는다(묶음 수 × 2회). 고르기는 기억이 6건 안이라 괜찮지만, 기억 탭에서 증거가 모두 다른 기억이 많으면 한꺼번에 많이 띄운다. 문제가 되면 HEAD별로 파일을 합쳐 status를 한 번만 묻는다.
    const answers = await within(Promise.all(list.map(({ work }) => git.workChanged(workspace, work, CHECK_MS).catch(() => false))), CHECK_MS);
    return new Set(answers ? list.flatMap(({ ids }, index) => (answers[index] ? ids : [])) : []);
  }

  return { capture, changedIds };
}

module.exports = { createWorkEvidence };
