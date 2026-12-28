import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parseEnv } from 'node:util';
import { createSetupServer } from '../scripts/github-app-setup.mjs';

const responseApp = { id: 123, slug: 'gitreview-fixture', pem: '-----BEGIN PRIVATE KEY-----\nfixture\n', webhook_secret: 'fixture-secret' };
const runtime = "# Retained operator settings\nOCR_RUNNER=docker\nOCR_ALLOWED_OWNERS=acme\nOCR_ALLOWED_REPOSITORIES='acme/service,acme/tools'\nOCR_LLM_TOKEN_PATH=/protected/inference-key\nGITHUB_APP_CONFIG_PATH=/nonexistent/retired-app.json\nGITHUB_APP_SECRETS_PATH=\nGITHUB_APP_ID=\nGITHUB_WEBHOOK_SECRET=\nOCR_BOT_LOGIN=\n# Keep this trailing comment";

async function fixture(t, { app = responseApp, beforeResponse, raw } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'gitreview-app-'));
  let api, server;
  t.after(async () => {
    try {
      await Promise.all([api, server].filter(Boolean).map(s => new Promise(resolve => { s.close(resolve); s.closeAllConnections(); })));
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
  const envPath = path.join(root, '.env.local');
  const secretDir = path.join(root, 'credentials');
  await fs.writeFile(envPath, runtime, { mode: 0o640 });
  let conversions = 0;
  api = http.createServer(async (req, res) => {
    assert.equal(req.method, 'POST');
    assert.match(req.url, /^\/app-manifests\/fixturecode123\/conversions$/);
    conversions += 1;
    if (beforeResponse) await beforeResponse({ envPath, secretDir });
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(raw ?? JSON.stringify(app));
  });
  await new Promise((r) => api.listen(0, '127.0.0.1', r));
  server = createSetupServer({ manifest: { name: 'GitReview' }, envPath, secretDir, githubApi: `http://127.0.0.1:${api.address().port}` });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const callback = async () => {
    const response = await fetch(base);
    assert.equal(response.status, 200);
    const state = (await response.text()).match(/state=([a-f0-9]{64})/)[1];
    return `${base}/callback?code=fixturecode123&state=${state}`;
  };
  return { root, envPath, secretDir, base, callback, conversions: () => conversions };
}

const requestHost = (url, host) => new Promise((resolve, reject) => {
  const req = http.get(url, {
    setHost: false, headers: host === undefined ? {} : { Host: host },
    signal: AbortSignal.timeout(2000),
  }, res => {
    let body = '';
    res.setEncoding('utf8'); res.on('data', chunk => { body += chunk; });
    res.on('error', reject);
    res.on('end', () => resolve({ status: res.statusCode, body }));
  });
  req.on('error', reject);
});

test('setup rejects foreign and wrong-port Hosts before exposing state or converting credentials', async t => {
  const f = await fixture(t);
  const callback = await f.callback();
  const port = new URL(f.base).port;
  for (const host of [`attacker.example:${port}`, `127.0.0.1:${port === '65535' ? 1 : Number(port) + 1}`,
    '127.0.0.1', `127.0.0.1.attacker.example:${port}`, `127.1:${port}`, undefined, '']) {
    for (const url of [f.base, callback]) {
      const response = await requestHost(url, host);
      // Node may reject a missing HTTP/1.1 Host before the application runs.
      if (!host) assert.ok([400, 403].includes(response.status), `Host ${String(host)}`);
      else assert.equal(response.status, 403, `Host ${host}`);
      assert.doesNotMatch(response.body, /state=|manifest|fixture-secret/);
      assert.equal(f.conversions(), 0);
      assert.equal(await fs.readFile(f.envPath, 'utf8'), runtime);
      await assert.rejects(fs.stat(f.secretDir), { code: 'ENOENT' });
    }
  }
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
    assert.equal((await requestHost(f.base, host)).status, 200);
  }
  assert.equal((await fetch(callback)).status, 200);
  assert.equal(f.conversions(), 1);
});

test('registration preserves canonical settings and privately persists credentials without active JSON configuration', async t => {
  const f = await fixture(t);
  const originalOwner = await fs.stat(f.envPath);
  assert.equal((await fetch(`${f.base}/callback?code=fixturecode123&state=wrong`)).status, 403);
  assert.equal(f.conversions(), 0);
  assert.equal((await fetch(f.base, { method: 'POST' })).status, 405);
  const callback = await f.callback();
  const result = await fetch(callback);
  assert.equal(result.status, 200);
  const body = await result.text();
  assert.doesNotMatch(body, /fixture-secret|BEGIN PRIVATE KEY/);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(f.conversions(), 1);
  assert.equal((await fetch(callback)).status, 409);
  const text = await fs.readFile(f.envPath, 'utf8');
  const cfg = parseEnv(text);
  assert.equal(cfg.GITHUB_APP_ID, '123');
  assert.equal(cfg.GITHUB_WEBHOOK_SECRET, responseApp.webhook_secret);
  assert.equal(cfg.OCR_BOT_LOGIN, 'gitreview-fixture[bot]');
  assert.equal(cfg.GITHUB_APP_PRIVATE_KEY_PATH, path.join(f.secretDir, 'private-key.pem'));
  assert.equal(cfg.OCR_RUNNER, 'docker');
  assert.equal(cfg.OCR_ALLOWED_OWNERS, 'acme');
  assert.equal(cfg.OCR_ALLOWED_REPOSITORIES, 'acme/service,acme/tools');
  assert.equal(cfg.OCR_LLM_TOKEN_PATH, '/protected/inference-key');
  const savedOwner = await fs.stat(f.envPath);
  assert.equal(savedOwner.uid, originalOwner.uid);
  assert.equal(savedOwner.gid, originalOwner.gid);
  assert.ok(text.includes('# Retained operator settings'));
  assert.ok(text.includes('# Keep this trailing comment'));
  assert.equal(Object.hasOwn(cfg, 'GITHUB_APP_CONFIG_PATH'), false);
  assert.equal(Object.hasOwn(cfg, 'GITHUB_APP_SECRETS_PATH'), false);
  for (const file of [f.envPath, path.join(f.secretDir, 'private-key.pem'), path.join(f.secretDir, 'conversion.json')]) {
    assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  }
  assert.deepEqual((await fs.readdir(f.secretDir)).sort(), ['conversion.json', 'private-key.pem']);
  assert.deepEqual((await fs.readdir(f.root)).sort(), ['.env.local', 'credentials']);
});

test('command substitutions, backticks, hashes and backslashes remain literal credential data', async t => {
  const app = { ...responseApp, webhook_secret: 'fixture-$(touch SHOULD_NOT_EXIST)-`id`-#-\\value' };
  const f = await fixture(t, { app });
  assert.equal((await fetch(await f.callback())).status, 200);
  const text = await fs.readFile(f.envPath, 'utf8');
  assert.equal(parseEnv(text).GITHUB_WEBHOOK_SECRET, app.webhook_secret);
  assert.ok(text.includes("GITHUB_WEBHOOK_SECRET='" + app.webhook_secret + "'"));
  await assert.rejects(fs.stat(path.join(f.root, 'SHOULD_NOT_EXIST')), { code: 'ENOENT' });
});

for (const key of ['GITHUB_APP_ID', 'GITHUB_WEBHOOK_SECRET', 'OCR_BOT_LOGIN']) {
  test('configured ' + key + ' refuses registration before conversion', async t => {
    const f = await fixture(t); const callback = await f.callback();
    await fs.appendFile(f.envPath, `\n${key}=already-configured\n`);
    const before = await fs.readFile(f.envPath, 'utf8');
    assert.equal((await fetch(f.base)).status, 409);
    assert.equal((await fetch(callback)).status, 409);
    assert.equal(f.conversions(), 0);
    assert.equal(await fs.readFile(f.envPath, 'utf8'), before);
    await assert.rejects(fs.stat(f.secretDir), { code: 'ENOENT' });
  });
}

for (const key of ['GITHUB_APP_CONFIG_PATH', 'GITHUB_APP_SECRETS_PATH']) {
  test('existing credentials referenced by ' + key + ' refuse conversion', async t => {
    const f = await fixture(t); const callback = await f.callback();
    const file = path.join(f.root, 'legacy-credentials');
    await fs.writeFile(file, 'preserve-existing-credentials', { mode: 0o600 });
    await fs.appendFile(f.envPath, `\n${key}='${file}'\n`);
    assert.equal((await fetch(f.base)).status, 409);
    assert.equal((await fetch(callback)).status, 409);
    assert.equal(f.conversions(), 0);
    assert.equal(await fs.readFile(file, 'utf8'), 'preserve-existing-credentials');
  });
}

for (const name of ['app.json', 'private-key.pem', 'conversion.json']) {
  test('existing ' + name + ' is preserved and refuses one-time conversion', async t => {
    const f = await fixture(t); const callback = await f.callback();
    await fs.mkdir(f.secretDir);
    const file = path.join(f.secretDir, name);
    await fs.writeFile(file, 'preserve', { mode: 0o600 });
    assert.equal((await fetch(f.base)).status, 409);
    assert.equal((await fetch(callback)).status, 409);
    assert.equal(f.conversions(), 0);
    assert.equal(await fs.readFile(file, 'utf8'), 'preserve');
  });
}

test('a referenced existing PEM refuses registration even outside the output directory', async t => {
  const f = await fixture(t);
  const file = path.join(f.root, 'existing-key.pem');
  await fs.writeFile(file, 'preserve', { mode: 0o600 });
  await fs.appendFile(f.envPath, `\nGITHUB_APP_PRIVATE_KEY_PATH='${file}'\n`);
  assert.equal((await fetch(f.base)).status, 409);
  assert.equal(f.conversions(), 0);
  assert.equal(await fs.readFile(file, 'utf8'), 'preserve');
});

for (const secret of ["cannot'quote", 'cannot\nserialize', 'cannot\0serialize']) {
  test('unrepresentable credential retains recovery response without changing configuration', async t => {
    const f = await fixture(t, { app: { ...responseApp, webhook_secret: secret } });
    const callback = await f.callback(); const result = await fetch(callback);
    assert.equal(result.status, 502);
    assert.doesNotMatch(await result.text(), /cannot|PRIVATE KEY/);
    assert.equal(JSON.parse(await fs.readFile(path.join(f.secretDir, 'conversion.json'), 'utf8')).webhook_secret, secret);
    assert.equal((await fs.stat(path.join(f.secretDir, 'conversion.json'))).mode & 0o777, 0o600);
    assert.equal(await fs.readFile(f.envPath, 'utf8'), runtime);
    await assert.rejects(fs.stat(path.join(f.secretDir, 'app.json')), { code: 'ENOENT' });
    assert.equal((await fetch(callback)).status, 409);
    assert.equal(f.conversions(), 1);
  });
}

test('an operator edit during conversion is preserved and uncertain conversion is never replayed', async t => {
  const edit = '\nOCR_ALLOWED_OWNERS=updated-owner\n';
  const f = await fixture(t, { beforeResponse: async ({ envPath }) => fs.appendFile(envPath, edit) });
  const callback = await f.callback();
  assert.equal((await fetch(callback)).status, 502);
  assert.equal(await fs.readFile(f.envPath, 'utf8'), runtime + edit);
  assert.equal(JSON.parse(await fs.readFile(path.join(f.secretDir, 'conversion.json'), 'utf8')).id, 123);
  assert.equal((await fetch(callback)).status, 409);
  assert.equal(f.conversions(), 1);
  assert.deepEqual((await fs.readdir(f.root)).sort(), ['.env.local', 'credentials']);
});

test('malformed one-time response is retained before parsing and never exposed', async t => {
  const raw = '{"one_time_secret":"recovery-only",';
  const f = await fixture(t, { raw });
  const callback = await f.callback(); const result = await fetch(callback);
  assert.equal(result.status, 502);
  assert.doesNotMatch(await result.text(), /recovery-only|one_time_secret/);
  assert.equal(await fs.readFile(path.join(f.secretDir, 'conversion.json'), 'utf8'), raw);
  assert.equal(await fs.readFile(f.envPath, 'utf8'), runtime);
  assert.equal((await fetch(callback)).status, 409);
});

test('selector retirement cannot turn multiline path contents into new runtime settings', async t => {
  const f = await fixture(t);
  const text = runtime + "\nGITHUB_APP_CONFIG_PATH='missing\nUNEXPECTED_SETTING=unsafe\n'\n";
  await fs.writeFile(f.envPath, text);
  assert.equal((await fetch(f.base)).status, 503);
  assert.equal(f.conversions(), 0);
  assert.equal(await fs.readFile(f.envPath, 'utf8'), text);
});
