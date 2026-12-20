"use strict";

// 출처: CodePet test/chat-run-diagnostics.test.js (0954842), MIT. redactSensitiveText 시험만 가져오고,
// 가리지 말아야 할 보통 글(파일 경로, 16진수 해시, base64 그림 조각) 반례를 더했다.
const test = require("node:test");
const assert = require("node:assert/strict");

const { redactSensitiveText } = require("../src/chat/redact");

test("인증 헤더와 토큰 및 민감한 환경변수 값을 제거한다", () => {
  const input = [
    "Bearer bearer-token-value",
    "Authorization: Basic dXNlcjpwYXNzd29yZA==",
    "OPENAI_KEY=sk-example",
    "ANTHROPIC_TOKEN=sk-ant-example",
    "GITHUB_SECRET=ghp_example",
    "GITHUB_CREDENTIAL=gho_example",
    "SLACK_BOT_TOKEN=xoxb-example",
    "SLACK_USER_TOKEN=xoxp-example",
    "AWS_PASSWORD=AKIAEXAMPLE123456",
  ].join("\n");

  const result = redactSensitiveText(input);

  assert.match(result, /Bearer \[REDACTED\]/);
  assert.match(result, /Authorization: \[REDACTED\]/);
  assert.match(result, /OPENAI_KEY=\[REDACTED\]/);
  assert.match(result, /ANTHROPIC_TOKEN=\[REDACTED\]/);
  assert.match(result, /GITHUB_SECRET=\[REDACTED\]/);
  assert.match(result, /GITHUB_CREDENTIAL=\[REDACTED\]/);
  assert.match(result, /SLACK_BOT_TOKEN=\[REDACTED\]/);
  assert.match(result, /SLACK_USER_TOKEN=\[REDACTED\]/);
  assert.match(result, /AWS_PASSWORD=\[REDACTED\]/);

  assert.doesNotMatch(result, /bearer-token-value/);
  assert.doesNotMatch(result, /dXNlcjpwYXNzd29yZA/);
  assert.doesNotMatch(result, /sk-example/);
  assert.doesNotMatch(result, /sk-ant-example/);
  assert.doesNotMatch(result, /ghp_example/);
  assert.doesNotMatch(result, /gho_example/);
  assert.doesNotMatch(result, /xoxb-example/);
  assert.doesNotMatch(result, /xoxp-example/);
  assert.doesNotMatch(result, /AKIAEXAMPLE123456/);
});

test("xAI·Google·GitHub 세분화 토큰과 JWT를 제거하고 비슷한 패키지 이름은 남긴다", () => {
  // 실제 토큰 형식과 같은 문자열은 저장소 비밀 검사에 걸리므로 실행 시 조립한다.
  const secrets = [
    "xai-" + "A1".repeat(20),
    "ya29." + "a0Ab".repeat(8),
    "GOCSPX-" + "Qw".repeat(14),
    "AIza" + "Sy".repeat(17) + "Z",
    "github_pat_" + "11AB".repeat(8),
    "eyJhbGciOiJSUzI1NiJ9" + ".eyJzdWIiOiIxMjM0NTY3ODkwIn0" + ".c2lnbmF0dXJl",
  ];
  const result = redactSensitiveText(`${secrets.join("\n")}\nnpm install @xai-official/grok`);

  for (const secret of secrets) assert.equal(result.includes(secret), false, secret.slice(0, 8));
  assert.match(result, /@xai-official\/grok/);
});

