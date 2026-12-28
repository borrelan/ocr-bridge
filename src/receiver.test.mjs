import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  verifySignature,
  verifyGiteaSignature,
  parseCommand,
  buildReviewJob as buildJob,
  buildBackground,
  BACKGROUND_LIMIT,
  parseCheckpoint,
  slug,
  renderMetrics,
  resetMetrics,
  resetSecrets,
  createServer,
  parseGithubApp,
  config,
  createRunner,
  lastCheckpoint,
} from './receiver.mjs';
import { KubernetesRunner, buildKubernetesJob } from './kubernetes-runner.mjs';

process.env.OCR_ALLOWED_OWNERS = 'o,acme';

test('Docker job names isolate provider and same-time manual instructions without changing Kubernetes identity', () => {
  const args = { repo: 'o/r', pr: 7, base: 'main', head: 'a'.repeat(40), manual: true, now: 123,
    cfg: { runner: 'docker' } };
  const first = buildJob({ ...args, instruction: 'security' });
  assert.notEqual(first.name, buildJob({ ...args, instruction: 'performance' }).name);
  assert.notEqual(first.name, buildJob({ ...args, instruction: 'security', provider: 'gitea' }).name);
  assert.equal(first.name, buildJob({ ...args, instruction: 'security' }).name);
  const kubernetes = { ...args, cfg: { runner: 'kubernetes' } };
  assert.equal(buildJob({ ...kubernetes, instruction: 'security' }).name, buildJob({ ...kubernetes, instruction: 'performance' }).name);
});

test('human review comments acknowledge only durable admission; reaction failures never replay work', async t => {
  const keys = ['GITHUB_APP_ID', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_APP_PRIVATE_KEY_PATH', 'GITHUB_API_URL',
    'OCR_PROVIDERS', 'OCR_JOB_IMAGE', 'OCR_LLM_URL', 'OCR_LLM_MODEL', 'OCR_ALLOWED_OWNERS'];
  const saved = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  t.after(() => { for (const key of keys) { if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key]; } resetSecrets(); });
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-human-'));
  const key = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const pem = path.join(root, 'key.pem');
  fs.writeFileSync(pem, key.privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const events = []; let reactionFails = false, reactionHangs = false, enqueueFails = false, active = false;
  const github = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/repos/o/r/installation') return res.end('{"id":1}');
    if (req.url === '/app/installations/1/access_tokens') return res.end('{"token":"fixture"}');
    if (req.url === '/repos/o/r/pulls/7') return res.end(JSON.stringify({ base: { ref: 'main' }, head: { sha: 'a'.repeat(40) } }));
    if (req.url === '/repos/o/r/issues/comments/12/reactions') {
      let body = ''; req.on('data', chunk => { body += chunk; });
      req.on('end', () => { events.push(['reaction', JSON.parse(body)]); if (reactionHangs) return; res.statusCode = reactionFails ? 503 : 201; res.end('{}'); });
      return;
    }
    res.statusCode = 404; res.end('{}');
  });
  await new Promise(resolve => github.listen(0, '127.0.0.1', resolve));
  Object.assign(process.env, { GITHUB_APP_ID: '1', GITHUB_WEBHOOK_SECRET: 'whsec',
    GITHUB_APP_PRIVATE_KEY_PATH: pem, GITHUB_API_URL: `http://127.0.0.1:${github.address().port}`,
    OCR_PROVIDERS: 'github', OCR_JOB_IMAGE: 'fixture', OCR_LLM_URL: 'http://llm.invalid/v1',
    OCR_LLM_MODEL: 'fixture', OCR_ALLOWED_OWNERS: 'o' });
  resetSecrets();
  const receiver = createServer({ runner: { inFlight: async () => active, enqueue: async job => {
    if (enqueueFails) throw Object.assign(new Error('unavailable'), {code:enqueueFails});
    events.push(['durable']); return { created: true, name: job.name };
  } } });
  await new Promise(resolve => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => { receiver.closeAllConnections(); receiver.close(); github.closeAllConnections(); github.close(); resetSecrets(); fs.rmSync(root, { recursive: true, force: true }); });
  const send = async (association = 'MEMBER') => {
    const body = JSON.stringify({ action: 'created', repository: { full_name: 'o/r' }, issue: { number: 7, pull_request: {} },
      comment: { id: 12, body: '/review', user: { login: 'human', type: 'User' }, author_association: association } });
    return fetch(`http://127.0.0.1:${receiver.address().port}/webhook`, { method: 'POST',
      headers: { 'x-github-event': 'issue_comment', 'x-hub-signature-256': 'sha256=' + crypto.createHmac('sha256', 'whsec').update(body).digest('hex') }, body });
  };
  assert.equal((await send()).status, 202);
  assert.deepEqual(events, [['durable'], ['reaction', { content: 'eyes' }]]);
  events.length = 0; active = true;
  assert.equal((await send()).status, 202);
  assert.deepEqual(events, [['reaction', { content: 'eyes' }]], 'duplicate attaches to the existing review');
  events.length = 0; active = false; reactionFails = true;
  assert.equal((await send()).status, 202);
  assert.equal(events.filter(e => e[0] === 'durable').length, 1);
  events.length = 0; reactionHangs = true;
  const started = Date.now(); assert.equal((await send()).status, 202);
  assert.ok(Date.now() - started < 5000, 'a stalled reaction must not hold accepted work open');
  assert.equal(events.filter(e => e[0] === 'durable').length, 1);
  events.length = 0; enqueueFails = true;
  assert.equal((await send()).status, 503); assert.deepEqual(events, []);
  for (const code of ['pr_closed','pr_superseded']) {
    enqueueFails = code;
    assert.equal((await send()).status, 202);
    assert.deepEqual(events, []);
  }
  assert.equal((await send('NONE')).status, 202); assert.deepEqual(events, []);
});

