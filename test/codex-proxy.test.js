const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const {
  CONFIG_MARKER,
  CodexProxy,
  accessTokenExpiresAtMs,
  buildBaseUrlLine,
  injectBaseUrl,
  parseRetryDelayMs,
  refreshAuthFileIfStale,
  stripAgoraProxyLines,
} = require("../src/codex-proxy");

function fakeJwt(payload) {
  const encode = (value) =>
    Buffer.from(JSON.stringify(value)).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${encode({ alg: "none" })}.${encode(payload)}.sig`;
}

// 테스트용 계정 풀: authPath를 실제 파일 대신 토큰 문자열 자체로 씁니다.
function poolProxy({ upstreamPort, accounts, notifySwitch, port }) {
  return new CodexProxy({
    upstreamBase: `http://127.0.0.1:${upstreamPort}/backend-api/codex`,
    port,
    resolveAccounts: async () => accounts,
    readAuth: (authPath) => ({ accessToken: authPath, accountId: `id-${authPath}` }),
    notifySwitch,
  });
}

function startUpstream(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve(server));
  });
}

// --- WebSocket 터널 테스트용 결정적 정리 ---
//
// `server.close()`는 **새 연결만 막는다.** 이미 upgrade된 소켓은 그대로 살아 있어,
// 프록시가 터널을 끊는 순간 그 소켓이 ECONNRESET을 낸다. 그 시점이 테스트 함수가
// 반환된 뒤이면 node:test가 "테스트 종료 후 비동기 활동"으로 잡아 파일 전체를
// 실패시킨다(에러 리스너가 없으면 uncaughtException이 되기 때문).
//
// 그래서 두 가지를 함께 한다: 소켓마다 error를 흡수하고, 테스트가 끝나기 전에
// 우리 쪽 소켓을 직접 끊는다. 대기(sleep)로 덮지 않는다.
function trackServerSockets(server) {
  const sockets = new Set();
  const track = (socket) => {
    if (!socket || sockets.has(socket)) return;
    sockets.add(socket);
    // 상대가 RST로 끊는 것은 이 테스트에서 정상 종료 경로다. 실패로 만들지 않는다.
    socket.on("error", () => {});
    socket.once("close", () => sockets.delete(socket));
  };
  server.on("connection", track);
  server.on("upgrade", (_request, socket) => track(socket));
  return {
    destroyAll() {
      for (const socket of [...sockets]) socket.destroy();
      sockets.clear();
    },
  };
}

// 살아 있는 소켓을 먼저 끊고 close 완료까지 기다린다.
// 소켓이 남아 있으면 close 콜백은 영원히 오지 않는다.
async function closeServer(server, tracker) {
  tracker?.destroyAll();
  await new Promise((resolve) => server.close(resolve));
}

// timeout handle을 잡아 두고 성공·실패 어느 쪽이든 반드시 해제한다.
// 해제하지 않으면 타이머가 이벤트 루프를 붙잡아 테스트 파일이 그 시간만큼
// 늘어지고, 그 사이에 터널 정리 오류가 테스트 밖으로 새어 나온다.
function withDeadline(ms, message, executor) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(message)), ms);
    const settle = (fn) => (value) => {
      clearTimeout(timer);
      fn(value);
    };
    executor(settle(resolve), settle(reject));
  });
}

test("config 주입은 루트 영역의 첫 테이블 앞에 marker와 base_url을 넣는다", () => {
  const content = ['model = "gpt-5"', "", "[plugins.chrome]", 'x = "y"'].join("\n");
  const result = injectBaseUrl(content, 10161);
  const lines = result.content.split("\n");
  const markerIndex = lines.indexOf(CONFIG_MARKER);

  assert.equal(result.keptUserBaseUrl, false);
  assert.ok(markerIndex >= 0);
  assert.equal(lines[markerIndex + 1], buildBaseUrlLine(10161));
  assert.ok(markerIndex < lines.indexOf("[plugins.chrome]"));
});

test("config 주입은 멱등이고 사용자 소유 openai_base_url은 존중한다", () => {
  const first = injectBaseUrl("", 10161).content;
  const second = injectBaseUrl(first, 10162).content;
  assert.equal(second.split("\n").filter((line) => line === CONFIG_MARKER).length, 1);
  assert.match(second, /10162/);
  assert.doesNotMatch(second, /10161/);

  const userOwned = injectBaseUrl('openai_base_url = "http://127.0.0.1:9/v1"', 10161);
  assert.equal(userOwned.keptUserBaseUrl, true);
  assert.doesNotMatch(userOwned.content, /10161/);
});

