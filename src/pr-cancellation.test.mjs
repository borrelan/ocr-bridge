import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createServer, resetSecrets, pullRequestState, checkJobOpen, createRunner } from './receiver.mjs';

async function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-pr-state-'));
  const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = path.join(dir, 'key.pem');
  fs.writeFileSync(pem, key.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const calls = [], cancelled = [];
  let response = { state: 'closed', merged: true }, code = 200, failCancel = false;
  const api = http.createServer((req, res) => {
    calls.push(req.url);
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/repos/acme/repo/installation') return res.end('{"id":1}');
    if (req.url === '/app/installations/1/access_tokens') return res.end('{"token":"fixture-token"}');
    if (req.url === '/repos/acme/repo/pulls/7') { res.statusCode = code; return res.end(JSON.stringify(response)); }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  const cfg = { gh: `http://127.0.0.1:${api.address().port}`, giteaApiUrl: `http://127.0.0.1:${api.address().port}`,
    appId: '1', giteaToken: 'fixture-token', allowedOwners: ['acme'], allowedRepos: [] };
  const settings = { GITHUB_APP_ID: '1', GITHUB_WEBHOOK_SECRET: 'fixture-secret',
    GITHUB_APP_PRIVATE_KEY_PATH: pem, GITHUB_API_URL: cfg.gh, GITEA_API_URL: cfg.giteaApiUrl,
    GITEA_TOKEN: cfg.giteaToken, GITEA_WEBHOOK_SECRET: 'fixture-secret', OCR_PROVIDERS: 'github,gitea',
    OCR_ALLOWED_OWNERS: 'acme', OCR_ALLOWED_REPOSITORIES: '', OCR_RUNNER: 'docker',
    OCR_DATA_ROOT: dir, OCR_JOB_IMAGE: 'fixture' };
  const saved = Object.fromEntries(Object.keys(settings).map(k => [k, process.env[k]]));
  Object.assign(process.env, settings); resetSecrets();
  const receiver = createServer({ runner: { cancelPR: async (identity, confirm) => {
    if (!await confirm()) return { cancelled: 0 };
    if (failCancel) throw Object.assign(new Error('fixture failure'), { code: 'unavailable' });
    cancelled.push(identity); return { cancelled: 2 };
  }, enqueue: async () => { throw new Error('closed event must never enqueue'); } } });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => {
    receiver.closeAllConnections(); receiver.close(); api.closeAllConnections(); api.close();
    for (const [k,v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    resetSecrets(); fs.rmSync(dir, { recursive: true, force: true });
  });
  return { cfg, calls, cancelled, dir, state: value => { response = value; }, code: value => { code = value; },
    failCancel: () => { failCancel = true; },
    send: async ({ provider = 'github', repo = 'acme/repo', pr = 7, valid = true, action = 'closed' } = {}) => {
      const body = JSON.stringify({ action, number: pr, repository: { full_name: repo },
        pull_request: { number: pr, state: 'closed', merged: true } });
      const signature = crypto.createHmac('sha256', valid ? 'fixture-secret' : 'wrong').update(body).digest('hex');
      const headers = provider === 'gitea' ? { 'x-gitea-event': 'pull_request', 'x-gitea-signature': signature }
        : { 'x-github-event': 'pull_request', 'x-hub-signature-256': 'sha256=' + signature };
      return fetch(`http://127.0.0.1:${receiver.address().port}/webhook`, { method: 'POST', headers, body });
    } };
}

test('signed close and merge events cancel the exact provider/repository/PR, never enqueue', async t => {
  const f = await fixture(t);
  assert.equal((await f.send()).status, 202);
  assert.deepEqual(f.cancelled, [{ provider: 'github', repo: 'acme/repo', pr: 7 }]);
  assert.equal((await f.send()).status, 202);
  f.state({ state: 'closed', merged: false });
  assert.equal((await f.send({ provider: 'gitea' })).status, 202);
  assert.equal(f.cancelled.length, 3);
  assert.equal(f.cancelled.at(-1).provider, 'gitea');
});

test('HMAC, allowlist and valid PR identity are required before close cancellation', async t => {
  const f = await fixture(t);
  assert.equal((await f.send({ valid: false })).status, 401);
  assert.equal((await f.send({ repo: 'other/repo' })).status, 202);
  assert.equal((await f.send({ pr: '../7' })).status, 202);
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.cancelled, []);
});

test('late closed delivery does not cancel reopened PR; unavailable evidence is retryable', async t => {
  const f = await fixture(t);
  f.state({ state: 'open', merged: false });
  assert.equal((await f.send()).status, 202); assert.deepEqual(f.cancelled, []);
  f.code(503);
  assert.equal((await f.send()).status, 503); assert.deepEqual(f.cancelled, []);
  f.code(200); f.state({ state: 'closed' }); f.failCancel();
  assert.equal((await f.send()).status, 503);
});

test('provider state preflight refuses unknowns and closed PRs, permits open PRs', async t => {
  const f = await fixture(t), identity = { provider: 'github', repo: 'acme/repo', pr: 7 };
  const job = { ...identity, env: [{ name: 'GIT_PROVIDER', value: 'github' }] };
  assert.equal(await pullRequestState(identity, f.cfg, 'fixture-token'), 'closed');
  await assert.rejects(checkJobOpen(job, f.cfg, 'fixture-token'), { code: 'pr_closed' });
  f.state({ state: 'open' }); await checkJobOpen(job, f.cfg, 'fixture-token');
  f.state({ base: { ref: 'main' } });
  await assert.rejects(checkJobOpen(job, f.cfg, 'fixture-token'), { code: 'pr_state_unavailable' });
  f.state({ state: 'open', merged: true });
  await assert.rejects(checkJobOpen(job, f.cfg, 'fixture-token'), { code: 'pr_closed' });
  f.code(503);
  await assert.rejects(checkJobOpen(job, f.cfg, 'fixture-token'), { code: 'pr_state_unavailable' });
  await assert.rejects(pullRequestState({ ...identity, repo: 'other/repo' }, f.cfg), { code: 'invalid_pr_identity' });
});

test('production Docker runner wires provider preflight before launch or recovery', async t => {
  const f = await fixture(t);
  const runner = await createRunner();
  assert.equal(typeof runner.checkJob, 'function');
  await assert.rejects(runner.checkJob({ repo: 'acme/repo', pr: 7,
    env: [{ name: 'GIT_PROVIDER', value: 'github' }] }), { code: 'pr_closed' });
  assert.ok(f.calls.includes('/repos/acme/repo/pulls/7'));
});