test("Cookie·Set-Cookie 헤더는 공백이 섞인 값 전체를 가리고 코드 속 cookie 표기는 남긴다", () => {
  const headers = [
    "Cookie: session=synthetic; other=synthetic2",
    "Cookie: sid==synthetic-equals",
    "< set-cookie: sid=synthetic3; Path=/; HttpOnly",
    'curl -H "Cookie: a=synthetic4; b=synthetic5" https://example.com/api',
  ];
  const result = redactSensitiveText(headers.join("\n"));

  assert.doesNotMatch(result, /synthetic/);
  assert.deepEqual(result.split("\n"), [
    "Cookie: [REDACTED]",
    "Cookie: [REDACTED]",
    "< set-cookie: [REDACTED]",
    'curl -H "Cookie: [REDACTED]',
  ]);

  const code = [
    "const cookie: string = readCookie();",
    "The cookie: it is stored per site.",
    'var x={get:g,cookie:function(e){document.cookie=e},keep:"KEEPME"};',
    "const store = { cookie: (n)=>read(n), other: 1 };",
    'var a={cookie:e=>e.split(";"),path:"/"};',
    'var b={cookie:e==null?"":e,keep:"KEEPME"};',
    "var c={cookie:null==e?void 0:e.cookie,other:1};",
    "var d={cookie:e===t?a:b,other:1};",
    "Remember to set the cookie:",
    "NODE_ENV=production npm start",
  ].join("\n");
  assert.equal(redactSensitiveText(code), code);
});

test("curl 명령의 -b·--cookie 값은 따옴표·줄 이음·감싼 셸과 관계없이 가린다", () => {
  const cases = [
    ['curl -b "sid=synthetic-1" https://example.com', "curl -b [REDACTED] https://example.com"],
    ['curl -b sid="synthetic-2" https://example.com', "curl -b [REDACTED] https://example.com"],
    ["curl -bsid=synthetic-3 https://example.com", "curl -b[REDACTED] https://example.com"],
    ["curl -sSLb sid=synthetic-4 https://example.com", "curl -sSLb [REDACTED] https://example.com"],
    ["curl --cookie 'sid=synthetic-5' https://example.com", "curl --cookie [REDACTED] https://example.com"],
    ["curl --cookie=sid=synthetic-6 https://example.com", "curl --cookie=[REDACTED] https://example.com"],
    ["curl 'https://example.com' \\\n  -b 'sid=synthetic-7; csrf=synthetic-8'", "curl 'https://example.com' \\\n  -b [REDACTED]"],
    ['curl ^"https://example.com^" ^\n  -b ^"sid=synthetic-9^"', 'curl ^"https://example.com^" ^\n  -b [REDACTED]'],
    [`bash -lc 'curl -b "sid=synthetic-10" https://example.com'`, "bash -lc 'curl -b [REDACTED] https://example.com'"],
    ['powershell.exe -Command "curl.exe -b \\"sid=synthetic-11\\" https://example.com"', 'powershell.exe -Command "curl.exe -b [REDACTED] https://example.com"'],
    ["sudo env A=1 curl -b sid=synthetic-12 https://example.com", "sudo env A=1 curl -b [REDACTED] https://example.com"],
    ["x=$(curl -s -b sid=synthetic-13 https://example.com)", "x=$(curl -s -b [REDACTED] https://example.com)"],
    ["timeout 10 curl -b sid=synthetic-14 https://example.com", "timeout 10 curl -b [REDACTED] https://example.com"],
    ["if curl -b sid=synthetic-15 https://example.com; then echo ok; fi", "if curl -b [REDACTED] https://example.com; then echo ok; fi"],
    ['{"command":["bash","-lc","curl -b sid=synthetic-16 https://example.com"]}', '{"command":["bash","-lc","curl -b [REDACTED] https://example.com"]}'],
    ["curl https://example.com?a=1&b=2 -b sid=synthetic-17", "curl https://example.com?a=1&b=2 -b [REDACTED]"],
    ["curl -#b sid=synthetic-18 https://example.com", "curl -#b [REDACTED] https://example.com"],
    ["curl -b sid=synthetic-19^&b=synthetic-20 https://example.com", "curl -b [REDACTED] https://example.com"],
    ["curl -b 'sid=synthetic-21\nsynthetic-22' https://example.com", "curl -b [REDACTED] https://example.com"],
  ];
  for (const [input, expected] of cases) assert.equal(redactSensitiveText(input), expected);
});