test('upstream defaults select Kubernetes without Docker or NFS configuration', async () => {
  const keys = ['OCR_RUNNER', 'OCR_DATA_ROOT', 'PORT', 'OCR_HOST', 'OCR_PROVIDERS',
    'OCR_CONCURRENCY', 'OCR_JOB_DEADLINE_SECONDS'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    const cfg = config();
    assert.equal(cfg.runner, 'kubernetes');
    assert.equal(cfg.port, 8080);
    assert.equal(cfg.host, '0.0.0.0');
    assert.equal(cfg.concurrency, '8');
    assert.equal(cfg.deadlineSeconds, 1800);
    assert.deepEqual(cfg.providers, ['github', 'gitea']);
    assert.ok(await createRunner(cfg) instanceof KubernetesRunner);
    process.env.OCR_RUNNER = 'docker';
    assert.equal(config().host, '127.0.0.1');
    process.env.OCR_RUNNER = 'unrecognized';
    assert.throws(config, /Unsupported OCR_RUNNER/);
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});

test('large reviews preserve the 24-hour job ceiling and explicit unlimited native budgets', async () => {
  const settings = { OCR_SETUP_MODE: 'true', OCR_JOB_DEADLINE_SECONDS: '86400',
    OCR_TASK_TIMEOUT: '0', OCR_MAX_TOKENS_BUDGET: '0', OCR_ANALYSIS_MAX_TOKENS_BUDGET: '0',
    OCR_RUNNER: 'docker', OCR_DATA_ROOT: '/tmp/ocr-config-test', OCR_JOB_IMAGE: 'review:test' };
  const previous = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, settings);
    const cfg = config();
    assert.equal(cfg.deadlineSeconds, 86400);
    const local = await createRunner(cfg);
    assert.equal(local.deadlineSeconds, 86400);
    const job = buildJob({ repo: 'owner/repository', pr: 7, base: 'develop', head: 'a'.repeat(40), cfg });
    for (const name of ['OCR_TASK_TIMEOUT', 'OCR_MAX_TOKENS_BUDGET', 'OCR_ANALYSIS_MAX_TOKENS_BUDGET']) {
      assert.deepEqual(job.env.filter(item => item.name === name), [{ name, value: '0' }]);
    }
    const before = Date.now();
    const native = buildKubernetesJob(job, cfg);
    assert.equal(native.spec.activeDeadlineSeconds, 86400);
    const deadline = native.spec.template.spec.containers[0].env.find(item => item.name === 'OCR_JOB_DEADLINE_AT');
    assert.ok(Number(deadline.value) >= before + 86400000 && Number(deadline.value) <= Date.now() + 86400000);
  } finally {
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name]; else process.env[name] = value;
    }
  }
});

