"use strict";
// Gemini(@agy)의 API 모드가 프로젝트 워크스페이스를 읽을 때 쓰는 도구.
//
// 구독 CLI는 자기 파일 도구로 작업 폴더를 읽지만, API로 부르는 참여자에게는 그런 도구가 없다.
// 그래서 같은 범위(프로젝트 워크스페이스)를 지키는 읽기 도구를 여기서 만든다. 쓰기 도구는 없다 —
// 파일 수정은 Claude·Codex가 맡는다. 아틀리에(AIG/atelier/src/chat/project-file-tools.js)에서
// 옮기며 청사진 쓰기·원자료 가림·문서 추출을 뺐다.
//
// 경계는 실제 경로로 판정한다. 경로 문자열만 보면 심볼릭 링크로 빠져나갈 수 있다.
const fs = require("node:fs");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");

// 한 번의 응답에 다 실을 수 없으니 나눠 읽게 한다. 모델이 offset으로 이어 읽는다.
const MAX_LIST_ENTRIES = 500;
const MAX_READ_CHARS = 60000;
const MAX_SEARCH_HITS = 50;
const MAX_SEARCH_FILES = 5000;
const MAX_SEARCHABLE_BYTES = 2 * 1024 * 1024;

// 훑지 않는 폴더. 양이 많고 대화에서 읽을 일이 드물다.
const SKIP_DIRS = new Set([
  ".git", "node_modules", "__pycache__", ".venv", "venv", "dist", "build", "out", ".next", "coverage", ".cache",
]);

// 본문을 글자로 읽을 수 있는 확장자.
const TEXT_EXTENSIONS = new Set([
  ".md", ".txt", ".yaml", ".yml", ".json", ".jsonc", ".jsonl", ".csv", ".tsv", ".toml", ".ini", ".cfg", ".xml",
  ".html", ".htm", ".css", ".scss", ".sql", ".r", ".py", ".js", ".cjs", ".mjs", ".ts", ".tsx", ".jsx", ".vue",
  ".svelte", ".go", ".rs", ".java", ".kt", ".swift", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".rb", ".php",
  ".sh", ".ps1", ".psm1", ".bat", ".cmd", ".svg", ".gitignore", ".gitattributes", ".editorconfig", ".lock",
]);
// 확장자 없이도 글자인 이름.
const TEXT_NAMES = new Set(["dockerfile", "makefile", "license", "readme", "procfile"]);

// 비밀이 들어 있을 만한 파일은 본문을 보내지 않는다. 읽은 내용은 Google 서버로 나간다.
function isSecretName(name) {
  const lower = name.toLowerCase();
  return lower === ".env" || lower.startsWith(".env.") || /\.(pem|key|p12|pfx)$/.test(lower)
    || lower === ".npmrc" || lower === ".netrc" || lower === "credentials.json" || lower.endsWith(".credentials.json");
}

class ToolError extends Error {}

function isInside(target, parent) {
  const key = (value) => (process.platform === "win32" ? value.toLowerCase() : value);
  return key(target) === key(parent) || key(target).startsWith(key(parent) + path.sep);
}

