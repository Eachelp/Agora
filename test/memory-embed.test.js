"use strict";

// 6-1a 뜻으로 기억 찾기의 검색기(src/agora/memory/embed.js), 연상 칸에 더하는 고르기(select.js), 캐시 파일 정리(store.js removeScope).
// 서버는 가짜 HTTP 서버(127.0.0.1)다. 벡터는 낱말 묶음마다 한 축인 가짜 모델이라 "릴리스"와 "배포"처럼 낱말은 달라도 뜻이 같은 글이 가깝다.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");

const { createMemoryStore } = require("../src/agora/memory/store");
const { selectForTurn } = require("../src/agora/memory/select");
const { createEmbedSearch, checkEmbed } = require("../src/agora/memory/embed");

const SCOPE = "project-p1";
const CONCEPTS = [/배포|릴리스|출시/, /점심|식사|메뉴/, /색상|디자인|테마/];
const vec = (text) => {
  const v = CONCEPTS.map((re) => (re.test(text) ? 1 : 0));
  return v.some(Boolean) ? [...v, 0] : [0, 0, 0, 1];
};
const okReply = (body) => ({ body: { data: body.input.map((text, index) => ({ index, embedding: vec(text) })) } });

async function startServer(t, reply = okReply) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      const out = reply(body, requests.length);
      setTimeout(() => {
        res.writeHead(out.status || 200, { "content-type": "application/json", ...out.headers });
        res.end(typeof out.body === "string" ? out.body : JSON.stringify(out.body));
      }, handle.delay);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const handle = {
    server, requests, delay: 0,
    url: `http://127.0.0.1:${server.address().port}/v1/embeddings`,
    config: (model = "m1") => ({ url: handle.url, model }),
  };
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }));
  return handle;
}

