"use strict";

// 내장 기억 설계 1·2·3.1의 저장소(src/agora/memory/store.js).
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { createMemoryStore, cleanText, chunkText, scopeOf } = require("../src/agora/memory/store");

let clock = 1_766_102_400_000;
const open = (dir) => createMemoryStore({ dir, now: () => (clock += 1000) });
const makeDir = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "agora-builtin-memory-")), "memory", "builtin");
const input = (text, extra = {}) => ({ type: "decision", text, trust: "agent", source: { sessionId: "s1", messageId: "m1", author: "claude" }, ...extra });
const logLines = (dir, scope) => fs.readFileSync(path.join(dir, `${scope}.jsonl`), "utf8").split("\n").filter(Boolean);
const refused = (code) => ({ action: "refused", code });
const SECRET = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";

test("put을 다시 읽으면 id마다 마지막 상태다", () => {
  assert.equal(scopeOf(null), null, "개인 범위 이름은 부르는 쪽이 \"user\"로 정한다");
  assert.equal(scopeOf("p1"), "project-p1");
  assert.equal(scopeOf("uncategorized"), "project-uncategorized");
  assert.equal(scopeOf("../p1"), null);
  assert.equal(scopeOf(undefined), null);

  const dir = makeDir();
  const store = open(dir);
  // 읽기만 해서는 폴더도 파일도 만들지 않는다(2.4).
  assert.deepEqual(store.list("project-p1"), []);
  assert.equal(store.isReadOnly("project-p1"), false);
  assert.equal(fs.existsSync(dir), false);

  const a = store.add("project-p1", input("배포는 금요일 오후에만 한다")).record;
  const b = store.add("project-p1", input("보고서는 표로 정리한다", { createdAt: 5 })).record;
  store.setPinned("project-p1", a.id, true);
  store.markDeleted("project-p1", b.id);
  assert.equal(logLines(dir, "project-p1").length, 4);
  assert.ok(logLines(dir, "project-p1").every((line) => line.startsWith('{"v":1,"ts":')));

  const again = open(dir);
  const [first, second] = again.list("project-p1");
  assert.deepEqual([first.id, first.status, first.createdAt], [b.id, "deleted", 5]);
  assert.deepEqual([second.id, second.status, second.pinned], [a.id, "active", true]);
  assert.ok(Object.isFrozen(second));
  assert.deepEqual(again.find("project-p1", a.id.slice(0, 8)).map((r) => r.id), [a.id]);
  assert.deepEqual(again.find("project-p1", b.id.slice(0, 8)), []);
  assert.equal(again.get("project-p1", "없는 id"), null);
  assert.deepEqual(again.usage("project-p1", a.id), { count: 0, lastUsedAt: 0 });
});

test("찢긴 끝 줄을 건너뛰고 다음 쓰기는 새 줄에서 시작한다", () => {
  const dir = makeDir();
  open(dir).add("user", input("첫 기억은 남는다"));
  fs.appendFileSync(path.join(dir, "user.jsonl"), '{"v":1,"ts":1,"op":"put","record":{"id":"x');
  const again = open(dir);
  assert.equal(again.list("user").length, 1);
  again.add("user", input("둘째 기억도 남는다"));
  assert.deepEqual(open(dir).list("user").map((r) => r.text), ["첫 기억은 남는다", "둘째 기억도 남는다"]);
});

