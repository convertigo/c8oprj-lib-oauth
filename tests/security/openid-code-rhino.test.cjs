// Runs js/openid_code.js (with js/jwt_verify.js) in a real Rhino engine with its Java platform: the HTTP Basic header and
// the POST of the code exchange (java.net) against a local token endpoint served by a child Node process, the redirect
// URI rule and the refusals. Only fetch and symbols are stubbed.
// Rhino jars: RHINO_JARS (classpath) or the Gradle caches; skipped when java or Rhino is not available.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { spawn, spawnSync } = require('node:child_process');

const project = path.resolve(__dirname, '../..');

function findJars(root, names) {
  const found = [];
  const walk = (dir, depth) => {
    if (depth > 8 || found.length === names.length) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full, depth + 1);
      else if (names.includes(entry.name) && !found.some((jar) => path.basename(jar) === entry.name)) found.push(full);
    }
  };
  walk(root, 0);
  return found.length === names.length ? found.join(path.delimiter) : null;
}

function classpaths() {
  if (process.env.RHINO_JARS) return [process.env.RHINO_JARS];
  const gradle = path.join(os.homedir(), '.gradle');
  return [
    findJars(path.join(gradle, 'caches/modules-2/files-2.1/org.mozilla'), ['rhino-1.9.1.jar', 'rhino-tools-1.9.1.jar']),
    findJars(path.join(gradle, 'wrapper/dists'), ['rhino-1.7.10.jar']),
  ].filter(Boolean);
}

const javaAvailable = spawnSync('java', ['-version']).status === 0;
const paths = javaAvailable ? classpaths() : [];

// A token endpoint on a free loopback port: echoes what it received, answers 400 invalid_grant for the code "bad".
const server = `
const http = require('node:http');
http.createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => { body += chunk; });
  req.on('end', () => {
    const code = new URLSearchParams(body).get('code');
    res.writeHead(code === 'bad' ? 400 : 200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(code === 'bad' ? { error: 'invalid_grant' } : {
      access_token: 'at-' + code, id_token: 'id-' + code, token_type: 'Bearer',
      seen: { method: req.method, path: req.url, type: req.headers['content-type'], authorization: req.headers.authorization, body },
    }));
  });
}).listen(0, '127.0.0.1', function () { console.log(this.address().port); });
`;

const script = `
load(arguments[0]);
load(arguments[1]);
var fixture = JSON.parse(readFile(arguments[2]));
var jwtPlatform = libOAuthJwt.javaPlatform();
jwtPlatform.fetch = function (url) {
  if (!fixture.documents.hasOwnProperty(url)) throw new Error("404 " + url);
  return JSON.stringify(fixture.documents[url]);
};
jwtPlatform.symbol = function (name) { return fixture.symbols[name] || ""; };
libOAuthJwt.platform = jwtPlatform;
var platform = libOAuthOpenIdCode.javaPlatform();
platform.symbol = function (name) { return fixture.symbols[name] || ""; };
libOAuthOpenIdCode.platform = platform;
var ok = libOAuthOpenIdCode.exchange("c0de.x-y_z");
var refused = libOAuthOpenIdCode.exchange("bad");
var invalid = libOAuthOpenIdCode.exchange("a\\u0001b");
print(JSON.stringify({
  okType: typeof ok.ok,
  ok: ok,
  seen: JSON.parse(platform.postForm(fixture.token, "grant_type=authorization_code&code=echo", platform.basic("c8oforms", "s3cr3t%2B")).text).seen,
  refused: refused,
  invalid: invalid,
  redirect: libOAuthOpenIdCode.redirectUri(" http://127.0.0.1:38083/convertigo/ "),
  redirectDefault: libOAuthOpenIdCode.redirectUri(""),
  provider: libOAuthJwt.openIdProviderConfiguration()
}));
`;

test('rhino: the code exchange posts the form with the Basic header and reads the answer', { skip: paths.length === 0 && 'java or Rhino jars not available' }, async () => {
  const child = spawn(process.execPath, ['-e', server], { stdio: ['ignore', 'pipe', 'inherit'] });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lib-oauth-code-'));
  try {
    const port = await new Promise((resolve, reject) => {
      child.stdout.once('data', (data) => resolve(Number(String(data).trim())));
      child.once('error', reject);
    });
    const issuer = `http://127.0.0.1:${port}/realms/c8o`;
    const token = issuer + '/protocol/openid-connect/token';
    fs.writeFileSync(path.join(dir, 'fixture.json'), JSON.stringify({
      token,
      symbols: {
        'lib_oauth.openid.clientid': 'c8oforms',
        'lib_oauth.openid.clientsecret.secret': 's3cr3t+',
        'lib_oauth.openid.endpoint': issuer + '/protocol/openid-connect/auth',
        'lib_oauth.callback.base_url': 'http://127.0.0.1:38083/convertigo',
      },
      documents: {
        [issuer + '/.well-known/openid-configuration']: {
          issuer, authorization_endpoint: issuer + '/protocol/openid-connect/auth', token_endpoint: token, jwks_uri: issuer + '/certs',
        },
      },
    }));
    fs.writeFileSync(path.join(dir, 'run.js'), script);
    for (const classpath of paths) {
      const run = spawnSync('java', ['-cp', classpath, 'org.mozilla.javascript.tools.shell.Main', '-version', '200',
        path.join(dir, 'run.js'), path.join(project, 'js/jwt_verify.js'), path.join(project, 'js/openid_code.js'), path.join(dir, 'fixture.json')],
      { encoding: 'utf8' });
      assert.equal(run.status, 0, classpath + '\n' + run.stderr + run.stdout);
      const r = JSON.parse(run.stdout.trim().split('\n').pop());
      const label = path.basename(classpath.split(path.delimiter)[0]);
      assert.equal(r.okType, 'boolean', label);
      assert.deepEqual(r.ok, { ok: true, access_token: 'at-c0de.x-y_z', id_token: 'id-c0de.x-y_z' }, label);
      assert.deepEqual(r.seen, {
        method: 'POST',
        path: '/realms/c8o/protocol/openid-connect/token',
        type: 'application/x-www-form-urlencoded; charset=UTF-8',
        authorization: 'Basic ' + Buffer.from('c8oforms:s3cr3t%2B').toString('base64'),
        body: 'grant_type=authorization_code&code=echo',
      }, label);
      assert.deepEqual(r.refused, { ok: false, error: 'the token endpoint answered HTTP 400: invalid_grant' }, label);
      assert.deepEqual(r.invalid, { ok: false, error: 'authorization code is invalid' }, label);
      assert.equal(r.redirect, 'http://127.0.0.1:38083/convertigo/projects/lib_OAuth/getToken.html', label);
      assert.equal(r.redirectDefault, 'https://c8ocloud.convertigo.net/convertigo/projects/lib_OAuth/getToken.html', label);
      assert.deepEqual(r.provider, { ok: true, issuer, token_endpoint: token }, label);
    }
  } finally {
    child.kill();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