test("curl 쿠키 처리는 다른 명령의 -b 인자와 문장, 쿠키 파일 경로는 바꾸지 않는다", () => {
  const unchanged = [
    "curl -s https://example.com && git checkout -b feature-x",
    "curl -s https://example.com | cut -b 1-80",
    "curl -sS https://example.com # then git checkout -b feat",
    "curl -sS https://example.com 2>&1 | grep -b err",
    "git checkout -b feature-branch",
    "curl -ob out.txt https://example.com",
    "curl --cookie-jar jar.txt https://example.com",
  ];
  for (const input of unchanged) assert.equal(redactSensitiveText(input), input);
});

test("curl 명령이 반복되는 긴 입력도 선형 시간 안에 처리한다", () => {
  const started = Date.now();
  for (const input of ["curl -b '".repeat(300_000), "curl -b x ".repeat(300_000), `bash -lc '${"curl -b x; ".repeat(200_000)}'`]) {
    redactSensitiveText(input);
  }
  assert.ok(Date.now() - started < 3000, `${Date.now() - started}ms`);
});

test("cookie: 가 반복되는 긴 줄도 선형 시간 안에 처리한다", () => {
  // 이름 길이 제한이 없으면 28만 자 입력에 15초 넘게 걸립니다.
  const started = Date.now();
  redactSensitiveText("cookie:".repeat(40_000));
  assert.ok(Date.now() - started < 2000, `${Date.now() - started}ms`);
});

test("'-'로 이어진 eyJ가 반복되는 긴 단어도 선형 시간 안에 처리한다", () => {
  // \b로 시작하면 51만 자 입력에 20초 넘게 걸립니다.
  const started = Date.now();
  redactSensitiveText("eyJaaaaaaaaaaaa-".repeat(32_000));
  assert.ok(Date.now() - started < 2000, `${Date.now() - started}ms`);
});

test("토큰 접두사로 시작하는 수백만 자 출력도 예외 없이 처리한다", () => {
  // base64url로 인코딩한 큰 JSON 등은 eyJ로 시작하는 긴 단어가 됩니다.
  const tail = "a".repeat(10_000_000);
  for (const prefix of ["eyJ", "xai-", "ya29.", "GOCSPX-", "github_pat_", "Cookie: a=", "curl -b ", "--cookie ", "bash -lc 'curl -b "]) {
    assert.doesNotThrow(() => redactSensitiveText(prefix + tail), prefix);
  }
});

test("사용자 홈 디렉터리 경로를 물결표로 치환한다", () => {
  const input =
    "C:\\Users\\아무개\\project C:/Users/Another/project /home/아무개/project /Users/someone/project";

  assert.equal(
    redactSensitiveText(input),
    "~\\project ~/project ~/project ~/project",
  );
  // Windows의 Claude Code는 Bash 명령을 Git Bash 꼴로 쓰고, WSL은 /mnt 아래에 드라이브를 붙인다.
  assert.equal(
    redactSensitiveText("cd /c/Users/아무개/project && ls /mnt/c/Users/someone/project"),
    "cd ~/project && ls ~/project",
  );
});

test("보통 글(파일 경로, 16진수 해시, base64 그림 조각)은 바꾸지 않는다", () => {
  const unchanged = [
    "D:\\Projects\\Agora\\src\\chat\\room\\response-turn.js:456",
    "/usr/local/bin/node /var/log/app.log",
    // 프로젝트 안의 home·Users 폴더는 홈 디렉터리가 아니다.
    "ENOENT: no such file or directory, open 'src/home/index.js'",
    "web/Users/List.tsx:12:5 - error TS2304",
    "proj/c/Users/x a/b/home/x.js https://api.example.com/Users/12345/profile",
    "src/auth/token-store.js src/config/api_key.example",
    "commit 3a9bbc7d41f0e2c8b5a6d9e1f3c7b2a4e8d6f0c1",
    "sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
    "data:image/jpeg;base64,/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4n",
    "eyJhbGciOiJIUzI1NiJ9",
  ];
  for (const input of unchanged) assert.equal(redactSensitiveText(input), input);
});