test("객체가 아니거나 v가 1 이상의 정수가 아닌 줄과 모양이 틀린 put은 건너뛰고, v가 1보다 큰 정수인 줄이 있을 때만 읽기 전용이다", () => {
  const dir = makeDir();
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "user.jsonl");
  const good = { id: "g1", type: "fact", text: "좋은 줄", trust: "user", status: "active", pinned: false, createdAt: 1, updatedAt: 1, supersedes: null, source: { author: "user" } };
  const put = (v, record) => JSON.stringify({ v, ts: 1, op: "put", record });
  fs.writeFileSync(file, [
    "123", "{}", "null", '"글"', put(0, { ...good, id: "v0" }), put(1.5, { ...good, id: "v15" }), put("1", { ...good, id: "vs" }),
    put(1, { ...good, id: "t1", type: "memo" }), put(1, { ...good, id: "t2", trust: "admin" }), put(1, { ...good, id: "t3", status: "superseded" }),
    put(1, { ...good, id: "t4", text: "" }), put(1, { ...good, id: "" }), put(1, { ...good, id: "t6", pinned: "no" }),
    put(1, { ...good, id: "t7", createdAt: null }), put(1, { ...good, id: "t8", supersedes: undefined }), put(1, null),
    put(1, good), JSON.stringify({ v: 1, ts: 1, op: "future" }), "",
  ].join("\n"));
  const store = open(dir);
  assert.deepEqual(store.list("user").map((r) => r.id), ["g1"]);
  assert.equal(store.isReadOnly("user"), false);
  // 다시 읽지 못할 모양은 쓰지도 않는다.
  assert.throws(() => store.add("user", input("유형이 틀린 기억", { type: "memo" })), TypeError);

  // 새 판(v 2)의 줄이 하나라도 있으면 그 범위는 읽기 전용이고, 어떤 메서드도 쓰지 않는다.
  fs.appendFileSync(file, `${JSON.stringify({ v: 2, ts: 2, op: "put", record: { id: "n1" } })}\n`);
  const before = fs.readFileSync(file, "utf8");
  const ro = open(dir);
  assert.equal(ro.isReadOnly("user"), true);
  assert.deepEqual(ro.list("user").map((r) => r.id), ["g1"]);
  assert.deepEqual(ro.add("user", input("새 기억")), refused("read_only"));
  assert.deepEqual(ro.replace("user", "g1", input("고친 기억", { trust: "user" })), refused("read_only"));
  assert.equal(ro.setPinned("user", "g1", true), null);
  assert.equal(ro.markDeleted("user", "g1"), null);
  assert.equal(ro.purge("user"), 0);
  ro.recordUse("user", ["g1"]);
  ro.markImported("user", "p1.md", ["memory-1"]);
  assert.equal(fs.readFileSync(file, "utf8"), before);
  assert.equal(fs.existsSync(path.join(dir, "user.usage.json")), false);
  assert.equal(ro.isReadOnly("project-p1"), false);
  // 범위 없애기(2.6)는 프로젝트를 지울 때라 읽기 전용이어도 파일을 지운다.
  ro.removeScope("user");
  assert.equal(fs.existsSync(file), false);
});

test("같은 글은 쓰임만 늘고, 등급이 높으면 올린다", () => {
  const dir = makeDir();
  const store = open(dir);
  const scope = "project-p1";
  const first = store.add(scope, input("배포는 금요일 오후에만 한다."));
  assert.equal(first.action, "added");
  const again = store.add(scope, input("  배포는, 금요일 오후에만 한다!  "));
  assert.deepEqual([again.action, again.record.id], ["deduped", first.record.id]);
  assert.equal(store.usage(scope, first.record.id).count, 1);

  const raised = store.add(scope, input("배포는 금요일 오후에만 한다", { trust: "grounded" }));
  assert.equal(raised.action, "raised");
  assert.deepEqual([raised.record.trust, raised.record.supersedes], ["grounded", first.record.id]);
  assert.equal(store.get(scope, first.record.id).status, "superseded");
  assert.equal(store.usage(scope, raised.record.id).count, 1);
  // 같거나 낮은 등급은 올리지 않고 쓰임만 늘린다.
  assert.equal(store.add(scope, input("배포는 금요일 오후에만 한다", { trust: "agent" })).action, "deduped");
  assert.equal(store.usage(scope, raised.record.id).count, 2);
  assert.deepEqual(store.add(scope, input(" \n\t ")), refused("empty"));

  // 손으로 넣는 고정 선호(11.2)는 같은 글을 올리거나 겹쳐도 고정으로 남는다.
  const pinRaise = store.add(scope, input("배포는 금요일 오후에만 한다", { trust: "user", pinned: true }));
  assert.deepEqual([pinRaise.action, pinRaise.record.pinned], ["raised", true]);
  const plain = store.add(scope, input("보고서는 표로 쓴다", { trust: "user" })).record;
  const pinDedupe = store.add(scope, input("보고서는 표로 쓴다", { trust: "user", pinned: true }));
  assert.deepEqual([pinDedupe.action, pinDedupe.record.id, pinDedupe.record.pinned], ["deduped", plain.id, true]);
  assert.ok([pinRaise.record.id, plain.id].every((id) => open(dir).get(scope, id).pinned));

  // 대체로 같은 글의 active가 둘이 되어도, 하나를 지우면 남은 것으로 겹침을 판정한다.
  const older = store.add(scope, input("회의는 화요일이다")).record;
  const moved = store.add(scope, input("회의는 수요일이다")).record;
  store.markDeleted(scope, store.replace(scope, moved.id, input("회의는 화요일이다", { trust: "grounded" })).record.id);
  assert.deepEqual([store.add(scope, input("회의는 화요일이다")).record?.id, open(dir).add(scope, input("회의는 화요일이다")).record?.id], [older.id, older.id]);
  // 남은 것을 올리는 것도 지운 글을 되살리는 일이라 거절한다.
  assert.deepEqual(store.add(scope, input("회의는 화요일이다", { trust: "grounded" })), refused("deleted"));
});

