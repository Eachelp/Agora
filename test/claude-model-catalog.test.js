"use strict";

// H3: probeClaudeModelCatalog가 `claude -p --input-format stream-json`에 initialize 제어 요청을 보내
// 모델 목록을 받는다. 실제 claude를 부르지 않고 fake child(spawnFn 주입)만 쓴다.

const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");

const { probeClaudeModelCatalog } = require("../src/providers/claude-model-catalog");

function makeChild() {
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.written = [];
  child.stdinEnded = false;
  child.killed = false;
  child.stdin = {
    on() {},
    write(text) { child.written.push(String(text)); return true; },
    end() { child.stdinEnded = true; },
  };
  child.kill = () => { child.killed = true; };
  child.pushLine = (object) => child.stdout.emit("data", Buffer.from(`${JSON.stringify(object)}\n`));
  return child;
}

function probe(child, { needsShell = false, timeoutMs = 5000, calls = [] } = {}) {
  return probeClaudeModelCatalog("claude", needsShell, timeoutMs, {
    spawnFn: (...args) => { calls.push(args); return child; },
    env: { PATH: "x" },
  });
}

const reply = (models, extra = {}) => ({
  type: "control_response",
  response: { subtype: "success", request_id: "agora-catalog", response: { models }, ...extra },
});

test("initialize 요청 한 줄만 보내고, 세션을 남기지 않는 인자로 부른다", async () => {
  const child = makeChild();
  const calls = [];
  const pending = probe(child, { calls });
  assert.equal(child.written.length, 1);
  assert.deepEqual(JSON.parse(child.written[0]), {
    type: "control_request", request_id: "agora-catalog", request: { subtype: "initialize" },
  });
  const [command, argv, options] = calls[0];
  assert.equal(command, "claude");
  assert.ok(argv.includes("--no-session-persistence"));
  assert.deepEqual(argv.slice(argv.indexOf("--input-format"), argv.indexOf("--input-format") + 2), ["--input-format", "stream-json"]);
  assert.deepEqual(argv.slice(argv.indexOf("--tools"), argv.indexOf("--tools") + 2), ["--tools", ""]);
  assert.equal(options.shell, false);
  assert.deepEqual(options.env, { PATH: "x" });
  child.pushLine(reply([{ value: "opus" }]));
  await pending;
});

test("셸(.cmd)로 띄울 때는 명령을 따옴표로 감싸고 빈 인자를 따옴표 둘로 쓴다", async () => {
  const child = makeChild();
  const calls = [];
  const pending = probe(child, { needsShell: true, calls });
  const [command, argv, options] = calls[0];
  assert.equal(command, '"claude"');
  assert.equal(options.shell, true);
  assert.equal(argv[argv.indexOf("--tools") + 1], '""');
  child.pushLine(reply([{ value: "opus" }]));
  await pending;
});

test("모델마다 id와 표시명만 남기고 default·안전하지 않은 id·중복은 버린다", async () => {
  const child = makeChild();
  const pending = probe(child);
  child.pushLine(reply([
    { value: "default", displayName: "Default (recommended)" },
    { value: "opus", displayName: "  Opus 5  ", supportedEffortLevels: ["low"], account: "private@example.com" },
    { value: "claude-opus-5-1" },
    { value: "opus", displayName: "again" },
    { value: "sonnet[1m]", displayName: "Sonnet 1M" },
    { value: "bad & command" },
    { value: 7 },
    null,
  ]));
  const catalog = await pending;
  assert.deepEqual(catalog, [
    { id: "opus", label: "Opus 5" },
    { id: "claude-opus-5-1", label: "claude-opus-5-1" },
  ]);
  assert.doesNotMatch(JSON.stringify(catalog), /private/);
});

