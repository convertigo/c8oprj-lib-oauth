// Authorization code flow of the OpenID sign-in (loginOpenIDWithCode, js/openid_code.js, getToken.html): the code is
// exchanged on the server at the token endpoint of the discovery document of the provider, with the client credentials
// of the server and a redirect URI computed from lib_oauth.callback.base_url (never from the request); the tokens then
// follow the path of loginOpenIDWithAccessToken. A provider that refuses the implicit flow (Keycloak with the implicit
// flow of its client off) can be used.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const project = path.resolve(__dirname, '../..');
const read = (file) => fs.readFileSync(path.join(project, file), 'utf8');
const KC = 'http://localhost:8180/realms/c8o';
const KC_AUTH = KC + '/protocol/openid-connect/auth';
const KC_TOKEN = KC + '/protocol/openid-connect/token';
const plain = (value) => JSON.parse(JSON.stringify(value));

function load({ symbols = {}, documents = {}, answer = { status: 200, text: '{}' }, now = Date.now() } = {}) {
  const cache = new Map();
  const fetched = [];
  const posted = [];
  const sandbox = {};
  vm.runInNewContext(read('js/jwt_verify.js') + '\n' + read('js/openid_code.js'), sandbox, { filename: 'openid_code.js' });
  sandbox.libOAuthJwt.platform = {
    now: () => now,
    fetch(url) {
      fetched.push(url);
      if (!(url in documents)) throw new Error('404');
      return JSON.stringify(documents[url]);
    },
    cacheGet: (key) => (cache.has(key) ? cache.get(key) : null),
    cachePut: (key, value) => cache.set(key, value),
    symbol: (name) => symbols[name] || '',
  };
  sandbox.libOAuthOpenIdCode.platform = {
    symbol: (name) => symbols[name] || '',
    basic: (user, password) => 'Basic ' + Buffer.from(user + ':' + password, 'utf8').toString('base64'),
    postForm(url, body, authorization) {
      posted.push({ url, body, authorization });
      if (answer instanceof Error) throw answer;
      return typeof answer === 'function' ? answer(url, body) : answer;
    },
  };
  return { jwt: sandbox.libOAuthJwt, code: sandbox.libOAuthOpenIdCode, fetched, posted, cache };
}

const keycloak = {
  [KC + '/.well-known/openid-configuration']: {
    issuer: KC, authorization_endpoint: KC_AUTH, token_endpoint: KC_TOKEN, jwks_uri: KC + '/protocol/openid-connect/certs',
  },
};
const server = {
  'lib_oauth.openid.clientid': 'c8oforms',
  'lib_oauth.openid.clientsecret.secret': 's3cr3t+/=',
  'lib_oauth.openid.endpoint': KC_AUTH,
};
const tokens = { status: 200, text: JSON.stringify({ access_token: 'at.jwt.value', id_token: 'id.jwt.value', token_type: 'Bearer', refresh_token: 'rt' }) };

test('the redirect URI is the openid callback of GetOAuthCallbacks (lib_UserManager_ui_ngx) for lib_oauth.callback.base_url', () => {
  const { code } = load();
  const cloud = 'https://c8ocloud.convertigo.net/convertigo/projects/lib_OAuth/getToken.html';
  for (const value of [undefined, null, '', '   ', '%C8O_CALLBACK%']) {
    assert.equal(code.redirectUri(value), cloud, String(value));
  }
  assert.equal(code.redirectUri('https://forms.example.com/convertigo'), 'https://forms.example.com/convertigo/projects/lib_OAuth/getToken.html');
  assert.equal(code.redirectUri(' https://forms.example.com/convertigo/// '), 'https://forms.example.com/convertigo/projects/lib_OAuth/getToken.html');
  assert.equal(code.redirectUri('http://127.0.0.1:38083/convertigo/projects/lib_OAuth'), 'http://127.0.0.1:38083/convertigo/projects/lib_OAuth/getToken.html');
  assert.equal(code.redirectUri('https://forms.example.com/convertigo/projects/lib_OAuth/getTokenGoogle.html'), 'https://forms.example.com/convertigo/projects/lib_OAuth/getToken.html');
  assert.equal(code.redirectUri('http://[::1]:8080/convertigo'), 'http://[::1]:8080/convertigo/projects/lib_OAuth/getToken.html');
  // not an http(s) base URL: ignored, as GetOAuthCallbacks does
  for (const invalid of ['ftp://forms.example.com', 'https://user:pw@forms.example.com', 'https://forms.example.com/?x=1', 'https://forms.example.com/#x', 'forms.example.com', 'https://forms.example.com/a b', 'https://forms.example.com/a%20b']) {
    assert.equal(code.callbackBase(invalid), null, invalid);
    assert.equal(code.redirectUri(invalid), cloud, invalid);
  }
});

