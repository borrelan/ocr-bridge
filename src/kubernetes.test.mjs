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
  buildJob,
  buildBackground,
  BACKGROUND_LIMIT,
  parseCheckpoint,
  slug,
  renderMetrics,
  resetMetrics,
  resetSecrets,
  createServer,
  parseGithubApp,
} from './receiver.mjs';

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
  assert.equal(webhook.metadata.name, 'ocr-o-r-7-abcdef1');
  assert.equal(webhook.metadata.namespace, 'ocr');
  assert.equal(webhook.spec.backoffLimit, 0);

  const manual = buildJob({
    ...base,
    manual: true,
    instruction: 'focus',
    prTitle: 'feat: tighten review',
    prBody: 'Closes #1',
    now: 1000,
  });
  assert.match(manual.metadata.name, /^ocr-o-r-7-abcdef1-/);

  const env = Object.fromEntries(
    manual.spec.template.spec.containers[0].env.map((item) => [item.name, item.value]),
  );
  assert.equal(env.OCR_INSTRUCTION, 'focus');
  assert.equal(env.OCR_BACKGROUND, 'feat: tighten review\n\nCloses #1');
  assert.equal(env.OCR_LLM_FALLBACK_MODEL, 'openai/GLM-5.3-Flash');
  assert.equal(env.OCR_MAX_NITS, '3');
  assert.equal(env.OCR_INCREMENTAL, 'true');
  assert.equal(env.OCR_INCLUDE, '**/*.gd');
  assert.equal(env.OCR_NO_UPDATE, '1');
  const tokenRef = manual.spec.template.spec.containers[0].env
    .find((item) => item.name === 'OCR_LLM_TOKEN');
  assert.deepEqual(tokenRef.valueFrom.secretKeyRef, { name: 'ocr-llm', key: 'token' });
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
    job.spec.template.spec.containers[0].env.map((item) => [item.name, item.value]),
  );
  assert.equal(env.GIT_PROVIDER, 'gitea');
  assert.equal(env.GIT_SCHEME, 'http');
  assert.equal(env.GIT_HOST, 'gitea-http.gitea.svc.cluster.local:3000');
  assert.equal(env.GIT_AUTH_USER, 'oauth2');
  assert.equal(env.GITEA_API_URL, cfg.giteaApiUrl);
  assert.equal(env.GITEA_BOT_LOGIN, 'alice');
  assert.equal(env.GIT_TOKEN, 'pat');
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
    if (req.url === '/api/v1/user') return json(200, { login: 'alice' });
    if (req.url.includes('/pulls/9')) {
      return json(200, { number: 9, title: 'fix: gitea hook', base: { ref: 'main' }, head: { sha: 'beef1234'.padEnd(40, '0') }, body: 'Closes #8' });
    }
    return json(404, { message: 'not found' });
  });
  const k8s = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"message":"not found"}');
      return;
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      jobs.push(JSON.parse(body));
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => gitea.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => k8s.listen(0, '127.0.0.1', resolve));

  Object.assign(process.env, {
    GITEA_API_URL: `http://127.0.0.1:${gitea.address().port}/api/v1`,
    GITEA_TOKEN: 'pat',
    GITEA_WEBHOOK_SECRET: 'gwhsec',
    GITEA_BOT_LOGIN: '',
    OCR_PROVIDERS: 'github,gitea',
    KUBERNETES_API_URL: `http://127.0.0.1:${k8s.address().port}`,
    KUBERNETES_TOKEN_PATH: tokenPath,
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

  const receiver = createServer();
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
  k8s.close();

  assert.equal(jobs.length, 2, 'one sync job + one trusted manual job');
  assert.equal(jobs[0].metadata.name, 'ocr-acme-widgets-9-beef123');
  const env = Object.fromEntries(
    jobs[1].spec.template.spec.containers[0].env.map((item) => [item.name, item.value]),
  );
  assert.equal(env.GIT_PROVIDER, 'gitea');
  assert.equal(env.GIT_TOKEN, 'pat');
  assert.equal(env.GITEA_BOT_LOGIN, 'alice', 'optional login resolved from authenticated provider');
  assert.equal(env.OCR_BACKGROUND, 'fix: gitea hook\n\nCloses #8');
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
    withCheckpoint.spec.template.spec.containers[0].env.map((item) => [item.name, item.value]),
  );
  assert.equal(env.CHECKPOINT_SHA, 'abc1234');
  assert.equal(env.CHECKPOINT_BASE_SHA, 'def5678');

  const plain = buildJob({ repo: 'o/r', pr: 1, base: 'main', head: 'abcdef1234'.padEnd(40, '0'), token: 't', cfg });
  const names = plain.spec.template.spec.containers[0].env.map((item) => item.name);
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
      job.spec.template.spec.containers[0].env.map((item) => [item.name, item.value]),
    );
    for (const [key, value] of Object.entries(keys)) assert.equal(env[key], value);
  } finally {
    for (const key of Object.keys(keys)) delete process.env[key];
  }

  const plain = buildJob({ repo: 'o/r', pr: 1, base: 'main', head: 'abcdef1234'.padEnd(40, '0'), token: 't', cfg });
  const names = plain.spec.template.spec.containers[0].env.map((item) => item.name);
  for (const key of Object.keys(keys)) assert.ok(!names.includes(key), `${key} must be absent`);
});

test('webhook -> Job end to end (mock GitHub + mock Kubernetes)', async () => {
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
  const k8s = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"message":"not found"}');
      return;
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      jobs.push(JSON.parse(body));
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  await new Promise((resolve) => github.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => k8s.listen(0, '127.0.0.1', resolve));

  Object.assign(process.env, {
    GITHUB_APP_ID: '1',
    GITHUB_WEBHOOK_SECRET: 'whsec',
    GITHUB_APP_PRIVATE_KEY_PATH: keyPath,
    GITHUB_API_URL: `http://127.0.0.1:${github.address().port}`,
    KUBERNETES_API_URL: `http://127.0.0.1:${k8s.address().port}`,
    KUBERNETES_TOKEN_PATH: tokenPath,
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

  const receiver = createServer();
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
  k8s.close();

  assert.equal(jobs.length, 1, 'created exactly one Job');
  const job = jobs[0];
  assert.equal(job.metadata.name, 'ocr-o-r-7-abcdef1');
  const env = Object.fromEntries(
    job.spec.template.spec.containers[0].env.map((item) => [item.name, item.value]),
  );
  assert.equal(env.GIT_TOKEN, 'inst-token');
  assert.equal(env.REPO, 'o/r');
  assert.equal(env.PR_NUMBER, '7');
  assert.equal(env.BASE_REF, 'main');
  assert.equal(env.HEAD_SHA, 'abcdef1234'.padEnd(40, '0'));
  assert.equal(env.OCR_BACKGROUND, 'Fix the thing\n\nCloses #1');
});
