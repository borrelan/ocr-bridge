import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { KubernetesRunner, buildKubernetesJob } from './kubernetes-runner.mjs';
import {
  verifySignature,
  verifyGiteaSignature,
  parseCommand,
  buildJob, buildReviewJob,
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

const target = { provider: 'github', repo: 'Owner/Repo', pr: 7 };
const cancellationInput = () => buildReviewJob({ ...target, base: 'main', head: 'abcdef1'.padEnd(40, '0') });
function cancellableJob(manual = false) {
  const input = cancellationInput();
  const name = 'ocr-owner-repo-7-abcdef1' + (manual ? '-manual' : '');
  if (manual) input.env.push({ name: 'OCR_MANUAL_REVIEW', value: 'true' });
  const job = buildKubernetesJob({ ...input, name }, { namespace: 'ocr', jobImage: 'fixture' });
  Object.assign(job.metadata, { uid: 'original-uid', resourceVersion: '42' });
  return job;
}

test('Kubernetes enqueue and inFlight isolate requests and allow completed manual retries', async () => {
  const cfg = { runner: 'kubernetes', namespace: 'ocr', jobImage: 'fixture' };
  const args = { ...target, cfg, base: 'main', head: 'a'.repeat(40), now: 123 };
  const runner = new KubernetesRunner(cfg, async () => ({ GIT_TOKEN: 'launch' }));
  const jobs = new Map();
  runner.request = async (suffix, options = {}) => {
    if (options.method === 'POST') {
      const job = JSON.parse(options.body);
      const { name } = job.metadata;
      if (jobs.has(name)) return { alreadyExists: true };
      Object.assign(job.metadata, { uid: name, resourceVersion: '1' });
      jobs.set(name, job);
      return {};
    }
    if (options.method === 'DELETE') { jobs.delete(suffix.slice(1)); return {}; }
    return suffix.startsWith('?') ? { items: [...jobs.values()] } : jobs.get(suffix.slice(1));
  };
  const active = input => runner.inFlight(input.repo, input.pr, input.head, input);
  const submit = input => runner.enqueue(buildReviewJob(input));
  for (const change of [{}, { head: 'a'.repeat(39) + 'b' }, { provider: 'gitea' }, { base: 'next' },
    { repo: 'owner/other' }, { pr: 8 }, { manual: true, instruction: 'focus' }, { manual: true, forceFull: true }]) {
    const input = { ...args, ...change };
    assert.equal(await active(input), false);
    const { name, created } = await submit(input);
    assert.equal(created, true);
    assert.equal(name, buildJob(input).metadata.name);
    assert.equal(name, buildReviewJob(input).name);
    const env = jobs.get(name).spec.template.spec.containers[0].env;
    assert.equal(env.find(e => e.name === 'OCR_JOB_NAME').value, name);
    assert.equal(env.find(e => e.name === 'GIT_TOKEN').value, 'launch');
    assert.equal(await active(input), true);
  }
  assert.equal(await active({ ...args, manual: true }), true);
  const long = { ...args, repo: 'owner/' + 'r'.repeat(70), pr: Number.MAX_SAFE_INTEGER };
  const manual = await submit({ ...long, manual: true, now: Number.MAX_SAFE_INTEGER });
  assert.ok(manual.created && manual.name.length <= 63);
  assert.deepEqual(await submit(long), { name: manual.name, created: false });
  assert.deepEqual(await runner.cancelPR(long), { cancelled: 1 });
  const tampered = buildReviewJob(args);
  tampered.env.push({ name: 'OCR_INSTRUCTION', value: 'different' });
  await assert.rejects(runner.enqueue(tampered), { code: 'invalid_job_identity' });
  const full = { ...args, manual: true, forceFull: true, now: 124 };
  const duplicate = await submit(full);
  assert.equal(duplicate.created, false);
  jobs.get(duplicate.name).status = { succeeded: 1 };
  assert.equal(await active(full), false);
  const retry = await submit(full);
  assert.equal(retry.created, true);
  assert.notEqual(retry.name, duplicate.name);
  assert.deepEqual(await runner.cancelPR(target), { cancelled: 5 });
  assert.equal(jobs.size, 4);
});

test('legacy Jobs require exact request ownership and cannot mask a full review', async () => {
  const runner = new KubernetesRunner({});
  const legacy = cancellableJob();
  const env = legacy.spec.template.spec.containers[0].env;
  env.splice(env.findIndex(e => e.name === 'OCR_JOB_NAME'), 1);
  runner.request = async (suffix, options = {}) => {
    assert.equal(options.method, undefined);
    return suffix.startsWith('?') ? { items: [legacy] } : legacy;
  };
  const { repo, pr, head } = cancellationInput();
  const request = { provider: 'github', base: 'main', manual: true };
  assert.equal(await runner.inFlight(repo, pr, head, request), true);
  assert.equal(await runner.inFlight(repo, pr, head, { ...request, forceFull: true }), false);
  assert.equal(await runner.inFlight(repo, pr, head.slice(0, -1) + '1', request), false);
  legacy.metadata.name = 'ocr-owner-repo-7-9999999';
  assert.equal(await runner.inFlight(repo, pr, head, request), false);
  assert.deepEqual(await runner.cancelPR(target), { cancelled: 0 });
});

test('Kubernetes cancelPR checks exact ownership, paginates, and fences native deletion', async () => {
  const runner = new KubernetesRunner({ namespace: 'ocr' }, async () => ({}));
  const first = cancellableJob(), second = cancellableJob(true);
  second.metadata.uid = 'second-uid';
  const requests = [];
  runner.request = async (suffix, options = {}) => {
    requests.push({ suffix, ...options });
    if (options.method === 'DELETE') return {};
    const query = new URLSearchParams(suffix.slice(1));
    assert.equal(query.get('labelSelector'), 'app.kubernetes.io/name=ocr-job,ocr/repo=owner-repo,ocr/pr=7');
    return query.has('continue') ? { items: [second], metadata: {} }
      : { items: [first], metadata: { continue: 'next/+ token' } };
  };
  assert.deepEqual(await runner.cancelPR({ ...target, repo: 'owner/repo' }), { cancelled: 2 });
  const deletes = requests.filter(r => r.method === 'DELETE');
  assert.equal(deletes.length, 2);
  assert.deepEqual(JSON.parse(deletes[0].body), { propagationPolicy: 'Foreground',
    preconditions: { uid: 'original-uid', resourceVersion: '42' } });
  assert.equal(new URLSearchParams(requests.filter(r => !r.method)[1].suffix.slice(1)).get('continue'), 'next/+ token');
});

test('Kubernetes cancelPR skips untrusted labels, collisions, ambiguous env, and terminal Jobs', async () => {
  const mutations = [
    j => { j.metadata.namespace = 'foreign'; }, j => { j.metadata.name = 'foreign-job'; },
    j => { j.metadata.labels['app.kubernetes.io/name'] = 'foreign'; },
    j => { j.metadata.labels['ocr/repo'] = 'foreign'; }, j => { j.metadata.labels['ocr/pr'] = '8'; },
    j => { j.metadata.deletionTimestamp = new Date().toISOString(); },
    j => { j.status = { succeeded: 1 }; }, j => { j.status = { failed: 1 }; },
    j => { j.status = { conditions: [{ type: 'Complete', status: 'True' }] }; },
    j => { delete j.metadata.uid; }, j => { delete j.metadata.resourceVersion; },
    j => { j.spec.template.spec.containers.push({ name: 'sidecar' }); },
    j => { j.spec.template.spec.containers[0].name = 'foreign'; },
    j => { j.spec.template.spec.containers[0].env.find(e => e.name === 'REPO').value = 'Owner_Repo/Collision'; },
    j => { j.spec.template.spec.containers[0].env.find(e => e.name === 'PR_NUMBER').value = '07'; },
    j => { j.spec.template.spec.containers[0].env.find(e => e.name === 'GIT_PROVIDER').value = 'gitea'; },
    ...['REPO', 'PR_NUMBER', 'GIT_PROVIDER'].map(name => j => {
      j.spec.template.spec.containers[0].env.push({ name, value: 'duplicate' });
    }),
    j => { j.spec.template.spec.containers[0].env[0].valueFrom = { secretKeyRef: { name: 'foreign' } }; },
  ];
  const items = mutations.map(mutate => { const j = cancellableJob(); mutate(j); return j; });
  const runner = new KubernetesRunner({ namespace: 'ocr' });
  runner.request = async (_, options = {}) => {
    assert.notEqual(options.method, 'DELETE'); return { items, metadata: {} };
  };
  assert.deepEqual(await runner.cancelPR(target), { cancelled: 0 });
  for (const input of [{ ...target, provider: 'unknown' }, { ...target, repo: '../escape' },
    { ...target, pr: 0 }, { ...target, pr: Number.MAX_SAFE_INTEGER + 1 }, { ...target, pr: '7' }, null, undefined]) {
    await assert.rejects(runner.cancelPR(input), { code: 'invalid_pr_target' });
  }
});

test('Kubernetes DELETE 404 is idempotent; conflict fences a replacement without retry', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-kube-cancel-'));
  const tokenPath = path.join(dir, 'token'); fs.writeFileSync(tokenPath, 'fixture-token');
  let code = 404, deletes = 0;
  const server = http.createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'DELETE') {
      deletes++;
      assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { propagationPolicy: 'Foreground',
        preconditions: { uid: 'original-uid', resourceVersion: '42' } });
      res.writeHead(code); res.end('{}');
    } else res.end(JSON.stringify({ items: [cancellableJob()], metadata: {} }));
  });
  t.after(() => { server.close(); server.closeAllConnections(); fs.rmSync(dir, { recursive: true, force: true }); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const runner = new KubernetesRunner({ namespace: 'ocr', kubernetesTokenPath: tokenPath,
    k8s: `http://127.0.0.1:${server.address().port}` });
  assert.deepEqual(await runner.cancelPR(target), { cancelled: 0 });
  assert.deepEqual(await runner.cancelPR(target), { cancelled: 0 });
  code = 409;
  await assert.rejects(runner.cancelPR(target), { status: 409 });
  assert.equal(deletes, 3, 'conflict must not trigger an unfenced retry');
  code = 404;
  assert.deepEqual(await runner.cancelPR(target), { cancelled: 0 }, 'failed operation must not poison later cancellation');
});