test("지운 글은 사용자 말고는 다시 남기지 못하고, 완전히 지운 뒤에는 풀린다", () => {
  const store = open(makeDir());
  const scope = "project-p1";
  const { record } = store.add(scope, input("회의록은 노션에 올린다"));
  store.markDeleted(scope, record.id);
  assert.deepEqual(store.add(scope, input("회의록은 노션에 올린다!")), refused("deleted"));
  assert.deepEqual(store.add(scope, input("회의록은 노션에 올린다", { trust: "grounded" })), refused("deleted"));
  // 대체(4.1의 대체 칸)로도 되살리지 못한다.
  const other = store.add(scope, input("회의는 화요일에 연다")).record;
  assert.deepEqual(store.replace(scope, other.id, input("회의록은 노션에 올린다", { trust: "grounded" })), refused("deleted"));
  const mine = store.add(scope, input("회의록은 노션에 올린다", { trust: "user" }));
  assert.equal(mine.action, "added");
  // 같은 active 글이 있으면 지운 글 판정보다 겹침 판정이 먼저다.
  assert.equal(store.add(scope, input("회의록은 노션에 올린다")).action, "deduped");
  store.markDeleted(scope, mine.record.id);
  assert.equal(store.purge(scope), 2);
  assert.equal(store.add(scope, input("회의록은 노션에 올린다")).action, "added");

  // 지운 기억의 옛 판(대체 조상)의 글도 지운 글이다. 사용자가 고쳐 쓴 기억을 지웠을 때, 에이전트가 대화 기록에서 처음 글을 다시 남기지 못한다(2.5).
  const dir = makeDir();
  const edited = open(dir);
  const first = edited.add(scope, input("배포는 금요일에 한다")).record;
  const second = edited.replace(scope, first.id, input("배포는 금요일 오후에 한다", { trust: "user" })).record;
  const live = edited.add(scope, input("배포는 금요일 오후에만 한다")).record;
  edited.markDeleted(scope, second.id);
  for (const reader of [edited, open(dir)]) {
    assert.deepEqual(reader.add(scope, input("배포는 금요일에 한다")), refused("deleted"));
    assert.deepEqual(reader.add(scope, input("배포는 금요일에 한다", { trust: "grounded" })), refused("deleted"));
    assert.deepEqual(reader.replace(scope, live.id, input("배포는 금요일에 한다", { trust: "grounded" })), refused("deleted"));
  }
  // 사용자가 직접 다시 넣는 것은 받는다. 완전히 지우면 지운 기억과 조상이 함께 빠져 풀린다.
  assert.equal(open(dir).add(scope, input("배포는 금요일에 한다", { trust: "user" })).action, "added");
  const purged = open(dir);
  assert.equal(purged.purge(scope), 2);
  assert.equal(purged.add(scope, input("배포는 금요일 오후에 한다")).action, "added");
});

test("낮은 등급은 높은 등급을 대체하지 못한다", () => {
  const store = open(makeDir());
  const { record } = store.add("user", input("보고서는 표로 정리한다", { type: "preference", trust: "user" }));
  for (const trust of ["agent", "grounded"]) {
    assert.deepEqual(store.replace("user", record.id, input("보고서는 글로 쓴다", { trust })), refused("lower_trust"));
  }
  assert.deepEqual(store.replace("user", "없는 id", input("보고서는 글로 쓴다", { trust: "user" })), refused("not_found"));
  assert.deepEqual(store.replace("user", record.id, input(" ", { trust: "user" })), refused("empty"));
  const replaced = store.replace("user", record.id, input("보고서는 글로 쓴다", { trust: "user" }));
  assert.equal(replaced.action, "replaced");
  assert.deepEqual(store.replace("user", record.id, input("또 고친다", { trust: "user" })), refused("not_active"));
  store.markDeleted("user", replaced.record.id);
  assert.deepEqual(store.replace("user", replaced.record.id, input("또 고친다", { trust: "user" })), refused("not_active"));
  // 지운 글로 고쳐 넣는 것은 add의 3처럼 사용자만 한다.
  const note = store.add("user", input("메모를 남긴다", { trust: "user" })).record;
  assert.equal(store.replace("user", note.id, input("보고서는 글로 쓴다", { trust: "user" })).action, "replaced");
});

