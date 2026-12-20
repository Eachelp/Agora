"use strict";

const crypto = require("node:crypto");
const path = require("node:path");

// 설정 창 일반 탭 "선택 기능" 구역의 설정 키: 기본값, 저장할 때의 검사, 화면에 보내는 값, 기능이 읽는 설정, 구역의 IPC.
// 기능마다 스위치 하나(기본 꺼짐)이고, 꺼진 기능의 코드는 불러오지 않는다: 켜진 기능을 쓰는 곳이 그때 require한다.
// 기능을 더할 때 손대는 곳(memorySync·browserPanel을 본보기로):
//   이 파일: DEFAULTS에 키, optionalPatch에 검사, 설정 읽기 함수(또는 스위치)를 더하고 optionalFeatureOptions에 잇는다.
//   설정 창: settings-optional.js의 표에 구역을 더한다.
//   IPC: chat-preload.js에 채널 이름·API를, src/chat/ipc/channels-*.js에 채널을 쓰고 chat-ipc.js의 registerIpcHandlers에 등록한다.
//     창과 함께 끝낼 일은 창을 닫을 때와 화면을 새로 실을 때, 앱과 함께 끝낼 일은 shutdown에 건다.
//   화면: src/renderer/ 패널 스크립트를 renderer/chat/shell.js(패널) 또는 memory.js(기억 탭)가 켜졌을 때만 싣는다.
//     패널 스위치는 main.js의 getAppearancePayload로 화면에 보낸다.
//   확인: scripts/smoke.js의 장면, test/optional-features.test.js와 그 기능의 ipc·ui 시험.

const DEFAULTS = Object.freeze({
  memoryEmbed: false,
  memoryEmbedUrl: "http://127.0.0.1:11434/v1/embeddings",
  memoryEmbedModel: "",
  memoryConsolidate: false,
  memoryConsolidateAgent: "",
  gitPanel: false,
  memoryWorkEvidence: false,
  commandRunner: false,
  browserPanel: false,
  memorySync: false,
  memorySyncFolder: "",
  memorySyncDevice: "",
  memorySyncGit: false,
});
const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);
const MODEL_CHARS = 200;
const LOCAL_ONLY = "임베딩 서버 주소는 localhost, 127.0.0.1, [::1]만 쓸 수 있습니다. 기억 본문이 이 PC 밖으로 나가지 않게 하려는 제한입니다.";
const NEED_MODEL = "뜻으로 기억 찾기를 쓰려면 임베딩 모델 이름을 입력하세요.";
// 정리 담당은 이 둘뿐이다. AGY는 목록에 없다(settings.json을 직접 고쳐도 읽을 때 걸러낸다).
const CONSOLIDATE_AGENTS = ["claude", "codex"];
const NEED_AGENT = "AI 기억 정리를 쓰려면 정리 담당(Claude 또는 Codex)을 고르세요.";
// 기기 id는 동기화 파일의 이름이 된다. 앱이 정하고(처음 켤 때) 이 모양이 아니면 settings.json을 직접 고친 것으로 보고 쓰지 않는다.
const DEVICE_ID = /^[0-9a-f]{8}$/;
const NEED_SYNC_FOR_GIT = "원격 git은 기억 동기화 폴더를 켠 뒤에 켤 수 있습니다.";
const NEED_SYNC_FOLDER = "기억 동기화를 쓰려면 동기화 폴더를 [폴더 고르기]로 고르세요(전체 경로).";

