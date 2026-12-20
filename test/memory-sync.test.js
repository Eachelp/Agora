"use strict";

// 6-4a 기억 동기화 폴더의 코어(src/agora/memory/sync.js)와 저장소의 들여오기(store.importRecords).
// 기기 둘은 임시 폴더 둘(각자의 memory/builtin)이고, 공유 폴더는 임시 폴더 하나다. 실제 ~/.agora와 외부 서비스는 닿지 않는다.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createMemoryStore } = require("../src/agora/memory/store");
const { syncMemory, describeSync } = require("../src/agora/memory/sync");

const A = "aaaaaaaa";
const B = "bbbbbbbb";
const DAY = Date.parse("2026-12-20T09:00:00+09:00");
const P = "project-p1";
const input = (text, extra = {}) => ({ type: "decision", text, trust: "agent", source: { sessionId: "s1", messageId: "m1", author: "claude" }, ...extra });
// 범위 키는 명세대로 따로 계산한다(NFKC, 앞뒤 공백 없이, 소문자, sha256 앞 16자).
const keyOf = (name) => crypto.createHash("sha256").update(name.normalize("NFKC").trim().toLowerCase()).digest("hex").slice(0, 16);

// 기기 하나: 자기 memory/builtin과 시계. 시계는 at()으로 정해, 누가 나중에 바꿨는지를 시험이 정한다.
function makeDevice(root, id, projects = [{ id: "p1", name: "배포" }]) {
  let clock = DAY;
  const dir = path.join(root, id, "memory", "builtin");
  return { id, dir, projects, store: createMemoryStore({ dir, now: () => clock }), at: (ms) => { clock = DAY + ms; } };
}

function setup(t, projectsB) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "agora-sync-")));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const folder = path.join(root, "shared");
  fs.mkdirSync(folder);
  const a = makeDevice(root, A);
  const b = makeDevice(root, B, projectsB);
  for (const d of [a, b]) d.sync = (target = folder, mode = "all") => syncMemory({ store: d.store, projects: d.projects, folder: target, device: d.id, mode, now: () => DAY });
  return { root, folder, a, b, file: (key, id) => path.join(folder, "agora-memory", key, `${id}.json`) };
}

const texts = (store, scope = P) => store.list(scope).filter((r) => r.status === "active").map((r) => r.text);

test("두 기기: 더하기·고치기(대체 이력)·고정·지우기가 오가고, 개인 범위와 프로젝트 범위가 따로 간다", async (t) => {
  const { a, b, file } = setup(t);
  a.at(1000);
  const first = a.store.add(P, input("배포는 금요일 오후에만 한다")).record;
  a.store.add("user", input("답은 한국어로 한다", { type: "preference", trust: "user" }));
  assert.deepEqual(await a.sync(), { merged: 0, rejected: 0, skipped: 0, written: 2, duplicated: [] });
  assert.ok(fs.existsSync(file("user", A)) && fs.existsSync(file(keyOf("배포"), A)));

  // B가 가져온다. 자기 파일도 쓴다(그 기기가 아는 범위의 전부).
  assert.equal((await b.sync()).merged, 2);
  assert.deepEqual(texts(b.store), ["배포는 금요일 오후에만 한다"]);
  assert.deepEqual(texts(b.store, "user"), ["답은 한국어로 한다"]);
  assert.deepEqual(b.store.get(P, first.id), a.store.get(P, first.id), "같은 id, 같은 판");

  // B가 글을 고친다(대체 레코드 + 고정), A가 가져온다: 옛 판은 대체됨, 이력이 이어진다.
  b.at(5000);
  const edited = b.store.replace(P, first.id, { text: "배포는 금요일 오후 3시 이후에만 한다", trust: "user", source: { author: "user" } }).record;
  b.store.setPinned(P, edited.id, true);
  await b.sync();
  assert.equal((await a.sync()).merged, 1, "대체 레코드 하나(고정은 그 레코드의 마지막 판). 옛 판은 같아서 받지 않는다");
  assert.equal(a.store.get(P, first.id).status, "superseded");
  assert.equal(a.store.get(P, edited.id).pinned, true);
  assert.deepEqual(a.store.history(P, edited.id).map((r) => r.text), ["배포는 금요일 오후 3시 이후에만 한다", "배포는 금요일 오후에만 한다"]);

  // A가 지운다, B가 가져온다. 지운 레코드도 같은 규칙으로 건너간다.
  a.at(9000);
  assert.ok(a.store.markDeleted(P, edited.id));
  await a.sync();
  await b.sync();
  assert.equal(b.store.get(P, edited.id).status, "deleted");
  assert.deepEqual(texts(b.store), []);
  assert.equal(b.store.get(P, first.id).status, "superseded", "대체 이력은 지워도 그대로다");
});

