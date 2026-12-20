const fs = require("node:fs");
const path = require("node:path");
const { defaultAgoraHome } = require("../app-paths");

const MAX_RULES_CHARS = 4000;

let rulesWriteSeq = 0;

// 규칙 파일은 통째로 교체되는 유일한 파일이라, 도중에 앱/PC가 꺼지면
// writeFileSync가 비운 상태에서 끝나 내용을 통째로 잃을 수 있습니다.
// 같은 디렉터리의 임시 파일에 먼저 쓴 뒤 rename해 이 문제를 막습니다.
function writeTextAtomic(filePath, text) {
  const dir = path.dirname(filePath);
  rulesWriteSeq += 1;
  const tmpPath = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${rulesWriteSeq}.tmp`);
  fs.writeFileSync(tmpPath, text, "utf8");
  fs.renameSync(tmpPath, filePath);
}

function validProjectId(value) {
  const id = String(value || "").trim();
  return /^[a-z0-9_-]{1,120}$/i.test(id) ? id : null;
}

// Memory Bank(<id>.md)는 옛 버전이 쓰던 파일이다. 지금은 쓰는 입구가 없고, 읽기(내장 기억이 한 번 들여옴)·규칙 파일·삭제만 한다.
class MemoryStore {
  constructor(options = {}) {
    this.root = options.root || defaultAgoraHome(options.env);
    this.now = options.now || (() => Date.now());
    this.initialized = false;
  }

  memoryRoot() {
    return path.join(this.root, "memory");
  }

  projectPath(projectId) {
    const id = validProjectId(projectId);
    return id ? path.join(this.memoryRoot(), `${id}.md`) : null;
  }

  rulesPath(projectId) {
    const id = validProjectId(projectId);
    return id ? path.join(this.memoryRoot(), `${id}.rules.md`) : null;
  }

  rulesHistoryPath(projectId) {
    const id = validProjectId(projectId);
    return id ? path.join(this.memoryRoot(), `${id}.rules-history.md`) : null;
  }

  init() {
    if (!this.initialized) {
      fs.mkdirSync(this.memoryRoot(), { recursive: true });
      this.initialized = true;
    }
    return this;
  }

  read(projectId) {
    const filePath = this.projectPath(projectId);
    if (!filePath) return "";
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch {
      return "";
    }
  }

  readRules(projectId) {
    const filePath = this.rulesPath(projectId);
    if (!filePath) return "";
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch {
      return "";
    }
  }

  readRulesHistory(projectId) {
    const filePath = this.rulesHistoryPath(projectId);
    if (!filePath) return "";
    try {
      return fs.readFileSync(filePath, "utf8");
    } catch {
      return "";
    }
  }

  saveRules(projectId, content) {
    const filePath = this.rulesPath(projectId);
    if (!filePath) return { changed: false, rules: "" };
    const next = String(content || "").trim().slice(0, MAX_RULES_CHARS);
    const current = this.readRules(projectId).trim();
    if (current === next) return { changed: false, rules: current };
    this.init();
    if (current) {
      const historyPath = this.rulesHistoryPath(projectId);
      const entry = `## 이전 규칙\n<!-- agora-rules-history: ${new Date(this.now()).toISOString()} -->\n\n${current}\n\n`;
      fs.appendFileSync(historyPath, entry, "utf8");
    }
    // 임시 파일에 쓴 뒤 rename: 저장 도중 앱/PC가 꺼져도 규칙이
    // 비워지거나 잘리지 않고 이전 상태 그대로 남습니다.
    writeTextAtomic(filePath, next);
    return { changed: true, rules: next };
  }

  // 프로젝트를 지울 때 남는 메모리·규칙·규칙 이력 파일을 함께 정리합니다.
  // 정리하지 않으면 화면에서 접근할 수 없는 파일이 디스크에 계속 쌓입니다.
  deleteProject(projectId) {
    const targets = [
      this.projectPath(projectId),
      this.rulesPath(projectId),
      this.rulesHistoryPath(projectId),
    ].filter(Boolean);
    if (targets.length === 0) return false;
    let removed = false;
    for (const filePath of targets) {
      try {
        if (fs.existsSync(filePath)) {
          fs.rmSync(filePath, { force: true });
          removed = true;
        }
      } catch {
        // 파일 하나가 잠겨 있어도 나머지 정리는 계속 진행합니다.
      }
    }
    return removed;
  }
}

module.exports = {
  MemoryStore,
  MAX_RULES_CHARS,
  validProjectId,
};
