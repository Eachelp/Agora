const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  runAgentProcess,
  quoteArgForShell,
  compactArgvPrompt,
  createTailBuffer,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_HARD_OUTPUT_LIMIT_BYTES,
  MAX_ARGV_PROMPT_CHARS,
} = require("../src/chat/chat-agent-runner");
const { killTree } = require("../src/chat/process-tree");

const NODE = process.execPath;

function runNode(script, options = {}) {
  return runAgentProcess({
    commandPath: NODE,
    argv: ["-e", script],
    prompt: options.prompt || "",
    cwd: os.tmpdir(),
    timeoutMs: options.timeoutMs || 10000,
    ...options,
  });
}

test("stdin 프롬프트를 받아 stdout을 최종 답변으로 사용한다", async () => {
  const run = runNode(
    "let input='';process.stdin.on('data',d=>input+=d);process.stdin.on('end',()=>{process.stdout.write('echo:'+input.trim())})",
    { prompt: "hello" }
  );
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "echo:hello");
});

test("UTF-8 한글 바이트가 청크 경계에서 갈려도 깨지지 않는다", async () => {
  const script = "const b=Buffer.from('한글 응답');process.stdout.write(b.subarray(0,1));setTimeout(()=>process.stdout.write(b.subarray(1)),20)";
  const result = await runNode(script).promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "한글 응답");
});

test("outputFile이 있으면 stdout보다 우선한다", async () => {
  const outputFile = path.join(os.tmpdir(), `codepet-runner-test-${Date.now()}.txt`);
  const script = `require('fs').writeFileSync(${JSON.stringify(outputFile)}, '파일 답변');process.stdout.write('무시될 stdout')`;
  const run = runNode(script, { outputFile });
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "파일 답변");
  // 임시 파일은 정리된다.
  assert.equal(fs.existsSync(outputFile), false);
});

test("session-info 이벤트의 model은 결과의 resolvedModel로 전달된다", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'session-info',model:'claude-fable-5-1'}))",
    "console.log(JSON.stringify({kind:'final',text:'답'}))",
  ].join(";");
  const parseLine = (line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  };
  const result = await runNode(script, { parseLine }).promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "답");
  assert.equal(result.resolvedModel, "claude-fable-5-1");

  // 실패로 끝나도 실제 모델은 남는다(오류 헤더도 실제 모델을 보여 준다).
  const failed = await runNode(
    "console.log(JSON.stringify({kind:'session-info',model:'claude-fable-5-1'}));process.exit(2)",
    { parseLine }
  ).promise;
  assert.equal(failed.ok, false);
  assert.equal(failed.resolvedModel, "claude-fable-5-1");

  // 보고가 없으면 필드도 없다.
  const plain = await runNode("console.log(JSON.stringify({kind:'final',text:'답'}))", { parseLine }).promise;
  assert.equal(Object.hasOwn(plain, "resolvedModel"), false);
});

test("parseLine이 delta/status/final 이벤트를 발생시키고 final을 답변으로 쓴다", async () => {
  const events = [];
  const script = [
    "console.log(JSON.stringify({kind:'status',label:'생각 중'}))",
    "console.log(JSON.stringify({kind:'delta',text:'부분'}))",
    "console.log(JSON.stringify({kind:'final',text:'파서 최종'}))",
  ].join(";");
  const run = runNode(script, {
    parseLine: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
    onEvent: (event) => events.push(event),
  });
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "파서 최종");
  assert.deepEqual(events.map((event) => event.kind), ["status", "delta", "final", "run-metrics"]);
});

test("여러 구조화 오류가 오면 마지막 종료 원인을 반환한다", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'error',message:'재연결 중'}))",
    "console.log(JSON.stringify({kind:'error',message:'프록시 연결 거부'}))",
  ].join(";");
  const result = await runNode(script, {
    parseLine: (line) => JSON.parse(line),
  }).promise;
  assert.equal(result.ok, false);
  assert.equal(result.error, "프록시 연결 거부");
});

test("기본값에는 출력 길이 상한이 없어 긴 출력만으로 실행을 죽이지 않는다", () => {
  assert.equal(DEFAULT_HARD_OUTPUT_LIMIT_BYTES, null);
});