test("같은 레코드를 두 쪽에서 고치면 마지막 바뀐 때가 늦은 쪽이 이기고, 어느 쪽이 먼저 동기화해도 같은 결과다", async (t) => {
  for (const order of ["ab", "ba"]) {
    const { a, b } = setup(t);
    a.at(1000);
    const gone = a.store.add(P, input("릴리스 노트는 월요일에 올린다", { trust: "user" })).record;
    const kept = a.store.add(P, input("로그는 일주일 보관한다", { trust: "user" })).record;
    await a.sync();
    await b.sync();
    // gone: A가 고정(2000), B가 지움(3000) → 늦은 B의 지움이 이긴다.
    a.at(2000);
    a.store.setPinned(P, gone.id, true);
    b.at(3000);
    b.store.markDeleted(P, gone.id);
    // kept: B가 고정(2500), A가 고정했다가 풂(6000) → 늦은 A의 풂이 이긴다.
    b.at(2500);
    b.store.setPinned(P, kept.id, true);
    a.at(5000);
    a.store.setPinned(P, kept.id, true);
    a.at(6000);
    a.store.setPinned(P, kept.id, false);
    for (const d of order === "ab" ? [a, b, a, b] : [b, a, b, a]) await d.sync();
    for (const d of [a, b]) {
      assert.equal(d.store.get(P, gone.id).status, "deleted", order);
      assert.equal(d.store.get(P, kept.id).pinned, false, order);
    }
    assert.deepEqual([a, b].map((d) => d.store.get(P, kept.id).updatedAt), [DAY + 6000, DAY + 6000], order);
  }
});

test("자기 파일을 다시 읽어도 변화가 없고, 바뀐 것이 없으면 파일을 다시 쓰지 않으며, 임시 파일이 남지 않는다", async (t) => {
  const { a, folder, file } = setup(t);
  a.at(1000);
  a.store.add(P, input("테스트는 CI에서만 돌린다"));
  await a.sync();
  const log = fs.readFileSync(path.join(a.dir, `${P}.jsonl`), "utf8");
  // 자기 파일에 로컬에 없는 레코드를 넣어 두어도 읽지 않는다.
  const own = JSON.parse(fs.readFileSync(file(keyOf("배포"), A), "utf8"));
  own.records.push({ ...own.records[0], id: "ghost", text: "읽히면 안 되는 기억" });
  fs.writeFileSync(file(keyOf("배포"), A), JSON.stringify(own));
  const result = await a.sync();
  assert.deepEqual([result.merged, result.rejected, result.skipped], [0, 0, 0]);
  assert.equal(fs.readFileSync(path.join(a.dir, `${P}.jsonl`), "utf8"), log, "로컬 로그가 그대로다");
  assert.equal(a.store.get(P, "ghost"), null);
  // 위에서 고친 자기 파일은 지금 기억과 달라 다시 쓴다. 그 뒤로는 바뀐 것이 없어 다시 쓰지 않는다.
  assert.equal(result.written, 1);
  assert.equal((await a.sync()).written, 0);
  assert.deepEqual(fs.readdirSync(path.dirname(file(keyOf("배포"), A))), [`${A}.json`]);
  assert.deepEqual(fs.readdirSync(path.join(folder, "agora-memory")).sort(), [keyOf("배포")]);
});

