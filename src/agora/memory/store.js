"use strict";

// 내장 기억 저장소(설계 1·2·3.1). 범위마다 JSONL 로그 하나와 쓰임 파일 하나를 두고, 처음 읽을 때 만든 캐시로 답한다.
// 쓰는 프로세스는 앱 하나뿐이라(단일 인스턴스) 파일을 다시 읽지 않는다.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { appendJsonlLine, readJsonlTolerant, writeJsonAtomic } = require("../../chat/chat-store");
const { redactSensitiveText } = require("../../chat/redact");
const { validProjectId } = require("../memory-store");
const { TYPE_WEIGHT } = require("./weight");

// 300은 CodePet store.js:31 MAX_TEXT, 200은 CodePet 출처 칸 길이(:33)와 같다.
const TEXT_LIMIT = 300;
const QUOTE_LIMIT = 200;
const TRUST_RANK = { agent: 1, grounded: 2, user: 3 };

const squeeze = (text) => text.replace(/[\s\p{Cc}]+/gu, " ").trim();
// 같은 글 판정과 지운 글 판정에 쓰는 정규화(3.1 add의 2).
const textKey = (text) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");

function cleanText(value, limit = TEXT_LIMIT) {
  const text = squeeze(redactSensitiveText(value));
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

// 줄 머리(들여오기는 "제목: 본문"이라 콜론 뒤도)의 제목·글머리표·번호 기호와 짝이 맞는 굵게(**·__)·백틱을 걷는다.
// 번호는 한두 자리이고 뒤에 숫자가 바로 오지 않을 때만 기호다("2026. 12. 19."의 숫자를 지키려고). 백틱 안은 백틱만 떼고
// 그대로 둔다(코드·경로의 __init__·src/**/*.js를 지키려고).
const LINE_MARK = /^(\s*)(?:#{1,6}|[-*+]|\d{1,2}[.)](?!\s*\d))\s+|(: )(?:#{1,6}|[-*+])\s+/g;
const INLINE_MARK = /`([^`]*)`|\*\*(?=\S)(.+?)(?<=\S)\*\*|(?<![\p{L}\p{N}_])__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}_])/gu;
const plain = (line) => line.replace(LINE_MARK, "$1$2").replace(INLINE_MARK, (_, code, star, under) => code ?? star ?? under).replaceAll("`", "");

// 기록 담당 요약은 제목·글머리표 Markdown이라 문장 끝 부호가 드물다. 공백을 접기 전에 줄로 나눠야
// 글머리표 중간에서 잘리지 않는다. 기호를 걷은 뒤 줄 사이는, 앞 줄이 문장 끝 부호로 끝나지 않으면 " · "로 이어 항목 경계를 남긴다.
function chunkText(value, limit = TEXT_LIMIT) {
  const chunks = [];
  let current = "";
  const push = (piece) => {
    const joint = /[.!?。:]$/.test(current) ? " " : " · ";
    if (current && current.length + joint.length + piece.length <= limit) {
      current += joint + piece;
      return;
    }
    if (current) chunks.push(current);
    current = piece;
  };
  for (const line of redactSensitiveText(value).split(/[\r\n]+/)) {
    let rest = squeeze(plain(line));
    while (rest.length > limit) {
      const head = rest.slice(0, limit + 1);
      let cut = -1;
      for (const end of head.matchAll(/[.!?。](?= )/g)) cut = end.index + 1;
      if (cut <= 0) cut = head.lastIndexOf(" ");
      if (cut <= 0) cut = limit;
      push(rest.slice(0, cut).trim());
      rest = rest.slice(cut).trim();
    }
    if (rest) push(rest);
  }
  if (current) chunks.push(current);
  return chunks;
}

// 미분류도 정규식을 통과하므로 "project-uncategorized"가 된다. 미분류를 거르는 것은 부르는 쪽이다(3.6).
function scopeOf(projectId) {
  const id = validProjectId(projectId);
  return id ? `project-${id}` : null;
}

