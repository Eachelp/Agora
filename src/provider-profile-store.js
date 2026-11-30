const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { defaultAgoraHome } = require("./app-paths");

function atomicWrite(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`
  );
  try {
    fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

function atomicWriteText(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${process.pid}.${crypto.randomUUID()}.tmp`
  );
  try {
    fs.writeFileSync(temp, value, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temp, file);
  } catch (error) {
    fs.rmSync(temp, { force: true });
    throw error;
  }
}

// 예전 계정 전환이 남긴 로그인 정보 복사본(~/.agora/<provider>-switch). 계정 전환을 없애면서(2026-11-30)
// 새로 쓰는 일은 없어졌고, 로그아웃·반납 때 지우기만 한다. 복사본을 저장하는 기능은 일부러 두지 않는다.
class ProviderProfileStore {
  constructor(provider, home = null) {
    const dataHome = home == null ? defaultAgoraHome() : path.join(path.resolve(home), ".agora");
    this.root = path.join(dataHome, `${provider}-switch`);
    this.dir = path.join(this.root, "profiles");
    this.activePath = path.join(this.root, "active");
  }

  // 남아 있는 복사본 파일 수.
  count() {
    try {
      return fs.readdirSync(this.dir).filter((name) => name.endsWith(".json")).length;
    } catch {
      return 0;
    }
  }

  // 남은 복사본과 활성 표시를 모두 지운다. 지운 파일 수를 돌려준다.
  clearAll() {
    const removed = this.count();
    fs.rmSync(this.root, { recursive: true, force: true });
    return removed;
  }
}

module.exports = {
  ProviderProfileStore,
  atomicWrite,
  atomicWriteText,
};
