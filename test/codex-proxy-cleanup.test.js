const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { CONFIG_MARKER, disableProxyInConfig, stripAgoraProxyLines } = require("../src/codex-proxy-cleanup");

const leftover = (port) => [CONFIG_MARKER, `openai_base_url = "http://127.0.0.1:${port}/v1"`];

test("예전 프록시 줄은 마커와 그 다음 openai_base_url 한 줄만 걷어낸다", () => {
  const content = ['model = "gpt-5"', ...leftover(10161), "[a]", 'b = "c"'].join("\n");
  const stripped = stripAgoraProxyLines(content);
  assert.doesNotMatch(stripped, /agora-codex-proxy|openai_base_url/);
  assert.match(stripped, /model = "gpt-5"/);
  assert.match(stripped, /\[a\]/);
});

test("사용자가 직접 넣은 openai_base_url(마커 없음)은 그대로 둔다", () => {
  const content = 'openai_base_url = "http://127.0.0.1:9/v1"\nmodel = "x"';
  assert.equal(stripAgoraProxyLines(content), content);
});

test("disableProxyInConfig는 마커가 없으면 파일을 건드리지 않고, 있으면 지운다", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "agora-cfg-"));
  const cfg = path.join(dir, "config.toml");
  try {
    fs.writeFileSync(cfg, 'model = "gpt-5"\n');
    const past = new Date(2000, 0, 1);
    fs.utimesSync(cfg, past, past);
    disableProxyInConfig(cfg);
    assert.equal(fs.readFileSync(cfg, "utf8"), 'model = "gpt-5"\n');
    assert.equal(fs.statSync(cfg).mtimeMs, past.getTime());

    fs.writeFileSync(cfg, [...leftover(19999), 'model = "gpt-5"', ""].join("\n"));
    disableProxyInConfig(cfg);
    assert.doesNotMatch(fs.readFileSync(cfg, "utf8"), /agora-codex-proxy|openai_base_url/);
    assert.match(fs.readFileSync(cfg, "utf8"), /model = "gpt-5"/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("설정 파일이 없으면 아무 일도 하지 않는다", () => {
  assert.doesNotThrow(() => disableProxyInConfig(path.join(os.tmpdir(), "agora-no-such-dir", "config.toml")));
});