test('checkpoint discovery admits only owned App summaries and requires complete pagination', async (t) => {
  const head = 'a'.repeat(40), base = 'b'.repeat(40);
  const body = `<!-- ocr-summary -->\n<!-- ocr-checkpoint: ${head} base=${base} -->`;
  const human = { body, user: { type: 'User', login: 'human' } };
  const foreign = { body, user: { type: 'Bot', login: 'reviewer[bot]' }, performed_via_github_app: { id: 99 } };
  const owned = { body, user: { type: 'Bot', login: 'reviewer[bot]' }, performed_via_github_app: { id: 7 } };
  let mode = 'forged';
  const pages = [];
  const api = http.createServer((req, res) => {
    const page = Number(new URL(req.url, 'http://localhost').searchParams.get('page'));
    pages.push(page);
    res.setHeader('Content-Type', 'application/json');
    if (mode === 'forged') return res.end(JSON.stringify([human, foreign]));
    if (mode === 'multiple') return res.end(JSON.stringify([owned, { ...owned, body: body.replace(head, 'c'.repeat(40)) }]));
    if (mode === 'missing') return res.end(JSON.stringify([owned, { ...owned, body: '<!-- ocr-summary -->' }]));
    if (mode === 'depths') return res.end(JSON.stringify([{ ...owned, body: body + '\n<!-- ocr-deep-checkpoint: ' +
      'e'.repeat(40) + ' base=' + base + ' policy=' + 'd'.repeat(64) + ' -->' }]));
    if (mode === 'bound') return res.end(JSON.stringify([{ ...owned, body: body.replace(base, base + ' policy=' + 'd'.repeat(64)) }]));
    if (page === 1) return res.end(JSON.stringify(Array.from({ length: 100 }, () => human)));
    if (mode === 'broken') { res.statusCode = 503; return res.end('{}'); }
    return res.end(JSON.stringify([owned]));
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(() => { api.closeAllConnections(); api.close(); });
  const cfg = { gh: `http://127.0.0.1:${api.address().port}`, appId: 7, botLogin: 'reviewer[bot]' };
  assert.equal(await lastCheckpoint(cfg, 'github', 'fixture-token', 'o/r', 1), null);
  const absent = Symbol();
  const lookup = () => lastCheckpoint(cfg,'github','fixture-token','o/r',1,'quick',absent);
  assert.equal(await lookup(),absent);
  mode = 'owned'; pages.length = 0;
  assert.deepEqual(await lastCheckpoint(cfg, 'github', 'fixture-token', 'o/r', 1), { head, base });
  assert.deepEqual(pages, [1, 2]);
  mode = 'bound';
  assert.deepEqual(await lastCheckpoint(cfg, 'github', 'fixture-token', 'o/r', 1), { head, base, policy: 'd'.repeat(64) });
  for (mode of ['multiple', 'missing']) {
    assert.equal(await lastCheckpoint(cfg, 'github', 'fixture-token', 'o/r', 1), null, mode);
  }
  mode = 'broken';
  assert.equal(await lookup(),null);
  assert.equal(await lastCheckpoint(cfg, 'github', 'fixture-token', 'o/r', 1), null);
});

test('Kubernetes adapter owns update protection and refuses job or credential overrides', () => {
  const input = { name: 'ocr-fixture', repo: 'owner/repo', pr: 7, head: 'a'.repeat(40),
    env: [{ name: 'OCR_NO_UPDATE', value: '0' },
      { name: 'OCR_JOB_DEADLINE_AT', value: '0' }, { name: 'OCR_JOB_NAME', value: 'foreign' },
      { name: 'OCR_JOB_STARTED_AT', value: '1' }, { name: 'OCR_PUBLICATION_SERIALIZED', value: '1' }] };
  const before = Date.now();
  const built = buildKubernetesJob(input, { jobImage: 'review:test', deadlineSeconds: 120 },
    { OCR_MANUAL_REVIEW: 'true', OCR_NO_UPDATE: '0', GIT_TOKEN: 'fixture', OCR_JOB_DEADLINE_AT: '0', OCR_JOB_NAME: 'foreign-credential',
      OCR_JOB_STARTED_AT: '2', OCR_PUBLICATION_SERIALIZED: '1' });
  const env = built.spec.template.spec.containers[0].env;
  assert.deepEqual(env.filter(item => item.name === 'OCR_NO_UPDATE'), [{ name: 'OCR_NO_UPDATE', value: '1' }]);
  const manual = buildKubernetesJob({ ...input, env: [...input.env,
    { name: 'OCR_MANUAL_REVIEW', value: 'true' }, { name: 'OCR_INSTRUCTION', value: 'deep' }] },
  { jobImage: 'review:test' }, { OCR_MANUAL_REVIEW: 'false' });
  assert.deepEqual(manual.spec.template.spec.containers[0].env.filter(x => x.name === 'OCR_MANUAL_REVIEW'),
    [{ name: 'OCR_MANUAL_REVIEW', value: 'true' }]);
  assert.equal(env.some(item => item.name === 'OCR_MANUAL_REVIEW'), false);
  assert.deepEqual(env.filter(item => item.name === 'OCR_JOB_NAME'), [{ name: 'OCR_JOB_NAME', value: input.name }]);
  assert.deepEqual(env.filter(item => item.name === 'OCR_PUBLICATION_SERIALIZED'), [{ name: 'OCR_PUBLICATION_SERIALIZED', value: '0' }]);
  const deadlines = env.filter(item => item.name === 'OCR_JOB_DEADLINE_AT');
  assert.equal(deadlines.length, 1);
  assert.ok(Number(deadlines[0].value) >= before + 120000 && Number(deadlines[0].value) <= Date.now() + 120000);
  const starts = env.filter(item => item.name === 'OCR_JOB_STARTED_AT');
  assert.equal(starts.length, 1);
  assert.match(starts[0].value, /^[0-9]+$/);
  assert.ok(Number(starts[0].value) >= before && Number(starts[0].value) <= Date.now());
  assert.equal(Number(deadlines[0].value) - Number(starts[0].value), 120000);
});

test('private refresh authenticates the launch capability and mints only repository-scoped credentials', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-refresh-'));
  const pem = path.join(root, 'key.pem');
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  fs.writeFileSync(pem, privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const original = 'expired-launch-capability', fresh = 'fresh-scoped-credential';
  const requests = []; let issuerFails = false, afterMint;
  const github = http.createServer((req, res) => {
    let body = ''; req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ path: req.url, method: req.method, type: req.headers['content-type'], body });
      res.setHeader('Content-Type', 'application/json');
      if (issuerFails) { res.statusCode = 500; res.end(JSON.stringify({ message: original })); return; }
      if (req.url === '/repos/o/r/installation') { res.end('{"id":1}'); return; }
      if (req.url === '/app/installations/1/access_tokens') {
        afterMint?.(); res.end(JSON.stringify({ token: fresh })); return;
      }
      res.statusCode = 404; res.end('{}');
    });
  });
  await new Promise(resolve => github.listen(0, '127.0.0.1', resolve));
  const settings = { GITHUB_APP_ID: '1', GITHUB_WEBHOOK_SECRET: 'whsec', GITHUB_APP_PRIVATE_KEY_PATH: pem,
    GITHUB_API_URL: `http://127.0.0.1:${github.address().port}`, OCR_PROVIDERS: 'github',
    OCR_ALLOWED_OWNERS: 'o', OCR_ALLOWED_REPOSITORIES: '', OCR_SETUP_MODE: 'false' };
  const saved = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  Object.assign(process.env, settings); resetSecrets();
  let binding = { repo: 'o/r', provider: 'github', launchToken: original };
  const receiver = createServer({ runner: { credentialBinding: async name => {
    if (name === 'ocr-unavailable') throw new Error(original);
    return ['ocr-active', 'OCR-Active-'].includes(name) ? binding : null;
  } } });
  const setup = createServer({ setupMode: true });
  await Promise.all([receiver, setup].map(server => new Promise(resolve => server.listen(0, '127.0.0.1', resolve))));
  t.after(() => {
    for (const server of [receiver, setup, github]) { server.closeAllConnections(); server.close(); }
    fs.rmSync(root, { recursive: true, force: true });
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    resetSecrets();
  });
  const send = (body = JSON.stringify({ job: 'ocr-active' }), headers = {}, server = receiver) => fetch(
    `http://127.0.0.1:${server.address().port}/credentials`, { method: 'POST', body,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${original}`, ...headers } });
  for (const [body, headers] of [
    ['{}', {}], ['{', {}], ['[]', {}], [JSON.stringify({ job: '../escape' }), {}],
    [JSON.stringify({ job: 'x'.repeat(64) }), {}], [JSON.stringify({ job: 'ocr-terminal' }), {}],
    [JSON.stringify({ job: 'ocr-active', repo: 'foreign/repo' }), {}],
    [JSON.stringify({ job: 'ocr-active' }), { Authorization: 'Bearer wrong-launch-capability' }],
    [JSON.stringify({ job: 'ocr-active' }), { Authorization: '' }],
    [JSON.stringify({ job: 'ocr-active' }), { 'Content-Type': 'text/plain' }],
    [JSON.stringify({ job: 'ocr-active', padding: 'x'.repeat(1024) }), {}],
  ]) {
    const result = await send(body, headers);
    assert.equal(result.status, 401, body.slice(0, 100));
    assert.equal(result.headers.get('cache-control'), 'no-store');
    assert.equal((await result.text()).includes(original), false);
  }
  for (const denied of [null, { ...binding, repo: 'foreign/repo' }, { ...binding, provider: 'gitea' }]) {
    const previous = binding; binding = denied;
    assert.equal((await send()).status, 401); binding = previous;
  }
  process.env.OCR_ALLOWED_OWNERS = 'elsewhere';
  assert.equal((await send()).status, 401);
  process.env.OCR_ALLOWED_OWNERS = 'o'; process.env.OCR_PROVIDERS = 'gitea';
  assert.equal((await send()).status, 401);
  process.env.OCR_PROVIDERS = 'github';
  assert.equal((await send(undefined, {}, setup)).status, 503);
  assert.equal((await send(JSON.stringify({ job: 'ocr-unavailable' }))).status, 503);
  // Duplicate Authorization headers must not authenticate through Node's first-value projection.
  const duplicate = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: receiver.address().port, path: '/credentials', method: 'POST',
      headers: ['Host', `127.0.0.1:${receiver.address().port}`, 'Content-Type', 'application/json',
        'Authorization', `Bearer ${original}`, 'Authorization', 'Bearer different'] },
    res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end(JSON.stringify({ job: 'ocr-active' }));
  });
  assert.equal(duplicate, 401);
  const oversized = await new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port: receiver.address().port, path: '/credentials', method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${original}` } },
    res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.write('x'.repeat(600)); req.end('y'.repeat(600));
  });
  assert.equal(oversized, 401, 'chunked bodies have the same 1 KiB bound');
  assert.deepEqual(requests, [], 'every denied request must stop before contacting the issuer');
  const result = await send();
  assert.equal(result.status, 200); assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await result.json(), { token: fresh });
  assert.deepEqual(requests.map(request => request.path), ['/repos/o/r/installation', '/app/installations/1/access_tokens']);
  assert.equal(requests[1].method, 'POST'); assert.equal(requests[1].type, 'application/json');
  assert.deepEqual(JSON.parse(requests[1].body), { repositories: ['r'],
    permissions: { contents: 'read', issues: 'write', pull_requests: 'write' } });
  process.env.OCR_ALLOWED_OWNERS = 'elsewhere'; process.env.OCR_ALLOWED_REPOSITORIES = 'O/R';
  assert.equal((await send()).status, 200, 'the same explicit repository allowlist admits refresh');
  const dockerName = await send(JSON.stringify({ job: 'OCR-Active-' }));
  assert.equal(dockerName.status, 200, 'authorized Docker names retain uppercase and trailing hyphens');
  assert.deepEqual(await dockerName.json(), { token: fresh });
  for (const revoke of [
    () => { binding = null; },
    () => { binding.repo = 'foreign/repo'; },
    () => { binding.provider = 'gitea'; },
    () => { binding.launchToken = 'replaced-capability'; },
  ]) {
    binding = { repo: 'o/r', provider: 'github', launchToken: original };
    const before = requests.length; afterMint = revoke;
    const revoked = await send();
    assert.equal(requests.length, before + 2, 'the revocation occurs after an admitted mint');
    assert.equal(revoked.status, 401, 'a revoked or changed binding cannot receive the newly minted secret');
    assert.equal(revoked.headers.get('cache-control'), 'no-store');
    assert.deepEqual(await revoked.json(), { error: 'unauthorized' });
  }
  afterMint = undefined;
  binding = { repo: 'o/r', provider: 'github', launchToken: original };
  assert.equal((await send()).status, 200, 'an unchanged active binding still receives its credential');
  issuerFails = true;
  const failure = await send();
  assert.equal(failure.status, 503);
  assert.deepEqual(await failure.json(), { error: 'credentials_unavailable' });
});