test("보존 한도를 넘는 긴 출력도 실행을 중단하지 않고 최종 답변을 지킨다", async () => {
  // 보존 한도(captureOutputBytes)보다 훨씬 큰 stdout을 쏟아낸 뒤 정상 종료합니다.
  const script = [
    "for (let i = 0; i < 40; i += 1) process.stdout.write('x'.repeat(65536))",
    "process.stdout.write('\\n최종 답변입니다')",
  ].join(";");
  const run = runNode(script, { captureOutputBytes: 200000, timeoutMs: 20000 });
  const result = await run.promise;
  assert.equal(result.ok, true);
  // 중간은 버려도 마지막 최종 답변은 남습니다.
  assert.ok(result.text.includes("최종 답변입니다"));
  assert.equal(result.output.captureTruncated, true);
  assert.ok(result.output.stdoutBytes > 200000);
});

test("보존 한도를 넘겨도 parser의 final 이벤트를 정상 답변으로 사용한다", async () => {
  const script = [
    "for (let i = 0; i < 30; i += 1) console.log(JSON.stringify({kind:'noise',text:'x'.repeat(60000)}))",
    "console.log(JSON.stringify({kind:'final',text:'파서 최종'}))",
  ].join(";");
  const run = runNode(script, {
    captureOutputBytes: 150000,
    timeoutMs: 20000,
    parseLine: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
  });
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "파서 최종");
  assert.ok(!result.outputLimited);
});

test("명시적 hard limit을 넘기면 OUTPUT_LIMIT 상태로 구분해 중단한다", async () => {
  const run = runNode("setInterval(()=>process.stdout.write('x'.repeat(65536)),1)", {
    hardOutputLimitBytes: 300000,
    timeoutMs: 20000,
  });
  const result = await run.promise;
  assert.equal(result.ok, false);
  assert.equal(result.outputLimited, true);
  // timeout이나 provider 실패로 오인되지 않아야 합니다.
  assert.ok(!result.timedOut);
  assert.ok(!result.cancelled);
  assert.equal(result.output.outputLimited, true);
  assert.equal(result.output.hardOutputLimitBytes, 300000);
});

test("줄바꿈 없는 대량 출력 뒤에 오는 final 이벤트를 놓치지 않는다", async () => {
  // 실제 프로바이더에서 관찰되는 패턴입니다. 개행 없이 수 MB를 쏟아낸 뒤
  // 같은 줄 끝에 이벤트 JSON을 붙여 보냅니다.
  const script = [
    "for (let i = 0; i < 40; i += 1) process.stdout.write('y'.repeat(65536))",
    "process.stdout.write(JSON.stringify({kind:'final',text:'같은 줄 최종'}) + '\\n')",
  ].join(";");
  const run = runNode(script, {
    timeoutMs: 20000,
    parseLine: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
  });
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "같은 줄 최종");
  assert.ok(result.output.stdoutBytes > 2 * 1024 * 1024);
});

test("줄바꿈 없는 대량 출력 뒤 개행으로 오는 final도 정상 처리한다", async () => {
  const script = [
    "for (let i = 0; i < 40; i += 1) process.stdout.write('y'.repeat(65536))",
    "console.log(JSON.stringify({kind:'final',text:'개행 최종'}))",
  ].join(";");
  const run = runNode(script, {
    timeoutMs: 20000,
    parseLine: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
  });
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "개행 최종");
});

test("짧은 정상 스트리밍은 복구 로직 없이 그대로 동작한다", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'delta',text:'조'}))",
    "console.log(JSON.stringify({kind:'delta',text:'각'}))",
    "console.log(JSON.stringify({kind:'final',text:'정상 최종'}))",
  ].join(";");
  const events = [];
  const run = runNode(script, {
    parseLine: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
    onEvent: (event) => events.push(event.kind),
  });
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "정상 최종");
  // 같은 이벤트가 중복 발생하지 않아야 합니다.
  assert.deepEqual(events, ["delta", "delta", "final", "run-metrics"]);
});

test("hard limit으로 끊겨도 화면에 보였던 중간 출력을 partialText로 보존한다", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'delta',text:'여기까지 진행했습니다'}))",
    "setInterval(()=>process.stdout.write('x'.repeat(65536)),1)",
  ].join(";");
  const run = runNode(script, {
    hardOutputLimitBytes: 300000,
    timeoutMs: 20000,
    parseLine: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
  });
  const result = await run.promise;
  assert.equal(result.ok, false);
  assert.equal(result.outputLimited, true);
  assert.equal(result.partialText, "여기까지 진행했습니다");
});