test('the provider: the issuer of lib_oauth.openid.issuer, else the one whose discovery names lib_oauth.openid.endpoint', () => {
  // configured issuer
  let loaded = load({ symbols: { ...server, 'lib_oauth.openid.issuer': KC }, documents: keycloak });
  assert.deepEqual(plain(loaded.jwt.openIdProviderConfiguration()), { ok: true, issuer: KC, token_endpoint: KC_TOKEN });
  loaded = load({ symbols: { ...server, 'lib_oauth.openid.issuer': KC + '/' }, documents: keycloak });
  assert.match(loaded.jwt.openIdProviderConfiguration().error, /discovery/);
  loaded = load({ symbols: { ...server, 'lib_oauth.openid.issuer': 'http://idp.example.com/realms/c8o' }, documents: keycloak });
  assert.equal(loaded.jwt.openIdProviderConfiguration().error, 'OpenID issuer must be an https URL');

  // issuer of the authorization endpoint: parent paths, nearest first, until a discovery document names the endpoint
  loaded = load({ symbols: server, documents: keycloak });
  assert.deepEqual(plain(loaded.jwt.openIdProviderConfiguration()), { ok: true, issuer: KC, token_endpoint: KC_TOKEN });
  assert.deepEqual(loaded.fetched, [
    KC + '/protocol/openid-connect/.well-known/openid-configuration',
    KC + '/protocol/.well-known/openid-configuration',
    KC + '/.well-known/openid-configuration',
  ]);
  // found once, then read from the cache
  loaded.fetched.length = 0;
  assert.equal(loaded.jwt.openIdProviderConfiguration().token_endpoint, KC_TOKEN);
  assert.deepEqual(loaded.fetched, []);

  // an endpoint with a query or a trailing slash, an Auth0 issuer with its trailing slash
  loaded = load({ symbols: { ...server, 'lib_oauth.openid.endpoint': KC_AUTH + '/?kc_idp_hint=x' }, documents: keycloak });
  assert.equal(loaded.jwt.openIdProviderConfiguration().issuer, KC);
  const auth0 = 'https://tenant.eu.auth0.com/';
  loaded = load({
    symbols: { ...server, 'lib_oauth.openid.endpoint': 'https://tenant.eu.auth0.com/authorize' },
    documents: { 'https://tenant.eu.auth0.com/.well-known/openid-configuration': { issuer: auth0, authorization_endpoint: 'https://tenant.eu.auth0.com/authorize', token_endpoint: 'https://tenant.eu.auth0.com/oauth/token', jwks_uri: 'https://tenant.eu.auth0.com/.well-known/jwks.json' } },
  });
  assert.deepEqual(plain(loaded.jwt.openIdProviderConfiguration()), { ok: true, issuer: auth0, token_endpoint: 'https://tenant.eu.auth0.com/oauth/token' });

  // a discovery document that names another authorization endpoint is not the provider
  loaded = load({ symbols: { ...server, 'lib_oauth.openid.endpoint': KC + '/protocol/openid-connect/other' }, documents: keycloak });
  assert.match(loaded.jwt.openIdProviderConfiguration().error, /set lib_oauth\.openid\.issuer/);
  // no endpoint, no issuer
  loaded = load({ symbols: { 'lib_oauth.openid.clientid': 'c8oforms' }, documents: keycloak });
  assert.equal(loaded.jwt.openIdProviderConfiguration().error, 'symbol lib_oauth.openid.endpoint is not configured');
  // plain http only for a loopback provider, also for the token endpoint
  loaded = load({ symbols: { ...server, 'lib_oauth.openid.endpoint': 'http://idp.example.com/realms/c8o/protocol/openid-connect/auth' }, documents: keycloak });
  assert.equal(loaded.jwt.openIdProviderConfiguration().error, 'OpenID authorization endpoint must be an https URL');
  loaded = load({ symbols: server, documents: { [KC + '/.well-known/openid-configuration']: { ...keycloak[KC + '/.well-known/openid-configuration'], token_endpoint: 'http://idp.example.com/token' } } });
  assert.equal(loaded.jwt.openIdProviderConfiguration().error, 'discovery document without a usable token_endpoint');
});

