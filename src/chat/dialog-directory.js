"use strict";

const path = require("node:path");

// Electron 43부터 열기 대화 상자는 defaultPath가 없으면 늘 다운로드 폴더에서 열린다(OS가 마지막 폴더를 기억해 주지 않는다).
// 앱을 켜 둔 동안만이라도 마지막으로 고른 곳이 든 폴더에서 열리게 한다. 앱을 다시 켜면 다운로드 폴더에서 시작한다.
function rememberLastDirectory(dialog) {
  let lastDirectory;
  return {
    async showOpenDialog(parent, options) {
      const result = await dialog.showOpenDialog(parent, lastDirectory ? { defaultPath: lastDirectory, ...options } : options);
      const picked = result.filePaths?.[0];
      if (!result.canceled && picked) lastDirectory = path.dirname(picked);
      return result;
    },
    // 저장 창은 받은 그대로 넘긴다(내보내기가 기본 파일 이름만 준다).
    showSaveDialog: (parent, options) => dialog.showSaveDialog(parent, options),
  };
}

module.exports = { rememberLastDirectory };
