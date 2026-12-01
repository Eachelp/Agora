"use strict";
// 창의 renderer에게 메시지를 보낼 때, 문서가 아직 실리는 중이면 다 실린 뒤에 보낸다.
// ready-to-show는 문서 끝의 스크립트가 듣기 시작하기 전에 올 수 있어(2026-12-01 스모크: ready-to-show 6036ms,
// dom-ready 6392ms), 그때 보낸 메시지는 사라진다. getValue는 보내는 순간에 읽어 그 사이 바뀐 마지막 요청을 보낸다.
function sendWhenLoaded(webContents, channel, getValue) {
  const send = () => {
    if (!webContents.isDestroyed()) webContents.send(channel, getValue());
  };
  if (webContents.isLoading()) webContents.once("did-finish-load", send);
  else send();
}

module.exports = { sendWhenLoaded };