test("hard limit에 걸려도 최종 답변이 이미 도착했으면 성공으로 처리한다", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'final',text:'이미 끝난 답변'}))",
    "setInterval(()=>process.stdout.write('x'.repeat(65536)),1)",
  ].join(";");
  const run = runNode(script, {
    hardOutputLimitBytes: 300000,
    timeoutMs: 20000,
    parseLine: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
  });
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "이미 끝난 답변");
  assert.equal(result.output.outputLimited, true);
});

test("원본 출력은 onRawChunk로 그대로 전달된다", async () => {
  let raw = "";
  const run = runNode("process.stdout.write('원본 로그 조각')", {
    captureOutputBytes: 1000,
    onRawChunk: (chunk) => {
      raw += chunk;
    },
  });
  await run.promise;
  assert.ok(raw.includes("원본 로그 조각"));
});

test("tail buffer는 머리와 꼬리를 남기고 중간만 버린다", () => {
  const buffer = createTailBuffer(100);
  buffer.push("HEAD".padEnd(50, "h"));
  buffer.push("m".repeat(500));
  buffer.push("TAIL");
  const text = buffer.toString();
  assert.ok(text.startsWith("HEAD"));
  assert.ok(text.endsWith("TAIL"));
  assert.equal(buffer.truncated, true);
  assert.ok(buffer.totalChars > 500);
  assert.ok(text.length < 400);
});

test("tail buffer 한도 안에서는 원문을 그대로 보존한다", () => {
  const buffer = createTailBuffer(1000);
  buffer.push("짧은 출력");
  assert.equal(buffer.toString(), "짧은 출력");
  assert.equal(buffer.truncated, false);
});

test("cancel은 cancelled 플래그로 끝난다", async () => {
  const run = runNode("setTimeout(()=>{}, 60000)");
  setTimeout(() => run.cancel(), 150);
  const result = await run.promise;
  assert.equal(result.ok, false);
  assert.equal(result.cancelled, true);
});

test("stdout/stderr가 조용하면 실행을 죽이지 않고 상태 이벤트로만 알린다", async () => {
  const events = [];
  // 출력 없이 300ms를 보낸 뒤 답을 낸다. silenceWarningMs를 짧게 줘서
  // 실제 실행 시간 제한(무제한) 정책은 그대로 둔 채 무음 경고만 검증한다.
  const run = runNode("setTimeout(()=>process.stdout.write('완료'),300)", {
    silenceWarningMs: 100,
    onEvent: (event) => events.push(event),
  });
  const result = await run.promise;
  assert.equal(result.ok, true, "무음 경고가 떠도 실행은 정상 종료되어야 한다");
  assert.equal(result.text, "완료");
  const silenceEvents = events.filter(
    (event) => event.kind === "status" && /분째 응답 없음/.test(event.label)
  );
  assert.ok(silenceEvents.length > 0, "무음 경고 상태 이벤트가 최소 한 번은 떠야 한다");
});

test("silenceWarningMs를 0으로 주면 무음 경고를 내지 않는다", async () => {
  const events = [];
  const run = runNode("setTimeout(()=>process.stdout.write('완료'),300)", {
    silenceWarningMs: 0,
    onEvent: (event) => events.push(event),
  });
  const result = await run.promise;
  assert.equal(result.ok, true);
  const silenceEvents = events.filter(
    (event) => event.kind === "status" && /분째 응답 없음/.test(event.label)
  );
  assert.equal(silenceEvents.length, 0);
});

test("실제 에이전트 실행은 기본 시간제한이 없다", async () => {
  assert.equal(DEFAULT_TIMEOUT_MS, null);
  const run = runAgentProcess({
    commandPath: NODE,
    argv: ["-e", "setTimeout(()=>process.stdout.write('완료'),50)"],
    prompt: "",
    cwd: os.tmpdir(),
  });
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "완료");
});

test("명시적으로 제한을 요청한 테스트 실행에서만 타임아웃이 동작한다", async () => {
  const run = runNode("setTimeout(()=>{}, 60000)", { timeoutMs: 300 });
  const result = await run.promise;
  assert.equal(result.ok, false);
  assert.ok(result.error.includes("시간 초과"));
});