test("깨진 파일·8MB 넘는 파일·JSON이 아닌 파일·새 판 파일은 건너뛰고 나머지는 합치며, 다른 기기 파일은 지우거나 쓰지 않는다", async (t) => {
  const { a, b, folder, file } = setup(t);
  a.at(1000);
  a.store.add(P, input("스테이징은 매일 밤 지운다"));
  await a.sync();
  const dir = path.dirname(file(keyOf("배포"), A));
  fs.writeFileSync(path.join(dir, "cccccccc.json"), "{ 깨진");
  fs.writeFileSync(path.join(dir, "dddddddd.json"), Buffer.alloc(8 * 1024 * 1024 + 1, " "));
  fs.writeFileSync(path.join(dir, "eeeeeeee.json"), JSON.stringify({ v: 2, records: [] }));
  fs.writeFileSync(path.join(dir, "memo.txt"), "json이 아니다");
  fs.mkdirSync(path.join(dir, "sub.json"));
  const before = fs.readdirSync(dir).sort().map((name) => [name, fs.statSync(path.join(dir, name)).isFile() ? fs.readFileSync(path.join(dir, name)).length : -1]);
  const result = await b.sync();
  assert.deepEqual([result.merged, result.skipped], [1, 3]);
  assert.deepEqual(texts(b.store), ["스테이징은 매일 밤 지운다"]);
  const after = fs.readdirSync(dir).sort().filter((name) => name !== `${B}.json`).map((name) => [name, fs.statSync(path.join(dir, name)).isFile() ? fs.readFileSync(path.join(dir, name)).length : -1]);
  assert.deepEqual(after, before, "남의 파일은 그대로다");
  assert.match(describeSync(result, "all", DAY), /건너뛴 파일 3개\(깨졌거나 8MB 초과\)/);
  assert.ok(folder);
});

test("폴더가 없거나 폴더가 아니면 던지고(폴더를 만들지 않으며) 로컬 기억은 그대로다", async (t) => {
  const { root, a } = setup(t);
  a.at(1000);
  a.store.add(P, input("이 기억은 그대로다"));
  const log = fs.readFileSync(path.join(a.dir, `${P}.jsonl`), "utf8");
  const missing = path.join(root, "없는 폴더");
  await assert.rejects(() => a.sync(missing), { code: "ENOENT", message: "동기화 폴더를 찾을 수 없습니다." });
  assert.equal(fs.existsSync(missing), false);
  const plain = path.join(root, "file.txt");
  fs.writeFileSync(plain, "x");
  await assert.rejects(() => a.sync(plain), { code: "ENOENT" });
  assert.equal(fs.readFileSync(path.join(a.dir, `${P}.jsonl`), "utf8"), log);
  assert.equal(fs.existsSync(path.join(root, A, "memory", "builtin-backup-2026-12-20")), false, "폴더를 못 쓰면 백업도 하지 않는다");
});

test("이름이 같은 프로젝트가 이 PC에 둘이면 그 이름은 동기화하지 않고 알린다. 이름은 NFKC·공백·대소문자를 가리지 않고 같은 프로젝트로 본다", async (t) => {
  const { a, b, folder } = setup(t, [{ id: "q9", name: " ＤＥＰＬＯＹ " }]);
  a.projects = [{ id: "p1", name: "deploy" }, { id: "p2", name: "Deploy" }, { id: "p3", name: "릴리스" }];
  a.at(1000);
  a.store.add("project-p1", input("첫째 배포 프로젝트의 기억"));
  a.store.add("project-p2", input("둘째 배포 프로젝트의 기억"));
  a.store.add("project-p3", input("릴리스 프로젝트의 기억"));
  const result = await a.sync();
  assert.deepEqual(result.duplicated, ["deploy"]);
  assert.equal(result.written, 1);
  assert.deepEqual(fs.readdirSync(path.join(folder, "agora-memory")), [keyOf("릴리스")]);
  assert.match(describeSync(result, "all", DAY), /이름이 같아 건너뛴 프로젝트: deploy/);
  // B의 "ＤＥＰＬＯＹ"는 A와 같은 키지만 A가 그 이름을 쓰지 않았으니 받을 것이 없다.
  assert.equal(keyOf(" ＤＥＰＬＯＹ "), keyOf("deploy"));
  assert.deepEqual([(await b.sync()).merged, b.store.list("project-q9").length], [0, 0]);
});