test('Kubernetes credential binding reads only an owned active native Job and its original environment', async () => {
  const cfg = { namespace: 'ocr', deadlineSeconds: 86400, jobImage: 'review:test' };
  const input = { name: 'ocr-active', repo: 'o/r', pr: 7, head: 'a'.repeat(40),
    env: [{ name: 'REPO', value: 'o/r' }, { name: 'GIT_PROVIDER', value: 'github' }] };
  const baseline = buildKubernetesJob(input, cfg, { GIT_TOKEN: 'original-launch' });
  baseline.status = { active: 1, startTime: new Date().toISOString() };
  let native = structuredClone(baseline), reads = 0;
  const runner = new KubernetesRunner(cfg, () => assert.fail('binding must not mint credentials'));
  runner.request = async suffix => { reads++; assert.equal(suffix, '/ocr-active'); return native; };
  const expected = { repo: 'o/r', provider: 'github', launchToken: 'original-launch' };
  assert.deepEqual(await runner.credentialBinding(input.name), expected);
  native.spec.template.spec.containers[0].env = native.spec.template.spec.containers[0].env.filter(item => item.name !== 'OCR_JOB_NAME');
  assert.deepEqual(await runner.credentialBinding(input.name), expected, 'legacy native Jobs need no recreated identity field');
  for (const mutate of [
    job => { job.metadata.name = 'foreign'; },
    job => { job.metadata.namespace = 'foreign'; },
    job => { job.metadata.deletionTimestamp = new Date().toISOString(); },
    job => { job.metadata.labels['app.kubernetes.io/name'] = 'foreign'; },
    job => { job.metadata.labels['ocr/repo'] = 'foreign'; },
    job => { job.status.succeeded = 1; }, job => { job.status.failed = 1; },
    job => { job.status.conditions = [{ type: 'Failed', status: 'True' }]; },
    job => { job.status.active = 0; },
    job => { job.status.startTime = new Date(Date.now() - 86401000).toISOString(); },
    job => { job.spec.activeDeadlineSeconds = 0; },
    job => { job.spec.template.spec.containers[0].env.push({ name: 'GIT_TOKEN', value: 'ambiguous' }); },
    job => { job.spec.template.spec.containers[0].env.find(item => item.name === 'OCR_JOB_NAME').value = 'foreign'; },
    job => { job.spec.template.spec.containers[0].env.find(item => item.name === 'OCR_JOB_DEADLINE_AT').value = '1'; },
    job => { job.spec.template.spec.containers[0].env = job.spec.template.spec.containers[0].env.filter(item => item.name !== 'GIT_TOKEN'); },
  ]) {
    native = structuredClone(baseline); mutate(native);
    assert.equal(await runner.credentialBinding(input.name), null);
  }
  native = null; assert.equal(await runner.credentialBinding(input.name), null);
  const before = reads;
  for (const name of ['../escape', 'x'.repeat(64), '-bad', 'bad-', 'Uppercase']) assert.equal(await runner.credentialBinding(name), null);
  assert.equal(reads, before, 'invalid names must not enter the Kubernetes request path');
});

test('webhook signature verification', () => {
  const secret = 's3cret';
  const body = Buffer.from('{"action":"opened"}');
  const good = `sha256=${crypto.createHmac('sha256', secret).update(body).digest('hex')}`;
  assert.ok(verifySignature(secret, body, good));
  assert.ok(!verifySignature(secret, body, 'sha256=deadbeef'));
  assert.ok(!verifySignature(secret, body, undefined));
  assert.ok(!verifySignature('other', body, good));
});

test('gitea signature verification accepts hex and prefixed forms', () => {
  const secret = 'g3cret';
  const body = Buffer.from('{"action":"opened"}');
  const hex = crypto.createHmac('sha256', secret).update(body).digest('hex');
  assert.ok(verifyGiteaSignature(secret, body, hex));
  assert.ok(verifyGiteaSignature(secret, body, `sha256=${hex}`));
  assert.ok(!verifyGiteaSignature(secret, body, 'deadbeef'));
  assert.ok(!verifyGiteaSignature('other', body, hex));
  assert.ok(!verifyGiteaSignature(secret, body, undefined));
});

test('command parsing and instructions', () => {
  assert.deepEqual(parseCommand('/review', ['/review', '/ocr']), {
    command: '/review',
    instruction: '',
  });
  assert.deepEqual(parseCommand('/review focus on auth', ['/review']), {
    command: '/review',
    instruction: 'focus on auth',
  });
  assert.deepEqual(parseCommand('/ocr\nplease check', ['/ocr']), {
    command: '/ocr',
    instruction: 'please check',
  });
  assert.equal(parseCommand('please review', ['/review']), null);
  assert.equal(parseCommand('@open-code-review look', ['/review']).instruction, 'look');
});

test('review aliases distinguish full comparison from guidance without passing flags into rules', () => {
  for (const alias of ['/review','/ocr','/open-code-review','@open-code-review']) {
    const args = { repo:'o/r', pr:1, head:'a'.repeat(40), base:'main', manual:true, now:17, cfg:{...config(), runner:'docker'} };
    for (const [command, guidance] of [['--full',''], ['deep --full check callers','deep check callers'], ['--full deep','deep']]) {
      const parsed = parseCommand(alias + ' ' + command);
      assert.equal(parsed.forceFull, true);
      assert.equal(parsed.instruction, guidance);
      const forced = buildJob({ ...args, ...parsed });
      assert.ok(forced.env.some(e => e.name === 'OCR_FORCE_FULL' && e.value === 'true'));
      assert.notEqual(forced.name, buildJob({ ...args, instruction: guidance }).name);
    }
    for (const guidance of ['--fuller','check --full flag','deep check --full']) {
      const request = parseCommand(alias + ' ' + guidance);
      assert.equal(request.instruction, guidance);
      assert.ok(!request.forceFull);
    }
  }
});

test('slug', () => {
  assert.equal(slug('acme/foo_bar'), 'acme-foo-bar');
  assert.equal(slug('A/B'), 'a-b');
});

test('parses the PR-Agent .secrets.toml for reuse', () => {
  const toml = `[github]
deployment_type = "app"
app_id = 123456
webhook_secret = "whsec"
private_key = "test-fixture-not-a-key"

[gitea]
webhook_secret = "other"
`;
  assert.deepEqual(parseGithubApp(toml), { appId: '123456', webhookSecret: 'whsec' });
});