test("실패 종료 시 stderr 마지막 줄이 오류가 된다", async () => {
  const run = runNode("console.error('원인: 인증 필요');process.exit(3)");
  const result = await run.promise;
  assert.equal(result.ok, false);
  assert.ok(result.error.includes("인증 필요"));
});

test("셸 인용: 공백/빈 문자열 인자", () => {
  assert.equal(quoteArgForShell(""), '""');
  assert.equal(quoteArgForShell("with space"), '"with space"');
  assert.equal(quoteArgForShell("plain"), "plain");
  assert.equal(quoteArgForShell('has"quote'), '"hasquote"');
});

test("argv 프롬프트는 옵션 뒤 --print 인자로 전달되고 stdin에는 쓰이지 않는다", async () => {
  const script = "process.stdout.write(JSON.stringify({argv:process.argv.slice(1)}));";
  const run = runNode(script, {
    argv: ["-e", script, "--"],
    prompt: "AGY prompt",
    promptTransport: "argv",
  });
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.deepEqual(JSON.parse(result.text).argv, ["--print", "AGY prompt"]);
});

test("긴 argv 프롬프트는 지침 앞부분과 최신 대화를 남기며 Windows 한도 아래로 줄인다", () => {
  const prompt = `RULES:${"a".repeat(10000)}LATEST:${"z".repeat(30000)}`;
  const compacted = compactArgvPrompt(prompt);
  assert.equal(compacted.length, MAX_ARGV_PROMPT_CHARS);
  assert.ok(compacted.startsWith("RULES:"));
  assert.ok(compacted.endsWith("z".repeat(100)));
  assert.ok(compacted.includes("이전 대화 일부 생략"));
});

test("stderr에 권한 문구가 있어도 본문이 있으면 승인 요청으로 바꾸지 않는다", async () => {
  const run = runNode(
    "console.error('permission denied while probing');process.stdout.write('정상 답변')"
  );
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "정상 답변");
  assert.ok(!result.approvalRequired);
});

test("본문 없이 권한 오류만 남으면 승인 요청으로 승격한다", async () => {
  const run = runNode("console.error('permission denied');process.exit(1)");
  const result = await run.promise;
  assert.equal(result.approvalRequired, true);
});

test("2000자보다 긴 승인 원문은 끝을 자르기 전에 비밀값을 가린다", async () => {
  const token = "Zq9Lm4" + "Pw7".repeat(12);
  // 끝 2000자가 "Bearer" 가운데("arer ")에서 시작하게 채운다. 자른 뒤에 가리면 머리가 잘려 토큰이 통째로 남는다.
  const fill = 2000 - `arer ${token}\n`.length;
  const raw = `permission denied\nAuthorization: Bearer ${token}\n${"x".repeat(fill)}`;
  assert.ok(raw.trim().slice(-2000).startsWith("arer "));
  const run = runNode(
    `const n=String.fromCharCode(10);process.stderr.write('permission denied'+n+'Authorization: Bearer ${token}'+n+'x'.repeat(${fill}))`
  );
  const result = await run.promise;
  assert.equal(result.approvalRequired, true);
  assert.ok(!result.approval.detail.includes(token.slice(-10)), result.approval.detail.slice(0, 80));
});

// 파서와 같은 배제 조건: 도구를 잘못 호출했다는 내부 오류에도 권한 단어가 섞여
// 나온다. 그걸 승인 요청으로 읽으면 실패 사유가 사라지고 "알 수 없는 오류"만 남는다.
test("내부 도구 오류에 권한 단어가 섞여 있어도 승인 요청으로 승격하지 않는다", async () => {
  const run = runNode(
    "console.error('error declaring permissions: invalid tool call, parameter is incorrect');process.exit(1)"
  );
  const result = await run.promise;
  assert.ok(!result.approvalRequired, "내부 오류를 승인 요청으로 바꾸면 안 됩니다");
  assert.equal(result.ok, false);
  // 사유가 사라지지 않아야 한다.
  assert.match(String(result.error || ""), /invalid tool call|종료 코드|exit/i);
});

