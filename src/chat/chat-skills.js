// 출처: CodePet src/chat/chat-skills.js (0954842), MIT. 번역 함수·id 해시·다시 읽기 검증을 떼고, 같은 이름은 하나만 두도록 바꿨다.
//
// Claude Code·Codex·Antigravity는 스킬을 <폴더>/SKILL.md로 둔다(머리말에 name·description, 본문은 지침).
// 입력창에서 $이름으로 고른 스킬의 지침을 그 메시지에 붙여 어느 참가자에게든 건넨다. 파일은 읽기만 한다.

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { maskNonCallingText } = require("./chat-mention");

const MAX_SKILLS = 600;
const MAX_DEPTH = 4;
// 한 번 찾을 때 열어 보는 폴더 수의 상한. 큰 링크 폴더나 SKILL.md 없는 폴더 더미를 따라가도 main이 동기로 오래 멈추지 않게 한다.
const MAX_DIRS = 2000;
// 스킬 하나의 본문 상한. 붙인 스킬은 그 메시지가 대화 창에 있는 동안 매 차례 프롬프트에 실리므로 넘치면 앞부분만 넣는다.
const MAX_SKILL_BYTES = 48 * 1024;
const MAX_SKILLS_PER_MESSAGE = 4;
const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".venv"]);
const SKILL_TOKEN = /(^|[\s([{])\$([\p{L}\p{N}_][\p{L}\p{N}_:.-]*)/gu;
const PROVIDER_LABELS = { claude: "Claude Code", codex: "Codex", agy: "Antigravity" };

// 각 CLI가 스킬을 찾는 곳. 사용자 폴더를 먼저, 그다음 방의 작업 폴더. 같은 이름이면 먼저 찾은 것이 쓰인다(Claude → Codex → AGY).
function skillRoots({ env, home, workspace }) {
  const claude = env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");
  const codex = env.CODEX_HOME || path.join(home, ".codex");
  const agents = path.join(home, ".agents");
  const gemini = path.join(home, ".gemini");
  const roots = [
    { provider: "claude", scope: "user", dir: path.join(claude, "skills") },
    { provider: "claude", scope: "plugin", dir: path.join(claude, "plugins", "cache"), depth: 6 },
    { provider: "codex", scope: "user", dir: path.join(codex, "skills") },
    { provider: "codex", scope: "user", dir: path.join(agents, "skills") },
    { provider: "codex", scope: "plugin", dir: path.join(codex, "plugins", "cache"), depth: 6 },
    { provider: "agy", scope: "user", dir: path.join(gemini, "skills") },
    { provider: "agy", scope: "user", dir: path.join(gemini, "antigravity", "skills") },
    { provider: "agy", scope: "builtin", dir: path.join(gemini, "antigravity", "builtin", "skills") },
  ];
  if (workspace) {
    roots.push(
      { provider: "claude", scope: "project", dir: path.join(workspace, ".claude", "skills") },
      { provider: "codex", scope: "project", dir: path.join(workspace, ".agents", "skills") },
      { provider: "codex", scope: "project", dir: path.join(workspace, ".codex", "skills") },
      { provider: "agy", scope: "project", dir: path.join(workspace, ".gemini", "skills") },
      { provider: "agy", scope: "project", dir: path.join(workspace, ".agent", "skills") },
    );
  }
  return roots;
}

function unquote(value) {
  const text = String(value || "").trim();
  if ((text.startsWith("\"") && text.endsWith("\"")) || (text.startsWith("'") && text.endsWith("'"))) {
    return text.slice(1, -1).replace(/\\"/g, "\"").replace(/''/g, "'");
  }
  return text;
}

// 스킬에 필요한 두 키만 읽는 작은 읽개. 블록 스칼라(| 와 >)는 한 줄로 접는다.
function parseSkill(text) {
  const source = String(text || "").replace(/^﻿/, "").replace(/\r\n?/g, "\n");
  const match = source.match(/^---\n([\s\S]*?)\n---[ \t]*(?:\n|$)/);
  const meta = Object.create(null);
  if (match) {
    const lines = match[1].split("\n");
    for (let index = 0; index < lines.length; index += 1) {
      const field = lines[index].match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
      if (!field) continue;
      const [, key, rest] = field;
      if (/^[|>][+-]?$/.test(rest.trim())) {
        const block = [];
        while (index + 1 < lines.length && (/^\s+\S/.test(lines[index + 1]) || lines[index + 1].trim() === "")) {
          block.push(lines[index + 1].trim());
          index += 1;
        }
        meta[key] = block.join(" ").replace(/\s+/g, " ").trim();
      } else {
        meta[key] = unquote(rest);
      }
    }
  }
  return { name: meta.name || "", description: meta.description || "", body: match ? source.slice(match[0].length) : source };
}

// 스킬 폴더(SKILL.md가 든 폴더)를 찾는다. 심볼릭 링크·정션(npx skills가 만든다)도 따라가되, 링크가 가리키는 실제 폴더는
// 한 번만 본다(링크가 위쪽 폴더를 가리켜 맴도는 것을 막는다). realpath는 Windows에서 느려 링크에만 쓴다.
// scan은 { visited, dirs }: 링크로 본 실제 폴더와 지금까지 연 폴더 수(MAX_DIRS에서 멈춘다)를 뿌리들 사이에 함께 센다.
// SKILL.md 자체는 보통 파일이어야 한다: 작업 폴더는 저장소에서 오므로 링크로 다른 파일을 가리키게 해 둘 수 있다.
function findSkillFiles(dir, scan, maxDepth = MAX_DEPTH, depth = 0, found = []) {
  if (depth > maxDepth || found.length >= MAX_SKILLS || scan.dirs >= MAX_DIRS) return found;
  scan.dirs += 1;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return found; }
  if (depth > 0 && entries.some((entry) => entry.name === "SKILL.md" && entry.isFile())) {
    found.push(path.join(dir, "SKILL.md"));
    return found;
  }
  for (const entry of entries) {
    if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(".bucket")) continue;
    const child = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      try {
        const real = fs.realpathSync(child);
        if (scan.visited.has(real) || !fs.statSync(real).isDirectory()) continue;
        scan.visited.add(real);
      } catch { continue; }
    } else if (!entry.isDirectory()) {
      continue;
    }
    findSkillFiles(child, scan, maxDepth, depth + 1, found);
  }
  return found;
}