test("같은 이름이면 프로젝트 id가 달라도 합치고, 이 PC에 없는 프로젝트 키의 파일은 읽지도 건드리지도 않는다", async (t) => {
  const { a, b, folder, file } = setup(t, [{ id: "q9", name: "Deploy" }]);
  a.projects = [{ id: "p1", name: "deploy" }, { id: "p3", name: "릴리스" }];
  a.at(1000);
  a.store.add("project-p1", input("이름이 같은 프로젝트끼리 합친다"));
  a.store.add("project-p3", input("B에는 없는 프로젝트의 기억"));
  await a.sync();
  const result = await b.sync();
  assert.equal(result.merged, 1);
  assert.deepEqual(texts(b.store, "project-q9"), ["이름이 같은 프로젝트끼리 합친다"]);
  // B에는 릴리스 프로젝트가 없다: A의 파일은 그대로이고 B의 로컬에도 그 범위가 생기지 않는다.
  const releaseFile = file(keyOf("릴리스"), A);
  assert.ok(fs.existsSync(releaseFile));
  assert.equal(fs.existsSync(file(keyOf("릴리스"), B)), false);
  assert.deepEqual(fs.readdirSync(b.dir).filter((name) => name.includes("p3") || name.includes("릴리스")), []);
  assert.ok(folder);
});

test("처음 합치기 전에 로컬 기억 폴더를 통째로 한 번 복사해 두고, 쓰기만 하는 동기화는 합치지 않는다", async (t) => {
  const { root, a, b } = setup(t);
  a.at(1000);
  a.store.add(P, input("백업에 들어갈 기억"));
  await a.sync();
  b.at(2000);
  b.store.add(P, input("B만 아는 기억"));
  const before = fs.readFileSync(path.join(b.dir, `${P}.jsonl`), "utf8");
  // 쓰기만: 읽지 않고(합치지 않고), 백업도 만들지 않는다.
  assert.equal((await b.sync(undefined, "write")).merged, 0);
  assert.deepEqual(texts(b.store), ["B만 아는 기억"]);
  const memory = path.join(root, B, "memory");
  assert.deepEqual(fs.readdirSync(memory), ["builtin"]);
  // 첫 읽기+쓰기: 합치기 전의 판을 복사한다.
  assert.equal((await b.sync()).merged, 1);
  const backup = path.join(memory, "builtin-backup-2026-12-20");
  assert.equal(fs.readFileSync(path.join(backup, `${P}.jsonl`), "utf8"), before, "백업은 합치기 전의 로그다");
  assert.deepEqual(texts(b.store).sort(), ["B만 아는 기억", "백업에 들어갈 기억"]);
  // 다시 합쳐도 새 백업을 만들지 않는다.
  await b.sync();
  assert.deepEqual(fs.readdirSync(memory).sort(), ["builtin", "builtin-backup-2026-12-20"]);
  // 기억이 아직 없는 PC도 표시를 남겨, 나중에 합친 판을 "백업"이라며 복사하지 않는다.
  const c = makeDevice(root, "cccccccc");
  await syncMemory({ store: c.store, projects: c.projects, folder: path.join(root, "shared"), device: "cccccccc", now: () => DAY });
  assert.deepEqual(fs.readdirSync(path.join(root, "cccccccc", "memory")).sort(), ["builtin", "builtin-backup-2026-12-20"]);
  assert.deepEqual(fs.readdirSync(path.join(root, "cccccccc", "memory", "builtin-backup-2026-12-20")), []);
});

test("들여오는 레코드는 저장소 검증을 지난다: 비밀값은 가리고 긴 글은 줄이며 모르는 칸은 버리고, 모양이 틀린 것은 받지 않는다", async (t) => {
  const { a, b, file } = setup(t);
  a.at(1000);
  const good = a.store.add(P, input("정상 기억")).record;
  await a.sync();
  const f = file(keyOf("배포"), A);
  const snapshot = JSON.parse(fs.readFileSync(f, "utf8"));
  const mk = (extra) => ({ ...good, ...extra, id: `x-${crypto.randomUUID()}` });
  snapshot.records.push(
    mk({ text: "키는 ghp_abcdefghijklmnopqrstuvwxyz0123456789 이다", extra: "버려질 칸", source: { author: "claude", sessionId: "s" } }),
    mk({ text: "가".repeat(900) }), mk({ text: "인용이 긴 기억", source: { author: "claude", quote: "q".repeat(500) } }),
    mk({ type: "memo" }), mk({ trust: "admin" }), mk({ status: "superseded" }), mk({ text: "   " }), mk({ updatedAt: "내일" }), mk({ supersedes: undefined }), null, "문자열",
    // 크기 한도: 근거·id·대체 칸이 합쳐 16KB를 넘는 것은 받지 않는다(깨진 파일 하나가 큰 칸을 로그에 영구히 붙이지 못하게).
    mk({ source: { author: "claude", note: "n".repeat(20000) } }), { ...mk({}), id: "i".repeat(20000) },
    mk({ alsoSupersedes: Array.from({ length: 500 }, (_, i) => `${i}-${"y".repeat(40)}`) }),
  );
  fs.writeFileSync(f, JSON.stringify(snapshot));
  const result = await b.sync();
  assert.deepEqual([result.merged, result.rejected], [4, 11], "정상 기억과 위의 세 건을 받고, 모양이 틀린 여덟 건과 너무 큰 세 건은 받지 않는다");
  const imported = b.store.list(P);
  const secret = imported.find((r) => r.text.startsWith("키는"));
  assert.doesNotMatch(secret.text, /ghp_/);
  assert.equal("extra" in secret, false);
  assert.equal(imported.find((r) => r.text.startsWith("가가")).text.length, 300);
  assert.equal(imported.find((r) => r.text === "인용이 긴 기억").source.quote.length, 200);
  assert.match(describeSync(result, "all", DAY), /받지 않은 기억 11건/);
});

