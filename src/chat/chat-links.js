"use strict";

// 답 속 링크 열기. 무엇을 열지 판정은 모두 여기(main)에서 한다: 렌더러가 보낸 문자열은 믿지 않는다.
// 경로 판정(드라이브 글자 절대 경로·realpath·보통 파일·확장자 이중 확인)의 틀은 CodePet src/chat/chat-local-links.js (0954842), MIT에서 가져왔다.

const fs = require("node:fs/promises");
const path = require("node:path");
const { fileURLToPath } = require("node:url");

// 기본 앱으로 여는 확장자: 문서와 그림. 매크로 문서(.docm·.xlsm·.pptm)·실행 파일·스크립트·바로 가기는 일부러 뺐다.
const OPENABLE = new Set([
  ".pdf", ".docx", ".xlsx", ".pptx", ".hwp", ".hwpx", ".md", ".txt", ".csv", ".json", ".html",
  ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".svg",
]);

// 렌더러가 보낸 file:// 주소를 이 컴퓨터의 경로로 바꾼다. 마크다운 토큰의 path는 file:///home/u/a.pdf에서 맨 앞 /가 떨어져
// 나가 POSIX에서 못 쓰므로, 주소를 그대로 받아 표준 함수가 풀게 한다(디코딩도 여기서). 다른 스킴·잘못된 인코딩은 거절한다.
function pathFromFileUrl(href) {
  try {
    return fileURLToPath(new URL(href));
  } catch {
    throw new Error("내 컴퓨터의 파일 경로만 열 수 있습니다.");
  }
}

// 로컬 절대 경로만 받는다. Windows에서는 드라이브 글자 경로뿐이라 UNC(\\서버\공유)·\\?\·C:상대경로가 모두 걸러진다.
function localPath(value) {
  const text = typeof value === "string" ? value : "";
  const ok = process.platform === "win32" ? /^[A-Za-z]:[\\/]/.test(text) : text.startsWith("/");
  if (!ok || text.includes("\0")) throw new Error("내 컴퓨터의 파일 경로만 열 수 있습니다.");
  return text;
}

function createChatLinks({ shell }) {
  async function openWeb(href) {
    let url = null;
    try {
      url = new URL(href);
    } catch {
      // 아래에서 같은 말로 거절한다.
    }
    if (url?.protocol !== "http:" && url?.protocol !== "https:") throw new Error("http·https 주소만 열 수 있습니다.");
    await shell.openExternal(url.href);
  }

  // 문서·그림은 기본 앱으로 열고, 열 수 없는 종류는 폴더에서 보여 주기만 한다.
  async function openFile(href) {
    const given = localPath(pathFromFileUrl(href));
    const fail = (error) => {
      throw new Error(["ENOENT", "ENOTDIR"].includes(error.code) ? "파일을 찾을 수 없습니다." : "파일에 접근할 수 없습니다.");
    };
    const real = await fs.realpath(given).catch(fail);
    // 연결된 네트워크 드라이브는 realpath가 UNC로 풀리므로, 실제 경로가 UNC면 열지 않는다.
    localPath(real);
    const stat = await fs.stat(real).catch(fail);
    if (!stat.isFile()) throw new Error("일반 파일만 열 수 있습니다.");
    // 이름이 문서여도 실제 파일(심볼릭 링크 대상)이 문서가 아니면 열지 않는다.
    if (OPENABLE.has(path.extname(given).toLowerCase()) && OPENABLE.has(path.extname(real).toLowerCase())) {
      if (await shell.openPath(real)) throw new Error("기본 앱에서 이 파일을 열 수 없습니다.");
      return;
    }
    shell.showItemInFolder(real);
  }

  return { openWeb, openFile };
}

module.exports = { createChatLinks };