function makeStore(t, texts) {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agora-embed-")), "builtin");
  t.after(() => fs.rmSync(path.dirname(dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const store = createMemoryStore({ dir });
  const records = texts.map((text) => store.add(SCOPE, { type: "decision", trust: "user", text }).record);
  return { store, records, dir };
}

const TEXTS = ["배포는 승인을 받은 뒤에만 한다", "점심은 한식으로 정한다", "기본 테마는 어두운 색으로 한다"];
// 이 시험들은 시간 제한이 아니라 동작을 본다. 부하가 큰 PC에서 흔들리지 않게 기다림을 넉넉히 준다.
const patient = () => createEmbedSearch({ waitMs: 5000 });
const pickIds = async (search, store, query, config) => [...await search.pick(store, [SCOPE], query, config)];
const warnings = (t) => t.mock.method(console, "warn", () => {}).mock;

async function until(check, ms = 3000) {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    assert.ok(Date.now() < end, "기다리던 일이 일어나지 않았다");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

test("정상: 낱말이 달라도 뜻이 가까운 기억의 id만 돌려주고, 요청은 {model, input} POST에 인증 헤더가 없다", async (t) => {
  const server = await startServer(t);
  const { store, records } = makeStore(t, TEXTS);
  assert.deepEqual(await pickIds(patient(), store, "릴리스 일정은 어떻게 돼?", server.config()), [records[0].id]);
  assert.equal(server.requests.length, 1);
  const [request] = server.requests;
  assert.equal(request.method, "POST");
  assert.equal(request.url, "/v1/embeddings");
  assert.deepEqual(request.body, { model: "m1", input: ["릴리스 일정은 어떻게 돼?", ...TEXTS] });
  assert.ok(!("authorization" in request.headers), "인증 헤더를 보내지 않는다");
  // 뜻이 먼 질문은 아무것도 고르지 않는다(코사인 0.78 문턱).
  assert.deepEqual(await pickIds(patient(), store, "전혀 다른 이야기", server.config()), []);
});

test("문턱 이상 가운데 가까운 순으로 2건까지만 돌려준다", async (t) => {
  const server = await startServer(t, (body) => ({ body: { data: body.input.map((text, index) => ({ index, embedding: text === "질문" ? [1, 0] : text === "가까움" ? [1, 0.1] : text === "조금 가까움" ? [1, 0.4] : text === "경계" ? [1, 0.7] : text === "문턱 아래" ? [1, 1] : [0, 1] })) } }));
  const { store, records } = makeStore(t, ["조금 가까움", "가까움", "경계", "문턱 아래"]);
  // 코사인: 가까움 0.995, 조금 가까움 0.928, 경계 0.82(문턱 위인데 셋째), 문턱 아래 0.71 → 위 둘.
  assert.deepEqual(await pickIds(patient(), store, "질문", server.config()), [records[1].id, records[0].id]);
  const below = makeStore(t, ["문턱 아래"]);
  assert.deepEqual(await pickIds(patient(), below.store, "질문", server.config()), []);
});

test("캐시: 다음 질의는 질의만 묻고, 바뀐 기억만 다시 묻고, 재시작한 앱은 파일에서 읽는다", async (t) => {
  const server = await startServer(t);
  const { store, records, dir } = makeStore(t, TEXTS);
  const search = patient();
  await pickIds(search, store, "릴리스 일정", server.config());
  assert.deepEqual(server.requests[0].body.input.slice(1), TEXTS, "처음에는 기억 전부");
  const file = path.join(dir, `embed-${SCOPE}.json`);
  const saved = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.equal(saved.model, "m1");
  assert.deepEqual(Object.keys(saved.entries).sort(), records.map((r) => r.id).sort());
  assert.deepEqual(Object.keys(saved.entries[records[0].id]).sort(), ["hash", "vector"]);

  await pickIds(search, store, "출시 계획", server.config());
  assert.deepEqual(server.requests[1].body.input, ["출시 계획"], "질의만 묻는다");

  // 본문을 고친 기억만 다시 묻는다(고치면 새 id의 레코드가 된다).
  const edited = store.replace(SCOPE, records[1].id, { type: "decision", trust: "user", text: "점심은 일식으로 정한다" }).record;
  assert.deepEqual(await pickIds(search, store, "출시 계획", server.config()), [records[0].id]);
  assert.deepEqual(server.requests[2].body.input, ["출시 계획", edited.text]);
  const afterEdit = JSON.parse(fs.readFileSync(file, "utf8"));
  assert.ok(!(records[1].id in afterEdit.entries), "바뀌기 전 기억의 벡터는 캐시에서 빠진다");
  assert.ok(edited.id in afterEdit.entries);

  const restarted = patient();
  await pickIds(restarted, store, "출시 일정", server.config());
  assert.deepEqual(server.requests[3].body.input, ["출시 일정"], "다시 시작해도 파일 캐시로 질의만 묻는다");
});

test("지운 기억의 벡터는 다음 검색에서 캐시 파일에서도 빠진다", async (t) => {
  const server = await startServer(t);
  const { store, records, dir } = makeStore(t, TEXTS);
  const search = patient();
  await pickIds(search, store, "릴리스", server.config());
  store.markDeleted(SCOPE, records[2].id);
  await pickIds(search, store, "릴리스", server.config());
  const saved = JSON.parse(fs.readFileSync(path.join(dir, `embed-${SCOPE}.json`), "utf8"));
  assert.deepEqual(Object.keys(saved.entries).sort(), [records[0].id, records[1].id].sort());
});

test("모델이 바뀌면 캐시를 버리고 기억 전부를 다시 묻는다", async (t) => {
  const server = await startServer(t);
  const { store, dir } = makeStore(t, TEXTS);
  await pickIds(patient(), store, "릴리스", server.config("m1"));
  await pickIds(patient(), store, "릴리스", server.config("m2"));
  assert.deepEqual(server.requests[1].body, { model: "m2", input: ["릴리스", ...TEXTS] });
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, `embed-${SCOPE}.json`), "utf8")).model, "m2");
});

test("망가진 캐시 파일은 버리고 다시 묻는다", async (t) => {
  const server = await startServer(t);
  const { store, dir } = makeStore(t, TEXTS);
  fs.writeFileSync(path.join(dir, `embed-${SCOPE}.json`), "{ 깨진 파일", "utf8");
  assert.equal((await pickIds(patient(), store, "릴리스", server.config())).length, 1);
  assert.equal(server.requests[0].body.input.length, 1 + TEXTS.length);
});