test('the code is exchanged with the client credentials of the server and the redirect URI of lib_oauth.callback.base_url', () => {
  const loaded = load({ symbols: { ...server, 'lib_oauth.callback.base_url': 'http://127.0.0.1:38083/convertigo' }, documents: keycloak, answer: tokens });
  assert.deepEqual(plain(loaded.code.exchange('a1b2.c3-d4_e5')), { ok: true, access_token: 'at.jwt.value', id_token: 'id.jwt.value' });
  assert.equal(loaded.posted.length, 1);
  const { url, body, authorization } = loaded.posted[0];
  assert.equal(url, KC_TOKEN);
  assert.deepEqual(Object.fromEntries(new URLSearchParams(body)), {
    grant_type: 'authorization_code',
    code: 'a1b2.c3-d4_e5',
    redirect_uri: 'http://127.0.0.1:38083/convertigo/projects/lib_OAuth/getToken.html',
    client_id: 'c8oforms',
  });
  // RFC 6749 2.3.1: client id and secret form encoded, then Basic
  assert.equal(authorization, 'Basic ' + Buffer.from('c8oforms:s3cr3t%2B%2F%3D').toString('base64'));
  assert.doesNotMatch(body, /s3cr3t/);

  // default base: c8ocloud, as the sign-in page sends it
  const cloud = load({ symbols: server, documents: keycloak, answer: tokens });
  cloud.code.exchange('xyz');
  assert.equal(new URLSearchParams(cloud.posted[0].body).get('redirect_uri'), 'https://c8ocloud.convertigo.net/convertigo/projects/lib_OAuth/getToken.html');
  // an answer without id_token
  const noId = load({ symbols: server, documents: keycloak, answer: { status: 200, text: JSON.stringify({ access_token: 'opaque', token_type: 'bearer' }) } });
  assert.deepEqual(plain(noId.code.exchange('xyz')), { ok: true, access_token: 'opaque', id_token: '' });
});

test('a code that cannot be exchanged is refused without a token, a code or a secret in the error', () => {
  const cases = [
    [{}, '', 'authorization code is missing'],
    [{}, 'a\u0000b', 'authorization code is invalid'],
    [{}, 'é', 'authorization code is invalid'],
    [{}, 'x'.repeat(4097), 'authorization code is invalid'],
    [{ symbols: { ...server, 'lib_oauth.openid.clientsecret.secret': '' } }, 'xyz', 'symbol lib_oauth.openid.clientsecret.secret is not configured'],
    [{ symbols: { ...server, 'lib_oauth.openid.clientid': '${lib_oauth.openid.clientid}' } }, 'xyz', 'symbol lib_oauth.openid.clientid is not configured'],
    [{ answer: { status: 400, text: JSON.stringify({ error: 'invalid_grant', error_description: 'Code not valid xyz' }) } }, 'xyz', 'the token endpoint answered HTTP 400: invalid_grant'],
    [{ answer: { status: 401, text: JSON.stringify({ error: 'unauthorized_client' }) } }, 'xyz', 'the token endpoint answered HTTP 401: unauthorized_client'],
    [{ answer: { status: 502, text: '<html>bad gateway</html>' } }, 'xyz', 'the token endpoint answered HTTP 502'],
    [{ answer: { status: 200, text: 'not json' } }, 'xyz', 'the answer of the token endpoint is not a JSON object'],
    [{ answer: { status: 200, text: JSON.stringify({ id_token: 'id' }) } }, 'xyz', 'the answer of the token endpoint has no access_token'],
    [{ answer: { status: 200, text: JSON.stringify({ access_token: 'at', token_type: 'DPoP' }) } }, 'xyz', 'the token endpoint gave a token that is not a Bearer token'],
    [{ answer: new Error('connection refused') }, 'xyz', 'cannot reach the token endpoint ' + KC_TOKEN],
    [{ documents: {} }, 'xyz', 'no discovery document names lib_oauth.openid.endpoint as its authorization endpoint: set lib_oauth.openid.issuer'],
  ];
  for (const [options, code, error] of cases) {
    const loaded = load({ symbols: server, documents: keycloak, ...options });
    const result = plain(loaded.code.exchange(code));
    assert.deepEqual(result, { ok: false, error }, error);
    assert.doesNotMatch(result.error, /s3cr3t|xyz|at\.jwt/);
  }
  // the code is checked before any request
  const loaded = load({ symbols: server, documents: keycloak });
  loaded.code.exchange('');
  assert.deepEqual(loaded.fetched, []);
  assert.deepEqual(loaded.posted, []);
});

// The script of getToken.html run on a callback URL: what it delivers to the opener.
function callbackPage(href) {
  const html = read('getToken.html');
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  assert.equal(scripts.length, 1);
  const delivered = [];
  const logged = [];
  const sandbox = {
    window: { location: { href }, setTimeout: () => 0 },
    document: { createElement: () => ({ setAttribute() {}, style: {}, remove() {} }), body: { appendChild() {} } },
    console: { log: (message) => logged.push(message) },
    c8oOAuthCallback: { deliver: (answer) => delivered.push({ ...answer }) },
    unescape,
  };
  vm.runInNewContext(scripts[0], sandbox);
  return { delivered, logged };
}