test("문자열이 아닌 값은 빈 문자열로 정규화한다", () => {
  assert.equal(redactSensitiveText(undefined), "");
  assert.equal(redactSensitiveText(null), "");
  assert.equal(redactSensitiveText(123), "");
  assert.equal(redactSensitiveText({ text: "secret" }), "");
});

test("ANSI 이스케이프 코드를 제거한다", () => {
  assert.equal(redactSensitiveText("\u001b[31m오류\u001b[0m"), "오류");
});

test("=로 시작하는 쿠키 값과 아주 긴 이름의 쿠키도 가린다", () => {
  for (const name of ['sid', 'a'.repeat(257), 'a'.repeat(100_000)]) {
    for (const header of ['Cookie', 'Set-Cookie']) {
      assert.equal(redactSensitiveText(`${header}: ${name}==synthetic&value`), `${header}: [REDACTED]`);
    }
  }
  for (const value of ['=synthetic&value', '=synthetic?value', '=synthetic(value)', '=synthetic{value}', '=synthetic!value', '=synthetic|value']) {
    assert.equal(redactSensitiveText('Cookie: sid=' + value), 'Cookie: [REDACTED]');
  }
  assert.equal(redactSensitiveText('cookie:e=>e'), 'cookie:e=>e');
});

test("'-' 뒤의 JWT도 가리고, 단어 중간에서 시작하는 것은 남긴다", () => {
  const jwt = 'eyJ' + 'a'.repeat(12) + '.eyJ' + 'b'.repeat(12) + '.signature';
  for (const prefix of ['', '-', 'prefix-', 'prefix--', '(']) {
    assert.equal(redactSensitiveText(prefix + jwt), prefix + '[REDACTED]');
  }
  assert.equal(redactSensitiveText('eyJshort-' + jwt), '[REDACTED]');
  for (const prefix of ['x', '_', '9']) assert.equal(redactSensitiveText(prefix + jwt), prefix + jwt);
});

test("쿠키·JWT를 노린 긴 입력도 제한 시간 안에 처리하고 값을 가린다", () => {
  const jwt = 'eyJ' + 'a'.repeat(12) + '.eyJ' + 'b'.repeat(12) + '.signature';
  const inputs = [
    'curl -b "sid=' + 'a'.repeat(2_000_000) + 'synthetic-value" https://example.com',
    'cookie:'.repeat(100_000) + 'a'.repeat(100_000) + '=synthetic-value',
    'eyJaaaaaaaaaaaa-'.repeat(100_000) + jwt,
    'curl https://example.com; cut -b 1-80\n'.repeat(20_000),
  ];
  for (const input of inputs) {
    const started = performance.now();
    const output = redactSensitiveText(input);
    assert.doesNotMatch(output, /synthetic-value/);
    assert.ok(performance.now() - started < 4000, `${performance.now() - started}ms`);
  }
});

test("URL의 아이디:비밀번호@ 중 비밀번호만 가리고 아이디와 주소는 남긴다", () => {
  const cases = [
    ["git clone https://user:s3cret@github.com/org/repo.git", "git clone https://user:[REDACTED]@github.com/org/repo.git"],
    ["postgres://admin:p@ss@db.local:5432/app", "postgres://admin:[REDACTED]@db.local:5432/app"],
    ["https://:onlypass@host/", "https://:[REDACTED]@host/"],
    ["curl 'https://u:pw@host/x?y=1'", "curl 'https://u:[REDACTED]@host/x?y=1'"],
    // JSON에 담겨 따옴표로 닫히는 명령도 구조를 깨지 않는다.
    ['{"cmd":"git clone https://u:pw@host/r.git"}', '{"cmd":"git clone https://u:[REDACTED]@host/r.git"}'],
    ["https://a:1@x/ and https://b:2@y/", "https://a:[REDACTED]@x/ and https://b:[REDACTED]@y/"],
    ["https://host/path?next=https://u:pw@evil", "https://host/path?next=https://u:[REDACTED]@evil"],
  ];
  for (const [input, expected] of cases) assert.equal(redactSensitiveText(input), expected, input);
});