test("대체 레코드가 옛 판보다 먼저 들어와도 옛 판은 대체됨으로 읽히고, 새 판의 읽기 전용 범위에는 쓰지 않는다", async (t) => {
  const { root, a, b, file } = setup(t);
  a.at(1000);
  const first = a.store.add(P, input("옛 판의 기억")).record;
  a.at(2000);
  const second = a.store.replace(P, first.id, { text: "새 판의 기억", trust: "agent", source: { author: "claude" } }).record;
  await a.sync();
  const f = file(keyOf("배포"), A);
  const snapshot = JSON.parse(fs.readFileSync(f, "utf8"));
  snapshot.records.reverse(); // 대체한 쪽이 먼저
  fs.writeFileSync(f, JSON.stringify(snapshot));
  assert.equal((await b.sync()).merged, 2);
  assert.equal(b.store.get(P, first.id).status, "superseded");
  assert.deepEqual(texts(b.store), ["새 판의 기억"]);
  assert.equal(b.store.get(P, second.id).supersedes, first.id);

  // 더 새로운 앱이 쓴 범위(v가 2인 줄)는 읽기 전용이다: 건드리지 않고 받지 않은 것으로 센다.
  const c = makeDevice(root, "cccccccc");
  c.sync = (target = path.join(root, "shared")) => syncMemory({ store: c.store, projects: c.projects, folder: target, device: c.id, mode: "all", now: () => DAY });
  fs.mkdirSync(c.dir, { recursive: true });
  fs.writeFileSync(path.join(c.dir, `${P}.jsonl`), `${JSON.stringify({ v: 1, ts: 1, op: "put", record: snapshot.records[0] })}\n${JSON.stringify({ v: 2, ts: 1, op: "future" })}\n`);
  const log = fs.readFileSync(path.join(c.dir, `${P}.jsonl`), "utf8");
  const done = c.store.importRecords(P, snapshot.records);
  assert.deepEqual(done, { applied: 0, rejected: 2 });
  assert.equal(fs.readFileSync(path.join(c.dir, `${P}.jsonl`), "utf8"), log);
  // 동기화도 그 범위는 읽지도 쓰지도 않는다: 자기 파일을 쓰지 않고, 받지 않은 기억으로 세지도 않는다.
  const synced = await c.sync();
  assert.deepEqual([synced.merged, synced.rejected, synced.written], [0, 0, 0]);
  assert.equal(fs.existsSync(file(keyOf("배포"), c.id)), false);
  assert.equal(fs.readFileSync(path.join(c.dir, `${P}.jsonl`), "utf8"), log);
});