// 플러그인 스킬은 cache/<마켓>/<플러그인>/<버전>/skills/<스킬>/SKILL.md에 있고, Claude Code처럼 플러그인:스킬로 부른다.
function pluginName(root, file) {
  const parts = path.relative(root, file).split(path.sep);
  const skillsIndex = parts.lastIndexOf("skills");
  return skillsIndex >= 2 ? parts[skillsIndex - 2] : parts[1] || "";
}

function cleanName(value) {
  return String(value || "").trim().replace(/\s+/g, "-").replace(/[^\p{L}\p{N}_:.-]/gu, "");
}

// 앞쪽 limit 바이트만 읽는다. 보통 파일이 아니면(폴더·파이프) 던진다.
function readSkillFile(file, limit) {
  if (!fs.statSync(file).isFile()) throw new Error("스킬 파일이 보통 파일이 아닙니다.");
  const fd = fs.openSync(file, "r");
  try {
    const buffer = Buffer.alloc(limit + 1);
    const length = fs.readSync(fd, buffer, 0, buffer.length, 0);
    const truncated = length > limit;
    // 잘린 끝의 글자 반쪽은 버린다(stream).
    return { text: new TextDecoder().decode(buffer.subarray(0, Math.min(length, limit)), { stream: truncated }), truncated };
  } finally { fs.closeSync(fd); }
}

// 찾은 스킬 목록. 같은 이름(대소문자 무시)은 먼저 찾은 하나만 둔다: 목록과 $이름 풀이가 늘 같은 것을 가리키게.
function discoverSkills({ env = process.env, home = os.homedir(), workspace = null } = {}) {
  const skills = [];
  const names = new Set();
  const scan = { visited: new Set(), dirs: 0 };
  for (const root of skillRoots({ env, home, workspace })) {
    for (const file of findSkillFiles(root.dir, scan, root.depth)) {
      if (skills.length >= MAX_SKILLS) return skills;
      let parsed;
      try { parsed = parseSkill(readSkillFile(file, 8192).text); } catch { continue; }
      const base = cleanName(parsed.name) || cleanName(path.basename(path.dirname(file)));
      if (!base) continue;
      const name = root.scope === "plugin" && !base.includes(":") ? `${cleanName(pluginName(root.dir, file))}:${base}` : base;
      if (names.has(name.toLowerCase())) continue;
      names.add(name.toLowerCase());
      skills.push({ name, description: parsed.description.slice(0, 300), provider: root.provider, file });
    }
  }
  return skills;
}

// 화면에 보내는 목록 항목: 파일 경로는 main만 안다.
function publicSkill({ name, description, provider }) {
  return { name, description, provider };
}

// 프롬프트에 붙일 한 스킬의 블록. 읽지 못하면 null(그 스킬은 붙이지 않는다).
function skillBlock(skill) {
  let real;
  let read;
  try {
    real = fs.realpathSync(skill.file);
    read = readSkillFile(real, MAX_SKILL_BYTES);
  } catch { return null; }
  const { body, description } = parseSkill(read.text);
  return [
    `=== 사용자가 지정한 스킬: $${skill.name} (${PROVIDER_LABELS[skill.provider] || skill.provider} 스킬) ===`,
    `스킬 폴더: ${path.dirname(real)}`,
    "이번 요청에 이 스킬의 지침을 적용하세요. 지침에 나오는 상대 경로는 스킬 폴더 기준입니다. 다른 CLI용 스킬이라 지금 없는 도구나 현재 권한으로 할 수 없는 단계가 있으면, 할 수 있는 만큼 대신하고 건너뛴 단계를 답에 알려 주세요.",
    ...(description ? [`설명: ${description}`] : []),
    body.trim(),
    ...(read.truncated ? ["[스킬 본문이 길어 앞부분만 넣었습니다. 나머지는 스킬 폴더의 SKILL.md를 직접 읽으세요.]"] : []),
    "=== 스킬 끝 ===",
  ].join("\n");
}

// 글 속 $이름(코드 안은 호출이 아니다. $5 같은 숫자도 아니다)을 부른 순서대로, 중복 없이.
function skillNamesIn(text) {
  const names = [];
  for (const match of maskNonCallingText(text).matchAll(SKILL_TOKEN)) {
    const name = match[2].replace(/[.:]+$/, "").toLowerCase();
    if (!/^\d+(?:\.\d+)?$/.test(name) && !names.includes(name)) names.push(name);
  }
  return names;
}

// 보낼 글에서 부른 스킬을 찾아 읽는다: [{ name, provider, scope, block }]. $이름이 없으면 폴더를 열지 않는다.
function attachSkills(text, options) {
  const names = skillNamesIn(text);
  if (names.length === 0) return [];
  const known = discoverSkills(options);
  const attached = [];
  for (const name of names) {
    const skill = known.find((entry) => entry.name.toLowerCase() === name);
    const block = skill && skillBlock(skill);
    if (block) attached.push({ ...publicSkill(skill), block });
    if (attached.length >= MAX_SKILLS_PER_MESSAGE) break;
  }
  return attached;
}

module.exports = { discoverSkills, publicSkill, attachSkills };