test('getToken.html gives a code of the query string to the application, the fragment of the implicit flow as before', () => {
  const page = 'https://forms.example.com/convertigo/projects/lib_OAuth/getToken.html';
  // Microsoft / OpenID implicit flow: unchanged
  let result = callbackPage(page + '#access_token=AT&token_type=Bearer&id_token=ID&state=12345&session_state=s');
  assert.deepEqual(result.delivered, [{ access_token: 'AT', token_type: 'Bearer', id_token: 'ID', state: '12345', session_state: 's' }]);
  // Keycloak answer of a code flow (response_mode query)
  result = callbackPage(page + '?state=c8ocsrf&session_state=abc&iss=http%3A%2F%2Flocalhost%3A8180%2Frealms%2Fc8o&code=0a1b.2c3d');
  assert.deepEqual(result.delivered, [{
    state: 'c8ocsrf', session_state: 'abc', iss: 'http://localhost:8180/realms/c8o', code: '0a1b.2c3d', access_token: 'none', redirect_uri: page,
  }]);
  // a code of another state, an error of the provider, nothing: nothing delivered
  for (const href of [page + '?state=other&code=x', page + '?error=access_denied&state=c8ocsrf', page, page + '?']) {
    result = callbackPage(href);
    assert.deepEqual(result.delivered, [], href);
    assert.deepEqual(result.logged, ['Error on oAuth'], href);
  }
});

test('loginOpenIDWithCode: the exchange, then the path of loginOpenIDWithAccessToken and its answer', () => {
  const yaml = read('_c8oProject/sequences/loginOpenIDWithCode.yaml');
  assert.match(read('c8oProject.yaml'), /\n  ↓loginOpenIDWithCode \[sequences\.GenericSequence\]: 🗏 sequences\/loginOpenIDWithCode\.yaml\n/);
  // the only request variable is the code, masked in the logs: no redirect_uri, client id or secret from the request
  const variables = [...yaml.matchAll(/^↓(\w+) \[variables\.RequestableVariable-\d+\]: \n((?:  .*\n)*)/gm)];
  assert.deepEqual(variables.map((m) => m[1]), ['code']);
  assert.match(variables[0][2], /visibility: '-1'/);
  // the exchange is a plain Java request of js/openid_code.js (no engine trace, no nolog to leave set), only the reason
  // of a refusal is logged, then the tokens follow the path of loginOpenIDWithAccessToken
  assert.doesNotMatch(yaml, /nolog/);
  const order = ['libOAuthOpenIdCode.exchange(', 'code rejected: " + exchange.error', "condition: '!code_exchanged'", 'sourceSequence: lib_OAuth.loginOpenIDWithAccessToken', './document/*'];
  let at = -1;
  for (const marker of order) {
    const next = yaml.indexOf(marker);
    assert.ok(next > at, marker);
    at = next;
  }
  assert.match(yaml, /include\("js\/jwt_verify\.js"\);\n\s*include\("js\/openid_code\.js"\);/);
  // the tokens of the exchange go to loginOpenIDWithAccessToken only, masked, and are never an output
  for (const name of ['access_token', 'id_token']) {
    assert.match(yaml, new RegExp(`  ↓${name} \\[variables\\.StepVariable-\\d+\\]: \\n(?:    .*\\n)*?    visibility: '-1'`), name);
  }
  for (const element of yaml.matchAll(/↓\w+ \[steps\.ElementStep-\d+\]: \n((?:  .*\n)*)/g)) {
    assert.match(element[1], /output: false/);
  }
  assert.match(yaml, /↓Call_Sequence \[steps\.SequenceStep-\d+\]: \n(?:  .*\n)*?  output: false\n/);
  // bean ids unique in the project
  const ids = [...fs.readdirSync(path.join(project, '_c8oProject/sequences')), ...fs.readdirSync(path.join(project, '_c8oProject/connectors'))]
    .flatMap((file) => [...read(path.join('_c8oProject', file.endsWith('.yaml') && fs.existsSync(path.join(project, '_c8oProject/sequences', file)) ? 'sequences' : 'connectors', file)).matchAll(/\[[\w.]+-(\d+)\]/g)].map((m) => m[1]));
  const mine = [...yaml.matchAll(/\[[\w.]+-(\d+)\]/g)].map((m) => m[1]);
  for (const id of mine) {
    assert.equal(ids.filter((other) => other === id).length, 1, id);
  }
});