test('job spec: webhook dedupe name vs manual suffix, env contract', () => {
  const cfg = {
    namespace: 'ocr',
    jobImage: 'img',
    jobServiceAccount: 'ocr-job',
    llmUrl: 'http://gw/v1',
    llmModel: 'openai/SGLang',
    llmSecretName: 'ocr-llm',
    llmSecretKey: 'token',
    extraBody: '',
    concurrency: '8',
    fallbackModel: 'openai/GLM-5.3-Flash',
    maxNits: '3',
    incremental: 'true',
    receiverUrl: 'http://r',
    language: 'English',
    include: '**/*.gd',
    deadlineSeconds: 1800,
  };
  const base = { repo: 'o/r', pr: 7, base: 'main', head: 'abcdef1234'.padEnd(40, '0'), token: 't', cfg };

  const webhook = buildJob({ ...base, now: 1000 });
  assert.match(webhook.name, /^ocr-o-r-7-[a-f0-9]{24}$/);
  assert.equal(webhook.repo, 'o/r');
  assert.equal(webhook.pr, 7);
  assert.equal(JSON.stringify(webhook).includes('GIT_TOKEN'), false);

  const manual = buildJob({
    ...base,
    manual: true,
    instruction: 'focus',
    prTitle: 'feat: tighten review',
    prBody: 'Closes #1',
    now: 1000,
  });
  assert.match(manual.name, /^ocr-o-r-7-[a-f0-9]{24}-/);

  const env = Object.fromEntries(
    manual.env.map((item) => [item.name, item.value]),
  );
  assert.equal(env.OCR_INSTRUCTION, 'focus');
  assert.equal(env.OCR_BACKGROUND, 'feat: tighten review\n\nCloses #1');
  assert.equal(env.OCR_LLM_FALLBACK_MODEL, 'openai/GLM-5.3-Flash');
  assert.equal(env.OCR_MAX_NITS, '3');
  assert.equal(env.OCR_INCREMENTAL, 'true');
  assert.equal(env.OCR_INCLUDE, '**/*.gd');
  assert.equal(env.OCR_NO_UPDATE, undefined, 'runtime update policy belongs to the execution adapter');
  const tokenRef = manual.env
    .find((item) => item.name === 'OCR_LLM_TOKEN');
  assert.equal(tokenRef, undefined, 'credentials resolved at execution, not stored in queue');
});

test('job spec: gitea provider wires clone host and api env', () => {
  const cfg = {
    namespace: 'ocr',
    jobImage: 'img',
    jobServiceAccount: 'ocr-job',
    llmUrl: 'http://gw/v1',
    llmModel: 'SGLang',
    llmSecretName: 'ocr-llm',
    llmSecretKey: 'token',
    extraBody: '',
    concurrency: '8',
    fallbackModel: '',
    maxNits: '3',
    incremental: 'true',
    receiverUrl: '',
    language: 'English',
    deadlineSeconds: 1800,
    giteaApiUrl: 'http://gitea-http.gitea.svc.cluster.local:3000/api/v1',
    giteaWebUrl: 'https://git.example.com',
    giteaBotLogin: 'alice',
  };
  const job = buildJob({
    repo: 'acme/widgets', pr: 3, base: 'main', head: 'abcdef1234'.padEnd(40, '0'),
    token: 'pat', provider: 'gitea', cfg, now: 1000,
  });
  const env = Object.fromEntries(
    job.env.map((item) => [item.name, item.value]),
  );
  assert.equal(env.GIT_PROVIDER, 'gitea');
  assert.equal(env.GIT_SCHEME, 'http');
  assert.equal(env.GIT_HOST, 'gitea-http.gitea.svc.cluster.local:3000');
  assert.equal(env.GIT_AUTH_USER, 'oauth2');
  assert.equal(env.GITEA_API_URL, cfg.giteaApiUrl);
  assert.equal(env.GITEA_BOT_LOGIN, 'alice');
  assert.equal(env.GIT_TOKEN, undefined);
});

test('gitea webhook -> Job (pull_request_sync + issue_comment gating)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-gitea-'));
  const tokenPath = path.join(dir, 'token');
  fs.writeFileSync(tokenPath, 'sa-token');

  const jobs = [];
  const gitea = http.createServer((req, res) => {
    const json = (code, payload) => {
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(payload));
    };
    if (req.url.includes('/collaborators/') && req.url.endsWith('/permission')) {
      const permission = req.url.includes('/collaborators/alice/') ? 'owner' : 'read';
      return json(200, { permission, role_name: permission });
    }
    if (req.url.includes('/pulls/9')) {
      return json(200, { number: 9, state: 'open', title: 'fix: gitea hook', base: { ref: 'main' }, head: { sha: 'beef1234'.padEnd(40, '0') }, body: 'Closes #8' });
    }
    return json(404, { message: 'not found' });
  });
  await new Promise((resolve) => gitea.listen(0, '127.0.0.1', resolve));

  Object.assign(process.env, {
    GITEA_API_URL: `http://127.0.0.1:${gitea.address().port}/api/v1`,
    GITEA_TOKEN: 'pat',
    GITEA_WEBHOOK_SECRET: 'gwhsec',
    GITEA_BOT_LOGIN: 'alice',
    OCR_PROVIDERS: 'github,gitea',
    OCR_NAMESPACE: 'ocr',
    OCR_JOB_IMAGE: 'img',
    OCR_LLM_URL: 'http://gw/v1',
    OCR_LLM_MODEL: 'SGLang',
    OCR_COMMANDS: '/review,/ocr',
    OCR_RECEIVER_URL: '',
    OCR_LANGUAGE: 'English',
  });
  resetSecrets();
  resetMetrics();

  const receiver = createServer({ runner: {
    enqueue: async (job) => { jobs.push(job); return { created: true, name: job.name }; },
    inFlight: async () => false,
  } });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  const send = async (event, payload) => {
    const raw = JSON.stringify(payload);
    const signature = crypto.createHmac('sha256', 'gwhsec').update(raw).digest('hex');
    return fetch(`http://127.0.0.1:${receiver.address().port}/webhook`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-gitea-event': event,
        'x-gitea-signature': signature,
        'x-hub-signature-256': `sha256=${signature}`,
      },
      body: raw,
    });
  };

  // push-to-PR arrives as its own event with action `synchronized`
  const synced = await send('pull_request_sync', {
    action: 'synchronized',
    number: 9,
    repository: { full_name: 'acme/widgets' },
    pull_request: { base: { ref: 'main' }, head: { sha: 'beef1234'.padEnd(40, '0') }, body: 'x', draft: false },
  });
  assert.equal(synced.status, 202);

  // untrusted user is ignored, trusted user creates a manual job
  await send('issue_comment', {
    action: 'created',
    is_pull: true,
    issue: { number: 9 },
    repository: { full_name: 'acme/widgets' },
    comment: { body: '/review', user: { login: 'outsider' } },
  });
  await send('issue_comment', {
    action: 'created',
    is_pull: true,
    issue: { number: 9 },
    repository: { full_name: 'acme/widgets' },
    comment: { body: '/review', user: { login: 'alice' } },
  });

  for (let i = 0; i < 100 && jobs.length < 2; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  receiver.close();
  gitea.close();

  assert.equal(jobs.length, 2, 'one sync job + one trusted manual job');
  assert.match(jobs[0].name, /^ocr-acme-widgets-9-[a-f0-9]{24}$/);
  const env = Object.fromEntries(
    jobs[1].env.map((item) => [item.name, item.value]),
  );
  assert.equal(env.GIT_PROVIDER, 'gitea');
  assert.equal(env.GIT_TOKEN, undefined);
  assert.equal(env.OCR_BACKGROUND, 'fix: gitea hook\n\nCloses #8');
});

