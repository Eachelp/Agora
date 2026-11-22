"use strict";

// Codex CLI(codex)에 관한 지식: 공급자 정의, CLI 후보 경로, 모델 목록 조회(app-server), 명령 인자, 출력(--json) 해석.
// 탐지 서비스(provider-capabilities.js), 명령 인자 조립(chat/chat-argv.js), 출력 해석기(chat/chat-events.js)가 가져다 쓴다.

const path = require("node:path");
const { spawn } = require("node:child_process");
const { parseJsonLine, truncateLabel, commandStarted, commandFinished } = require("./output-events");

// --- 공급자 정의 ---

// 모델/노력 옵션은 설치된 CLI --help에서 검증된 플래그에만 연결됩니다(codex 0.146: -m/--model, -c model_reasoning_effort=...).
const definition = Object.freeze({
  id: "codex",
  // 이름표는 도구가 아니라 대화 상대(모델 계열)로 적는다. 모델 드롭다운이 이미
  // "GPT-5.6-Sol"이라 "Codex"와 어긋났다. 설치·계정 문구는 실제 도구 이름인
  // Codex CLI를 그대로 쓴다 — 설치하는 것과 대화하는 것은 다르다.
  name: "GPT",
  color: "#10a37f",
  // 첫 별칭이 @ 자동완성 목록에 뜬다(chat.js의 mentionTargets). 새 이름을 앞에
  // 두되 옛 별칭을 남겨 @codex 습관과 저장된 대화 속 호출이 계속 동작하게 한다.
  aliases: Object.freeze(["gpt", "codex"]),
  command: "codex",
  installHint: "Codex CLI가 필요합니다. npm i -g @openai/codex 참고",
  installUrl: "https://developers.openai.com/codex/cli",
  authProbeArgs: Object.freeze(["login", "status"]),
  loginCommand: "codex login",
  // 모델 이름 목록은 CLI에서 열람할 수 없어 기본값 + 직접 입력만 제공합니다.
  models: Object.freeze(["default"]),
  // 모델별 노력은 app-server 탐색이 알려 주고(supportedReasoningEfforts), 이 목록은
  // 탐색이 실패했을 때 쓰는 대비책입니다. max·ultra는 최신 모델만 받는 단계라
  // 탐색이 되는 환경에서는 모델별 목록이 알아서 가립니다. 지원하지 않는 모델에
  // 넘어가도 Codex가 한 단계 낮춰 돌 뿐 실행이 실패하지는 않습니다.
  efforts: Object.freeze(["default", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]),
  allowCustomModel: false,
  modelCatalogProbe: "codex-app-server",
  supportsImages: "native",
  permissions: Object.freeze({
    chat: Object.freeze({ supported: true, enforcement: "sandbox" }),
    "workspace-read": Object.freeze({ supported: true, enforcement: "sandbox" }),
    "workspace-write": Object.freeze({ supported: true, enforcement: "sandbox" }),
  }),
});

// --- CLI 후보 경로 ---

function cliCandidates(platform, env, home) {
  const pathApi = platform === "win32" ? path.win32 : path.posix;
  if (platform === "win32") return [];
  return [
    pathApi.join(home, ".local", "bin", "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
  ];
}

// --- 모델 목록 조회 ---

function probeCodexModelCatalog(commandPath, needsShell, timeoutMs = 8000, deps = {}) {
  return new Promise((resolve) => {
    let child;
    let settled = false;
    let buffer = "";
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { child?.kill(); } catch { /* 이미 끝난 프로세스면 끌 것이 없다. */ }
      resolve(value);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    if (typeof timer.unref === "function") timer.unref();
    const spawnFn = deps.spawnFn || spawn;
    try {
      child = spawnFn(needsShell ? `"${commandPath}"` : commandPath, ["app-server", "--stdio"], {
        env: deps.env,
        shell: Boolean(needsShell),
        windowsHide: true,
        stdio: ["pipe", "pipe", "ignore"],
      });
    } catch {
      finish(null);
      return;
    }
    child.on("error", () => finish(null));
    child.on("close", () => finish(null));
    child.stdout.on("data", (chunk) => {
      buffer += String(chunk);
      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";
      for (const line of lines) {
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === 1 && message.result) {
          // C3 App Server client와 동일한 handshake: initialize 응답 후 initialized
          // notification을 먼저 보낸 뒤 model/list를 요청한다(BLOCKER 3).
          child.stdin.write(`${JSON.stringify({ method: "initialized" })}\n`);
          child.stdin.write(`${JSON.stringify({ id: 2, method: "model/list", params: { includeHidden: false, limit: 100 } })}\n`);
        }
        if (message.id === 2 && Array.isArray(message.result?.data)) {
          const modelOptions = message.result.data
            .filter((item) => !item.hidden && /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/.test(item.model))
            .map((item) => ({
              id: item.model,
              label: item.displayName || item.model,
              isDefault: Boolean(item.isDefault),
              efforts: (item.supportedReasoningEfforts || [])
                .map((entry) => entry.reasoningEffort)
                .filter((effort) => /^[A-Za-z0-9._-]+$/.test(effort)),
            }));
          finish(modelOptions.length > 0 ? modelOptions : null);
        }
      }
    });
    child.stdin.on("error", () => finish(null));
    child.stdin.write(`${JSON.stringify({
      id: 1,
      method: "initialize",
      params: { clientInfo: { name: "agora", version: "1.0.1" }, capabilities: { experimentalApi: true } },
    })}\n`);
  });
}