test('Kubernetes refuses malformed lists and repeated continuation tokens', async () => {
  const runner = new KubernetesRunner({ namespace: 'ocr' });
  for (const page of [null, {}, { items: [] , metadata: { continue: 12 } }]) {
    runner.request = async () => page;
    await assert.rejects(runner.cancelPR(target), { code: 'kubernetes_list_invalid' });
  }
  let requests = 0;
  runner.request = async () => { requests++; return { items: [], metadata: { continue: 'repeated' } }; };
  await assert.rejects(runner.cancelPR(target), { code: 'kubernetes_list_invalid' });
  assert.equal(requests, 2);
});

test('Kubernetes serializes same-PR enqueue/cancel and closed preflight never POSTs', async () => {
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const calls = [];
  const runner = new KubernetesRunner({ namespace: 'ocr' }, async () => { entered(); await gate; return {}; });
  runner.request = async (_, options = {}) => {
    calls.push(options.method || 'GET');
    return options.method === 'POST' ? {} : { items: [], metadata: {} };
  };
  const enqueue = runner.enqueue(cancellationInput()); await started;
  const cancel = runner.cancelPR({ ...target, repo: 'owner/repo' });
  await Promise.resolve(); assert.deepEqual(calls, []);
  release(); await enqueue; await cancel;
  assert.deepEqual(calls, ['GET', 'POST', 'GET']);
  runner.resolveEnv = async () => { throw Object.assign(new Error('closed'), { code: 'pr_closed' }); };
  const closed = await runner.enqueue(cancellationInput());
  assert.deepEqual(closed, { created: false, name: cancellationInput().name, cancelled: true });
  assert.deepEqual(calls, ['GET', 'POST', 'GET']);
});

