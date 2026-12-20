"use strict";

// 0-4(docs/design/AGORA_PLAN_2026-11-22_STRUCTURE.md): 큰 파일이 다시 커지지 않게 src의 JS 파일마다 줄 수 상한을 둔다.
// 표에 있는 큰 파일은 2026-11-22의 줄 수가 상한이고, 나머지 파일과 새 파일은 800줄이 상한이다.
// 큰 파일을 나눠 크게 줄였으면 상한도 함께 낮추고, 800줄 아래로 내려오면 표에서 뺀다.
// 상한을 올려야 하면 커밋 메시지에 이유를 적는다(나눌 자리를 찾는 것이 먼저다).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const DEFAULT_LIMIT = 800;
// 상한이 지금 줄 수보다 이만큼 넘게 크면 낮추라고 알린다.
const SLACK = 100;

const LIMITS = Object.freeze({
  "src/chat.js": 1075,
  "src/settings.js": 826,
});
// CSS는 기본 상한 없이 지금 줄 수로 못 박는다(chat.css 하나가 4천 줄을 넘는다). 늘리기 전에 나눌 자리를 찾는다.
const CSS_LIMITS = Object.freeze({
  "src/chat.css": 4136,
});

function sourceFiles(dir = path.join(ROOT, "src"), found = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "vendor") sourceFiles(full, found);
    } else if (entry.name.endsWith(".js")) {
      found.push(path.relative(ROOT, full).split(path.sep).join("/"));
    }
  }
  return found;
}

function lineCount(rel) {
  const text = fs.readFileSync(path.join(ROOT, rel), "utf8");
  return text.split("\n").length - (text.endsWith("\n") ? 1 : 0);
}

test("src의 JS 파일은 줄 수 상한을 넘지 않는다", () => {
  const over = [];
  for (const rel of sourceFiles()) {
    const limit = LIMITS[rel] ?? DEFAULT_LIMIT;
    const lines = lineCount(rel);
    if (lines > limit) over.push(rel + ": " + lines + "줄 > 상한 " + limit + "줄");
  }
  assert.deepEqual(over, [], "큰 파일은 나눠서 상한 안으로 줄이고, 새 파일은 " + DEFAULT_LIMIT + "줄 안에서 만듭니다.");
});

test("상한 표는 실제 파일과 맞고, 크게 줄어든 파일의 상한은 함께 낮춘다", () => {
  const stale = [];
  for (const [rel, limit] of Object.entries(LIMITS)) {
    if (!fs.existsSync(path.join(ROOT, rel))) {
      stale.push(rel + ": 파일이 없습니다. 표에서 지우세요.");
      continue;
    }
    const lines = lineCount(rel);
    if (lines <= DEFAULT_LIMIT) stale.push(rel + ": " + lines + "줄로 기본 상한 안에 들어왔습니다. 표에서 지우세요.");
    else if (limit - lines > SLACK) stale.push(rel + ": " + lines + "줄로 줄었습니다. 상한 " + limit + "줄을 낮추세요.");
  }
  assert.deepEqual(stale, []);
});

test("큰 CSS 파일은 줄 수 상한을 넘지 않고, 줄어들면 상한도 함께 낮춘다", () => {
  const problems = [];
  for (const [rel, limit] of Object.entries(CSS_LIMITS)) {
    const lines = lineCount(rel);
    if (lines > limit) problems.push(rel + ": " + lines + "줄 > 상한 " + limit + "줄");
    else if (limit - lines > SLACK) problems.push(rel + ": " + lines + "줄로 줄었습니다. 상한 " + limit + "줄을 낮추세요.");
  }
  assert.deepEqual(problems, []);
});