test("onChange는 기억을 쓸 때와 완전히 지울 때마다 불리고, 동기화가 들여오는 쓰기에는 불리지 않는다", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "agora-sync-hook-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  let calls = 0;
  const store = createMemoryStore({ dir: path.join(root, "builtin"), now: () => DAY, onChange: () => { calls += 1; } });
  const rec = store.add(P, input("기억 하나")).record;
  store.setPinned(P, rec.id, true);
  store.markDeleted(P, rec.id);
  assert.equal(calls, 3);
  store.recordUse(P, [rec.id]);
  assert.equal(calls, 3, "쓰임 기록은 동기화하지 않는다");
  assert.deepEqual(store.importRecords(P, [{ ...store.get(P, rec.id), id: "other", updatedAt: DAY + 5, status: "active" }]), { applied: 1, rejected: 0 });
  assert.equal(calls, 3);
  assert.equal(store.purge(P), 1);
  assert.equal(calls, 4, "완전히 지우기도 알려, 동기화가 자기 파일에서 지운 글을 뺀다");
  assert.equal(store.purge(P), 0);
  assert.equal(calls, 4, "지울 것이 없으면 알리지 않는다");
  assert.equal(store.dir, path.join(root, "builtin"));
});

test("상태 줄: 읽고 쓴 것과 쓰기만 한 것을 따로 말하고, 건너뛴 것이 없으면 덧붙이지 않는다", () => {
  const at = Date.parse("2026-12-20T15:07:00");
  assert.equal(describeSync({ merged: 3, rejected: 0, skipped: 0, written: 2, duplicated: [] }, "all", at), "동기화함 15:07 · 가져옴 3건 · 쓴 파일 2개");
  assert.equal(describeSync({ merged: 0, rejected: 0, skipped: 0, written: 1, duplicated: [] }, "write", at), "폴더에 씀 15:07 · 쓴 파일 1개");
});

test("원격 git 고리(6-4b): 읽기 전에 받고 쓴 뒤에 올리며(쓰기만 하는 동기화는 올리기만), 자기 파일 경로만 넘기고, git이 실패해도 폴더 동기화는 끝나며 첫 실패 뒤 단계는 건너뛴다", async (t) => {
  const { a, b, folder, file } = setup(t);
  a.at(1000);
  a.store.add(P, input("배포는 금요일 오후에만 한다"));
  a.store.add("user", input("답은 한국어로 한다", { type: "preference", trust: "user" }));
  const calls = [];
  const git = (fail) => Object.fromEntries(["pull", "push"].map((step) => [step, async (dir, device, files) => {
    calls.push([step, dir, device, files, fs.existsSync(file("user", A))]);
    if (fail === step) throw new Error(`${step} 실패`);
  }]));

  const done = await syncMemory({ store: a.store, projects: a.projects, folder, device: A, mode: "all", now: () => DAY, git: git() });
  assert.deepEqual([done.git, done.written], ["", 2]);
  // 받기 때는 자기 파일이 아직 없고(첫 동기화), 올리기 때는 둘 다 있다. 경로는 폴더 기준 / 구분이고 자기 기기 id 파일뿐이다.
  assert.deepEqual(calls.map(([step, , , files, written]) => [step, files.length, written]), [["pull", 0, false], ["push", 2, true]]);
  assert.deepEqual(calls[1].slice(1, 3), [folder, A]);
  assert.deepEqual(calls[1][3].sort(), [`agora-memory/user/${A}.json`, `agora-memory/${keyOf("배포")}/${A}.json`].sort());
  assert.match(describeSync(done, "all", DAY), / · 원격 git 반영함$/);

  // 쓰기만: 받지 않고 올리기만 한다. 바뀐 것이 없어도 올리기는 부른다(전에 못 올린 커밋이 있을 수 있다).
  calls.length = 0;
  assert.equal((await syncMemory({ store: a.store, projects: a.projects, folder, device: A, mode: "write", now: () => DAY, git: git() })).written, 0);
  assert.deepEqual(calls.map(([step]) => step), ["push"]);

  // 받기 실패: 던지지 않고 이유를 담는다. 다른 기기 파일은 그대로 합치고 자기 파일도 쓰며, 올리기는 건너뛴다.
  b.at(2000);
  b.store.add(P, input("릴리스 노트는 영어로 쓴다"));
  await b.sync();
  calls.length = 0;
  const failed = await syncMemory({ store: a.store, projects: a.projects, folder, device: A, mode: "all", now: () => DAY, git: git("pull") });
  assert.deepEqual([failed.git, failed.merged], ["pull 실패", 1], "git이 실패해도 폴더의 다른 기기 파일은 합쳤다");
  assert.deepEqual(calls.map(([step]) => step), ["pull"], "첫 실패 뒤 올리기는 건너뛴다");
  assert.match(describeSync(failed, "all", DAY), / · 원격 git: pull 실패$/);
  const pushFailed = await syncMemory({ store: a.store, projects: a.projects, folder, device: A, mode: "write", now: () => DAY, git: git("push") });
  assert.equal(pushFailed.git, "push 실패");

  // git을 쓰지 않으면 결과에 git 칸이 없고 상태 줄에도 없다.
  const plain = await a.sync();
  assert.equal("git" in plain, false);
  assert.doesNotMatch(describeSync(plain, "all", DAY), /원격 git/);
});