// 읽을 때 건너뛰는 레코드 모양(2.2). 쓰기 전에도 같은 검사를 거쳐, 다시 읽지 못할 줄을 쓰지 않는다.
const validRecord = (r) => typeof r?.id === "string" && r.id !== "" && typeof r.text === "string" && r.text !== "" &&
  Object.hasOwn(TYPE_WEIGHT, r.type) && Object.hasOwn(TRUST_RANK, r.trust) && (r.status === "active" || r.status === "deleted") &&
  Number.isFinite(r.createdAt) && Number.isFinite(r.updatedAt) && typeof r.pinned === "boolean" &&
  (r.supersedes === null || typeof r.supersedes === "string") &&
  (r.alsoSupersedes === undefined || (Array.isArray(r.alsoSupersedes) && r.alsoSupersedes.every((id) => typeof id === "string")));
const validEvent = (e) => Number.isInteger(e?.v) && e.v >= 1 && (e.op !== "put" || validRecord(e.record));

function readUses(file) {
  const uses = new Map();
  try {
    for (const [id, pair] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")).uses)) {
      if (Array.isArray(pair) && pair.length === 2 && pair.every(Number.isFinite)) uses.set(id, pair);
    }
  } catch {
    // 읽지 못하면 빈 것으로 시작한다(2.3). 잃는 것은 선명도의 쓰임 보정뿐이다.
  }
  return uses;
}

// 완전히 지운 기억(purge)의 id → 그 판의 updatedAt. 동기화가 다른 기기 파일에 남은 같은 판을 다시 들여오지 않게 하는 표시다(importRecords).
function readPurged(file) {
  const purged = new Map();
  try {
    for (const [id, at] of Object.entries(JSON.parse(fs.readFileSync(file, "utf8")).purged)) if (Number.isFinite(at)) purged.set(id, at);
  } catch {
    // 읽지 못하면 빈 것으로 시작한다. 잃는 것은 지운 기억이 동기화로 다시 들어오지 않게 하는 표시뿐이다.
  }
  return purged;
}

function cleanSource(source) {
  const out = { ...source };
  if (typeof out.quote === "string") out.quote = cleanText(out.quote, QUOTE_LIMIT);
  return out;
}

// 같은 id의 두 판 중 앞의 것이 더 늦은 판인가. updatedAt이 같으면 지움(앞 칸 1)이 먼저이고, 그다음은 내용 글자 순이다.
// 받은 판은 adopt를 거친 것이라 이 기기가 쓴 같은 판과 같은 문자열이 되고, status는 지움인지만 본다(계산한 대체됨은 저장 상태가 아니다).
const tieKey = (r) => JSON.stringify([r.status === "deleted" ? 1 : 0, r.type, r.text, r.trust, r.pinned, r.createdAt, r.supersedes, r.alsoSupersedes ?? null, r.source]);
const newer = (a, b) => !b || a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && tieKey(a) > tieKey(b));

const refused = (code) => ({ action: "refused", code });

// 다른 기기에서 온 레코드(동기화, 6-4a)를 저장소 모양으로 다시 만든다. 글과 근거의 인용은 저장할 때처럼 가리고 줄이며 최상위의 모르는 칸은 버린다.
// 근거(source)의 나머지 칸은 그대로 지나므로, id·대체 칸·근거를 합친 크기에 상한을 둔다. 모양이 틀리거나 크면 null이다.
const ADOPT_LIMIT = 16 * 1024;
function adopt(raw) {
  if (!raw || typeof raw !== "object") return null;
  const source = raw.source && typeof raw.source === "object" && !Array.isArray(raw.source) ? raw.source : {};
  const record = {
    id: raw.id, type: raw.type, text: typeof raw.text === "string" ? cleanText(raw.text) : "", trust: raw.trust, status: raw.status, pinned: raw.pinned,
    createdAt: raw.createdAt, updatedAt: raw.updatedAt, supersedes: raw.supersedes, source: cleanSource(source),
    ...(raw.alsoSupersedes === undefined ? {} : { alsoSupersedes: raw.alsoSupersedes }),
  };
  return validRecord(record) && JSON.stringify([record.id, record.supersedes, record.alsoSupersedes, record.source]).length <= ADOPT_LIMIT ? record : null;
}

