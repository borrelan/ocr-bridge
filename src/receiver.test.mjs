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
    if (enqueueFails) throw new Error('unavailable'); events.push(['durable']); return { created: true, name: job.name };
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
    if (page === 1) return res.end(JSON.stringify(Array.from({ length: 100 }, () => human)));
    if (mode === 'broken') { res.statusCode = 503; return res.end('{}'); }
    return res.end(JSON.stringify([owned]));
  });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(() => { api.closeAllConnections(); api.close(); });
  const cfg = { gh: `http://127.0.0.1:${api.address().port}`, appId: 7, botLogin: 'reviewer[bot]' };
  assert.equal(await lastCheckpoint(cfg, 'github', 'fixture-token', 'o/r', 1), null);
  mode = 'owned'; pages.length = 0;
  assert.deepEqual(await lastCheckpoint(cfg, 'github', 'fixture-token', 'o/r', 1), { head, base });
  assert.deepEqual(pages, [1, 2]);
  mode = 'broken';
  assert.equal(await lastCheckpoint(cfg, 'github', 'fixture-token', 'o/r', 1), null);
});

test('Kubernetes adapter owns update protection and refuses job or credential overrides', () => {
  const input = { name: 'ocr-fixture', repo: 'owner/repo', pr: 7, head: 'a'.repeat(40),
    env: [{ name: 'OCR_NO_UPDATE', value: '0' }, { name: 'OCR_MANUAL_REVIEW', value: 'true' }, { name: 'OCR_JOB_DEADLINE_AT', value: '0' }] };
  const before = Date.now();
  const built = buildKubernetesJob(input, { jobImage: 'review:test', deadlineSeconds: 120 }, { OCR_NO_UPDATE: '0', GIT_TOKEN: 'fixture', OCR_JOB_DEADLINE_AT: '0' });
  const env = built.spec.template.spec.containers[0].env;
  assert.deepEqual(env.filter(item => item.name === 'OCR_NO_UPDATE'), [{ name: 'OCR_NO_UPDATE', value: '1' }]);
  assert.equal(env.some(item => item.name === 'OCR_MANUAL_REVIEW'), false);
  const deadlines = env.filter(item => item.name === 'OCR_JOB_DEADLINE_AT');
  assert.equal(deadlines.length, 1);
  assert.ok(Number(deadlines[0].value) >= before + 120000 && Number(deadlines[0].value) <= Date.now() + 120000);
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
      return json(200, { number: 9, title: 'fix: gitea hook', base: { ref: 'main' }, head: { sha: 'beef1234'.padEnd(40, '0') }, body: 'Closes #8' });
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
    OCR_EFFORT: 'high',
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