test("폴더가 git이라 받은 파일이 CRLF로 바뀌어 있어도(core.autocrlf) 내용이 같으면 다시 쓰지 않는다", async (t) => {
  const { a, file } = setup(t);
  a.at(1000);
  a.store.add(P, input("배포는 금요일 오후에만 한다"));
  assert.equal((await a.sync()).written, 1);
  const own = file(keyOf("배포"), A);
  fs.writeFileSync(own, fs.readFileSync(own, "utf8").replaceAll("\n", "\r\n"));
  assert.equal((await a.sync()).written, 0);
  a.at(2000);
  a.store.add(P, input("바뀐 기억"));
  assert.equal((await a.sync()).written, 1, "내용이 바뀌면 쓴다");
});

test("시계가 어긋난 기기: 시계가 앞선 기기가 만든 기억을 늦은 시계로 지워도, 시계가 늦은 기기의 고정도 양쪽에 남는다", async (t) => {
  const HOUR = 3600000;
  const { a, b } = setup(t);
  // B의 시계가 1시간 빠르다. A가 10분 뒤(자기 시계로) 지워도 지움이 B의 만든 판보다 뒤가 되어야 한다.
  b.at(HOUR);
  const fast = b.store.add(P, input("시계가 빠른 기기가 만든 기억", { trust: "user" })).record;
  await b.sync();
  await a.sync();
  a.at(10 * 60000);
  assert.ok(a.store.markDeleted(P, fast.id));
  assert.ok(a.store.get(P, fast.id).updatedAt > fast.updatedAt);
  for (const d of [a, b, a]) await d.sync();
  assert.equal(b.store.get(P, fast.id).status, "deleted");
  assert.equal(a.store.get(P, fast.id).status, "deleted", "자기 기기에서도 되돌아가지 않는다");

  // A의 시계가 9시간 늦다(듀얼 부팅의 RTC 시차). 늦은 시계의 고정이 다른 기기에 가고 자기 기기에서도 되돌아가지 않는다.
  b.at(1000);
  const slow = b.store.add(P, input("시계가 정상인 기기가 만든 기억", { trust: "user" })).record;
  await b.sync();
  await a.sync();
  a.at(-9 * HOUR);
  assert.ok(a.store.setPinned(P, slow.id, true));
  for (const d of [a, b, a]) await d.sync();
  assert.equal(b.store.get(P, slow.id).pinned, true);
  assert.equal(a.store.get(P, slow.id).pinned, true, "자기 기기에서도 되돌아가지 않는다");
});

test("같은 때에 한쪽은 고정하고 다른 쪽은 지워도, 내용이 다른 같은 때의 판도, 어느 순서로 동기화해도 두 기기가 같아지고 다시 받지 않는다", async (t) => {
  for (const order of ["ab", "ba"]) {
    const { a, b } = setup(t);
    a.at(1000);
    const x = a.store.add(P, input("같은 때에 엇갈린 기억", { trust: "user" })).record;
    await a.sync();
    await b.sync();
    a.at(5000);
    b.at(5000);
    a.store.setPinned(P, x.id, true);
    b.store.markDeleted(P, x.id);
    assert.equal(a.store.get(P, x.id).updatedAt, b.store.get(P, x.id).updatedAt, "같은 때");
    for (const d of order === "ab" ? [a, b, a, b] : [b, a, b, a]) await d.sync();
    for (const d of [a, b]) assert.equal(d.store.get(P, x.id).status, "deleted", `${order}: 지움이 이긴다`);
    assert.deepEqual([(await a.sync()).merged, (await b.sync()).merged], [0, 0], "더는 받지 않는다");
  }

  // 같은 때에 글이 다른 판: 글자 순으로 큰 쪽으로 모이고, 한 번 더 받아도 같다.
  const { a, b } = setup(t);
  const base = { id: "same-id", type: "fact", trust: "user", status: "active", pinned: false, createdAt: DAY, updatedAt: DAY + 1, supersedes: null, source: { author: "user" } };
  const left = { ...base, text: "가나다 판" };
  const right = { ...base, text: "라마바 판" };
  a.store.importRecords(P, [left]);
  b.store.importRecords(P, [right]);
  for (const [from, to] of [[left, b], [right, a], [left, b], [right, a]]) to.store.importRecords(P, [from]);
  assert.deepEqual([a, b].map((d) => d.store.get(P, "same-id").text), ["라마바 판", "라마바 판"]);
  assert.deepEqual(b.store.importRecords(P, [right]), { applied: 0, rejected: 0 });
});