// 레코드가 대체한 레코드 id들. 합친 레코드(merge)는 supersedes 하나에 첫 대상을, alsoSupersedes에 나머지를 둔다.
// supersedes를 문자열로 두어, 이 칸만 아는 옛 앱은 합친 레코드를 하나를 대체한 레코드로 읽는다.
const parentsOf = (record) => [record.supersedes, ...(record.alsoSupersedes || [])].filter((id) => id !== null);

// 레코드와 그 조상(대체한 것들, 새것부터). 깨진 로그의 고리는 한 번만 센다.
function chainOf(state, record) {
  const chain = [];
  const visit = (r) => {
    if (!r || chain.includes(r)) return;
    chain.push(r);
    for (const id of parentsOf(r)) visit(state.records.get(id));
  };
  visit(record);
  return chain;
}

// onChange는 레코드를 쓸 때마다 부른다(동기화가 30초 뒤에 쓰기를 모으는 데 쓴다). 동기화가 들여오는 쓰기에는 부르지 않는다.
function createMemoryStore({ dir, now = Date.now, onChange }) {
  const scopes = new Map();
  const logFile = (scope) => path.join(dir, `${scope}.jsonl`);
  const usageFile = (scope) => path.join(dir, `${scope}.usage.json`);
  const purgedFile = (scope) => path.join(dir, `${scope}.purged.json`);

  // 캐시와 store 메서드가 돌려주는 레코드는 계산한 status(active·superseded·deleted)를 가진 얼린 객체다.
  // 고르기가 이 객체를 키로 특징을 캐시하므로, 바뀐 레코드는 늘 새 객체로 넣는다.
  function remember(state, record, status) {
    const view = Object.freeze({ ...record, status });
    const key = textKey(view.text);
    state.records.set(view.id, view);
    if (status === "active") state.activeTexts.set(key, view.id);
    else if (state.activeTexts.get(key) === view.id) {
      // 대체는 다른 active와 같은 글이 될 수 있어(겹침을 보지 않는다) 같은 글의 active가 둘일 수 있다. 남은 것으로 다시 채운다.
      // ponytail: 이때만 범위를 한 번 훑는다. 지우기·대체가 잦아지면 글 → id 여럿의 표로 바꾼다.
      state.activeTexts.delete(key);
      for (const r of state.records.values()) if (r.status === "active" && textKey(r.text) === key) state.activeTexts.set(key, r.id);
    }
    // 지운 기억의 옛 판(대체 조상)의 글도 지운 글이다. 아니면 에이전트가 대화 기록에서 사용자가 고쳐 쓴 처음 글을 다시 남긴다(2.5).
    if (status === "deleted") for (const r of chainOf(state, view)) state.deletedTexts.add(textKey(r.text));
    return view;
  }

  function load(scope) {
    let state = scopes.get(scope);
    if (state) return state;
    state = { records: new Map(), readOnly: false, imported: new Set(), uses: readUses(usageFile(scope)), purged: readPurged(purgedFile(scope)), activeTexts: new Map(), deletedTexts: new Set() };
    const latest = new Map();
    for (const event of readJsonlTolerant(logFile(scope))) {
      // 더 새로운 앱이 쓴 로그를 옛 앱이 망가뜨리지 않게, 새 판의 줄이 하나라도 있으면 그 범위는 읽기 전용이다.
      // 새 판의 레코드 모양은 다를 수 있으므로 모양을 보기 전에 판정한다.
      if (Number.isInteger(event?.v) && event.v > 1) state.readOnly = true;
      if (!validEvent(event)) continue;
      if (event.op === "put") latest.set(event.record.id, event.record);
      else if (event.op === "import" && Array.isArray(event.entryIds)) {
        for (const id of event.entryIds) if (typeof id === "string") state.imported.add(id);
      }
    }
    // superseded는 저장하지 않는다. 다른 레코드의 supersedes가 가리키는 active 레코드다(1절).
    const superseded = new Set([...latest.values()].flatMap(parentsOf));
    for (const r of latest.values()) remember(state, r, r.status === "active" && superseded.has(r.id) ? "superseded" : r.status);
    scopes.set(scope, state);
    return state;
  }

  // 폴더는 첫 쓰기 때 만든다(2.4).
  function appendEvent(scope, event) {
    fs.mkdirSync(dir, { recursive: true });
    appendJsonlLine(logFile(scope), JSON.stringify(event));
  }

  function writeUses(scope, state) {
    fs.mkdirSync(dir, { recursive: true });
    writeJsonAtomic(usageFile(scope), { v: 1, uses: Object.fromEntries(state.uses) });
  }

  function putRecord(scope, state, record, notify = true) {
    if (!validRecord(record)) throw new TypeError(`기억 레코드 모양이 틀렸습니다: ${record.type}/${record.trust}`);
    appendEvent(scope, { v: 1, ts: record.updatedAt, op: "put", record });
    const view = remember(state, record, record.status);
    if (notify) onChange?.();
    return view;
  }

  function newRecord(input, text, extra) {
    const at = now();
    return {
      id: crypto.randomUUID(), type: input.type, text, trust: input.trust, status: "active", pinned: input.pinned === true,
      createdAt: Number.isFinite(input.createdAt) ? input.createdAt : at, updatedAt: at, supersedes: null,
      source: cleanSource(input.source), ...extra,
    };
  }

  // 같은 id의 고정·지우기. 판정으로 바꿀 수 없으면(없거나 active가 아니거나 읽기 전용) null이다.
  function touch(scope, id, change) {
    const state = load(scope);
    const target = state.records.get(id);
    if (state.readOnly || target?.status !== "active") return null;
    // 시계가 늦은 기기의 고치기·지우기가 동기화에서 옛 판에 지지 않게, 늘 지금 판보다 뒤의 때를 쓴다.
    return putRecord(scope, state, { ...target, ...change, updatedAt: Math.max(now(), target.updatedAt + 1) });
  }

  const store = {
    dir,
    // 뜻으로 기억 찾기(embed.js)의 벡터 캐시 파일. 이름을 한 곳에 두어 removeScope·purge가 같은 파일을 지운다.
    embedFile: (scope) => path.join(dir, `embed-${scope}.json`),
    list: (scope) => [...load(scope).records.values()].sort((a, b) => a.createdAt - b.createdAt),
    get: (scope, id) => load(scope).records.get(id) || null,
    find: (scope, prefix) => (prefix ? store.list(scope).filter((r) => r.status === "active" && r.id.startsWith(prefix)) : []),
    history(scope, id) {
      const state = load(scope);
      return chainOf(state, state.records.get(id));
    },
    usage(scope, id) {
      const [count, lastUsedAt] = load(scope).uses.get(id) || [0, 0];
      return { count, lastUsedAt };
    },
    isReadOnly: (scope) => load(scope).readOnly,
    importedEntryIds: (scope) => new Set(load(scope).imported),

    add(scope, input) {
      const state = load(scope);
      if (state.readOnly) return refused("read_only");
      const text = cleanText(input.text);
      if (!text) return refused("empty");
      const same = state.records.get(state.activeTexts.get(textKey(text)));
      if (same) {
        // 손으로 넣는 고정 선호(11.2)가 같은 글을 올리거나 겹쳐도 고정이 빠지지 않게 한다.
        const pin = (record) => (input.pinned === true && !record.pinned ? store.setPinned(scope, record.id, true) : record);
        if (TRUST_RANK[input.trust] > TRUST_RANK[same.trust]) {
          // 남은 같은 글을 올리는 것도 지운 글을 되살리는 일이면 replace가 deleted로 거절한다.
          const result = store.replace(scope, same.id, input);
          return result.action === "refused" ? result : { action: "raised", record: pin(result.record) };
        }
        store.recordUse(scope, [same.id]);
        return { action: "deduped", record: pin(same) };
      }
      // 사용자가 지운 글을 에이전트가 대화 기록을 보고 다시 남기지 못하게 한다(CodePet store.js:160-166의 forgotten).
      if (input.trust !== "user" && state.deletedTexts.has(textKey(text))) return refused("deleted");
      return { action: "added", record: putRecord(scope, state, newRecord(input, text)) };
    },

    replace: (scope, id, input) => store.merge(scope, [id], input),

    // 대상 하나 이상을 새 레코드 하나로 대체한다(replace는 대상이 하나인 경우). 새 레코드는 첫 대상의 유형·고정을 잇고(대상 중 하나라도
    // 고정이면 고정), 쓰임은 모두 합쳐 옮긴다. 하나라도 대체할 수 없으면 아무것도 쓰지 않는다.
    merge(scope, ids, input) {
      const state = load(scope);
      if (state.readOnly) return refused("read_only");
      const targets = [...new Set(ids)].map((id) => state.records.get(id));
      if (!targets.length) return refused("not_found");
      for (const target of targets) {
        if (!target) return refused("not_found");
        if (target.status !== "active") return refused("not_active");
        // 낮은 등급은 높은 등급을 덮지 못한다. 이 한 곳에서 지킨다.
        if (TRUST_RANK[input.trust] < TRUST_RANK[target.trust]) return refused("lower_trust");
      }
      const [target, ...rest] = targets;
      const text = cleanText(input.text ?? target.text);
      if (!text) return refused("empty");
      // add의 3과 같다. 없으면 4.1의 대체 칸이 사용자가 지운 글을 되살리는 길이 된다.
      if (input.trust !== "user" && state.deletedTexts.has(textKey(text))) return refused("deleted");
      // 한 줄이라 쓰는 도중에 꺼져도 "둘 다 active"가 남지 않는다. 옛 레코드는 다시 쓰지 않는다.
      const record = putRecord(scope, state, newRecord({ ...input, type: input.type ?? target.type }, text, {
        pinned: targets.some((t) => t.pinned), supersedes: target.id, ...(rest.length ? { alsoSupersedes: rest.map((t) => t.id) } : {}),
      }));
      for (const t of targets) remember(state, t, "superseded");
      // 오탈자만 고쳐도 쓰임 횟수와 늘어난 반감기가 사라지지 않게 쓰임을 새 id로 옮긴다. 합치면 횟수는 더하고 마지막 쓰임은 늦은 쪽을 쓴다.
      const uses = targets.map((t) => state.uses.get(t.id)).filter(Boolean);
      if (uses.length) {
        for (const t of targets) state.uses.delete(t.id);
        state.uses.set(record.id, [uses.reduce((sum, [count]) => sum + count, 0), Math.max(...uses.map(([, last]) => last))]);
        writeUses(scope, state);
      }
      return { action: "replaced", record };
    },

    // 동기화(6-4a): 다른 기기의 레코드 중 같은 id의 지금 레코드보다 늦은 것만 put으로 쓴다(새 이벤트 종류 없음, 지움도 같다). 늦다는 것은 updatedAt이 크거나,
    // 같으면 두 기기가 같은 답을 내도록 지움이 먼저, 그다음은 내용의 글자 순이 큰 쪽이다(newer).
    // 대체 관계가 들어온 순서에 따라 달라지므로, 쓴 것이 있으면 purge처럼 캐시를 버리고 로그에서 다시 계산하게 한다.
    importRecords(scope, records) {
      const state = load(scope);
      if (state.readOnly) return { applied: 0, rejected: records.length };
      const latest = new Map(state.records);
      const result = { applied: 0, rejected: 0 };
      for (const raw of records) {
        const record = adopt(raw);
        if (!record) {
          result.rejected += 1;
          continue;
        }
        // 완전히 지운 기억은 같은 판도 지운 판도 다시 들이지 않는다. 그 뒤에 다른 기기에서 고친 살아 있는 판만 늦은 것이 이기는 규칙대로 들어온다.
        const purgedAt = state.purged.get(record.id);
        if (purgedAt !== undefined && (record.status === "deleted" || record.updatedAt <= purgedAt)) continue;
        if (newer(record, latest.get(record.id))) {
          putRecord(scope, state, record, false);
          latest.set(record.id, record);
          result.applied += 1;
        }
      }
      if (result.applied) scopes.delete(scope);
      return result;
    },

    setPinned: (scope, id, pinned) => touch(scope, id, { pinned: pinned === true }),
    markDeleted: (scope, id) => touch(scope, id, { status: "deleted" }),

    // 지운 레코드와 그 조상(옛 판)을 로그와 쓰임 파일에서 빼고, 뺀 레코드 수를 돌려준다(2.5).
    purge(scope) {
      const state = load(scope);
      if (state.readOnly) return 0;
      const doomed = new Map();
      for (const r of state.records.values()) {
        if (r.status === "deleted") for (const x of chainOf(state, r)) doomed.set(x.id, x.updatedAt);
      }
      if (!doomed.size) return 0;
      // 로그에서 빼기 전에 표시부터 남긴다(동기화 폴더의 다른 기기 파일에 남은 같은 판이 다시 들어오지 않게). 끊겨도 표시만 남을 뿐 잃는 것이 없다.
      for (const [id, at] of doomed) state.purged.set(id, Math.max(at, state.purged.get(id) ?? at));
      writeJsonAtomic(purgedFile(scope), { v: 1, purged: Object.fromEntries(state.purged) });
      // 찢긴 줄과 2.2에서 건너뛴 줄도 이때 떨어진다. import 줄은 남아 지운 들여온 기억이 다시 들어오지 않는다.
      const kept = readJsonlTolerant(logFile(scope)).filter((e) => validEvent(e) && !(e.op === "put" && doomed.has(e.record.id)));
      const tmp = path.join(dir, `.${scope}.jsonl.${process.pid}.tmp`);
      fs.writeFileSync(tmp, kept.map((e) => `${JSON.stringify(e)}\n`).join(""), "utf8");
      fs.renameSync(tmp, logFile(scope));
      fs.rmSync(store.embedFile(scope), { force: true }); // 지운 기억의 벡터가 캐시에 남지 않게 한다. 캐시라 필요할 때 다시 만든다.
      let usesChanged = false;
      for (const id of doomed.keys()) usesChanged = state.uses.delete(id) || usesChanged;
      if (usesChanged) writeUses(scope, state);
      scopes.delete(scope);
      onChange?.(); // 동기화가 자기 파일에서도 지운 글을 빼도록 쓰기를 알린다.
      return doomed.size;
    },

    recordUse(scope, ids) {
      const state = load(scope);
      if (state.readOnly) return;
      const at = now();
      const used = ids.filter((id) => state.records.has(id));
      for (const id of used) state.uses.set(id, [(state.uses.get(id)?.[0] || 0) + 1, at]);
      if (used.length) writeUses(scope, state);
    },

    markImported(scope, file, entryIds) {
      const state = load(scope);
      if (state.readOnly) return;
      appendEvent(scope, { v: 1, ts: now(), op: "import", file, entryIds: [...entryIds] });
      for (const id of entryIds) state.imported.add(id);
    },

    // 프로젝트를 지울 때 부른다(2.6). 통째로 지우는 것은 새 판의 로그를 망가뜨리는 일이 아니라 읽기 전용이어도 지운다.
    removeScope(scope) {
      fs.rmSync(logFile(scope), { force: true });
      fs.rmSync(usageFile(scope), { force: true });
      fs.rmSync(purgedFile(scope), { force: true });
      fs.rmSync(store.embedFile(scope), { force: true });
      scopes.delete(scope);
    },
  };
  return store;
}

module.exports = { createMemoryStore, cleanText, chunkText, scopeOf, squeeze, textKey, TEXT_LIMIT };