test("한 번에 64개까지만 묻는다", async (t) => {
  const server = await startServer(t);
  const { store } = makeStore(t, Array.from({ length: 150 }, (_, i) => `기억 ${i} 번째 점심`));
  await pickIds(patient(), store, "식사", server.config());
  assert.deepEqual(server.requests.map((r) => r.body.input.length), [64, 64, 23]);
});

test("느림: 0.2초 안에 못 끝나면 그 턴은 빈 집합이고, 묻는 일은 이어져 다음 턴부터 캐시로 고른다", async (t) => {
  const server = await startServer(t);
  server.delay = 600;
  const { store, records } = makeStore(t, TEXTS);
  const search = createEmbedSearch();
  const started = Date.now();
  assert.deepEqual(await pickIds(search, store, "릴리스 일정", server.config()), []);
  const waited = Date.now() - started;
  assert.ok(waited >= 150 && waited < 500, `0.2초 근처에서 포기한다(${waited}ms)`);
  // 묻는 중에 온 질의는 겹쳐 묻지 않고 빈 집합이다.
  assert.deepEqual(await pickIds(search, store, "릴리스 일정", server.config()), []);
  assert.equal(server.requests.length, 1);
  server.delay = 0;
  assert.deepEqual(await until(async () => {
    const ids = await pickIds(search, store, "릴리스 일정", server.config());
    return ids.length ? ids : null;
  }), [records[0].id]);
  assert.deepEqual(server.requests.at(-1).body.input, ["릴리스 일정"], "채워진 캐시를 쓴다");
});

test("서버가 꺼져 있으면 던지지 않고 빈 집합이며, 이유는 한 번만 기록한다", async (t) => {
  const server = await startServer(t);
  const config = server.config();
  await new Promise((resolve) => { server.server.close(resolve); });
  const { store } = makeStore(t, TEXTS);
  const warn = warnings(t);
  const search = patient();
  assert.deepEqual(await pickIds(search, store, "릴리스", config), []);
  assert.deepEqual(await pickIds(search, store, "릴리스", config), []);
  assert.equal(warn.callCount(), 1);
  assert.match(String(warn.calls[0].arguments[1]), /연결하지 못했습니다/);
});

test("잘못된 응답(오류 상태·JSON 아님·모양 다름·개수 다름·숫자 아님·차원 다름)은 모두 조용히 빈 집합이다", async (t) => {
  const bad = {
    "오류 상태": () => ({ status: 500, body: "{}" }),
    "JSON 아님": () => ({ body: "<html>" }),
    "data 없음": () => ({ body: { result: [] } }),
    "개수 다름": (body) => ({ body: { data: [{ embedding: vec(body.input[0]) }] } }),
    "숫자 아님": (body) => ({ body: { data: body.input.map(() => ({ embedding: ["a", "b"] })) } }),
    "차원 다름": (body) => ({ body: { data: body.input.map((_, i) => ({ embedding: i ? [1, 0] : [1, 0, 0] })) } }),
  };
  for (const [name, reply] of Object.entries(bad)) {
    const server = await startServer(t, reply);
    const { store, dir } = makeStore(t, TEXTS);
    const warn = warnings(t);
    assert.deepEqual(await pickIds(patient(), store, "릴리스", server.config()), [], name);
    assert.equal(warn.callCount(), 1, name);
    assert.ok(!fs.existsSync(path.join(dir, `embed-${SCOPE}.json`)), `${name}: 잘못된 응답은 캐시에 남기지 않는다`);
    warn.restore();
  }
});

test("서버가 성공한 뒤 다시 실패하면 그 문제는 또 한 번 기록한다", async (t) => {
  let failing = true;
  const server = await startServer(t, (body) => (failing ? { status: 503, body: "{}" } : okReply(body)));
  const { store, records } = makeStore(t, TEXTS);
  const warn = warnings(t);
  const search = patient();
  await pickIds(search, store, "릴리스", server.config());
  await pickIds(search, store, "릴리스", server.config());
  assert.equal(warn.callCount(), 1);
  failing = false;
  assert.deepEqual(await pickIds(search, store, "릴리스", server.config()), [records[0].id]);
  failing = true;
  await pickIds(search, store, "릴리스", server.config());
  assert.equal(warn.callCount(), 2);
});