test("중간 답변(delta)만 있고 권한 오류로 끝나면 성공이 아니라 승인 요청으로 처리한다", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'delta',text:'작업 중간 결과'}))",
    "console.error('permission denied')",
    "process.exit(1)",
  ].join(";");
  const run = runNode(script, {
    parseLine: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
  });
  const result = await run.promise;
  assert.equal(result.ok, false);
  assert.equal(result.approvalRequired, true);
});

test("중간 답변(delta)만 있고 일반 오류로 끝나면 오류로 처리한다", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'delta',text:'작업 중간 결과'}))",
    "console.error('원인: 네트워크 오류')",
    "process.exit(1)",
  ].join(";");
  const run = runNode(script, {
    parseLine: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
  });
  const result = await run.promise;
  assert.equal(result.ok, false);
  assert.ok(!result.approvalRequired);
  assert.ok(result.error.includes("네트워크 오류"));
});

test("정상 종료인데 final 이벤트가 누락되면 중간 답변을 최종 결과로 승격한다(호환성 유지)", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'delta',text:'부분1'}))",
    "console.log(JSON.stringify({kind:'delta',text:'부분2'}))",
  ].join(";");
  const run = runNode(script, {
    parseLine: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
  });
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "부분1부분2");
});

test("requireFinal이면 final 이벤트가 누락될 때 partial을 성공으로 승격하지 않는다", async () => {
  const script = "console.log(JSON.stringify({kind:'delta',text:'부분 구현'}))";
  const run = runNode(script, {
    prompt: "실행 계약",
    requireFinal: true,
    parseLine: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
  });
  const result = await run.promise;
  assert.equal(result.ok, false);
  assert.equal(result.protocolFailed, true);
  assert.equal(result.stopReason, "PROTOCOL_FINAL_MISSING");
  assert.equal(result.partialText, "부분 구현");
});

test("requireFinal이라도 명시적 final 이벤트가 있으면 정상 성공한다", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'delta',text:'부분'}))",
    "console.log(JSON.stringify({kind:'final',text:'완료'}))",
  ].join(";");
  const run = runNode(script, {
    prompt: "계약",
    requireFinal: true,
    parseLine: (line) => {
      try {
        return JSON.parse(line);
      } catch {
        return null;
      }
    },
  });
  const result = await run.promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "완료");
});
// 승인 요청은 "답을 못 내고 멈췄다"는 신호다. 확정된 최종 답변이 이미 왔다면
// 그 실행은 끝난 것이므로 버리면 안 된다(AGY 내부 오류를 승인으로 오인해 166초
// 짜리 성공 실행이 통째로 사라진 사고의 재발 방지).
test("승인 이벤트가 있어도 최종 답변이 도착했으면 성공으로 끝난다", async () => {
  const parseLine = (line) => {
    try {
      return JSON.parse(line);
    } catch {
      return null;
    }
  };
  const withFinal = [
    "console.log(JSON.stringify({kind:'approval-required',summary:'도구 권한: write_to_file',detail:'내부 오류'}))",
    "console.log(JSON.stringify({kind:'final',text:'완성했습니다'}))",
  ].join(";");
  const ok = await runNode(withFinal, { parseLine }).promise;
  assert.equal(ok.ok, true);
  assert.equal(ok.text, "완성했습니다");
  assert.equal(ok.approvalRequired, undefined, "완료된 실행을 승인 대기로 만들면 안 됩니다");

  // 최종 답변이 없으면 예전처럼 승인 요청으로 멈추되, 사유 없이 끝내지 않는다.
  const onlyApproval = "console.log(JSON.stringify({kind:'approval-required',summary:'도구 권한: run_command',detail:'승인 필요'}))";
  const blocked = await runNode(onlyApproval, { parseLine }).promise;
  assert.equal(blocked.ok, false);
  assert.equal(blocked.approvalRequired, true);
  assert.equal(blocked.approval.summary, "도구 권한: run_command");
  // error가 비면 화면에 "알 수 없는 오류"만 남는다.
  assert.ok(blocked.error && blocked.error.length > 0, "승인 결과에도 읽을 수 있는 사유가 있어야 합니다");
});

