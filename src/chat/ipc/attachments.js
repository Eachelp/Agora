"use strict";

// 첨부 파일: 보내기 전 보류 목록, 쓰지 않는 사본 정리, 화면에 보낼 첨부 정보,
// 프롬프트에 붙이는 첨부 안내 줄.
// ctx는 createChatFeature(chat-ipc.js)가 넘기는 공용 상태와 함수다. let 상태는 접근자라 늘 지금 값을 읽는다.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { INLINE_TEXT_LIMIT } = require("../chat-argv");
const { readInlineText, importAttachment, MAX_FILE_BYTES } = require("../chat-attachments");

// 한 번에 들일 수 있는 첨부 수. 넘는 것은 빼고 이유를 알린다.
const MAX_FILES_PER_ADD = 10;
function tooManyFilesError(count) {
  return { name: "첨부 제한", error: `한 번에 최대 ${MAX_FILES_PER_ADD}개까지 첨부할 수 있습니다. (${count - MAX_FILES_PER_ADD}개 제외)` };
}

// 입력창에 붙여 넣은 그림(클립보드의 캡처처럼 파일 경로가 없는 그림)의 형식과 저장할 확장자.
const PASTED_IMAGE_EXTENSIONS = Object.freeze({
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/bmp": "bmp",
});

// 붙여 넣은 그림의 이름: 캡처-20261122-153012.png(한 번에 여럿이면 -2, -3 …을 붙인다).
function pastedImageName(date, index, extension) {
  const pad = (value) => String(value).padStart(2, "0");
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `캡처-${stamp}${index > 0 ? `-${index + 1}` : ""}.${extension}`;
}

// renderer로 보내는 첨부 레코드: 원본 경로/저장 경로는 제외합니다.
// fileName은 내용 해시라 경로 정보가 없지만, 뷰에서는 쓰지 않습니다.
function publicAttachment(record) {
  return {
    id: record.id,
    name: record.name,
    mime: record.mime,
    kind: record.kind,
    size: record.size,
  };
}

function attachmentContextLines({ attachments, deliveries, attachmentsDir }) {
  const lines = [];
  for (let index = 0; index < attachments.length; index += 1) {
    const attachment = attachments[index];
    const delivery = deliveries[index];
    if (!delivery) continue;
    if (delivery.method === "inline") {
      const text = readInlineText({
        attachmentsDir,
        fileName: attachment.fileName,
        limit: INLINE_TEXT_LIMIT,
      });
      if (text !== null) {
        lines.push(`=== 첨부 파일: ${attachment.name} ===`);
        lines.push(text);
        lines.push("=== 첨부 끝 ===");
      } else {
        delivery.method = "unsupported";
      }
    } else if (delivery.method === "path") {
      lines.push(
        `첨부 파일 "${attachment.name}" 경로: ${path.join(attachmentsDir, attachment.fileName)} (읽기 도구로 열 수 있습니다)`
      );
    } else if (delivery.method === "native-image") {
      lines.push(`(이미지 "${attachment.name}"가 함께 전달되었습니다.)`);
    } else if (delivery.method === "unsupported") {
      lines.push(`(첨부 "${attachment.name}"는 이 에이전트로 전달할 수 없었습니다.)`);
    }
  }
  return lines;
}

// 앞선 메시지에 붙었던 파일의 경로 안내. 대화 기록에는 이름만 남아, 새로 시작한 실행은 지난 첨부를 다시 열 수 없다.
// 많으면 최근 것만 적고, 사본이 없어진 파일은 뺀다. 이번 차례에 넘기는 파일은 방이 이미 뺐다(response-turn.js turnRunRequest).
const MAX_EARLIER_ATTACHMENTS = 10;
function earlierAttachmentLines({ earlier, attachmentsDir }) {
  const byFile = new Map();
  for (const attachment of earlier) {
    if (!attachment.fileName) continue;
    // 같은 파일을 다시 붙였으면 나중 자리로 옮긴다.
    byFile.delete(attachment.fileName);
    byFile.set(attachment.fileName, attachment);
  }
  const files = [...byFile.values()]
    .map(({ name, fileName }) => ({ name, path: path.join(attachmentsDir, fileName) }))
    .filter((file) => fs.existsSync(file.path))
    .slice(-MAX_EARLIER_ATTACHMENTS);
  if (files.length === 0) return [];
  return [
    "앞선 메시지에 첨부된 파일입니다. 이번 답에 필요할 때만 읽기 도구로 여세요.",
    ...files.map((file) => `- "${file.name}" 경로: ${file.path}`),
  ];
}