test('Kubernetes cancellation-first fencing prevents queued closed enqueue from posting', async () => {
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  let resolutions = 0, posts = 0;
  const runner = new KubernetesRunner({ namespace: 'ocr' }, async () => {
    resolutions++;
    throw Object.assign(new Error('closed'), { code: 'pr_closed' });
  });
  runner.request = async (_, options = {}) => {
    if (options.method === 'POST') posts++;
    entered(); await gate; return { items: [], metadata: {} };
  };
  const cancel = runner.cancelPR(target); await started;
  const enqueue = runner.enqueue(cancellationInput());
  await Promise.resolve(); assert.equal(resolutions, 0);
  release(); await cancel;
  assert.equal((await enqueue).cancelled, true);
  assert.equal(resolutions, 1); assert.equal(posts, 0);
});

test('Kubernetes confirms current closed authority only after acquiring the same-PR chain', async () => {
  let release, entered, closed = true, confirmations = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const methods = [];
  const runner = new KubernetesRunner({ namespace: 'ocr' }, async () => { entered(); await gate; return {}; });
  runner.request = async (_, options = {}) => {
    methods.push(options.method || 'GET');
    return options.method === 'POST' ? {} : { items: [], metadata: {} };
  };
  const enqueue = runner.enqueue(cancellationInput()); await started;
  const cancel = runner.cancelPR(target, async () => { confirmations++; return closed; });
  await Promise.resolve();
  assert.equal(confirmations, 0, 'authority must not be checked before the queued operation settles');
  closed = false; release(); await enqueue;
  assert.deepEqual(await cancel, { cancelled: 0 });
  assert.equal(confirmations, 1);
  assert.deepEqual(methods, ['GET', 'POST'], 'reopened PR must cause no cancellation list or deletion');
});