// 스트리밍으로 이미 답이 다 나왔는데 승인 요청으로 끝나면, 다른 실패 분기와 달리
// 그 내용이 통째로 사라졌다. 화면에 보였던 것은 남겨야 한다.
test("승인 요청으로 끝나도 화면에 보였던 중간 출력을 보존한다", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'delta',text:'거의 다 만든 시안'}))",
    "console.log(JSON.stringify({kind:'approval-required',summary:'도구 권한: run_command',detail:'승인 필요'}))",
    "process.exit(1)",
  ].join(";");
  const parseLine = (line) => { try { return JSON.parse(line); } catch { return null; } };
  const result = await runNode(script, { parseLine }).promise;
  assert.equal(result.approvalRequired, true);
  assert.equal(result.partialText, "거의 다 만든 시안");
});

test("구조화 오류에 한도 문구가 오면 기다리지 않고 rateLimited로 즉시 끝낸다", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'delta',text:'부분'}))",
    "console.log(JSON.stringify({kind:'error',message:'Rate limit reached. Please try again in 12 minutes.'}))",
    // 재시도 중인 것처럼 살아 있는다 — 러너가 죽이지 않으면 끝나지 않는다.
    "setTimeout(()=>{},60000)",
  ].join(";");
  const started = Date.now();
  const result = await runNode(script, { parseLine: (line) => JSON.parse(line), timeoutMs: 20000 }).promise;
  assert.equal(result.ok, false);
  assert.equal(result.rateLimited, true);
  assert.equal(result.stopReason, "PROVIDER_RATE_LIMITED");
  // 공급자 원문은 지우지 않고 앞에 남기고, 탈출 안내만 덧붙인다(원문이 리셋을 말하니 대기 시간 중복 없음).
  assert.match(result.error, /^Rate limit reached\. Please try again in 12 minutes\./);
  assert.ok(!/약 12분/.test(result.error));
  assert.match(result.error, /다른 담당자에게/);
  assert.equal(result.partialText, "부분");
  assert.ok(Date.now() - started < 15000, "타임아웃까지 기다리지 않는다");
});

test("stderr의 한도 문구와 비정상 종료도 rateLimited로 분류한다", async () => {
  const script = "process.stderr.write('Error: You exceeded your current quota, resets_in_seconds: 300');process.exit(1)";
  const result = await runNode(script).promise;
  assert.equal(result.ok, false);
  assert.equal(result.rateLimited, true);
  assert.match(result.error, /5분/);
});

test("무음 시계는 상태 줄이 아니라 진전 이벤트로만 되감긴다", async () => {
  // 자식 수명(≈1초)을 무음 창(400ms)보다 충분히 길게, 진전 간격(25ms)은 훨씬 짧게 둬
  // 병렬 테스트 부하에서도 결과가 흔들리지 않게 한다. 첫 줄은 즉시 찍어 기동 지연을 덮는다.
  const loop = (payload) =>
    `const p=()=>console.log(JSON.stringify(${payload}));p();let n=0;const t=setInterval(()=>{p();if(++n>=40){clearInterval(t);console.log(JSON.stringify({kind:'final',text:'끝'}))}},25)`;
  // 한도로 재시도 중인 CLI처럼 상태 줄만 계속 뿌리면 "응답 없음"이 떠야 한다.
  const events = [];
  await runNode(loop("{kind:'status',label:'retrying'}"), {
    parseLine: (line) => JSON.parse(line), silenceWarningMs: 400, onEvent: (e) => events.push(e),
  }).promise;
  assert.ok(events.some((e) => e.kind === "status" && /응답 없음/.test(e.label)), "상태 줄만으로는 무음이 풀리지 않는다");
  // delta가 계속 오면 진전이므로 "응답 없음"이 뜨지 않는다.
  const events2 = [];
  await runNode(loop("{kind:'delta',text:'x'}"), {
    parseLine: (line) => JSON.parse(line), silenceWarningMs: 400, onEvent: (e) => events2.push(e),
  }).promise;
  assert.ok(!events2.some((e) => e.kind === "status" && /응답 없음/.test(e.label)), "진전이 있으면 무음 경고가 없다");
});

test("마지막 final을 낸 뒤 CLI가 끝나지 않으면 유예 후 받은 답으로 턴을 마친다", async () => {
  // AGY CLI가 result를 낸 뒤 종료 단계에서 멈춘 상황: 답을 찍고 프로세스는 살아 있다.
  const script = "console.log(JSON.stringify({kind:'final',text:'다 했습니다',terminal:true}));setInterval(()=>{},1000)";
  const startedAt = Date.now();
  const result = await runNode(script, {
    parseLine: (line) => JSON.parse(line),
    finalExitGraceMs: 200,
    timeoutMs: 8000,
  }).promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "다 했습니다");
  assert.equal(result.output.exitForcedAfterFinal, true);
  assert.ok(Date.now() - startedAt < 5000, "시간 초과까지 기다리지 않는다");
});