test("비밀번호가 없는 URL과 이메일이 든 글은 바꾸지 않는다", () => {
  const unchanged = [
    "https://example.com/path?x=1",
    "http://localhost:3000/api/users",
    "https://example.com:8080/x@y",
    "https://user@example.com/repo.git",
    "ssh://git@github.com:22/org/repo.git",
    "git@github.com:org/repo.git",
    "https://example.com/?email=a@b.com",
    '{"url":"https://host:80","email":"a@b.com"}',
    "http://[::1]:8080/a",
    "https://example.com:8080 문의는 me@example.com",
  ];
  for (const input of unchanged) assert.equal(redactSensitiveText(input), input);
});

test("password·passwd·pwd 대입의 값은 대소문자와 따옴표에 관계없이 가린다", () => {
  const cases = [
    ["password=hunter2", "password=[REDACTED]"],
    ["mysql --password=hunter2 -u root", "mysql --password=[REDACTED] -u root"],
    ["PASSWD=abc", "PASSWD=[REDACTED]"],
    ["Pwd = x", "Pwd = [REDACTED]"],
    ['password="two words" next', "password=[REDACTED] next"],
    ["pwd='a b' next", "pwd=[REDACTED] next"],
    ["https://host/login?user=a&password=zzz", "https://host/login?user=a&password=[REDACTED]"],
    ["db_password=x", "db_password=[REDACTED]"],
  ];
  for (const [input, expected] of cases) assert.equal(redactSensitiveText(input), expected, input);
});

test("password라는 낱말이 든 글과 다른 이름은 바꾸지 않는다", () => {
  const unchanged = [
    "password 정책을 바꾼다",
    "The password is required, and pwd prints the working directory",
    "password: string",
    "if (password) { return pwd; }",
    "passwordless=true",
    "--password-file=/etc/secret/db",
    "src/auth/password-reset.js",
  ];
  for (const input of unchanged) assert.equal(redactSensitiveText(input), input);
});

test("URL 비밀번호와 password 대입을 노린 긴 입력도 선형 시간 안에 처리한다", () => {
  const inputs = [
    "://a:".repeat(300_000),
    "https://u:" + "b".repeat(3_000_000),
    "https://u:" + "p@".repeat(1_000_000) + "host",
    "https://a:b://c:d".repeat(100_000),
    "password=".repeat(300_000),
    "password ".repeat(300_000),
    "password" + " ".repeat(3_000_000),
    "password=" + " ".repeat(3_000_000),
    "password= ".repeat(300_000),
  ];
  for (const input of inputs) {
    const started = performance.now();
    redactSensitiveText(input);
    assert.ok(performance.now() - started < 3000, `${input.slice(0, 20)} ${performance.now() - started}ms`);
  }
});

test("환경변수 이름 규칙: 키워드가 되풀이되는 긴 낱말도 선형 시간 안에 처리하고, 입력을 두 배로 해도 시간이 세 배를 넘지 않는다", () => {
  const elapsed = (input) => {
    let best = Infinity;
    for (let run = 0; run < 3; run += 1) {
      const started = performance.now();
      redactSensitiveText(input);
      best = Math.min(best, performance.now() - started);
    }
    return best;
  };
  for (const [word, count] of [["password", 10_000], ["KEY", 40_000], ["aTOKEN", 20_000]]) {
    const single = elapsed(word.repeat(count));
    const doubled = elapsed(word.repeat(count * 2));
    assert.ok(single < 200, `${word}: ${single}ms`);
    assert.ok(doubled <= single * 3 + 20, `${word}: ${single}ms -> ${doubled}ms`);
  }
  // 낱말 끝에 =가 붙어도, 낱말 뒤에 공백이 길게 이어져도 같다.
  assert.ok(elapsed("SECRET".repeat(40_000) + " ".repeat(1_000_000)) < 200);
  assert.equal(redactSensitiveText("API_KEY".repeat(1000) + "=abc"), "API_KEY".repeat(1000) + "=[REDACTED]");
});