// 앞에서부터 조금씩 읽어 [start, start + limit) 글자만 남긴다. 큰 파일을 통째로 올리지 않는다.
function readTextWindow(file, start, limit) {
  const fd = fs.openSync(file, "r");
  try {
    const decoder = new StringDecoder("utf8");
    const chunk = Buffer.alloc(64 * 1024);
    let seen = 0;
    let text = "";
    const take = (piece) => {
      text += piece.slice(Math.max(0, start - seen), Math.max(0, start + limit + 1 - seen));
      seen += piece.length;
    };
    let bytes;
    while ((bytes = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      take(decoder.write(chunk.subarray(0, bytes)));
      if (seen > start + limit) {
        return { text: text.slice(0, limit), truncated: true, totalBytes: fs.fstatSync(fd).size };
      }
    }
    take(decoder.end());
    return { text: text.slice(0, limit), truncated: seen > start + limit, totalChars: seen };
  } finally {
    fs.closeSync(fd);
  }
}

// 루트 안의 실제 경로인지 확인한다.
function resolveInside(root, relative) {
  const raw = String(relative || "").trim();
  if (!raw) throw new ToolError("경로를 지정해 주세요.");
  if (path.isAbsolute(raw)) throw new ToolError("워크스페이스 안의 상대 경로만 쓸 수 있습니다.");
  const realRoot = fs.realpathSync.native(root);
  let real;
  try {
    real = fs.realpathSync.native(path.resolve(root, raw));
  } catch {
    throw new ToolError(`파일을 찾지 못했습니다: ${raw}`);
  }
  if (!isInside(real, realRoot)) throw new ToolError("워크스페이스 밖은 읽을 수 없습니다.");
  return { absolute: real, relative: path.relative(realRoot, real).split(path.sep).join("/") };
}

function isTextFile(file) {
  const base = path.basename(file).toLowerCase();
  return TEXT_EXTENSIONS.has(path.extname(base)) || TEXT_EXTENSIONS.has(base) || TEXT_NAMES.has(base);
}

// 폴더를 훑는다. 심볼릭 링크는 따라가지 않는다.
function walk(root, start, limit) {
  const entries = [];
  const queue = [start];
  while (queue.length && entries.length < limit) {
    const dir = queue.shift();
    let names = [];
    try {
      names = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const name of names) {
      if (entries.length >= limit) break;
      if (name.isSymbolicLink()) continue;
      const full = path.join(dir, name.name);
      if (name.isDirectory()) {
        if (!SKIP_DIRS.has(name.name)) queue.push(full);
        continue;
      }
      if (!name.isFile()) continue;
      let size = null;
      try {
        size = fs.statSync(full).size;
      } catch {
        size = null;
      }
      entries.push({
        path: path.relative(root, full).split(path.sep).join("/"),
        bytes: size,
        readable: isSecretName(name.name) ? "secret" : (isTextFile(full) ? "text" : "binary"),
      });
    }
  }
  return entries;
}

function createWorkspaceFileTools(options = {}) {
  const root = path.resolve(options.root || "");

  function startDir(directory) {
    return directory === "." || !directory
      ? { absolute: fs.realpathSync.native(root), relative: "" }
      : resolveInside(root, directory);
  }

  function listFiles({ directory = "." } = {}) {
    const target = startDir(directory);
    const files = walk(fs.realpathSync.native(root), target.absolute, MAX_LIST_ENTRIES + 1);
    const truncated = files.length > MAX_LIST_ENTRIES;
    return {
      directory: target.relative || ".",
      files: files.slice(0, MAX_LIST_ENTRIES),
      truncated,
      ...(truncated ? { note: `파일이 ${MAX_LIST_ENTRIES}개를 넘어 일부만 보여 줍니다. 하위 폴더를 지정해 좁혀 주세요.` } : {}),
    };
  }

  function readFile({ file, offset = 0 } = {}) {
    const target = resolveInside(root, file);
    if (isSecretName(path.basename(target.absolute))) {
      throw new ToolError(`비밀값이 들어 있을 수 있는 파일이라 본문을 보내지 않습니다: ${target.relative}`);
    }
    if (!isTextFile(target.absolute)) throw new ToolError(`글자로 읽을 수 없는 파일입니다: ${target.relative}`);
    const start = Math.max(0, Number(offset) || 0);
    return { file: target.relative, offset: start, ...readTextWindow(target.absolute, start, MAX_READ_CHARS) };
  }

  function searchFiles({ query, directory = "." } = {}) {
    const needle = String(query || "").trim();
    if (!needle) throw new ToolError("찾을 말을 지정해 주세요.");
    const target = startDir(directory);
    const realRoot = fs.realpathSync.native(root);
    const hits = [];
    // 하나 더 훑어 한도에 걸렸는지 안다. 걸렸으면 끝까지 찾지 못한 것이니 truncated로 알린다.
    const entries = walk(realRoot, target.absolute, MAX_SEARCH_FILES + 1);
    const walkCut = entries.length > MAX_SEARCH_FILES;
    for (const entry of entries.slice(0, MAX_SEARCH_FILES)) {
      if (hits.length >= MAX_SEARCH_HITS) break;
      if (entry.readable !== "text") continue;
      if (entry.bytes != null && entry.bytes > MAX_SEARCHABLE_BYTES) continue;
      let body = "";
      try {
        body = fs.readFileSync(path.join(realRoot, entry.path), "utf8");
      } catch {
        continue;
      }
      const lines = body.split(/\r?\n/);
      for (let index = 0; index < lines.length && hits.length < MAX_SEARCH_HITS; index += 1) {
        if (!lines[index].includes(needle)) continue;
        hits.push({ file: entry.path, line: index + 1, text: lines[index].trim().slice(0, 300) });
      }
    }
    return { query: needle, hits, truncated: hits.length >= MAX_SEARCH_HITS || walkCut };
  }

  return { listFiles, readFile, searchFiles };
}

module.exports = {
  MAX_LIST_ENTRIES, MAX_READ_CHARS, MAX_SEARCH_HITS, ToolError, createWorkspaceFileTools, isSecretName, resolveInside,
};