test('background: title first, then body, clamped to the recommended size', () => {
  assert.equal(buildBackground({}), '');
  assert.equal(buildBackground({ title: 'feat: x' }), 'feat: x');
  assert.equal(
    buildBackground({ title: 'feat: x', body: 'Closes #1' }),
    'feat: x\n\nCloses #1',
  );

  const long = `${'word '.repeat(800)}tail`;
  const clamped = buildBackground({ title: 'feat: x', body: long });
  assert.ok(clamped.length <= BACKGROUND_LIMIT, `got ${clamped.length} chars`);
  assert.ok(clamped.startsWith('feat: x\n\nword'));
  assert.ok(clamped.endsWith('…'));

  // A title alone that exceeds the limit is still clamped.
  assert.ok(buildBackground({ title: 'a'.repeat(5000) }).length <= BACKGROUND_LIMIT);
});

test('checkpoint: parse from the sticky summary and forward to the Job', () => {
  assert.equal(parseCheckpoint(''), null);
  assert.equal(parseCheckpoint('<!-- ocr-summary -->\nno marker here'), null);
  assert.deepEqual(
    parseCheckpoint('<!-- ocr-summary -->\ntext\n<!-- ocr-checkpoint: abc1234 base=def5678 -->'),
    { head: 'abc1234', base: 'def5678' },
  );

  const cfg = {
    namespace: 'ocr',
    jobImage: 'img',
    jobServiceAccount: 'ocr-job',
    llmUrl: 'http://gw/v1',
    llmModel: 'm',
    llmSecretName: 'ocr-llm',
    llmSecretKey: 'token',
    extraBody: '',
    concurrency: '8',
    fallbackModel: '',
    maxNits: '3',
    incremental: 'true',
    receiverUrl: '',
    language: 'English',
    deadlineSeconds: 3600,
  };
  const withCheckpoint = buildJob({
    repo: 'o/r', pr: 1, base: 'main', head: 'abcdef1234'.padEnd(40, '0'), token: 't', cfg,
    checkpoint: { head: 'abc1234', base: 'def5678' },
  });
  const env = Object.fromEntries(
    withCheckpoint.env.map((item) => [item.name, item.value]),
  );
  assert.equal(env.CHECKPOINT_SHA, 'abc1234');
  assert.equal(env.CHECKPOINT_BASE_SHA, 'def5678');

  const policy = 'e'.repeat(64);
  const head = 'b'.repeat(40), base = 'a'.repeat(40);
  const marker = `<!-- ocr-checkpoint: ${head} base=${base} policy=${policy} -->`;
  const checkpoint = parseCheckpoint(marker);
  assert.deepEqual(checkpoint, { head, base, policy });
  assert.equal(parseCheckpoint(marker + '\n' + marker), null);
  assert.equal(parseCheckpoint(marker.replace(policy, 'short')), null);
  const job = buildJob({ repo: 'o/r', pr: 1, base: 'main', head, token: 't', cfg, checkpoint });
  assert.deepEqual(job.env.filter(e => e.name === 'CHECKPOINT_POLICY_SHA').map(e => e.value), [policy]);

  const plain = buildJob({ repo: 'o/r', pr: 1, base: 'main', head: 'abcdef1234'.padEnd(40, '0'), token: 't', cfg });
  const names = plain.env.map((item) => item.name);
  assert.ok(!names.includes('CHECKPOINT_SHA'));
});

test('job spec: review tuning knobs are forwarded when set', () => {
  const cfg = {
    namespace: 'ocr',
    jobImage: 'img',
    jobServiceAccount: 'ocr-job',
    llmUrl: 'http://gw/v1',
    llmModel: 'm',
    llmSecretName: 'ocr-llm',
    llmSecretKey: 'token',
    extraBody: '',
    concurrency: '8',
    fallbackModel: '',
    maxNits: '3',
    incremental: 'true',
    receiverUrl: '',
    language: 'English',
    deadlineSeconds: 3600,
  };
  const keys = {
    OCR_REVIEW_DEPTH: 'quick', OCR_EFFORT: 'high',
    OCR_TASK_TIMEOUT: '20',
    OCR_MAX_TOKENS_BUDGET: '3000000',
    OCR_MAX_TOKENS: '100000',
    OCR_MAX_TOOLS: '60',
    OCR_EXCLUDE: '**/.claude/**',
    OCR_NITS_FIRST_ROUND_ONLY: 'false',
    OCR_SKIP_UNCHANGED_REBASE: 'false',
    OCR_SEVERITY_RUBRIC: 'false',
    OCR_DEMOTE_UNQUOTED_IMPORTANT: 'false',
  };
  Object.assign(process.env, keys);
  try {
    const job = buildJob({
      repo: 'o/r', pr: 1, base: 'main', head: 'abcdef1234'.padEnd(40, '0'), token: 't', cfg,
    });
    const env = Object.fromEntries(
      job.env.map((item) => [item.name, item.value]),
    );
    for (const [key, value] of Object.entries(keys)) assert.equal(env[key], value);
  } finally {
    for (const key of Object.keys(keys)) delete process.env[key];
  }

  const plain = buildJob({ repo: 'o/r', pr: 1, base: 'main', head: 'abcdef1234'.padEnd(40, '0'), token: 't', cfg });
  const names = plain.env.map((item) => item.name);
  for (const key of Object.keys(keys)) assert.ok(!names.includes(key), `${key} must be absent`);
});