test("config 제거는 marker와 그 다음 base_url 줄만 걷어낸다", () => {
  const injected = injectBaseUrl(['model = "gpt-5"', "[a]", 'b = "c"'].join("\n"), 10161).content;
  const stripped = stripAgoraProxyLines(injected);
  assert.doesNotMatch(stripped, /agora-codex-proxy|openai_base_url/);
  assert.match(stripped, /model = "gpt-5"/);
  assert.match(stripped, /\[a\]/);
});

test("JWT exp 클레임으로 만료 시각을 계산하고 형식이 다르면 null을 준다", () => {
  assert.equal(accessTokenExpiresAtMs(fakeJwt({ exp: 1000 })), 1000 * 1000);
  assert.equal(accessTokenExpiresAtMs("not-a-jwt"), null);
});

test("만료 임박한 Codex 토큰은 refresh token으로 갱신하고 auth 파일에 원자 저장한다", async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "codepet-proxy-refresh-"));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  const authPath = path.join(home, "auth.json");
  const original = {
    auth_mode: "chatgpt",
    tokens: {
      account_id: "workspace-a",
      access_token: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 30 }),
      refresh_token: "refresh-old",
      id_token: "id-old",
    },
  };
  fs.writeFileSync(authPath, JSON.stringify(original), "utf8");

  let request = null;
  const refreshed = await refreshAuthFileIfStale(authPath, {
    fetchImpl: async (url, options) => {
      request = { url, options };
      return {
        ok: true,
        async json() {
          return {
            access_token: fakeJwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
            refresh_token: "refresh-new",
            id_token: "id-new",
          };
        },
      };
    },
  });

  const saved = JSON.parse(fs.readFileSync(authPath, "utf8"));
  assert.match(request.url, /auth\.openai\.com\/oauth\/token$/);
  assert.equal(JSON.parse(request.options.body).refresh_token, "refresh-old");
  assert.equal(refreshed.tokens.refresh_token, "refresh-new");
  assert.equal(saved.tokens.refresh_token, "refresh-new");
  assert.equal(saved.tokens.account_id, "workspace-a");
  assert.ok(saved.last_refresh);
});

test("429 응답의 재시도 지연은 retry-after 헤더와 본문 필드를 순서대로 읽는다", () => {
  assert.equal(parseRetryDelayMs("", { "retry-after": "30" }), 30000);
  assert.equal(parseRetryDelayMs('{"resets_in_seconds":120}'), 120000);
  assert.equal(parseRetryDelayMs("plain text"), null);
});

