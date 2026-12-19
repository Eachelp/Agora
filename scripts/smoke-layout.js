"use strict";
/* global document, getComputedStyle */
// 스모크의 화면 검사. measureLayout은 렌더러 안에서 돌며(smoke.js가 함수 본문을 그대로 넘긴다) 두 가지를 잰다.
//   넘침: 문서 가로 스크롤(scrollWidth > clientWidth)과, 조상의 overflow에 잘리지 않고 창 밖으로 나간 보이는 요소.
//         창 크기는 세로 스크롤 막대를 뺀 clientWidth·clientHeight다. 세로는 문서가 스크롤되지 않거나 fixed인 요소만 본다(스크롤로 닿는 아래쪽 내용은 넘침이 아니다).
//   잘림: 단추·입력 칸이 hidden·clip인 조상에 일부나 통째로 잘려 사용자가 닿을 수 없음(스크롤되는 조상은 제외).
//   겹침: 같은 층의 보이는 단추·입력 칸·탭 사각형이 서로 겹침. 층 = 가장 가까운 fixed 조상이나 z-index를 준 위치 조상.
// 알려진 것(KNOWN)은 v1.7.0에 이미 있던 문제라 실패에서 뺀다. 고친 묶음이 그 줄을 지운다.
// 허용(ALLOWED)은 의도한 겹침이라 영구히 뺀다. 두 목록 모두 이유를 달고, 어느 장면에서도 맞아떨어지지 않은 줄이 있으면(낡은 줄·눈먼 측정기) smoke가 실패한다.

function measureLayout() {
  const EPS = 1.5;
  const style = (el) => getComputedStyle(el);
  const visible = (el) => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  const root = document.documentElement;
  const keyOf = (el) => {
    const id = el.id ? `#${el.id}` : "";
    const classes = id ? "" : [...el.classList].slice(0, 2).map((name) => `.${name}`).join("");
    return el.tagName.toLowerCase() + id + classes;
  };
  const textOf = (el) => String(el.getAttribute("aria-label") || el.value || el.textContent || el.placeholder || el.title || "")
    .replace(/\s+/g, " ").trim().slice(0, 20);

  const hard = (overflow) => overflow === "hidden" || overflow === "clip"; // auto·scroll은 스크롤로 닿는다
  // 조상의 overflow가 잘라 낸 뒤 실제로 보이는 사각형. cut은 스크롤로 닿지 않게(hidden·clip) 일부나 전부 잘렸다는 뜻이다. visible은 잘린 뒤에도 보이는 부분이 있다는 뜻이다. 배치 기준(containing block) 사슬의 조상만 자른다.
  function shown(el) {
    const rect = el.getBoundingClientRect();
    const box = { l: rect.left, t: rect.top, r: rect.right, b: rect.bottom, fixed: false, cut: false };
    for (let node = el; ;) {
      const position = style(node).position;
      if (position === "fixed") { box.fixed = true; break; }
      let up = node.parentElement;
      if (position === "absolute") while (up && style(up).position === "static") up = up.parentElement;
      if (!up || up === document.body) break; // body·html의 overflow는 뷰포트로 옮겨 가므로 자르는 조상이 아니다
      const s = style(up);
      const clip = up.getBoundingClientRect();
      // 안쪽 조상(스크롤 상자 포함)이 이미 잘라 낸 모습을 바깥의 hidden·clip 조상과 견준다. 스크롤로 감춘 내용은 잘림이 아니다.
      if (s.overflowX !== "visible") {
        if (hard(s.overflowX) && box.r > box.l) box.cut ||= box.l < clip.left - EPS || box.r > clip.right + EPS;
        box.l = Math.max(box.l, clip.left); box.r = Math.min(box.r, clip.right);
      }
      if (s.overflowY !== "visible") {
        if (hard(s.overflowY) && box.b > box.t) box.cut ||= box.t < clip.top - EPS || box.b > clip.bottom + EPS;
        box.t = Math.max(box.t, clip.top); box.b = Math.min(box.b, clip.bottom);
      }
      node = up;
    }
    box.visible = box.r - box.l > 0 && box.b - box.t > 0;
    return box;
  }

  function layerOf(el) {
    for (let node = el; node && node !== root; node = node.parentElement) {
      const s = style(node);
      if (s.position === "fixed" || (s.position !== "static" && s.zIndex !== "auto")) return node;
    }
    return document.body;
  }

  const findings = [];
  if (root.scrollWidth > root.clientWidth) {
    findings.push({ kind: "scroll", key: "html", text: `scrollWidth ${root.scrollWidth} > clientWidth ${root.clientWidth}` });
  }

  const scrollsDown = root.scrollHeight > root.clientHeight;
  const flagged = [];
  for (const el of document.body.querySelectorAll("*")) {
    if (!visible(el) || flagged.some((parent) => parent.contains(el))) continue;
    const box = shown(el);
    if (!box.visible) continue;
    const sideways = box.r > root.clientWidth + EPS || box.l < -EPS;
    const vertical = (box.fixed || !scrollsDown) && (box.b > root.clientHeight + EPS || box.t < -EPS);
    if (sideways || vertical) {
      flagged.push(el);
      findings.push({ kind: "outside", key: keyOf(el), text: textOf(el),
        rect: [box.l, box.t, box.r, box.b].map(Math.round) });
    }
  }

  let controls = [...document.querySelectorAll("button, input:not([type=hidden]), select, textarea, summary, a[href], [role=tab], [role=button]")]
    .filter(visible).map((el) => ({ el, box: shown(el) }));
  for (const { el, box } of controls) {
    if (box.cut) findings.push({ kind: "cut", key: keyOf(el), text: textOf(el), rect: [box.l, box.t, box.r, box.b].map(Math.round) });
  }
  controls = controls.filter((item) => item.box.visible).map((item) => ({ ...item, layer: layerOf(item.el) }));
  for (let i = 0; i < controls.length; i++) {
    for (let j = i + 1; j < controls.length; j++) {
      const a = controls[i];
      const b = controls[j];
      if (a.layer !== b.layer || a.el.contains(b.el) || b.el.contains(a.el)) continue;
      const w = Math.min(a.box.r, b.box.r) - Math.max(a.box.l, b.box.l);
      const h = Math.min(a.box.b, b.box.b) - Math.max(a.box.t, b.box.t);
      if (w > EPS && h > EPS) {
        findings.push({ kind: "overlap", key: `${keyOf(a.el)} | ${keyOf(b.el)}`, text: `${textOf(a.el)} | ${textOf(b.el)}`,
          rect: [Math.round(w), Math.round(h)] });
      }
    }
  }
  return findings;
}