// --- 명령 인자 ---

function codexArgv({ permissionMode, workspace, model, effort, outputFile, imagePaths, autoApprove, extraDirs = [] }) {
  const argv = ["exec", "-", "--skip-git-repo-check", "--ephemeral", "--color", "never", "--json"];
  if (outputFile) argv.push("-o", outputFile);
  if (model) argv.push("--model", model);
  if (effort) argv.push("-c", `model_reasoning_effort=${effort}`);
  for (const imagePath of imagePaths) argv.push("--image", imagePath);

  if (permissionMode === "chat") {
    argv.push("--sandbox", "read-only");
    return argv;
  }
  if (permissionMode === "workspace-read") {
    argv.push("--sandbox", "read-only", "--cd", workspace);
    return argv;
  }
  if (autoApprove) argv.push("--dangerously-bypass-approvals-and-sandbox", "--cd", workspace);
  else argv.push("--sandbox", "workspace-write", "--cd", workspace);
  // 승인한 폴더는 샌드박스 안에서 쓰기를 더 연다(codex exec --add-dir).
  for (const dir of extraDirs) argv.push("--add-dir", dir);
  return argv;
}

// --- 출력 해석 ---

function parseCodexLine(line) {
  const event = parseJsonLine(line);
  if (!event || typeof event !== "object") return null;
  const item = event.item;
  if (typeof event.type === "string" && item && typeof item === "object") {
    if (event.type.startsWith("item.") && item.type === "agent_message" && item.text) {
      return event.type === "item.completed" ? { kind: "final", text: String(item.text) } : null;
    }
    if (item.type === "command_execution") {
      if (event.type === "item.started") return commandStarted(item.command);
      if (event.type === "item.completed") {
        return commandFinished({
          command: item.command,
          exitCode: item.exit_code ?? item.exitCode,
          stdout: item.aggregated_output ?? item.output ?? item.stdout,
          stderr: item.stderr,
        });
      }
      return null;
    }
    if (item.type === "reasoning") {
      return event.type === "item.started" ? { kind: "status", label: "생각 중" } : null;
    }
    if (item.type === "error") {
      return { kind: "error", message: truncateLabel(item.message || "실행 오류", 200) };
    }
    return null;
  }
  if (event.type === "error" && event.message) {
    return { kind: "error", message: truncateLabel(event.message, 200) };
  }
  if (event.type === "turn.failed" && event.error?.message) {
    return { kind: "error", message: truncateLabel(event.error.message, 200) };
  }
  const msg = event.msg;
  if (msg && typeof msg === "object") {
    if (msg.type === "agent_message" && msg.message) {
      return { kind: "final", text: String(msg.message) };
    }
    if (msg.type === "agent_reasoning") return { kind: "status", label: "생각 중" };
    if (msg.type === "exec_command_begin" && Array.isArray(msg.command)) {
      return commandStarted(msg.command);
    }
    if (msg.type === "exec_command_end" || msg.type === "exec_command_complete") {
      return commandFinished({
        command: msg.command,
        exitCode: msg.exit_code ?? msg.exitCode,
        stdout: msg.stdout ?? msg.output,
        stderr: msg.stderr,
      });
    }
    if (msg.type === "error" && msg.message) {
      return { kind: "error", message: truncateLabel(msg.message, 200) };
    }
    return null;
  }
  return null;
}

// 출력 해석기 조립(chat/chat-events.js)이 쓰는 설명. Codex 해석은 줄마다 독립이라 같은 함수를 쓰고, native id는 읽지 않는다.
const outputParser = Object.freeze({
  create: () => parseCodexLine,
});

module.exports = {
  definition,
  cliCandidates,
  probeCodexModelCatalog,
  codexArgv,
  parseCodexLine,
  outputParser,
};