test('metrics render', () => {
  resetMetrics();
  const text = renderMetrics();
  assert.match(text, /ocr_jobs_created_total 0/);
  assert.match(text, /# TYPE ocr_reviews_total counter/);
});

test('webhook -> Job end to end (mock GitHub + bounded runner)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-recv-'));
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const keyPath = path.join(dir, 'key.pem');
  fs.writeFileSync(keyPath, privateKey.export({ type: 'pkcs1', format: 'pem' }));
  const tokenPath = path.join(dir, 'token');
  fs.writeFileSync(tokenPath, 'sa-token');

  const jobs = [];
  const github = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const json = (code, payload) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.url.endsWith('/installation')) return json(200, { id: 123 });
      if (req.url.includes('/access_tokens')) return json(201, { token: 'inst-token' });
      return json(404, { message: 'not found' });
    });
  });
  await new Promise((resolve) => github.listen(0, '127.0.0.1', resolve));

  Object.assign(process.env, {
    GITHUB_APP_ID: '1',
    GITHUB_WEBHOOK_SECRET: 'whsec',
    GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
    GITHUB_API_URL: `http://127.0.0.1:${github.address().port}`,
    OCR_NAMESPACE: 'ocr',
    OCR_JOB_IMAGE: 'img',
    OCR_LLM_URL: 'http://gw/v1',
    OCR_LLM_MODEL: 'openai/SGLang',
    OCR_COMMANDS: '/review,/ocr',
    OCR_ALLOWED_ASSOCIATIONS: 'OWNER,MEMBER,COLLABORATOR',
    OCR_LLM_FALLBACK_MODEL: '',
    OCR_MAX_NITS: '3',
    OCR_INCREMENTAL: 'true',
    OCR_RECEIVER_URL: '',
    OCR_LANGUAGE: 'English',
  });
  resetSecrets();
  resetMetrics();

  const receiver = createServer({ runner: {
    enqueue: async (job) => { jobs.push(job); return { created: true, name: job.name }; },
    inFlight: async () => false,
  } });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));

  const payload = JSON.stringify({
    action: 'opened',
    number: 7,
    repository: { full_name: 'o/r' },
    pull_request: {
      title: 'Fix the thing',
      base: { ref: 'main' },
      head: { sha: 'abcdef1234'.padEnd(40, '0') },
      body: 'Closes #1',
      draft: false,
    },
  });
  const signature = `sha256=${crypto.createHmac('sha256', 'whsec').update(payload).digest('hex')}`;
  const response = await fetch(`http://127.0.0.1:${receiver.address().port}/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-github-event': 'pull_request',
      'x-hub-signature-256': signature,
    },
    body: payload,
  });
  assert.equal(response.status, 202);

  for (let i = 0; i < 100 && jobs.length === 0; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  receiver.close();
  github.close();

  assert.equal(jobs.length, 1, 'created exactly one Job');
  const job = jobs[0];
  assert.match(job.name, /^ocr-o-r-7-[a-f0-9]{24}$/);
  const env = Object.fromEntries(
    job.env.map((item) => [item.name, item.value]),
  );
  assert.equal(env.GIT_TOKEN, undefined);
  assert.equal(env.REPO, 'o/r');
  assert.equal(env.PR_NUMBER, '7');
  assert.equal(env.BASE_REF, 'main');
  assert.equal(env.HEAD_SHA, 'abcdef1234'.padEnd(40, '0'));
  assert.equal(env.OCR_BACKGROUND, 'Fix the thing\n\nCloses #1');
});


// Boundary regressions: malformed requests must not become accepted work.
test('invalid signature, signed malformed JSON and failed enqueue are not acknowledged', async (t) => {
  Object.assign(process.env, { GITHUB_APP_ID: '1', GITHUB_WEBHOOK_SECRET: 'whsec', OCR_PROVIDERS: 'github' });
  resetSecrets();
  let admitted = 0;
  const receiver = createServer({ runner: { enqueue: async () => { admitted += 1; throw new Error('storage unavailable'); } } });
  await new Promise((resolve) => receiver.listen(0, '127.0.0.1', resolve));
  t.after(() => receiver.close());
  const send = async (raw, signature) => fetch(`http://127.0.0.1:${receiver.address().port}/webhook`, {
    method: 'POST', headers: { 'x-github-event': 'pull_request', 'x-hub-signature-256': signature || `sha256=${crypto.createHmac('sha256', 'whsec').update(raw).digest('hex')}` }, body: raw,
  });
  assert.equal((await send('{}', 'sha256=bad')).status, 401);
  assert.equal((await send('{')).status, 400);
  assert.equal(admitted, 0);
  const raw = JSON.stringify({ action: 'opened', number: 1, repository: { full_name: 'o/r' }, pull_request: { base: { ref: 'main' }, head: { sha: 'a'.repeat(40) } } });
  assert.equal((await send(raw)).status, 503);
  assert.equal(admitted, 1);
});

test('job identity resists truncated-SHA collisions and refuses unsafe metadata', () => {
  const cfg = { llmUrl: 'http://localhost/v1', llmModel: 'model', concurrency: '2', maxNits: '3' };
  const args = { repo: 'owner/repo', pr: 1, base: 'main', head: 'a'.repeat(40), cfg };
  assert.notEqual(buildJob(args).name, buildJob({ ...args, head: 'a'.repeat(39) + 'b' }).name);
  assert.throws(() => buildJob({ ...args, repo: '../outside' }));
  assert.throws(() => buildJob({ ...args, head: 'not-a-commit' }));
  assert.throws(() => buildJob({ ...args, pr: -1 }));
  assert.equal(verifySignature('', Buffer.from('{}'), 'sha256=' + '0'.repeat(64)), false);
});

test('signed deliveries from an unadmitted repository never consume a worker', async (t) => {
  Object.assign(process.env, { GITHUB_APP_ID: '1', GITHUB_WEBHOOK_SECRET: 'whsec', OCR_PROVIDERS: 'github' });
  resetSecrets(); let jobs = 0;
  const receiver = createServer({ runner: { enqueue: async () => { jobs += 1; } } });
  await new Promise(r => receiver.listen(0, '127.0.0.1', r)); t.after(() => receiver.close());
  const raw = JSON.stringify({ action: 'opened', number: 1, repository: { full_name: 'unadmitted/repo' }, pull_request: { base: { ref: 'main' }, head: { sha: 'a'.repeat(40) } } });
  const result = await fetch(`http://127.0.0.1:${receiver.address().port}/webhook`, { method: 'POST', body: raw, headers: { 'x-github-event': 'pull_request', 'x-hub-signature-256': `sha256=${crypto.createHmac('sha256', 'whsec').update(raw).digest('hex')}` } });
  assert.equal(result.status, 202); assert.equal(jobs, 0);
});