test("로컬 서버가 다른 주소로 돌려보내도 따라가지 않는다(기억 본문이 PC 밖으로 나가지 않게)", async (t) => {
  const elsewhere = await startServer(t);
  const server = await startServer(t, () => ({ status: 307, headers: { location: elsewhere.url }, body: "{}" }));
  const { store } = makeStore(t, TEXTS);
  warnings(t);
  assert.deepEqual(await pickIds(patient(), store, "릴리스", server.config()), []);
  assert.equal(elsewhere.requests.length, 0);
});

test("기억이 없거나 질의가 비면 서버에 묻지 않는다", async (t) => {
  const server = await startServer(t);
  const { store } = makeStore(t, []);
  assert.deepEqual(await pickIds(patient(), store, "릴리스", server.config()), []);
  const filled = makeStore(t, TEXTS);
  assert.deepEqual(await pickIds(patient(), filled.store, "   ", server.config()), []);
  assert.equal(server.requests.length, 0);
});

test("checkEmbed는 한 번 묻고 차원 수를 돌려주며, 실패는 이유를 담아 던진다", async (t) => {
  const server = await startServer(t);
  assert.equal(await checkEmbed(server.config()), 4);
  assert.deepEqual(server.requests[0].body, { model: "m1", input: ["연결 확인"] });
  const broken = await startServer(t, () => ({ status: 404, body: "{}" }));
  await assert.rejects(checkEmbed(broken.config()), /404/);
  await new Promise((resolve) => { broken.server.close(resolve); });
  await assert.rejects(checkEmbed(broken.config()), /연결하지 못했습니다/);
});

test("고르기: 뜻이 가까운 기억은 낱말이 겹치지 않아도 연상 칸에 더해지고, 없으면 지금과 같다", async (t) => {
  const { store, records } = makeStore(t, TEXTS);
  const query = "릴리스 일정은 어떻게 돼?";
  assert.deepEqual(selectForTurn(store, { projectId: "p1", query }), [], "낱말이 겹치지 않으면 낱말 검색만으로는 못 찾는다");
  const picked = selectForTurn(store, { projectId: "p1", query, semantic: new Set([records[0].id]) });
  assert.deepEqual(picked.map((p) => [p.selectedBy, p.record.id, p.counted]), [["assoc", records[0].id, true]]);
  // 이미 고른 기억은 겹치지 않고, 없는 id는 무시한다.
  store.setPinned(SCOPE, records[0].id, true);
  assert.deepEqual(selectForTurn(store, { projectId: "p1", query, semantic: new Set([records[0].id, "없는-id"]) }).map((p) => p.selectedBy), ["pinned"]);
});

test("프로젝트를 지우면(removeScope) 그 범위의 벡터 캐시 파일도 지운다", async (t) => {
  const server = await startServer(t);
  const { store, dir } = makeStore(t, TEXTS);
  await pickIds(patient(), store, "릴리스", server.config());
  const file = path.join(dir, `embed-${SCOPE}.json`);
  assert.ok(fs.existsSync(file));
  store.removeScope(SCOPE);
  assert.ok(!fs.existsSync(file));
});

test("지운 기억 완전히 지우기(purge)는 그 범위의 벡터 캐시 파일도 지운다. 지울 것이 없으면 건드리지 않는다", async (t) => {
  const server = await startServer(t);
  const { store, records, dir } = makeStore(t, TEXTS);
  await pickIds(patient(), store, "릴리스", server.config());
  const file = path.join(dir, `embed-${SCOPE}.json`);
  assert.equal(store.purge(SCOPE), 0);
  assert.ok(fs.existsSync(file), "지운 기억이 없으면 그대로");
  store.markDeleted(SCOPE, records[0].id);
  assert.equal(store.purge(SCOPE), 1);
  assert.ok(!fs.existsSync(file));
});
