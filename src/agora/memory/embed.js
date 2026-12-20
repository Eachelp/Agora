"use strict";

// 뜻으로 기억 찾기(6-1a): 로컬 임베딩 서버(OpenAI 호환 POST {url} {model, input:[...]})에 질의와 기억을 묻고, 코사인이 가까운 기억의 id를 돌려준다.
// 꺼져 있으면 아무도 이 파일을 부르지 않는다(project-memory.js가 켜졌을 때만 require한다). 주소가 로컬인지는 부르는 쪽(optional-features.js)이 이미 거른 값이다.
// 기억 레코드 id + 본문 해시 → 벡터는 범위마다 기억 폴더 안 embed-<범위>.json에 캐시하고, 바뀐 레코드만 다시 묻는다.
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { QUERY_CHARS } = require("./select");

// 문턱은 설정 화면에 두지 않는다. 모델마다 점수 범위가 달라 시작값이며, 모델을 정한 뒤 써 보며 맞춘다.
const THRESHOLD = 0.78;
const TOP = 2;
// 이 안에 못 끝나면 그 턴은 낱말 검색만 한다. 그래도 묻는 일은 이어져 캐시를 채우므로 다음 턴부터 쓴다.
const WAIT_MS = 200;
const REQUEST_MS = 20 * 1000;
// 한 번에 묻는 글 수. 처음 켠 기억 전체를 한 요청에 담으면 서버의 입력 한도에 걸릴 수 있다.
const BATCH = 64;

const hashOf = (text) => crypto.createHash("sha256").update(text).digest("hex").slice(0, 16);

function cosine(a, b) {
  if (!Array.isArray(b) || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  return normA && normB ? dot / Math.sqrt(normA * normB) : 0;
}

async function embed({ url, model }, input) {
  let response;
  try {
    // 로컬 서버가 다른 주소로 돌려보내도 따라가지 않는다(기억 본문이 이 PC 밖으로 나가지 않게).
    response = await fetch(url, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model, input }),
      redirect: "error", signal: AbortSignal.timeout(REQUEST_MS),
    });
  } catch (error) {
    throw new Error(error?.name === "TimeoutError" ? "서버가 시간 안에 답하지 않았습니다." : "서버에 연결하지 못했습니다.");
  }
  if (!response.ok) throw new Error(`서버가 ${response.status} 오류로 답했습니다.`);
  const rows = (await response.json().catch(() => null))?.data;
  const vectors = Array.isArray(rows) ? rows.map((row) => row?.embedding) : [];
  const dims = vectors[0]?.length;
  if (vectors.length !== input.length || !dims || !vectors.every((v) => Array.isArray(v) && v.length === dims && v.every(Number.isFinite))) {
    throw new Error("서버의 응답이 임베딩 형식이 아닙니다.");
  }
  return vectors;
}

async function embedAll(config, inputs) {
  const vectors = [];
  for (let i = 0; i < inputs.length; i += BATCH) vectors.push(...await embed(config, inputs.slice(i, i + BATCH)));
  return vectors;
}

// 설정 화면의 [연결 확인]: 한 번 묻고 벡터의 차원 수를 돌려준다. 실패하면 이유를 담아 던진다.
async function checkEmbed(config) {
  return (await embed(config, ["연결 확인"]))[0].length;
}

// 상태(캐시·진행 중 표시·진단 기록 여부)를 한 벌만 두려고 만든다. 앱은 하나만 쓰고, 시험은 새로 만들어 쓴다(waitMs는 시험이 기다림을 늘릴 때만 쓴다).
function createEmbedSearch({ waitMs = WAIT_MS } = {}) {
  const caches = new Map(); // 범위 → { model, entries: { id: { hash, vector } } }. 파일은 처음 한 번만 읽는다.
  let busy = false;
  let warned = false;

  const fileOf = (store, scope) => path.join(store.dir, `embed-${scope}.json`);

  function cacheOf(store, scope, model) {
    let cache = caches.get(scope);
    if (!cache) {
      try {
        cache = JSON.parse(fs.readFileSync(fileOf(store, scope), "utf8"));
      } catch {
        cache = null;
      }
    }
    // 모델이 바뀌었거나 파일이 깨졌으면 버리고 새로 시작한다.
    if (cache?.model !== model || !cache.entries || typeof cache.entries !== "object") cache = { model, entries: {} };
    caches.set(scope, cache);
    return cache;
  }

  function saveCache(store, scope, cache) {
    const file = fileOf(store, scope);
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      // 벡터가 수백~수천 개라 들여쓰기 없이 쓴다. 캐시를 못 써도 이번 계산은 쓴다.
      fs.writeFileSync(tmp, JSON.stringify(cache), "utf8");
      fs.renameSync(tmp, file);
    } catch {
      fs.rmSync(tmp, { force: true });
    }
  }

  async function search(store, scopes, queryText, config) {
    const query = String(queryText || "").slice(0, QUERY_CHARS).trim();
    const rows = scopes.flatMap((scope) => {
      const cache = cacheOf(store, scope, config.model);
      return store.list(scope).filter((record) => record.status === "active").map((record) => ({ scope, record, cache, hash: hashOf(record.text) }));
    });
    if (!query || !rows.length) return new Set();
    const missing = rows.filter((row) => row.cache.entries[row.record.id]?.hash !== row.hash);
    const vectors = await embedAll(config, [query, ...missing.map((row) => row.record.text)]);
    warned = false;
    missing.forEach((row, i) => { row.cache.entries[row.record.id] = { hash: row.hash, vector: vectors[i + 1] }; });
    const scored = rows.map((row) => [row.record.id, cosine(vectors[0], row.cache.entries[row.record.id]?.vector)]);
    // 새로 물은 것이 있거나 지워진 기억의 벡터가 남아 있으면 캐시를 현재 기억으로 다시 쓴다.
    for (const scope of scopes) {
      const mine = rows.filter((row) => row.scope === scope);
      const cache = caches.get(scope);
      if (!missing.some((row) => row.scope === scope) && mine.length === Object.keys(cache.entries).length) continue;
      cache.entries = Object.fromEntries(mine.map((row) => [row.record.id, cache.entries[row.record.id]]));
      saveCache(store, scope, cache);
    }
    return new Set(scored.filter(([, score]) => score >= THRESHOLD).sort((a, b) => b[1] - a[1]).slice(0, TOP).map(([id]) => id));
  }

  return {
    // 뜻이 가까운 기억의 id 집합(최대 2건). 끝내 못 구해도(느림·서버 꺼짐·잘못된 응답) 던지지 않고 빈 집합이다.
    // 이미 묻는 중이면 겹쳐 묻지 않고 빈 집합이다. 서버 문제는 이유를 한 번만 기록하고 성공하면 다음 문제를 또 기록한다.
    pick(store, scopes, query, config) {
      if (busy) return Promise.resolve(new Set());
      busy = true;
      return new Promise((resolve) => {
        const timer = setTimeout(() => resolve(new Set()), waitMs);
        search(store, scopes, query, config).then(resolve, (error) => {
          if (!warned) console.warn("[agora] 뜻으로 기억 찾기를 쓰지 못해 낱말 검색만 합니다:", error?.message || error);
          warned = true;
          resolve(new Set());
        }).finally(() => {
          busy = false;
          clearTimeout(timer);
        });
      });
    },
  };
}

module.exports = { createEmbedSearch, checkEmbed };
