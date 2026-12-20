"use strict";

// 명령 실행기(6-3a, 선택 기능)의 실행 한 번: 셸에 명령 한 줄을 주고, 오는 출력(표준 출력과 오류, 오는 순서대로)을 모아 두고, 끝나면 종료 코드와 걸린 시간을 남긴다.
// 대화형이 아니다: 표준 입력은 바로 닫는다(TTY 없음). 시간 상한은 없고 중지는 프로세스 트리째 끝낸다(process-tree.js).
// 명령과 출력은 이 객체의 메모리에만 있다. 대화 기록·기억·로그·파일에 쓰지 않는다.
// 꺼져 있으면 아무도 이 파일을 불러오지 않는다(channels-command.js가 켜졌을 때 처음 실행하는 순간에만 require한다).

const { execFileSync, spawn: nodeSpawn } = require("node:child_process");
const path = require("node:path");
const { StringDecoder } = require("node:string_decoder");
const { killTree: killProcessTree } = require("./process-tree");

// 화면에 두는 출력의 상한(글자 수). 넘으면 앞부분을 버리고 omitted로 알린다.
const OUTPUT_LIMIT = 1024 * 1024;
// 색·커서 같은 제어열(CSI), 창 제목 같은 OS 명령(OSC), 그 밖의 두 글자 제어열.
const ANSI = /\u001b(?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\)|[@-Z\\-_])/g;

// 셸 인자. Windows는 cmd.exe /d /s /c "..."(바깥 따옴표 한 쌍은 /s가 벗기고, 안쪽은 Node가 다시 고치지 않게 그대로 넘긴다)이고,
// POSIX는 /bin/sh -c이며 중지가 그룹째 끝낼 수 있게 새 프로세스 그룹으로 띄운다.
function shellInvocation(command, platform) {
  if (platform === "win32") {
    return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], options: { windowsVerbatimArguments: true } };
  }
  return { file: "/bin/sh", args: ["-c", command], options: { detached: true } };
}

// 한국어 출력이 깨지지 않게(Windows). cmd 내장 명령(echo, dir 등)은 파이프로 내보낼 때 시스템 OEM 코드 페이지로 쓰고(chcp 65001도 따르지 않는다 — 시험으로 확인했다),
// Node·git 같은 프로그램은 UTF-8로 쓴다. 그래서 줄마다 UTF-8로 읽히면 그대로, 아니면 OEM 코드 페이지로 읽는다. 줄이 끝나기 전의 조각은 다음 조각을 기다린다(너무 길면 그대로 읽는다).
const OEM_LABELS = { 949: "euc-kr", 936: "gbk", 932: "shift_jis", 950: "big5", 866: "ibm866" };
const LINE_CAP = 64 * 1024;
let oemDecoder = null;

function oemText(bytes) {
  if (!oemDecoder) {
    // 코드 페이지를 읽지 못하거나 그 변환기가 없으면 서유럽 코드 페이지로 읽는다(출력 처리 중에 던지지 않는다).
    try {
      const reg = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
      const page = /OEMCP\s+REG_SZ\s+(\d+)/.exec(execFileSync(reg, ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Nls\\CodePage", "/v", "OEMCP"], { encoding: "latin1", windowsHide: true }))?.[1];
      oemDecoder = new TextDecoder(OEM_LABELS[page] || "windows-1252");
    } catch {
      oemDecoder = new TextDecoder("windows-1252");
    }
  }
  return oemDecoder.decode(bytes);
}

function lineDecoder() {
  const utf8 = new TextDecoder("utf-8", { fatal: true });
  const decode = (bytes) => {
    try {
      return utf8.decode(bytes);
    } catch {
      return oemText(bytes);
    }
  };
  const lines = (bytes) => {
    let out = "";
    let from = 0;
    for (let i = bytes.indexOf(10); i >= 0; i = bytes.indexOf(10, from)) {
      out += decode(bytes.subarray(from, i + 1));
      from = i + 1;
    }
    return out + (from < bytes.length ? decode(bytes.subarray(from)) : "");
  };
  let rest = Buffer.alloc(0);
  return {
    write(chunk) {
      const all = Buffer.concat([rest, chunk]);
      const cut = all.lastIndexOf(10) + 1;
      rest = all.subarray(cut);
      let out = lines(all.subarray(0, cut));
      if (rest.length > LINE_CAP) {
        out += lines(rest);
        rest = Buffer.alloc(0);
      }
      return out;
    },
    end() {
      const out = lines(rest);
      rest = Buffer.alloc(0);
      return out;
    },
  };
}

// onUpdate(final): 출력이 늘었거나(false) 끝났을 때(true). 부르는 쪽이 snapshot()을 읽는다.
// 시험에서는 spawn·kill·platform·killGraceMs를 바꿔 넘긴다.
function startCommand({ sessionId, cwd, command, onUpdate, spawn = nodeSpawn, kill = killProcessTree, platform = process.platform, killGraceMs = 6000 }) {
  const { file, args, options } = shellInvocation(command, platform);
  const startedAt = Date.now();
  const snap = { sessionId, command, running: true, text: "", omitted: false, exit: null };
  let stopped = false;
  let graceTimer = null;

  // 끝낸 쪽이 둘이어도(오류 뒤 close, 중지 뒤 강제 끝맺음) 한 번만 끝낸다.
  function finish(exit) {
    if (!snap.running) return;
    clearTimeout(graceTimer);
    Object.assign(snap, { running: false, exit: { ...exit, stopped, ms: Date.now() - startedAt } });
    onUpdate(true);
  }

  function append(text) {
    if (!snap.running) return;
    snap.text +=text.replace(ANSI, "").replace(/\r\n/g, "\n");
    if (snap.text.length > OUTPUT_LIMIT) {
      snap.text = snap.text.slice(-OUTPUT_LIMIT);
      snap.omitted = true;
    }
    onUpdate(false);
  }

  const child = spawn(file, args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, ...options });
  for (const stream of [child.stdout, child.stderr]) {
    // 글자 하나가 두 덩어리에 나뉘어 와도 깨지지 않게 스트림마다 디코더를 둔다.
    const decoder = platform === "win32" ? lineDecoder() : new StringDecoder("utf8");
    stream.on("data", (chunk) => append(decoder.write(chunk)));
    stream.on("end", () => {
      const rest = decoder.end();
      if (rest) append(rest);
    });
  }
  child.on("error", (error) => finish({ code: null, signal: null, error: error.message }));
  child.on("close", (code, signal) => finish({ code, signal }));

  return {
    snapshot: () => ({ ...snap }),
    stop() {
      if (!snap.running) return;
      stopped = true;
      // 거듭 불러도 kill은 부른다: 중복은 killTree가 거르고, 앱 종료 중에는 비동기 taskkill이 걸린 자식을 동기로 다시 끝내야 한다.
      kill(child, platform);
      if (graceTimer) return;
      // 트리를 끝내도 close가 오지 않는 경우(끝내지 못한 손자가 파이프를 쥔 때)에도 "실행 중"에 갇히지 않게 한다.
      graceTimer = setTimeout(() => finish({ code: null, signal: null }), killGraceMs);
      graceTimer.unref();
    },
  };
}

module.exports = { startCommand };