test("terminal 표시가 없는 final은 프로세스가 남아 있어도 턴을 일찍 끝내지 않는다", async () => {
  // Codex처럼 한 턴에 final이 여러 번 올 수 있는 공급자는 프로세스 종료를 기다린다.
  const script = "console.log(JSON.stringify({kind:'final',text:'중간'}));setTimeout(()=>{console.log(JSON.stringify({kind:'final',text:'최종'}));process.exit(0)},600)";
  const result = await runNode(script, {
    parseLine: (line) => JSON.parse(line),
    finalExitGraceMs: 100,
  }).promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "최종");
  assert.equal(result.output.exitForcedAfterFinal, undefined);
});

test("terminal final 뒤 CLI가 스스로 끝나면 유예 타이머가 끼어들지 않는다", async () => {
  const script = "console.log(JSON.stringify({kind:'final',text:'정상 종료',terminal:true}))";
  const result = await runNode(script, {
    parseLine: (line) => JSON.parse(line),
    finalExitGraceMs: 5000,
  }).promise;
  assert.equal(result.ok, true);
  assert.equal(result.text, "정상 종료");
  assert.equal(result.output.exitForcedAfterFinal, undefined);
});

test("오류 이벤트가 실어 온 본문은 스트리밍된 조각이 없을 때 partialText로 보존한다", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'error',message:'API error (attempt 1)',partialText:'완성된 보고 본문'}))",
  ].join(";");
  const result = await runNode(script, { parseLine: (line) => JSON.parse(line) }).promise;
  assert.equal(result.ok, false);
  assert.equal(result.error, "API error (attempt 1)");
  assert.equal(result.partialText, "완성된 보고 본문");
});

test("스트리밍된 조각이 있으면 오류 이벤트의 본문보다 그 조각을 partialText로 쓴다", async () => {
  const script = [
    "console.log(JSON.stringify({kind:'delta',text:'화면에 보인 조각'}))",
    "console.log(JSON.stringify({kind:'error',message:'오류',partialText:'오류 본문'}))",
  ].join(";");
  const result = await runNode(script, { parseLine: (line) => JSON.parse(line) }).promise;
  assert.equal(result.ok, false);
  assert.equal(result.partialText, "화면에 보인 조각");
});

const { EventEmitter } = require("node:events");

// 끝나지 않는 taskkill을 흉내 낸다(Codex 샌드박스에서 실제로 그랬다).
function fakeTaskkill() {
  const killer = new EventEmitter();
  killer.unrefCalls = 0;
  killer.unref = () => {
    killer.unrefCalls += 1;
  };
  return killer;
}

function fakeChild(pid) {
  return { pid, killed: false, exitCode: null, killCalls: 0, kill() { this.killCalls += 1; } };
}

test("taskkill이 끝나지 않으면 정해 둔 시간 뒤에 직계 프로세스를 직접 끄고 taskkill은 놓아 준다", async () => {
  const killer = fakeTaskkill();
  const child = fakeChild(4242);
  killTree(child, "win32", { timeoutMs: 20, spawnTaskkill: () => killer });
  // taskkill이 트리를 훑기 전에 부모를 먼저 끄면 자손이 고아가 되므로, 시간이 되기 전에는 끄지 않는다.
  assert.equal(child.killCalls, 0);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(child.killCalls, 1);
  assert.equal(killer.unrefCalls, 1);
  // taskkill이 늦게 끝나도 두 번 끄지 않는다.
  killer.emit("close");
  assert.equal(child.killCalls, 1);
});

test("taskkill이 제때 끝나면 그때 직계 프로세스를 닫고 시간 제한은 끼어들지 않는다", async () => {
  const killer = fakeTaskkill();
  const child = fakeChild(4243);
  killTree(child, "win32", { timeoutMs: 40, spawnTaskkill: () => killer });
  killer.emit("close");
  assert.equal(child.killCalls, 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(child.killCalls, 1);
  assert.equal(killer.unrefCalls, 0);
});