test("대체는 한 줄이고, 옛 레코드는 읽을 때 superseded가 되며, 고정과 쓰임을 물려받고 이력이 사슬로 남는다", () => {
  const dir = makeDir();
  const store = open(dir);
  const scope = "project-p1";
  const old = store.add(scope, input("배포는 금요일에 한다", { pinned: true })).record;
  store.recordUse(scope, [old.id]);
  store.recordUse(scope, [old.id, "없는 id"]);
  // 마지막 쓴 시각은 recordUse가 부른 now()다. 잠든 기억이 recall로 실린 뒤 깨어나는 것이 이 값에 달렸다(6.5).
  assert.deepEqual(store.usage(scope, old.id), { count: 2, lastUsedAt: clock });
  const count = logLines(dir, scope).length;
  const { record } = store.replace(scope, old.id, input("배포는 금요일 오후에만 한다", { type: "procedure", trust: "grounded" }));
  assert.equal(logLines(dir, scope).length, count + 1);
  assert.equal(store.get(scope, old.id).status, "superseded");
  assert.deepEqual([record.pinned, record.supersedes, record.type], [true, old.id, "procedure"]);
  assert.equal(store.usage(scope, record.id).count, 2);
  assert.equal(store.usage(scope, old.id).count, 0);
  // 글·유형을 주지 않으면 대상의 것을 쓴다(화면의 고치기).
  const third = store.replace(scope, record.id, { trust: "user", source: { author: "user" } }).record;
  assert.deepEqual([third.text, third.type], [record.text, "procedure"]);
  assert.deepEqual(store.history(scope, third.id).map((r) => r.id), [third.id, record.id, old.id]);
  // 대체한 새 레코드를 지워도 옛 레코드는 superseded로 남는다.
  store.markDeleted(scope, third.id);
  // 고정·지우기는 active인 것에만 한다.
  assert.deepEqual([store.setPinned(scope, old.id, false), store.markDeleted(scope, third.id)], [null, null]);
  const again = open(dir);
  assert.deepEqual(again.history(scope, third.id).map((r) => r.status), ["deleted", "superseded", "superseded"]);
  assert.equal(again.usage(scope, third.id).count, 2);
  assert.deepEqual(again.find(scope, old.id.slice(0, 8)), []);
});

test("완전히 지우기는 지운 기억과 조상만 빼고 import 줄을 남긴다", () => {
  const dir = makeDir();
  const store = open(dir);
  const scope = "project-p1";
  const log = path.join(dir, `${scope}.jsonl`);
  const usageFile = path.join(dir, `${scope}.usage.json`);
  const a = store.add(scope, input("옛 판의 내용")).record;
  const b = store.replace(scope, a.id, input("새 판의 내용")).record;
  const keep = store.add(scope, input("남는 기억")).record;
  store.markImported(scope, "p1.md", ["memory-1", "memory-2"]);
  store.recordUse(scope, [b.id, keep.id]);
  store.markDeleted(scope, b.id);
  fs.appendFileSync(log, "깨진 줄\n");

  assert.equal(store.purge(scope), 2);
  assert.equal(store.purge(scope), 0);
  const raw = fs.readFileSync(log, "utf8");
  assert.ok(!raw.includes(a.id) && !raw.includes(b.id) && !raw.includes("깨진 줄"));
  const again = open(dir);
  assert.deepEqual(again.list(scope).map((r) => r.id), [keep.id]);
  assert.deepEqual([...again.importedEntryIds(scope)], ["memory-1", "memory-2"]);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(usageFile, "utf8")).uses), [keep.id]);

  // 범위 없애기(2.6)는 로그와 쓰임 파일을 지운다.
  again.removeScope(scope);
  assert.equal(fs.existsSync(log) || fs.existsSync(usageFile), false);
  assert.deepEqual(again.list(scope), []);
});