test('Docker jobs queued before rollout launch under current review policy without rewriting intent', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-policy-'));
  const server = http.createServer((req, res) => res.end(JSON.stringify({ state: 'open' })));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const settings = {
    OCR_RUNNER: 'docker', OCR_DATA_ROOT: dir, OCR_SETUP_MODE: 'true', OCR_JOB_IMAGE: 'sha256:' + 'a'.repeat(64),
    OCR_ANALYSIS_IMAGE: 'sha256:' + 'b'.repeat(64), OCR_DOCKER: '/usr/bin/docker',
    OCR_LLM_TOKEN_PATH: path.join(dir, 'key'), OCR_LLM_MODEL: 'combo/code-review',
    OCR_LLM_TIMEOUT: '900', OCR_LLM_EXTRA_BODY: '',
    OCR_LLM_URL: 'https://route.invalid/v1', OCR_CONCURRENCY: '2', OCR_REVIEW_DEPTH: 'quick',
    GITEA_API_URL: 'http://127.0.0.1:' + server.address().port, GITEA_TOKEN: 'fixture', GITEA_BOT_LOGIN: 'bot',
  };
  const saved = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  t.after(() => {
    server.close();
    fs.rmSync(dir, { recursive: true });
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });
  Object.assign(process.env, settings);
  fs.writeFileSync(settings.OCR_LLM_TOKEN_PATH, 'fixture');
  delete process.env.OCR_ANALYSIS_IMAGE;
  await assert.rejects(createRunner(config()), /require OCR_ANALYSIS_IMAGE/);
  process.env.OCR_ANALYSIS_IMAGE = settings.OCR_ANALYSIS_IMAGE;
  const runner = await createRunner(config());
  assert.equal(runner.maxRunning, 1);
  const job = buildJob({ repo: 'o/r', pr: 1, base: 'main', head: 'a'.repeat(40), provider: 'gitea',
    manual: true, instruction: 'deep check callers', cfg: { ...config(), llmModel: 'retired', concurrency: '8' } });
  job.env = job.env.filter(e => !['OCR_REVIEW_DEPTH', 'OCR_LLM_TIMEOUT'].includes(e.name));
  job.env.push({ name: 'OCR_LLM_EXTRA_BODY', value: JSON.stringify({ reasoning_effort: 'high' }) });
  const before = structuredClone(job);
  const launch = await runner.resolveEnv(job);
  assert.deepEqual(job, before);
  assert.equal(launch.OCR_LLM_MODEL, 'combo/code-review');
  assert.equal(launch.OCR_REVIEW_DEPTH, 'quick');
  assert.equal(launch.OCR_CONCURRENCY, '2');
  assert.equal(launch.OCR_LLM_TIMEOUT, '900');
  assert.equal(launch.OCR_LLM_EXTRA_BODY, '');
  assert.equal(launch.OCR_INSTRUCTION, undefined);
});

test('receiver image context includes both runner import chains', async t => {
  const root = new URL('../', import.meta.url);
  const context = fs.readFileSync(new URL('.dockerignore', root), 'utf8').split('\n');
  const recipe = fs.readFileSync(new URL('Dockerfile.receiver', root), 'utf8');
  const app = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-receiver-image-'));
  t.after(() => fs.rmSync(app, {recursive:true,force:true}));
  for (const line of recipe.split('\n').filter(line => line.startsWith('COPY '))) {
    for (const file of line.split(/\s+/).slice(1,-1)) {
      assert.ok(context.includes('!' + file), file);
      fs.copyFileSync(new URL(file, root), path.join(app, path.basename(file)));
    }
  }
  await import(path.join(app, 'receiver.mjs'));
  await import(path.join(app, 'local-runner.mjs'));
});

test('receiver synchronizes only the completed published generation with a separate scoped installation token', async t => {
  const { syncPublishedThreads } = await import('./receiver.mjs');
  const { planLifecycle, encodeLifecycle } = await import('./review-lifecycle.mjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-threads-'));
  const pem = path.join(dir, 'key.pem');
  fs.writeFileSync(pem, crypto.generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey
    .export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  const saved = process.env;
  process.env = { ...saved, GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY_PATH: pem, OCR_ALLOWED_OWNERS: 'o',
    OCR_SETUP_MODE: 'false', GITHUB_WEBHOOK_SECRET: 'secret', OCR_RESOLVE_OUTDATED: 'true', OCR_REVIEW_DEPTH: 'quick' };
  resetSecrets();
  t.after(() => { process.env = saved; resetSecrets(); fs.rmSync(dir, { recursive: true }); });
  const context = { repo: 'o/r', pr: 1, head: 'a'.repeat(40), base: 'c'.repeat(40), startedAt: 1, runId: 'one', policySha: 'd'.repeat(64) };
  const inputs = { context, coveredPaths: ['a.js'], allowResolution: true };
  const previous = planLifecycle({ ...inputs, findings: [{ path: 'a.js', start_line: 2, end_line: 2,
    severity: 'high', category: 'bug', existing_code: 'x()', content: 'bad call' }] }).ledger;
  Object.assign(previous.items[0], { comment: { id: 77 }, delivery: 'confirmed' });
  const head = 'b'.repeat(40);
  const { ledger } = planLifecycle({ ...inputs, previous, findings: [], context: { ...context, head, startedAt: 2, runId: 'two' } });
  const job = { repo: context.repo, pr: 1, head, env: [{ name: 'GIT_PROVIDER', value: 'github' }] };
  let complete = false, writes = 0, minted = 0, grant = 'read', denied = true;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (url.endsWith('/installation')) return Response.json({ id: 1, permissions: { contents: grant } });
    if (url.endsWith('/access_tokens')) {
      const { repositories, permissions } = JSON.parse(request.body);
      assert.deepEqual(repositories, ['r']);
      if (permissions.contents === 'write') { minted++; assert.equal(permissions.issues, 'read'); }
      return Response.json({ token: permissions.contents });
    }
    if (url.includes('/issues/1/comments')) {
      assert.equal(request.headers.Authorization, 'Bearer read');
      const marker = complete ? '<!-- ocr-checkpoint: ' + head + ' base=' + context.base + ' policy=' + context.policySha + ' -->' : '';
      return Response.json([{ id: 4, user: { type: 'Bot', login: 'bot[bot]' }, performed_via_github_app: { id: 1 },
        body: '<!-- ocr-summary -->\n' + marker + '\n' + encodeLifecycle(ledger) }]);
    }
    assert.equal(request.headers.Authorization, 'Bearer write');
    const { query, variables } = JSON.parse(request.body);
    if (query.startsWith('mutation')) {
      assert.equal(variables.id, 'ours');
      if (denied) return Response.json({ errors: [{ type: 'FORBIDDEN' }] });
      writes++;
      return Response.json({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
    }
    const comments = { nodes: [{ databaseId: 77, author: { login: 'bot', __typename: 'Bot' } }], pageInfo: { hasNextPage: false } };
    const nodes = [{ id: 'ours', isResolved: false, viewerCanResolve: false, comments }];
    return Response.json({ data: { repository: { pullRequest: { headRefOid: head, reviewThreads: { nodes, pageInfo: { hasNextPage: false } } } } } });
  });
  await syncPublishedThreads(job, 2);
  complete = true;
  await syncPublishedThreads(job, 1);
  await assert.rejects(syncPublishedThreads(job, 2), /Contents write/);
  assert.equal(minted, 0);
  grant = 'write';
  await assert.rejects(syncPublishedThreads(job, 2), /API request failed/);
  assert.equal(writes, 0);
  denied = false;
  job.env.push({ name: 'OCR_MANUAL_REVIEW', value: 'true' });
  assert.equal((await syncPublishedThreads(job, 2)).resolved, 1);
  assert.equal(minted, 2);
  assert.equal(writes, 1);
});