test("프록시는 /v1 경로를 벗기고 활성 계정 인증 헤더를 주입해 중계한다", async () => {
  let seen = null;
  const upstream = await startUpstream((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += chunk));
    request.on("end", () => {
      seen = { url: request.url, headers: request.headers, body };
      response.writeHead(200, { "content-type": "application/json" });
      response.end('{"ok":true}');
    });
  });

  const proxy = poolProxy({
    upstreamPort: upstream.address().port,
    accounts: [{ key: "a", label: "A", authPath: "token-a" }],
    port: 19161,
  });
  const proxyPort = await proxy.start();

  try {
    const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer stale-desktop-token",
        "chatgpt-account-id": "acct-old",
        session_id: "sess-1",
      },
      body: '{"model":"gpt-5"}',
    });

    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(seen.url, "/backend-api/codex/responses");
    assert.equal(seen.headers.authorization, "Bearer token-a");
    assert.equal(seen.headers["chatgpt-account-id"], "id-token-a");
    assert.equal(seen.headers.session_id, "sess-1");
    assert.equal(seen.body, '{"model":"gpt-5"}');
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test("한도(429)를 맞으면 다음 계정으로 자동 로테이션하고 쿨다운을 기록한다", async () => {
  const hits = [];
  const upstream = await startUpstream((request, response) => {
    hits.push(request.headers.authorization);
    if (request.headers.authorization === "Bearer token-a") {
      response.writeHead(429, { "content-type": "application/json" });
      response.end('{"resets_in_seconds":3600}');
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"ok":"b"}');
  });

  const switched = [];
  const proxy = poolProxy({
    upstreamPort: upstream.address().port,
    accounts: [
      { key: "a", label: "A", authPath: "token-a" },
      { key: "b", label: "B", authPath: "token-b" },
    ],
    notifySwitch: (account, reason) => switched.push({ key: account.key, reason }),
    port: 19181,
  });
  const proxyPort = await proxy.start();

  try {
    const first = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), { ok: "b" });
    assert.deepEqual(hits, ["Bearer token-a", "Bearer token-b"]);
    assert.deepEqual(switched, [{ key: "b", reason: "quota" }]);
    assert.equal(proxy.isCoolingDown("a"), true);
    assert.equal(proxy.isCoolingDown("b"), false);

    // 쿨다운 중에는 a를 건너뛰고 바로 b로 갑니다.
    hits.length = 0;
    const second = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(second.status, 200);
    assert.deepEqual(hits, ["Bearer token-b"]);
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test("인증 실패(401)를 맞으면 같은 요청을 다음 계정으로 재시도하고 실패 계정을 쿨다운한다", async () => {
  const hits = [];
  const upstream = await startUpstream((request, response) => {
    hits.push(request.headers.authorization);
    if (request.headers.authorization === "Bearer token-a") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end('{"error":"expired"}');
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end('{"ok":"b"}');
  });

  const proxy = poolProxy({
    upstreamPort: upstream.address().port,
    accounts: [
      { key: "a", label: "A", authPath: "token-a" },
      { key: "b", label: "B", authPath: "token-b" },
    ],
    port: 19186,
  });
  const proxyPort = await proxy.start();

  try {
    const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: "b" });
    assert.deepEqual(hits, ["Bearer token-a", "Bearer token-b"]);
    assert.equal(proxy.isCoolingDown("a"), true);
    assert.equal(proxy.isCoolingDown("b"), false);
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test("모든 계정이 한도 초과면 마지막 429 응답을 그대로 전달한다", async () => {
  const upstream = await startUpstream((request, response) => {
    response.writeHead(429, { "content-type": "application/json" });
    response.end('{"error":"limit"}');
  });

  const proxy = poolProxy({
    upstreamPort: upstream.address().port,
    accounts: [
      { key: "a", label: "A", authPath: "token-a" },
      { key: "b", label: "B", authPath: "token-b" },
    ],
    port: 19191,
  });
  const proxyPort = await proxy.start();

  try {
    const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: "POST",
      body: "{}",
    });
    assert.equal(response.status, 429);
    assert.equal(proxy.isCoolingDown("a"), true);
    assert.equal(proxy.isCoolingDown("b"), true);
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test("저장 계정이 없으면 들어온 인증 헤더를 그대로 통과시킨다", async () => {
  let seen = null;
  const upstream = await startUpstream((request, response) => {
    seen = request.headers;
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });

  const proxy = new CodexProxy({
    upstreamBase: `http://127.0.0.1:${upstream.address().port}`,
    port: 19171,
    resolveAccounts: async () => [],
  });
  const proxyPort = await proxy.start();

  try {
    await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: "POST",
      headers: { authorization: "Bearer passthrough-token" },
      body: "{}",
    });
    assert.equal(seen.authorization, "Bearer passthrough-token");
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test("WebSocket 업그레이드는 인증을 갈아끼운 원시 터널로 중계한다", async () => {
  const net = require("node:net");
  let upgradeHeaders = null;
  const upstream = http.createServer();
  const upstreamSockets = trackServerSockets(upstream);
  upstream.on("upgrade", (request, socket) => {
    upgradeHeaders = request.headers;
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n"
    );
    // 터널이 끊긴 뒤 도착한 write는 무시한다(정상 종료 경로).
    socket.on("data", (chunk) => {
      if (!socket.destroyed) socket.write(`echo:${chunk}`);
    });
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  const proxy = poolProxy({
    upstreamPort: upstream.address().port,
    accounts: [{ key: "a", label: "A", authPath: "token-a" }],
    port: 19201,
  });
  const proxyPort = await proxy.start();

  let client = null;
  try {
    const result = await withDeadline(5000, "websocket test timeout", (resolve, reject) => {
      client = net.connect(proxyPort, "127.0.0.1", () => {
        client.write(
          [
            "GET /v1/responses HTTP/1.1",
            `Host: 127.0.0.1:${proxyPort}`,
            "Connection: Upgrade",
            "Upgrade: websocket",
            "Sec-WebSocket-Key: dGVzdA==",
            "Sec-WebSocket-Version: 13",
            "Authorization: Bearer stale-token",
            "",
            "",
          ].join("\r\n")
        );
      });
      let data = "";
      let sentPayload = false;
      client.on("data", (chunk) => {
        data += chunk;
        if (!sentPayload && data.includes("101")) {
          sentPayload = true;
          client.write("ping");
          return;
        }
        // 소켓 정리는 finally가 맡는다. 여기서 destroy하면 그 뒤의 터널
        // teardown이 테스트 밖에서 일어난다.
        if (data.includes("echo:ping")) resolve(data);
      });
      // resolve 이후에 도착하는 RST도 이 리스너가 흡수한다(reject는 무시된다).
      client.on("error", reject);
    });

    assert.match(result, /101 Switching Protocols/);
    assert.match(result, /echo:ping/);
    assert.equal(upgradeHeaders.authorization, "Bearer token-a");
    assert.equal(upgradeHeaders["chatgpt-account-id"], "id-token-a");
  } finally {
    // 클라이언트를 먼저 끊어 프록시 teardown을 유발하고, 우리 쪽 upstream
    // 소켓도 직접 끊은 뒤 close 완료까지 기다린다.
    client?.destroy();
    proxy.stop();
    await closeServer(upstream, upstreamSockets);
  }
});

test("disableProxyInConfig는 마커가 없으면 파일을 건드리지 않는다", () => {
  const { disableProxyInConfig, enableProxyInConfig } = require("../src/codex-proxy");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "codepet-cfg-"));
  const cfg = path.join(dir, "config.toml");
  try {
    fs.writeFileSync(cfg, 'model = "gpt-5"\n');
    // 수정 시각을 과거로 고정해 두면, 같은 내용으로 다시 써도 시각이 바뀌어 드러난다.
    const past = new Date(2000, 0, 1);
    fs.utimesSync(cfg, past, past);
    disableProxyInConfig(cfg);
    // 마커가 없으므로 재기록되지 않아야 함 (내용 동일)
    assert.equal(fs.readFileSync(cfg, "utf8"), 'model = "gpt-5"\n');
    assert.equal(fs.statSync(cfg).mtimeMs, past.getTime());

    enableProxyInConfig(19999, cfg);
    assert.match(fs.readFileSync(cfg, "utf8"), /agora-codex-proxy/);
    disableProxyInConfig(cfg);
    assert.doesNotMatch(fs.readFileSync(cfg, "utf8"), /agora-codex-proxy/);
    assert.match(fs.readFileSync(cfg, "utf8"), /model = "gpt-5"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("계정 주입 시 클라이언트의 옛 chatgpt-account-id 헤더는 제거된다", async () => {
  let seen = null;
  const upstream = await startUpstream((request, response) => {
    seen = request.headers;
    response.writeHead(200, { "content-type": "application/json" });
    response.end("{}");
  });
  // authPath에 accountId 없는 계정 (readAuth가 accountId 미포함 반환)
  const proxy = new CodexProxy({
    upstreamBase: `http://127.0.0.1:${upstream.address().port}/backend-api/codex`,
    port: 19211,
    resolveAccounts: async () => [{ key: "a", label: "A", authPath: "token-a" }],
    readAuth: () => ({ accessToken: "token-a", accountId: null }),
  });
  const proxyPort = await proxy.start();
  try {
    await fetch(`http://127.0.0.1:${proxyPort}/v1/responses`, {
      method: "POST",
      headers: { authorization: "Bearer old", "chatgpt-account-id": "old-acct" },
      body: "{}",
    });
    assert.equal(seen.authorization, "Bearer token-a");
    // 주입 계정에 accountId가 없으면 옛 헤더가 새어나가면 안 됨
    assert.equal(seen["chatgpt-account-id"], undefined);
  } finally {
    proxy.stop();
    upstream.close();
  }
});

test("WebSocket 핸드셰이크 중 upstream이 닫으면 hang하지 않고 다음 후보로 넘어간다", async () => {
  const net = require("node:net");
  let attempt = 0;
  // 첫 연결은 헤더 완성 전 소켓을 닫고, 두 번째는 101을 준다.
  const upstream = net.createServer((socket) => {
    attempt += 1;
    if (attempt === 1) {
      socket.on("data", () => socket.destroy());
      return;
    }
    socket.on("data", () => {
      if (!socket.destroyed) {
        socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n\r\n");
      }
    });
  });
  const upstreamSockets = trackServerSockets(upstream);
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));

  const proxy = poolProxy({
    upstreamPort: upstream.address().port,
    accounts: [
      { key: "a", label: "A", authPath: "token-a" },
      { key: "b", label: "B", authPath: "token-b" },
    ],
    port: 19221,
  });
  const proxyPort = await proxy.start();

  let client = null;
  try {
    const status = await withDeadline(4000, "hang: no response", (resolve, reject) => {
      client = net.connect(proxyPort, "127.0.0.1", () => {
        client.write(
          `GET /v1/responses HTTP/1.1\r\nHost: 127.0.0.1:${proxyPort}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n`
        );
      });
      let data = "";
      client.on("data", (chunk) => {
        data += chunk;
        // 소켓 정리는 finally가 맡는다.
        if (data.includes("\r\n")) resolve(data.split("\r\n")[0]);
      });
      client.on("error", reject);
    });
    assert.match(status, /101/);
  } finally {
    client?.destroy();
    proxy.stop();
    await closeServer(upstream, upstreamSockets);
  }
});