// 원격 서버는 이번 범위 밖이다. 저장할 때, 읽을 때, 연결 확인 때 모두 이 한 곳을 지난다.
function isLocalEmbedUrl(value) {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && LOCAL_HOSTS.has(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

// 설정 창에 보내는 값. 없거나 모양이 다른 칸은 기본값이다.
function optionalState(settings) {
  return Object.fromEntries(Object.entries(DEFAULTS).map(([key, fallback]) => [key, typeof settings?.[key] === typeof fallback ? settings[key] : fallback]));
}

// 화면이 보낸 값에서 저장할 칸만 골라 { patch } 또는 { error }로 돌려준다. 끄는 저장은 지금 값이 어떻든 막지 않는다.
function optionalPatch(next, current) {
  const patch = {};
  if (typeof next.memoryEmbed === "boolean") patch.memoryEmbed = next.memoryEmbed;
  if (typeof next.memoryEmbedUrl === "string") patch.memoryEmbedUrl = next.memoryEmbedUrl.trim();
  if (typeof next.memoryEmbedModel === "string") patch.memoryEmbedModel = next.memoryEmbedModel.trim().slice(0, MODEL_CHARS);
  if (typeof next.memoryConsolidate === "boolean") patch.memoryConsolidate = next.memoryConsolidate;
  if (typeof next.memoryConsolidateAgent === "string") patch.memoryConsolidateAgent = next.memoryConsolidateAgent.trim();
  if (typeof next.gitPanel === "boolean") patch.gitPanel = next.gitPanel;
  if (typeof next.memoryWorkEvidence === "boolean") patch.memoryWorkEvidence = next.memoryWorkEvidence;
  if (typeof next.commandRunner === "boolean") patch.commandRunner = next.commandRunner;
  if (typeof next.browserPanel === "boolean") patch.browserPanel = next.browserPanel;
  if (typeof next.memorySync === "boolean") patch.memorySync = next.memorySync;
  if (typeof next.memorySyncFolder === "string") patch.memorySyncFolder = next.memorySyncFolder.trim();
  if (typeof next.memorySyncGit === "boolean") patch.memorySyncGit = next.memorySyncGit;
  // 켜져 있던 동기화 폴더를 끄는 저장은 원격 git도 함께 끈다(끄는 저장은 막지 않는다). 화면은 모든 값을 보내므로, 폴더를 끈 채 git만 켜려는 저장은 여기서 되돌리지 않고 아래에서 알린다.
  if (patch.memorySync === false && optionalState(current).memorySyncGit) patch.memorySyncGit = false;
  if (patch.memoryEmbedUrl !== undefined && !isLocalEmbedUrl(patch.memoryEmbedUrl)) return { error: LOCAL_ONLY };
  if (patch.memoryConsolidateAgent && !CONSOLIDATE_AGENTS.includes(patch.memoryConsolidateAgent)) return { error: NEED_AGENT };
  const after = optionalState({ ...current, ...patch });
  if (Object.keys(patch).length && after.memoryEmbed) {
    if (!after.memoryEmbedModel) return { error: NEED_MODEL };
    if (!isLocalEmbedUrl(after.memoryEmbedUrl)) return { error: LOCAL_ONLY };
  }
  if (Object.keys(patch).length && after.memoryConsolidate && !CONSOLIDATE_AGENTS.includes(after.memoryConsolidateAgent)) return { error: NEED_AGENT };
  if (patch.memorySyncFolder && !path.isAbsolute(patch.memorySyncFolder)) return { error: NEED_SYNC_FOLDER };
  if (Object.keys(patch).length && after.memorySync) {
    if (!path.isAbsolute(after.memorySyncFolder)) return { error: NEED_SYNC_FOLDER };
    // 화면이 보낸 기기 id는 받지 않는다. 처음 켤 때 무작위로 정하고, 껐다 켜도 그대로 쓴다.
    if (!DEVICE_ID.test(after.memorySyncDevice)) patch.memorySyncDevice = crypto.randomBytes(4).toString("hex");
  }
  if (patch.memorySyncGit && !optionalState(current).memorySyncGit && !after.memorySync) return { error: NEED_SYNC_FOR_GIT };
  return { patch };
}

// 뜻으로 기억 찾기를 쓸 설정({ url, model }). 꺼져 있거나 모델이 비었거나 주소가 로컬이 아니면(settings.json을 직접 고친 경우) null이다.
function memoryEmbedConfig(settings) {
  const { memoryEmbed, memoryEmbedUrl: url, memoryEmbedModel: model } = optionalState(settings);
  return memoryEmbed && model && isLocalEmbedUrl(url) ? { url, model } : null;
}

// AI 기억 정리를 쓸 설정({ agent }). 꺼져 있거나 담당이 claude·codex가 아니면(settings.json을 직접 고친 경우) null이다.
function memoryConsolidateConfig(settings) {
  const { memoryConsolidate, memoryConsolidateAgent: agent } = optionalState(settings);
  return memoryConsolidate && CONSOLIDATE_AGENTS.includes(agent) ? { agent } : null;
}

// 기억 동기화 폴더를 쓸 설정({ folder, device, git }). git은 원격 git(6-4b)을 쓸지다. 꺼져 있거나 폴더가 전체 경로가 아니거나 기기 id가 모양에 맞지 않으면(settings.json을 직접 고친 경우) null이다.
function memorySyncConfig(settings) {
  const { memorySync, memorySyncFolder: folder, memorySyncDevice: device, memorySyncGit: git } = optionalState(settings);
  return memorySync && path.isAbsolute(folder) && DEVICE_ID.test(device) ? { folder, device, git } : null;
}

// main.js가 채팅 기능(createChatFeature)의 options에 펼쳐 넘기는 선택 기능의 스위치·설정 읽기 함수. 모두 부를 때마다 설정을 읽어 설정 저장이 바로 반영된다.
// 꺼져 있으면 채팅 쪽이 그 기능의 코드를 불러오지 않는다(켜졌을 때 처음 쓰는 곳이 require한다).
function optionalFeatureOptions(readSettings) {
  return {
    // 뜻으로 기억 찾기를 쓸 설정(꺼져 있으면 null).
    memoryEmbedConfig: () => memoryEmbedConfig(readSettings()),
    // AI 기억 정리를 쓸 설정(꺼져 있으면 null). 기억 탭이 [지금 정리]를 보일지와 정리 채널이 읽는다.
    memoryConsolidateConfig: () => memoryConsolidateConfig(readSettings()),
    // 기억 동기화 폴더를 쓸 설정(꺼져 있으면 null).
    memorySyncConfig: () => memorySyncConfig(readSettings()),
    // 변경 파일 패널 스위치. 꺼져 있으면 채팅 쪽이 git 코드를 불러오지 않는다.
    gitPanelOn: () => optionalState(readSettings()).gitPanel,
    // 명령 실행기 스위치. 꺼져 있으면 채팅 쪽이 실행기 코드를 불러오지 않고 실행을 거절한다.
    commandRunnerOn: () => optionalState(readSettings()).commandRunner,
    // 내장 브라우저 스위치. 꺼져 있으면 채팅 쪽이 웹 뷰 코드를 불러오지 않고 열기를 거절한다.
    browserPanelOn: () => optionalState(readSettings()).browserPanel,
    // 기억의 작업 증거 스위치. 꺼져 있으면 기억 쪽이 git 코드를 불러오지 않는다.
    memoryWorkEvidenceOn: () => optionalState(readSettings()).memoryWorkEvidence,
  };
}

// chooseFolder(제목)는 폴더 선택 대화 상자를 열어 고른 전체 경로(취소하면 null)를 돌려준다.
function registerOptionalChannels(ipcMain, { chooseFolder } = {}) {
  // 뜻으로 기억 찾기 [연결 확인]: 화면에 적힌 주소와 모델로 한 번 묻고 차원 수를 돌려준다(저장 전에도 확인한다). embed.js는 이 단추를 눌렀을 때만 불러온다.
  ipcMain.handle("settings:embed-check", async (_event, input) => {
    const url = typeof input?.url === "string" ? input.url.trim() : "";
    const model = typeof input?.model === "string" ? input.model.trim() : "";
    if (!isLocalEmbedUrl(url)) return { ok: false, error: LOCAL_ONLY };
    if (!model) return { ok: false, error: NEED_MODEL };
    try {
      return { ok: true, dims: await require("./agora/memory/embed").checkEmbed({ url, model }) };
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  });
  // 기억 동기화 폴더 [폴더 고르기]: 고른 경로만 돌려준다(저장은 화면의 저장이 한다).
  ipcMain.handle("settings:sync-folder", async () => {
    try {
      return { ok: true, folder: await chooseFolder("기억 동기화 폴더 선택") };
    } catch (error) {
      return { ok: false, error: error.message || String(error) };
    }
  });
}

module.exports = { LOCAL_HOSTS, optionalState, optionalPatch, memoryEmbedConfig, memoryConsolidateConfig, memorySyncConfig, optionalFeatureOptions, registerOptionalChannels };