test("별칭이 가리키는 실제 모델은 resolvedModel로 남기고, id와 같거나 이상한 값은 싣지 않는다", async () => {
  const child = makeChild();
  const pending = probe(child);
  child.pushLine(reply([
    { value: "opus", displayName: "Opus 5.6", resolvedModel: "claude-opus-5-6" },
    { value: "sonnet", displayName: "Sonnet 5.6", resolvedModel: "claude-sonnet-5-6[1m]" },
    { value: "claude-opus-5-5", displayName: "Opus 5.5", resolvedModel: "claude-opus-5-5" },
    { value: "fable", displayName: "Fable", resolvedModel: "bad & model" },
    { value: "haiku", displayName: "Haiku", resolvedModel: 7 },
  ]));
  assert.deepEqual(await pending, [
    { id: "opus", label: "Opus 5.6", resolvedModel: "claude-opus-5-6" },
    { id: "sonnet", label: "Sonnet 5.6", resolvedModel: "claude-sonnet-5-6" },
    { id: "claude-opus-5-5", label: "Opus 5.5" },
    { id: "fable", label: "Fable" },
    { id: "haiku", label: "Haiku" },
  ]);
});

test("응답을 받으면 stdin을 닫고 자식을 끝낸다", async () => {
  const child = makeChild();
  const pending = probe(child);
  child.pushLine(reply([{ value: "opus" }]));
  await pending;
  assert.equal(child.stdinEnded, true);
  assert.equal(child.killed, true);
});

test("다른 줄과 다른 요청의 응답은 건너뛰고, 쪼개진 줄과 다중바이트 글자를 이어 읽는다", async () => {
  const child = makeChild();
  const pending = probe(child);
  child.stdout.emit("data", Buffer.from("not json\n"));
  child.pushLine({ type: "system", subtype: "init" });
  child.pushLine({ ...reply([{ value: "other" }]), response: { subtype: "success", request_id: "x", response: { models: [{ value: "other" }] } } });
  const bytes = Buffer.from(`${JSON.stringify(reply([{ value: "opus", displayName: "오퍼스" }]))}\n`);
  const cut = bytes.indexOf(Buffer.from("오")) + 1; // 한 글자의 중간
  child.stdout.emit("data", bytes.subarray(0, cut));
  child.stdout.emit("data", bytes.subarray(cut));
  assert.deepEqual(await pending, [{ id: "opus", label: "오퍼스" }]);
});

test("오류 응답·빈 목록은 null이다", async () => {
  for (const message of [
    { type: "control_response", response: { subtype: "error", request_id: "agora-catalog", error: "no" } },
    reply([]),
    reply([{ value: "default" }]),
    reply("nope"),
  ]) {
    const child = makeChild();
    const pending = probe(child);
    child.pushLine(message);
    assert.equal(await pending, null);
    assert.equal(child.killed, true);
  }
});

test("응답 없이 끝나거나 실행에 실패하거나 시간이 넘으면 null이고 자식을 정리한다", async () => {
  const closed = makeChild();
  const closing = probe(closed);
  closed.emit("close", 1);
  assert.equal(await closing, null);

  const errored = makeChild();
  const erroring = probe(errored);
  errored.emit("error", new Error("ENOENT"));
  assert.equal(await erroring, null);

  assert.equal(await probeClaudeModelCatalog("claude", false, 5000, { spawnFn: () => { throw new Error("EPERM"); } }), null);

  const silent = makeChild();
  const pending = probe(silent, { timeoutMs: 30 });
  // 끝나지 않는 조회가 이벤트 루프를 놓아도 시간 제한이 발화하도록 잠깐 붙잡아 둔다.
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(await pending, null);
  assert.equal(silent.killed, true);
  assert.equal(silent.stdinEnded, true);
});

test("출력이 1MiB를 넘으면 포기한다", async () => {
  const child = makeChild();
  const pending = probe(child);
  child.stdout.emit("data", Buffer.alloc(1024 * 1024 + 1, "a"));
  assert.equal(await pending, null);
  assert.equal(child.killed, true);
});