test("지운 기억을 완전히 지우면(purge) 동기화가 되살리지 않고, 옛 판도 돌아오지 않으며, 자기 파일에서도 빠진다", async (t) => {
  const { a, b, folder, file } = setup(t);
  const own = (key) => JSON.parse(fs.readFileSync(file(key, A), "utf8")).records.map((r) => r.id);
  a.at(1000);
  const old = a.store.add(P, input("옛 판의 기억", { trust: "user" })).record;
  a.at(1500);
  const chain = a.store.replace(P, old.id, { text: "고친 기억", trust: "user", source: { author: "user" } }).record;
  const keep = a.store.add(P, input("남는 기억", { trust: "user" })).record;
  await a.sync();
  await b.sync();
  a.at(2000);
  a.store.markDeleted(P, chain.id);
  await a.sync();
  await b.sync();
  assert.equal(b.store.get(P, chain.id).status, "deleted");

  // 양쪽이 지운 상태에서 A가 완전히 지운다: 대체 이력(옛 판)까지 A에서 사라지고, 어느 쪽이 얼마나 동기화해도 돌아오지 않는다.
  assert.equal(a.store.purge(P), 2);
  for (const d of [a, b, a, b, a]) assert.equal((await d.sync()).merged, 0);
  assert.deepEqual([a.store.get(P, chain.id), a.store.get(P, old.id)], [null, null]);
  assert.deepEqual(own(keyOf("배포")), [keep.id], "자기 파일에서도 빠진다");
  assert.equal(b.store.get(P, chain.id).status, "deleted", "다른 기기의 것은 그 기기가 정한다");

  // 지움이 폴더에 가기 전에 완전히 지워도 B 파일의 살아 있는 판이 A에 되살아나지 않는다(B의 것은 B에 남는다).
  a.at(3000);
  const early = a.store.add(P, input("지움이 가기 전에 지울 기억", { trust: "user" })).record;
  await a.sync();
  await b.sync();
  a.at(4000);
  a.store.markDeleted(P, early.id);
  assert.equal(a.store.purge(P), 1);
  assert.equal((await a.sync()).merged, 0);
  assert.equal(a.store.get(P, early.id), null);
  assert.deepEqual(own(keyOf("배포")), [keep.id]);
  assert.equal(b.store.get(P, early.id).status, "active");

  // 완전히 지운 때보다 나중에 다른 기기에서 새로 고친 판은 늦은 것이 이기는 규칙대로 들어온다.
  b.at(9000);
  b.store.setPinned(P, early.id, true);
  await b.sync();
  assert.equal((await a.sync()).merged, 1);
  assert.equal(a.store.get(P, early.id).pinned, true);

  // 범위가 통째로 비어도 자기 파일은 빈 목록으로 다시 쓴다(지운 글이 폴더에 남지 않는다).
  a.at(10000);
  a.store.add("user", input("개인 기억", { trust: "user" }));
  await a.sync();
  const mine = a.store.list("user")[0];
  a.at(11000);
  a.store.markDeleted("user", mine.id);
  assert.equal(a.store.purge("user"), 1);
  assert.equal((await a.sync(folder, "write")).written, 1);
  assert.deepEqual(own("user"), []);

  // 표시는 범위 옆 파일이고, 프로젝트를 지우면 함께 지운다.
  assert.ok(fs.existsSync(path.join(a.dir, `${P}.purged.json`)));
  a.store.removeScope(P);
  assert.equal(fs.existsSync(path.join(a.dir, `${P}.purged.json`)), false);
});