// scene: 장면 이름(예: settings-general-620), kind: scroll·outside·cut·overlap, key: 찾은 것의 키 정규식(겹침은 "a | b").
// KNOWN 세 줄은 3-E("설정 창 최소 폭 620의 가로 스크롤")가 고치며 지운다.
const KNOWN = [
  { scene: /^settings-general-620$/, kind: "scroll", key: /^html$/,
    reason: "1.6.2부터. 설정 창 최소 폭 620에서 \"앱 화면 색상\"의 3열 색 칸이 칸 밖으로 나가 문서가 가로로 스크롤된다." },
  { scene: /^settings-general-620$/, kind: "outside", key: /^(span\.color-label|div\.color-input-wrapper)$/,
    reason: "같은 문제. 3열 중 셋째 칸(카드·입력 배경, 강조색)이 세로 스크롤 막대 안쪽 끝을 15px 넘어 나간다." },
  { scene: /^settings-general-620$/, kind: "overlap", key: /^input#ui-\w+-color \| input#ui-\w+-picker$/,
    reason: "같은 문제의 겹침. 앞 칸의 #rrggbb 입력 칸이 다음 칸의 색 고르개를 덮는다." },
];
const ALLOWED = [
  { scene: /^(chat|memory)-/, kind: "overlap", key: /^button\.project-caret\.is-open \| button\.project-select$/,
    reason: "펼친 프로젝트의 화살표는 90도 돌려 그려서 사각형만 5px 넓어진다. 눈에 보이는 겹침이 아니다." },
  { scene: /^(chat|memory)-/, kind: "overlap", key: /^button\.project-select \| button\.project-action$/,
    maxWidth: 24,
    reason: "행 오른쪽의 +·⋯은 이름 단추의 오른쪽 안쪽 여백(60px) 위에 일부러 얹은 24px 단추다. 단추가 24px보다 커져 이름을 덮을 수 있으면 허용하지 않는다." },
];

// maxWidth가 있는 줄은 겹침의 가로 길이(overlap 찾은 것의 rect[0])가 그 이하일 때만 맞는다.
const matches = (rule, scene, finding) => rule.scene.test(scene) && rule.kind === finding.kind && rule.key.test(finding.key)
  && (rule.maxWidth === undefined || finding.rect[0] <= rule.maxWidth);

// 찾은 것을 알려진 것·허용·그 밖(실패)으로 나눈다. used에는 맞아떨어진 규칙이 쌓인다(낡은 줄을 찾는 데 쓴다).
function judge(scene, findings, used = new Set(), known = KNOWN, allowed = ALLOWED) {
  const result = { known: [], allowed: [], failures: [] };
  for (const finding of findings) {
    const rule = known.find((item) => matches(item, scene, finding));
    const permit = allowed.find((item) => matches(item, scene, finding));
    if (rule || permit) used.add(rule || permit);
    const reason = (rule || permit)?.reason;
    (rule ? result.known : permit ? result.allowed : result.failures).push({ scene, ...finding, ...(reason && { reason }) });
  }
  return result;
}

// 어떤 장면에서도 맞아떨어지지 않은 줄. 알려진 줄이면 고쳐졌으니 지우라는 뜻이고, 허용 줄이면 측정기가 눈멀었거나 의도한 겹침이 사라졌다는 뜻이다.
const staleRules = (used, rules = [...KNOWN, ...ALLOWED]) => rules.filter((rule) => !used.has(rule));

module.exports = { ALLOWED, KNOWN, judge, measureLayout, staleRules };