function createAttachmentHelpers(ctx) {
  function pendingFor(sessionId) {
    if (!ctx.pendingAttachments.has(sessionId)) {
      // 이 프로세스에서 이 대화의 보류 목록이 처음 만들어지는 순간입니다. 목록은 메모리에만 있어
      // 이전 실행이 보내지 않고 끝났다면 그때의 사본이 고아 파일로 남아 있으므로 지워 한도를 돌려줍니다.
      sweepOrphanAttachments(sessionId);
      ctx.pendingAttachments.set(sessionId, new Map());
    }
    return ctx.pendingAttachments.get(sessionId);
  }

  // transcript를 엄격하게 읽어 메시지 배열로 돌려줍니다. 저장소의 관대한 읽기(store.readMessages)는
  // 못 읽거나 깨진 줄을 조용히 건너뛰어 그 줄이 가리키던 첨부까지 '쓰지 않는 사본'으로 보이게 합니다 —
  // 여기서는 깨진 줄이 하나라도 있으면 그대로 던져, 부르는 쪽이 "모른다"를 "지운다"로 바꾸지 않게 합니다.
  function readTranscriptMessagesStrict(sessionId) {
    let raw = "";
    try {
      raw = fs.readFileSync(ctx.store.transcriptPath(sessionId), "utf8");
    } catch (error) {
      if (error?.code !== "ENOENT") throw error;
    }
    const messages = [];
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const event = JSON.parse(line);
      if (event?.kind === "message" && event.message) messages.push(event.message);
    }
    return messages;
  }

  // 보낸 메시지가 쓰지 않는 사본(보내지 않은 보류 첨부, 복사 도중 끊긴 .tmp)만 지웁니다.
  // 대화 기록을 읽지 못하면 보낸 첨부를 지울 수 있으니 아무것도 지우지 않습니다.
  function sweepOrphanAttachments(sessionId) {
    if (!ctx.ensureStore() || ctx.store.readOnly) return;
    try {
      const dir = ctx.store.attachmentsDir(sessionId);
      if (!fs.existsSync(dir)) return;
      const room = ctx.rooms.get(sessionId);
      const used = new Set();
      const messages = [...(room ? room.messages : []), ...readTranscriptMessagesStrict(sessionId)];
      for (const message of messages) {
        for (const attachment of message.attachments || []) used.add(attachment.fileName);
      }
      for (const name of fs.readdirSync(dir)) {
        if (used.has(name)) continue;
        try {
          fs.unlinkSync(path.join(dir, name));
        } catch (error) {
          console.error("[Agora] 보내지 않은 첨부 사본을 지우지 못했습니다:", name, error && (error.message || error));
        }
      }
    } catch (error) {
      console.error("[Agora] 보내지 않은 첨부 사본을 정리하지 못했습니다:", error && (error.message || error));
    }
  }

  // 세션 대화에 이미 저장된 첨부에서 id로 내부 레코드를 찾습니다(미리보기용).
  function findAttachmentRecord(sessionId, attachmentId) {
    const pending = pendingFor(sessionId).get(attachmentId);
    if (pending) return pending;
    const room = ctx.rooms.get(sessionId);
    const messages = room ? room.messages : ctx.ensureStore() ? ctx.store.readMessages(sessionId) : [];
    for (const message of messages) {
      for (const attachment of message.attachments || []) {
        if (attachment.id === attachmentId) return attachment;
      }
    }
    return null;
  }

  // 이미 보낸 메시지(대기 중인 턴 포함)가 같은 사본 파일을 쓰는지 확인합니다.
  // 사본 이름이 내용 해시라 같은 파일을 다시 붙이면 보낸 첨부와 같은 파일을 가리킵니다.
  function isAttachmentCopyInUse(sessionId, fileName) {
    const usesFile = (list) => list.some((message) =>
      (message.attachments || []).some((attachment) => attachment.fileName === fileName));
    const room = ctx.rooms.get(sessionId);
    if (room && usesFile(room.messages)) return true;
    if (!ctx.ensureStore()) return false;
    try {
      // room.messages는 세션을 열 때 store.readMessages(관대한 읽기)로 채워져 깨진 줄의 첨부를
      // 놓칠 수 있습니다 — transcript를 직접 엄격히 다시 봅니다.
      return usesFile(readTranscriptMessagesStrict(sessionId));
    } catch {
      // 못 읽거나 깨진 줄이 있으면 '쓰는 중'으로 보고 지우지 않습니다(fail-safe).
      return true;
    }
  }

  function importPaths(sessionId, filePaths) {
    const pending = pendingFor(sessionId);
    const attachments = [];
    const errors = [];
    let sessionBytes = ctx.store.sessionAttachmentsSize(sessionId);
    const sourceCount = filePaths.length;
    for (const filePath of filePaths.slice(0, MAX_FILES_PER_ADD)) {
      const result = importAttachment({
        sourcePath: filePath,
        attachmentsDir: ctx.store.attachmentsDir(sessionId),
        currentSessionBytes: sessionBytes,
      });
      if (result.ok) {
        sessionBytes += result.addedBytes;
        pending.set(result.attachment.id, result.attachment);
        attachments.push(publicAttachment(result.attachment));
      } else {
        errors.push({ name: path.basename(String(filePath)), error: result.error });
      }
    }
    if (sourceCount > MAX_FILES_PER_ADD) errors.push(tooManyFilesError(sourceCount));
    return {
      attachments,
      errors,
      pendingAttachments: [...pending.values()].map(publicAttachment),
    };
  }

  // 붙여 넣은 그림({ type, data })을 임시 폴더에 파일로 쓴 뒤 파일 첨부와 같은 길(importPaths)로 들인다. 실행 파일·방 용량 검사와
  // 사본 저장은 importPaths가 맡는다. 여기서는 그림 형식이 아니거나 내용이 빈 것을 거르고, 어차피 받지 못할 것(한 번에 10개를
  // 넘는 것, 20MiB를 넘는 것)은 임시 파일로 쓰기 전에 거른다. 임시 폴더는 늘 지우되, 지우지 못해도 이미 들인 첨부의 결과는 돌려준다.
  function importPastedImages(sessionId, images) {
    const now = new Date();
    const errors = [];
    const filePaths = [];
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-paste-"));
    try {
      images.slice(0, MAX_FILES_PER_ADD).forEach((image, index) => {
        // 형식 표에 직접 적힌 것만 받는다("constructor" 같은 물려받은 이름은 그림 형식이 아니다).
        const extension = Object.hasOwn(PASTED_IMAGE_EXTENSIONS, image?.type) ? PASTED_IMAGE_EXTENSIONS[image.type] : "";
        const data = image?.data;
        const name = pastedImageName(now, index, extension || "png");
        if (!extension || !ArrayBuffer.isView(data) || data.byteLength === 0) {
          errors.push({ name, error: "그림만 붙여 넣을 수 있습니다." });
          return;
        }
        if (data.byteLength > MAX_FILE_BYTES) {
          errors.push({ name, error: `파일이 너무 큽니다. (최대 ${Math.floor(MAX_FILE_BYTES / 1024 / 1024)}MiB)` });
          return;
        }
        const filePath = path.join(tempDir, name);
        fs.writeFileSync(filePath, Buffer.from(data.buffer, data.byteOffset, data.byteLength));
        filePaths.push(filePath);
      });
      const result = importPaths(sessionId, filePaths);
      const over = images.length > MAX_FILES_PER_ADD ? [tooManyFilesError(images.length)] : [];
      return { ...result, errors: [...errors, ...result.errors, ...over] };
    } finally {
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch (error) {
        console.warn("[Agora] 붙여 넣은 그림의 임시 폴더를 지우지 못했습니다:", tempDir, error && (error.message || error));
      }
    }
  }

  return { pendingFor, findAttachmentRecord, isAttachmentCopyInUse, importPaths, importPastedImages };
}

module.exports = { createAttachmentHelpers, publicAttachment, attachmentContextLines, earlierAttachmentLines };