test("비밀값은 add·replace의 글과 근거 인용 모두 가려서 저장된다", () => {
  const dir = makeDir();
  const store = open(dir);
  const { record } = store.add("user", input(`토큰은 ${SECRET} 이다`, { source: { author: "claude", quote: `토큰 ${SECRET} 써` } }));
  const replaced = store.replace("user", record.id, input(`새 토큰은 Bearer ${SECRET}`, { trust: "user", source: { author: "user", quote: `Bearer ${SECRET}` } })).record;
  assert.ok(!fs.readFileSync(path.join(dir, "user.jsonl"), "utf8").includes(SECRET));
  for (const text of [record.text, record.source.quote, replaced.text, replaced.source.quote]) assert.match(text, /\[REDACTED\]/);

  // 공백·제어 문자는 한 칸으로 접고, 넘치면 앞 299자 + "…"이다. 근거 인용은 200자다.
  assert.equal(cleanText(" 가\n\t나\u0000다 "), "가 나 다");
  assert.equal(cleanText("가".repeat(301)), `${"가".repeat(299)}…`);
  assert.equal(cleanText("가".repeat(300)), "가".repeat(300));
  const quoted = store.add("user", input("긴 인용을 단 기억", { source: { author: "claude", quote: "나".repeat(250) } })).record;
  assert.equal(quoted.source.quote, `${"나".repeat(199)}…`);
});

test("chunkText는 줄 경계에서 먼저 나누고 300자 안에서 이웃 줄을 합친다", () => {
  assert.deepEqual(chunkText("## 결정\n- 배포는 금요일\r\n\n-   회의는 화요일\n"), ["결정 · 배포는 금요일 · 회의는 화요일"]);
  const line = "가".repeat(200);
  assert.deepEqual(chunkText(`${line}\n${line}`), [line, line]);
  assert.deepEqual(chunkText("일\n이\n삼", 5), ["일 · 이", "삼"]);
  // 한 줄이 넘칠 때만 문장 끝, 없으면 마지막 빈칸, 그것도 없으면 그 자리에서 자른다.
  assert.deepEqual(chunkText(`${"나".repeat(250)}. ${"다".repeat(30)} ${"다".repeat(60)}`), [`${"나".repeat(250)}.`, `${"다".repeat(30)} ${"다".repeat(60)}`]);
  assert.deepEqual(chunkText(`${"라".repeat(280)} ${"마".repeat(50)}`), ["라".repeat(280), "마".repeat(50)]);
  assert.deepEqual(chunkText("바".repeat(650)), ["바".repeat(300), "바".repeat(300), "바".repeat(50)]);
  // 가린 뒤에 나눈다.
  assert.deepEqual(chunkText(`토큰\n${SECRET}`), ["토큰 · [REDACTED]"]);
  assert.deepEqual(chunkText(" \n "), []);
});

test("chunkText는 Markdown 기호를 걷고 문장 끝 부호가 없는 줄 사이에는 가운뎃점을 둔다", () => {
  const markdown = [
    "### 결정 사항",
    "- **배포**는 `release/1.7` 에서 한다",
    "* __회의__: 화요일",
    "+ 문서화",
    "2) 다음 단계는 `__init__.py` 정리.",
    "다음 줄",
    "   - v1.7 배포 - 3월 2일 (30%)",
    "```",
  ].join("\n");
  assert.deepEqual(chunkText(markdown), ["결정 사항 · 배포는 release/1.7 에서 한다 · 회의: 화요일 · 문서화 · 다음 단계는 __init__.py 정리. 다음 줄 · v1.7 배포 - 3월 2일 (30%)"]);
  // 들여오기는 "제목: 본문"을 한 줄로 만들어 넘기므로 본문 첫 줄의 기호는 줄 머리가 아니라 콜론 뒤에 온다. 콜론으로 끝난 줄 뒤는 빈칸으로 잇는다.
  assert.deepEqual(chunkText("회의록: ## 결정\n일정:\n- 가\n- 나"), ["회의록: 결정 · 일정: 가 · 나"]);
  // 날짜의 숫자·짝 없는 __·**·코드 속 글자는 지우지 않고, 굵게가 코드를 감싸도 기호만 걷는다.
  assert.deepEqual(chunkText("일시: 2026. 12. 19. 회의\n12. 19. 회의\n1. 항목"), ["일시: 2026. 12. 19. 회의 · 12. 19. 회의 · 항목"]);
  assert.deepEqual(chunkText("`__init__`는 __dirname, src/**/*.js\n**`foo.js` 수정**"), ["__init__는 __dirname, src/**/*.js · foo.js 수정"]);
  // 구분 " · "의 길이도 300자에 든다.
  assert.deepEqual(chunkText(`${"가".repeat(148)}\n${"나".repeat(148)}`), [`${"가".repeat(148)} · ${"나".repeat(148)}`]);
  assert.deepEqual(chunkText(`${"가".repeat(149)}\n${"나".repeat(149)}`), ["가".repeat(149), "나".repeat(149)]);
  // 가린 뒤에 기호를 걷는다.
  assert.deepEqual(chunkText(`- **토큰** \`${SECRET}\``), ["토큰 [REDACTED]"]);
});