test('Kubernetes rejects invalid or unknown cancellation confirmation before any native mutation', async () => {
  const runner = new KubernetesRunner({ namespace: 'ocr' });
  runner.request = async () => assert.fail('confirmation failure must not list or delete Jobs');
  for (const confirm of [null, true, {}, 'closed']) {
    await assert.rejects(runner.cancelPR(target, confirm), { code: 'invalid_pr_confirmation' });
  }
  const unavailable = Object.assign(new Error('provider unavailable'), { code: 'pr_state_unavailable' });
  await assert.rejects(runner.cancelPR(target, async () => { throw unavailable; }), unavailable);
  assert.deepEqual(await runner.cancelPR(target, async () => false), { cancelled: 0 });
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
  assert.match(webhook.metadata.name, /^ocr-o-r-7-[a-f0-9]{24}$/);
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
  assert.match(manual.metadata.name, /^ocr-o-r-7-[a-f0-9]{24}-rs$/);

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

test('gitea webhook -> Job (pull_request_sync + issue_comment gating)', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-gitea-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
      return json(200, { state: 'open', number: 9, title: 'fix: gitea hook', base: { ref: 'main' }, head: { sha: 'beef1234'.padEnd(40, '0') }, body: 'Closes #8' });
    }
    return json(404, { message: 'not found' });
  });
  const k8s = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: jobs }));
      return;
    }
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const job = JSON.parse(body);
      Object.assign(job.metadata, { uid: job.metadata.name, resourceVersion: '1' });
      jobs.push(job);
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
  });
  t.after(() => {
    for (const server of [gitea, k8s]) { server.close(); server.closeAllConnections(); }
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
  t.after(() => { receiver.close(); receiver.closeAllConnections(); });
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
  for (const body of ['/review', '/review --full', '/review --full']) {
    const response = await send('issue_comment', {
      action: 'created', is_pull: true, issue: { number: 9 },
      repository: { full_name: 'acme/widgets' }, comment: { body, user: { login: 'alice' } },
    });
    assert.equal(response.status, 202);
  }
  assert.equal(jobs.length, 2, 'plain review joins sync and duplicate full review joins manual');
  assert.match(jobs[0].metadata.name, /^ocr-acme-widgets-9-[a-f0-9]{24}$/);
  const env = Object.fromEntries(
    jobs[1].spec.template.spec.containers[0].env.map((item) => [item.name, item.value]),
  );
  assert.equal(env.OCR_FORCE_FULL, 'true');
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

test('webhook -> Job end to end (mock GitHub + mock Kubernetes)', async t => {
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
      if (req.url.endsWith('/pulls/7')) return json(200, { state: 'open', number: 7,
        base: { ref: 'main' }, head: { sha: 'abcdef1234'.padEnd(40, '0') } });
      return json(404, { message: 'not found' });
    });
  });
  const k8s = http.createServer((req, res) => {
    if (req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ items: [] }));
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
  t.after(() => {
    for (const server of [receiver, github, k8s]) { server.close(); server.closeAllConnections(); }
    fs.rmSync(dir, { recursive: true, force: true });
  });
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
  assert.match(job.metadata.name, /^ocr-o-r-7-[a-f0-9]{24}$/);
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
