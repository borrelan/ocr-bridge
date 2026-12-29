import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn, fork } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { LocalRunner } from './local-runner.mjs';
import { buildReviewJob } from './receiver.mjs';

const HEAD = 'a'.repeat(40);
// The fixture runs as the invoking CI user, without privileges to chown to a
// different UID. Root-only permission probes explicitly select another worker.
const workerIdentity = { uid: process.getuid() || 967, gid: process.getgid() || 967 };
const credentials = { GIT_TOKEN: 'git-test-private/123', OCR_LLM_TOKEN: 'llm-test-private/456' };
const job = (name, extra = {}) => ({
  name, repo: 'owner/repo', pr: 7, head: HEAD,
  env: [{ name: 'BASE_REF', value: 'main' }, { name: 'OCR_BACKGROUND', value: 'Title\n\nBody' }],
  ...extra,
});

// An actual executable models Docker's private container store and exit/wait
// protocol. The runner sees processes and files, not mocked scheduler methods.
const fakeDocker = `#!${process.execPath} --
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
const root = process.env.FAKE_DOCKER_ROOT;
const args = process.argv.slice(2);
const [command] = args;
const event = (type, data = {}) => fs.appendFileSync(path.join(root, 'events'), JSON.stringify({ type, args, pid: process.pid, ...data }) + '\\n');
const files = () => fs.readdirSync(root).filter(n => n.endsWith('.container'));
const read = file => JSON.parse(fs.readFileSync(file));
const lookup = key => files().map(n => path.join(root, n)).find(f => { const c = read(f); return c.Id === key || c.Name === key; });
const write = (file, c) => { fs.writeFileSync(file + '.new', JSON.stringify(c)); fs.renameSync(file + '.new', file); };
const fail = text => { process.stderr.write(text); process.exit(1); };
event(command);
if (command === 'ps' && args.some(a => a.startsWith('label=ocr-bridge.collect='))) process.exit(0);
if (command === 'create') {
  const hold = args.find(value => value.startsWith('FAKE_CREATE_HOLD_MS='));
  if (hold) await new Promise(resolve => setTimeout(resolve, Number(hold.split('=')[1])));
  const name = args[args.indexOf('--name') + 1];
  if (lookup(name)) fail('Conflict: container name in use');
  event('create-stdin', { isFifo: fs.fstatSync(0).isFIFO() });
  const env = fs.readFileSync(0, 'utf8').trim().split('\\n').filter(Boolean);
  const labels = {};
  for (let i = 1; i < args.length; i++) {
    if (args[i] === '--env') env.push(args[++i]);
    else if (args[i] === '--label') { const v = args[++i]; const n = v.indexOf('='); labels[v.slice(0,n)] = v.slice(n+1); }
  }
  const c = { Name: name, Id: crypto.createHash('sha256').update(name).digest('hex'),
    State: { Running: false, Status: 'created', ExitCode: 0 }, Config: { Env: env, Labels: labels } };
  write(path.join(root, name + '.container'), c);
  process.stdout.write(c.Id + '\\n');
} else {
  const file = lookup(args.at(-1));
  if (!file) fail('Error: No such container: missing');
  const c = read(file);
  const env = Object.fromEntries(c.Config.Env.map(v => { const n = v.indexOf('='); return [v.slice(0,n), v.slice(n+1)]; }));
  if (command === 'inspect') {
    process.stdout.write([c.State, c.Config.Labels, c.Id, c.Config.Env].map(v => JSON.stringify(v)).join('\\n') + '\\n');
  } else if (command === 'start') {
    if (env.FAKE_START_FAIL === '1') fail('start failed');
    c.State = { Running: true, Status: 'running', ExitCode: 0 }; write(file, c);
    const running = files().map(n => read(path.join(root,n))).filter(v => v.State.Running).length;
    event('running', { running });
  }
  if (command === 'start' || command === 'attach') {
    process.stdout.write('review output ' + env.GIT_TOKEN?.slice(0, 5));
    await new Promise(resolve => setTimeout(resolve, 5));
    const destination = env.FAKE_SPLIT_STREAMS === '1' ? process.stderr : process.stdout;
    destination.write((env.GIT_TOKEN?.slice(5) || '') + '\\n' + encodeURIComponent(env.OCR_LLM_TOKEN || '') + '\\n');
    process.stderr.write(env.OCR_LLM_TOKEN || '');
    if (env.FAKE_LARGE_LOG === '1') process.stdout.write('z'.repeat(9 * 1024 * 1024));
    if (!c.State.Running) process.stdout.write(String(c.State.ExitCode) + '\\n');
    else {
      const finish = () => {
        const current = read(file);
        if (current.State.Running) {
          current.State = { Running: false, Status: 'exited', ExitCode: Number(env.FAKE_EXIT || 0) };
          write(file, current);
        }
        process.stdout.write(String(current.State.ExitCode) + '\\n');
        watcher.close(); clearTimeout(timer);
      };
      const watcher = fs.watch(root, () => { if (fs.existsSync(file) && !read(file).State.Running) finish(); });
      const timer = setTimeout(finish, Number(env.FAKE_HOLD_MS || 40));
    }
  } else if (command === 'stop' || command === 'kill') {
    const stateFile = path.join(root, '..', 'nfs/state/jobs', c.Config.Labels['ocr-bridge.job'] + '.json');
    event('termination-intent', { cancelReason: JSON.parse(fs.readFileSync(stateFile)).cancelReason });
    if (!(command === 'stop' && env.FAKE_IGNORE_STOP === '1')) {
      c.State = { Running: false, Status: 'exited', ExitCode: command === 'stop' ? 143 : 137 }; write(file, c);
    }
  } else if (command === 'rm') fs.unlinkSync(file);
  else if (!['inspect', 'start'].includes(command)) fail('unsupported command');
}
`;

async function fixture(t, options = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-local-runner-'));
  const root = path.join(dir, 'nfs');
  const daemon = path.join(dir, 'private-docker');
  await fs.mkdir(root); await fs.mkdir(daemon);
  const docker = path.join(dir, 'docker.mjs');
  await fs.writeFile(docker, fakeDocker, { mode: 0o700 });
  const runners = [], children = [];
  const make = (overrides = {}) => {
    const runner = new LocalRunner({ root, image: 'review:test', docker, requireNfs: false, ...workerIdentity,
      resolveEnv: async () => ({ ...credentials }),
      spawn: (file, args, opts) => spawn(file, args, { ...opts, env: { ...process.env, ...opts.env, FAKE_DOCKER_ROOT: daemon } }),
      ...options, ...overrides });
    runners.push(runner); return runner;
  };
  t.after(async () => {
    for (const child of children) if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await exited;
    }
    await Promise.allSettled(runners.map(r => r.close()));
    await fs.rm(dir, { recursive: true, force: true });
  });
  const read = async name => JSON.parse(await fs.readFile(path.join(root, 'state/jobs', name + '.json'), 'utf8'));
  const events = async () => (await fs.readFile(path.join(daemon, 'events'), 'utf8').catch(() => '')).trim().split('\n').filter(Boolean).map(JSON.parse);
  return { dir, root, daemon, docker, make, read, events, children };
}

async function until(probe, message = 'observable condition', ms = 6000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await probe();
    if (value) return value;
    await delay(10);
  }
  assert.fail('Timed out waiting for ' + message);
}
const settled = (f, name) => until(async () => {
  const record = await f.read(name);
  return ['succeeded', 'failed', 'ambiguous'].includes(record.status) && !record.cleanupPending && record;
}, name + ' terminal metadata');

test('receiver-generated Docker jobs preserve runtime-owned update protection', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  const input = buildReviewJob({ repo: 'owner/repo', pr: 7, base: 'main', head: HEAD, manual: true,
    cfg: { runner: 'docker', llmUrl: 'https://gateway.example.test/v1', llmModel: 'code-review',
      concurrency: '2', maxNits: '3', incremental: 'true', language: 'English' } });
  assert.equal((await runner.enqueue(input)).created, true);
  assert.equal((await settled(f, input.name)).status, 'succeeded');
  assert.equal((await f.read(input.name)).job.env.some(item => item.name === 'OCR_NO_UPDATE'), false);
  const args = (await f.events()).find(event => event.type === 'create').args;
  assert.equal(args.filter(value => value === 'OCR_NO_UPDATE=1').length, 1);
  assert.equal(args.filter(value => value === 'OCR_JOB_NAME=' + input.name).length, 1);
  assert.deepEqual(args.filter(value => value.startsWith('OCR_PUBLICATION_SERIALIZED=')), ['OCR_PUBLICATION_SERIALIZED=1']);
  const starts = args.filter(value => value.startsWith('OCR_JOB_STARTED_AT='));
  assert.deepEqual(starts, ['OCR_JOB_STARTED_AT=' + Date.parse((await f.read(input.name)).startedAt)]);
  assert.match(starts[0], /^OCR_JOB_STARTED_AT=[0-9]+$/);
  assert.equal((await f.read(input.name)).job.env.some(item => item.name === 'OCR_JOB_STARTED_AT'), false);
  const deadlines = args.filter(value => value.startsWith('OCR_JOB_DEADLINE_AT='));
  assert.equal(deadlines.length, 1);
  assert.equal(Number(deadlines[0].split('=')[1]), Date.parse((await f.read(input.name)).startedAt) + runner.deadlineSeconds * 1000);
  await assert.rejects(runner.enqueue(job('ocr-forged-deadline', { env: [{ name: 'OCR_JOB_DEADLINE_AT', value: '0' }] })), { code: 'reserved_env' });
  await assert.rejects(runner.enqueue(job('ocr-forged-name', { env: [{ name: 'OCR_JOB_NAME', value: 'foreign' }] })), { code: 'reserved_env' });
  await assert.rejects(runner.enqueue(job('ocr-forged-start', { env: [{ name: 'OCR_JOB_STARTED_AT', value: '1' }] })), { code: 'reserved_env' });
  await assert.rejects(runner.enqueue(job('ocr-forged-serial', { env: [{ name: 'OCR_PUBLICATION_SERIALIZED', value: '1' }] })), { code: 'reserved_env' });
});

test('parallel Docker workers cannot claim serialized publication', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make({ maxRunning: 2 }); await runner.init();
  await runner.enqueue(job('ocr-parallel-publication'));
  assert.equal((await settled(f, 'ocr-parallel-publication')).status, 'succeeded');
  const args = (await f.events()).find(event => event.type === 'create').args;
  assert.deepEqual(args.filter(value => value.startsWith('OCR_PUBLICATION_SERIALIZED=')), ['OCR_PUBLICATION_SERIALIZED=0']);
});

test('credential binding inspects exact active Docker ownership without minting or persisting tokens', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const initial = f.make(); await initial.init(); await initial.close();
  const name = 'OCR-Binding-'; // Both forms are admitted by the existing Docker job identity contract.
  await seed(f, name, { running: true });
  const file = path.join(f.daemon, 'ocrjob-' + name + '.container');
  const native = JSON.parse(await fs.readFile(file, 'utf8'));
  const save = async container => {
    await fs.writeFile(file + '.binding', JSON.stringify(container)); await fs.rename(file + '.binding', file);
  };
  native.Config.Env.push('REPO=owner/repo', 'GIT_PROVIDER=github',
    'OCR_JOB_DEADLINE_AT=' + (Date.now() + 86400000), 'FAKE_HOLD_MS=60000');
  // Recovered pre-upgrade containers lack the runtime job name and generation.
  assert.equal(native.Config.Env.some(value => value.startsWith('OCR_JOB_STARTED_AT=')), false);
  await save(native);
  const durable = await f.read(name); durable.containerId = native.Id;
  await fs.writeFile(path.join(f.root, 'state/jobs', name + '.json'), JSON.stringify(durable));
  const runner = f.make({ deadlineSeconds: 86400, resolveEnv: () => assert.fail('recovery/binding must not mint') });
  await runner.init();
  const expected = { repo: 'owner/repo', provider: 'github', launchToken: credentials.GIT_TOKEN };
  assert.deepEqual(await runner.credentialBinding(name), expected);
  native.Config.Env.push('OCR_JOB_NAME=' + name);
  await save(native);
  assert.deepEqual(await runner.credentialBinding(name), expected);
  for (const mutate of [
    c => { c.Config.Labels['ocr-bridge.root'] = 'foreign'; },
    c => { c.Config.Labels['ocr-bridge.job'] = 'foreign'; },
    c => { c.Config.Labels['ocr-bridge.run'] = 'foreign'; },
    c => { c.Id = 'f'.repeat(64); },
    c => { c.Config.Env.push('GIT_TOKEN=ambiguous'); },
    c => { c.Config.Env = c.Config.Env.map(value => value.startsWith('REPO=') ? 'REPO=foreign/repo' : value); },
    c => { c.Config.Env = c.Config.Env.map(value => value.startsWith('OCR_JOB_NAME=') ? 'OCR_JOB_NAME=foreign' : value); },
    c => { c.Config.Env = c.Config.Env.map(value => value.startsWith('OCR_JOB_DEADLINE_AT=') ? 'OCR_JOB_DEADLINE_AT=1' : value); },
  ]) {
    const changed = structuredClone(native); mutate(changed);
    await save(changed);
    assert.equal(await runner.credentialBinding(name), null);
    await save(native);
  }
  assert.equal(await runner.credentialBinding('ocr-unadmitted'), null);
  assert.equal(await runner.credentialBinding('../escape'), null);
  const record = runner.records.get(name);
  record.status = 'queued'; assert.equal(await runner.credentialBinding(name), null);
  record.status = 'running';
  assert.deepEqual(await runner.credentialBinding(name), expected);
  const metadata = await fs.readFile(path.join(f.root, 'state/jobs', name + '.json'), 'utf8');
  assert.equal(metadata.includes(credentials.GIT_TOKEN), false);
  assert.equal((await f.events()).some(event => ['create', 'start'].includes(event.type)), false);
  native.State.Running = false; await save(native);
  assert.equal(await runner.credentialBinding(name), null);
  await runner.close();
});

test('launch-time credentials cannot override runtime identity, generation or serialization', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  for (const [key, name] of [['OCR_JOB_NAME', 'ocr-dynamic-name'], ['OCR_JOB_STARTED_AT', 'ocr-dynamic-start'],
    ['OCR_PUBLICATION_SERIALIZED', 'ocr-dynamic-serial']]) {
    const runner = f.make({ resolveEnv: async () => ({ ...credentials, [key]: '1' }) });
    await runner.init(); await runner.enqueue(job(name));
    assert.equal((await settled(f, name)).status, 'failed');
    await runner.close();
  }
  assert.equal((await f.events()).some(event => event.type === 'create'), false);
});

test('Docker env-file receives a real stdin pipe and shell-looking values stay literal', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  const marker = path.join(f.dir, 'must-not-execute');
  const value = '$(touch ' + marker + ') `touch ' + marker + '`';
  await runner.enqueue(job('ocr-real-pipe', { env: [{ name: 'OCR_INSTRUCTION', value }] }));
  assert.equal((await settled(f, 'ocr-real-pipe')).status, 'succeeded');
  const events = await f.events();
  assert.equal(events.find(event => event.type === 'create-stdin').isFifo, true);
  assert.ok(events.find(event => event.type === 'create').args.includes('OCR_INSTRUCTION=' + value));
  await assert.rejects(fs.stat(marker), { code: 'ENOENT' });
});

test('cancelling stdin delivery terminates the owned Docker process group', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  const abort = new AbortController();
  const command = runner._command(['create', '--name', 'ocr-cancel-create', '--env-file', '/dev/stdin',
    '--env', 'FAKE_CREATE_HOLD_MS=10000', 'review:test'], { input: 'GIT_TOKEN=fixture\n', signal: abort.signal, timeoutMs: 5000 });
  const rejected = assert.rejects(command, { code: 'cancelled' });
  try {
    const event = await until(async () => (await f.events()).find(e => e.type === 'create'));
    abort.abort(); await rejected;
    await until(() => { try { process.kill(event.pid, 0); return false; } catch (e) { return e.code === 'ESRCH'; } }, 'Docker process exit');
  } finally { abort.abort(); await rejected; }
});

test('stdin cancellation still kills Docker after the wrapper leader exits', { timeout: 10000 }, async t => {
  const f = await fixture(t); let wrapper;
  const runner = f.make({ spawn: (file, args, opts) => {
    const child = spawn(file, args, { ...opts, env: { ...process.env, ...opts.env, FAKE_DOCKER_ROOT: f.daemon } });
    if (opts.detached) wrapper = child;
    return child;
  } });
  await runner.init(); const abort = new AbortController();
  const command = runner._command(['create', '--name', 'ocr-orphan-create', '--env-file', '/dev/stdin',
    '--env', 'FAKE_CREATE_HOLD_MS=10000', 'review:test'], { input: 'GIT_TOKEN=fixture\n', signal: abort.signal, timeoutMs: 5000 });
  const rejected = assert.rejects(command, { code: 'cancelled' });
  try {
    await until(async () => (await f.events()).some(e => e.type === 'create'));
    const exited = new Promise(resolve => wrapper.once('exit', resolve));
    wrapper.kill('SIGKILL'); await exited; abort.abort();
    assert.equal(await Promise.race([rejected.then(() => true), delay(300).then(() => false)]), true,
      'an exited leader must not leave Docker holding command streams open');
  } finally {
    abort.abort();
    if (wrapper?.pid) { try { process.kill(-wrapper.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') throw error; } }
    await rejected;
  }
});

test('enqueue acknowledges durable metadata; duplicates survive completion and restart', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  let release;
  let calls = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const runner = f.make({ resolveEnv: async () => { calls++; await gate; return credentials; } });
  await runner.init();
  assert.deepEqual(await runner.enqueue(job('ocr-first')), { created: true, name: 'ocr-first' });
  assert.equal((await f.read('ocr-first')).job.head, HEAD);
  assert.equal(await runner.inFlight('owner/repo', 7, HEAD), true);
  assert.deepEqual(await runner.enqueue(job('ocr-manual-1')), { created: false, name: 'ocr-first' });
  release();
  const first = await settled(f, 'ocr-first');
  assert.equal(first.status, 'succeeded', JSON.stringify({ record: first, events: await f.events() }));
  assert.equal(await runner.inFlight('owner/repo', 7, HEAD), false);
  assert.deepEqual(await runner.enqueue(job('ocr-first')), { created: false, name: 'ocr-first' });
  assert.equal(calls, 1);
  await runner.close();
  const next = f.make(); await next.init();
  assert.equal((await next.enqueue(job('ocr-first'))).created, false);
  assert.equal((await next.enqueue(job('ocr-manual-2'))).created, true);
  await settled(f, 'ocr-manual-2');
  assert.equal((await f.events()).filter(e => e.type === 'create').length, 2);
});

test('bounded queue, concurrent enqueue dedupe and one active worker', { timeout: 10000 }, async t => {
  const f = await fixture(t, { maxQueued: 1 });
  const runner = f.make(); await runner.init();
  const first = job('ocr-one', { env: [{ name: 'FAKE_HOLD_MS', value: '400' }] });
  const responses = await Promise.all(Array.from({ length: 5 }, () => runner.enqueue(first)));
  assert.equal(responses.filter(r => r.created).length, 1);
  await until(async () => (await f.events()).some(e => e.type === 'running'));
  await runner.enqueue(job('ocr-two', { pr: 8 }));
  await assert.rejects(runner.enqueue(job('ocr-three', { pr: 9 })), /queue.*full/i);
  await settled(f, 'ocr-one'); await settled(f, 'ocr-two');
  const counts = (await f.events()).filter(e => e.type === 'running').map(e => e.running);
  assert.deepEqual(counts, [1, 1]);
});

test('private stdin credentials, multiline public env, hardened mounts and redacted retained logs', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  await runner.enqueue(job('ocr-secure'));
  assert.equal((await settled(f, 'ocr-secure')).status, 'succeeded');
  const events = await f.events();
  const args = events.find(e => e.type === 'create').args;
  for (const value of ['--read-only', '--log-driver=none', '--network=host', '--cap-drop=ALL', '--security-opt=no-new-privileges',
    '--pids-limit=256', '--memory=4g', '--cpus=2', `--user=${workerIdentity.uid}:${workerIdentity.gid}`]) assert.ok(args.includes(value), value);
  assert.equal(args[args.indexOf('--env-file') + 1], '/dev/stdin');
  assert.ok(args.includes('OCR_WORKDIR=/workspace/repo'));
  assert.ok(args.includes('HOME=/tmp/ocr-home'));
  assert.ok(args.includes('OCR_HOME=/tmp/ocr-home'));
  assert.ok(args.includes('OCR_BACKGROUND=Title\n\nBody'));
  const mounts = args.filter((v, i) => args[i - 1] === '--mount');
  assert.equal(mounts.length, 4);
  assert.ok(args.includes('OCR_LIFECYCLE_DIR=/ocr-findings'));
  assert.ok(mounts.some(m => m.includes(f.root + '/state/findings-') && m.endsWith(',target=/ocr-findings')));
  assert.ok(mounts.some(v => v.includes(path.join(f.root, 'workspaces/ocr-secure')) && v.includes('target=/workspace')));
  assert.ok(mounts.some(v => v.includes(path.join(f.root, 'tmp/ocr-secure')) && v.includes('target=/tmp')));
  const cache = args.find(v => v.startsWith('OCR_GIT_CACHE_DIR=')).slice('OCR_GIT_CACHE_DIR='.length);
  assert.match(cache, new RegExp('^' + f.root + '/cache/git/[a-f0-9]{64}$'));
  assert.ok(mounts.includes(`type=bind,source=${cache},target=${cache}`));
  const retained = (await fs.readFile(path.join(f.root, 'state/jobs/ocr-secure.json'), 'utf8'))
    + (await fs.readFile(path.join(f.root, 'results/ocr-secure/review.log'), 'utf8')) + JSON.stringify(events);
  for (const secret of Object.values(credentials)) {
    assert.ok(!retained.includes(secret)); assert.ok(!retained.includes(encodeURIComponent(secret)));
  }
  assert.match(retained, /REDACTED/);
  assert.ok(!events.some(e => e.type === 'logs'), 'Docker must never retain job output on local storage');
  assert.equal((await fs.readdir(f.daemon)).filter(n => n.endsWith('.container')).length, 0);
});

test('cache leaves separate effective provider/authority/repository and cannot be redirected', { timeout: 15000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  const inputs = [
    job('ocr-cache-default'),
    job('ocr-cache-case', { repo: 'OWNER/REPO' }),
    job('ocr-cache-repo', { repo: 'other/repo' }),
    job('ocr-cache-host', { env: [{ name: 'GIT_HOST', value: 'git.example.test' }] }),
    job('ocr-cache-gitea', { env: [{ name: 'GIT_PROVIDER', value: 'gitea' }, { name: 'GIT_HOST', value: 'github.com' }, { name: 'GIT_SCHEME', value: 'https' }] }),
  ];
  const leaves = [];
  for (const input of inputs) {
    await runner.enqueue(input); assert.equal((await settled(f, input.name)).status, 'succeeded');
    const args = (await f.events()).find(e => e.type === 'create' && e.args.includes('ocrjob-' + input.name)).args;
    const leaf = args.find(v => v.startsWith('OCR_GIT_CACHE_DIR=')).slice('OCR_GIT_CACHE_DIR='.length);
    const cacheMounts = args.filter(v => v.startsWith('type=bind,source=' + path.join(f.root, 'cache')));
    assert.deepEqual(cacheMounts, [`type=bind,source=${leaf},target=${leaf}`]);
    const stat = await fs.stat(leaf);
    assert.equal(stat.uid, workerIdentity.uid); assert.equal(stat.gid, workerIdentity.gid);
    assert.equal(stat.mode & 0o777, 0o700);
    leaves.push(leaf);
  }
  assert.equal(leaves[0], leaves[1]);
  assert.equal(new Set([leaves[0], ...leaves.slice(2)]).size, 4);
  await assert.rejects(runner.enqueue(job('ocr-cache-forged', { env: [{ name: 'OCR_GIT_CACHE_DIR', value: '/other' }] })), { code: 'reserved_env' });
  await runner.close();
  const dynamic = f.make({ resolveEnv: async () => ({ ...credentials, OCR_GIT_CACHE_DIR: '/other' }) });
  await dynamic.init(); await dynamic.enqueue(job('ocr-cache-dynamic'));
  assert.equal((await settled(f, 'ocr-cache-dynamic')).status, 'failed');
  assert.equal((await f.events()).some(e => e.type === 'create' && e.args.includes('ocrjob-ocr-cache-dynamic')), false);
});

test('unsafe cache storage and credential-bearing clone authorities fail before Docker create', { timeout: 10000 }, async t => {
  for (const kind of ['symlink', 'file', 'authority']) {
    const f = await fixture(t); const runner = f.make(); await runner.init();
    if (kind === 'symlink') await fs.symlink(f.daemon, path.join(f.root, 'cache/git'));
    else if (kind === 'file') await fs.writeFile(path.join(f.root, 'cache/git'), 'preserve');
    await runner.enqueue(job('ocr-unsafe-cache', { env: kind === 'authority' ? [{ name: 'GIT_HOST', value: 'user:password@github.com' }] : [] }));
    assert.equal((await settled(f, 'ocr-unsafe-cache')).status, 'failed');
    assert.equal((await f.events()).some(e => e.type === 'create'), false);
  }
});

test('configured worker can traverse owned parents and write both job mounts', { timeout: 30000 }, async t => {
  const privileged = process.getuid() === 0;
  const uid = privileged ? 967 : process.getuid();
  const gid = privileged ? 967 : process.getgid();
  const f = await fixture(t, { uid, gid });
  // Only fixture ancestors are opened for this host-side UID probe. The real
  // Docker worker sees the leaf bind mounts and never walks the host NFS root.
  await fs.chmod(f.dir, 0o711); await fs.chmod(f.root, 0o711);
  const sentinel = path.join(f.root, 'untouched'); await fs.mkdir(sentinel, { mode: 0o700 });
  const before = await fs.stat(sentinel);
  const runner = f.make(); await runner.init(); await runner.enqueue(job('ocr-permissions'));
  assert.equal((await settled(f, 'ocr-permissions')).status, 'succeeded');
  const leaves = ['workspaces', 'tmp'].map(dir => path.join(f.root, dir, 'ocr-permissions'));
  for (const dir of leaves) {
    const stat = await fs.lstat(dir);
    assert.equal(stat.isDirectory(), true); assert.equal(stat.isSymbolicLink(), false);
    assert.equal(stat.uid, uid); assert.equal(stat.gid, gid); assert.equal(stat.mode & 0o777, 0o700);
    const parent = await fs.stat(path.dirname(dir));
    assert.equal(parent.mode & 0o111, 0o111, 'mount parent permits traversal without listing');
  }
  const probe = spawn(process.execPath, ['--input-type=module', '-e',
    'import fs from "node:fs"; for (const dir of process.argv.slice(1)) fs.writeFileSync(dir + "/worker-proof", "written");', ...leaves],
  { uid, gid, stdio: ['ignore', 'pipe', 'pipe'] });
  let stderr = ''; probe.stderr.on('data', buf => { stderr += buf; });
  const code = await new Promise((resolve, reject) => { probe.once('error', reject); probe.once('close', resolve); });
  assert.equal(code, 0, stderr);
  for (const dir of leaves) assert.equal(await fs.readFile(path.join(dir, 'worker-proof'), 'utf8'), 'written');
  const after = await fs.stat(sentinel);
  assert.deepEqual([after.uid, after.gid, after.mode], [before.uid, before.gid, before.mode]);
  if (privileged) assert.notEqual(uid, process.getuid(), 'root proof must use a different worker UID');
});

test('insufficient privilege for worker ownership fails before Docker create', { timeout: 10000, skip: process.getuid() === 0 }, async t => {
  const f = await fixture(t, { uid: process.getuid() + 1, gid: process.getgid() });
  const runner = f.make(); await runner.init(); await runner.enqueue(job('ocr-unowned'));
  assert.equal((await settled(f, 'ocr-unowned')).status, 'failed');
  assert.ok(!(await f.events()).some(e => e.type === 'create'));
});

test('a symlink or regular file cannot stand in for an owned job mount', { timeout: 10000 }, async t => {
  for (const kind of ['symlink', 'file']) {
    const f = await fixture(t); const runner = f.make(); await runner.init();
    const target = path.join(f.dir, 'untouched'); await fs.mkdir(target);
    const before = await fs.stat(target);
    const leaf = path.join(f.root, 'workspaces/ocr-mount-type');
    if (kind === 'symlink') await fs.symlink(target, leaf);
    else await fs.writeFile(leaf, 'preserve');
    await runner.enqueue(job('ocr-mount-type'));
    assert.equal((await settled(f, 'ocr-mount-type')).status, 'failed');
    assert.ok(!(await f.events()).some(e => e.type === 'create'));
    const after = await fs.stat(target);
    assert.deepEqual([after.uid, after.gid, after.mode], [before.uid, before.gid, before.mode]);
  }
});

test('log output is bounded and tokens split across streams cannot leak', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  await runner.enqueue(job('ocr-large-log', { env: [
    { name: 'FAKE_LARGE_LOG', value: '1' }, { name: 'FAKE_SPLIT_STREAMS', value: '1' },
  ] }));
  const result = await settled(f, 'ocr-large-log');
  assert.equal(result.status, 'succeeded'); assert.equal(result.logTruncated, true);
  const log = await fs.readFile(path.join(f.root, 'results/ocr-large-log/review.log'), 'utf8');
  assert.ok(Buffer.byteLength(log) <= 8 * 1024 * 1024);
  for (const token of Object.values(credentials)) assert.ok(!log.includes(token));
});

test('resolver cannot mutate durable input and launch-time checkpoints stay private', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make({ resolveEnv: async input => {
    input.env.push({ name: 'GIT_TOKEN', value: credentials.GIT_TOKEN });
    return { ...credentials, CHECKPOINT_SHA: 'b'.repeat(40) };
  } });
  await runner.init(); await runner.enqueue(job('ocr-resolver'));
  const result = await settled(f, 'ocr-resolver');
  assert.equal(result.status, 'succeeded');
  const metadata = await fs.readFile(path.join(f.root, 'state/jobs/ocr-resolver.json'), 'utf8');
  assert.ok(!metadata.includes(credentials.GIT_TOKEN));
  assert.ok(!metadata.includes('CHECKPOINT_SHA'));
  assert.ok(!(await f.events()).find(e => e.type === 'create').args.some(a => a.includes('CHECKPOINT_SHA')));
});

test('credential errors stay finite and log symlinks cannot redirect retained output', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const rejected = f.make({ resolveEnv: async () => { throw new Error(credentials.GIT_TOKEN); } });
  await rejected.init(); await rejected.enqueue(job('ocr-credential-error'));
  const result = await settled(f, 'ocr-credential-error');
  assert.equal(result.status, 'failed'); assert.equal(result.reason, 'launch_preflight_failed');
  assert.ok(!JSON.stringify(result).includes(credentials.GIT_TOKEN));
  assert.ok(!(await f.events()).some(e => e.type === 'create'));
  await rejected.close();
  const target = path.join(f.dir, 'untouched'); await fs.writeFile(target, 'preserve');
  await fs.mkdir(path.join(f.root, 'results/ocr-link'));
  await fs.symlink(target, path.join(f.root, 'results/ocr-link/review.log'));
  const runner = f.make(); await runner.init(); await runner.enqueue(job('ocr-link'));
  assert.equal((await settled(f, 'ocr-link')).status, 'ambiguous');
  assert.equal(await fs.readFile(target, 'utf8'), 'preserve');
  assert.ok(!(await f.events()).some(e => e.type === 'start'));
});

test('invalid jobs, credential-bearing metadata and name collisions are refused', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  for (const bad of [job('../escape'), job('a'.repeat(64)), job('x', { repo: '../repo' }),
    job('x', { pr: 0 }), job('x', { head: 'abc' }), job('x', { env: [{ name: 'GIT_TOKEN', value: 'secret' }] }),
    job('x', { env: [{ name: 'LLM_TOKEN', value: 'secret' }] }),
    job('x', { env: [{ name: 'BASE_REF', value: '--upload-pack=evil' }] }),
    job('x', { env: [{ name: 'BASE_REF', value: 'a..b' }] }),
    job('x', { env: [{ name: 'OCR_LLM_URL', value: 'http://user:pass@host/v1' }] }),
    job('x', { env: [{ name: 'X', value: 'a\0b' }] }),
    job('x', { env: [{ name: 'HEAD_SHA', value: 'b'.repeat(40) }] }),
    job('x', { env: [{ name: 'HOME', value: '/etc' }] })]) {
    await assert.rejects(runner.enqueue(bad), /invalid|secret|reserved|identity/i);
  }
  await runner.enqueue(job('ocr-collision'));
  await assert.rejects(runner.enqueue(job('ocr-collision', { pr: 99 })), /collision/i);
  await settled(f, 'ocr-collision');
});

test('NFS is checked before creating state and again before accepting jobs', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  let mounted = false;
  const execFile = (_file, _args, _opts, cb) => { queueMicrotask(() => cb(null, mounted ? 'nfs4 rw,local_lock=none\n' : 'ext4 rw\n', '')); };
  const missing = f.make({ requireNfs: true, execFile });
  await assert.rejects(missing.init(), /NFS/i);
  assert.deepEqual(await fs.readdir(f.root), []);
  mounted = true;
  const runner = f.make({ requireNfs: true, execFile }); await runner.init();
  mounted = false;
  await assert.rejects(runner.enqueue(job('ocr-missing-mount')), /NFS/i);
  assert.deepEqual(await fs.readdir(path.join(f.root, 'state/jobs')), []);
  mounted = true; await runner.close();
});

test('native exclusive lock refuses a second controller and persistent lock file permits restart', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  await assert.rejects(f.make().init(), /lock|owner/i);
  await runner.close(); await runner.close();
  const lock = path.join(f.root, 'state/runner.lock');
  assert.equal((await fs.stat(lock)).isFile(), true);
  const inode = (await fs.stat(lock)).ino;
  const next = f.make(); await next.init(); await next.close();
  assert.equal((await fs.stat(lock)).ino, inode, 'release never unlinks the shared lock inode');
});

test('NFS local-only locks are refused before state is created', { timeout: 10000 }, async t => {
  for (const options of ['rw,nolock', 'rw,local_lock=all', 'rw,local_lock=flock']) {
    const f = await fixture(t);
    const runner = f.make({ requireNfs: true, execFile: (_f, _a, _o, cb) => cb(null, 'nfs4 ' + options, '') });
    await assert.rejects(runner.init(), /remote locking/);
    assert.deepEqual(await fs.readdir(f.root), []);
  }
});

async function startController(f, holdMs) {
  const childFile = path.join(f.dir, 'controller.mjs');
  const moduleUrl = new URL('./local-runner.mjs', import.meta.url).href;
  await fs.writeFile(childFile, `import {LocalRunner} from ${JSON.stringify(moduleUrl)};
const runner = new LocalRunner({root:process.env.FAKE_ROOT,image:'review:test',docker:process.env.FAKE_DOCKER,
requireNfs:false,...${JSON.stringify(workerIdentity)},resolveEnv:async()=>(${JSON.stringify(credentials)})});
process.once('SIGTERM', async () => { await runner.close(); process.disconnect(); });
await runner.init(); await runner.enqueue(JSON.parse(process.env.FAKE_JOB));
await runner.enqueue(${JSON.stringify(job('ocr-after-crash', { pr: 8 }))});
process.send('queued');
`);
  const child = fork(childFile, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env: { ...process.env,
    FAKE_ROOT: f.root, FAKE_DOCKER: f.docker, FAKE_DOCKER_ROOT: f.daemon,
    FAKE_JOB: JSON.stringify(job('ocr-crash', { env: [{ name: 'FAKE_HOLD_MS', value: holdMs }] })) } });
  f.children.push(child);
  await new Promise(resolve => child.once('message', resolve));
  await until(async () => (await f.events()).some(e => e.type === 'running'));
  assert.equal((await f.read('ocr-after-crash')).status, 'queued');
  return child;
}

test('main-only SIGTERM settles the worker before lock release and restart drains the queue once', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const child = await startController(f, '60000');
  const exited = new Promise(resolve => child.once('exit', resolve));
  assert.ok(child.kill('SIGTERM'));
  assert.equal(await exited, 0);
  const cancelled = await f.read('ocr-crash');
  assert.equal(cancelled.reason, 'cancelled');
  assert.ok(!cancelled.cleanupPending);
  assert.equal((await f.read('ocr-after-crash')).status, 'queued');
  const runner = f.make();
  await runner.init();
  assert.equal((await settled(f, 'ocr-after-crash')).status, 'succeeded');
  const events = await f.events();
  assert.equal(events.filter(e => e.type === 'start').length, 2);
  assert.equal(events.filter(e => e.type === 'rm' && e.args.at(-1) === cancelled.containerId).length, 1);
  await runner.close();
});

test('controller SIGKILL releases native lock and restart recovers without a new container', { timeout: 10000 }, async t => {
  const f = await fixture(t);
  const child = await startController(f, '1200');
  const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGKILL'); await exited;
  const runner = await until(async () => {
    const next = f.make();
    try { await next.init(); return next; }
    catch (e) { if (e.code === 'locked') return false; throw e; }
  }, 'automatic kernel lock release');
  const result = await settled(f, 'ocr-crash');
  assert.equal((await settled(f, 'ocr-after-crash')).status, 'succeeded');
  assert.equal(result.status, 'succeeded'); assert.equal(result.previousOutputUnknown, true);
  const log = await fs.readFile(path.join(f.root, 'results/ocr-crash/review.log'), 'utf8');
  assert.match(log, /previous output unknown/);
  const events = await f.events();
  assert.equal(events.filter(e => e.type === 'create').length, 2, 'one recovered job and one queued successor');
  assert.equal(events.filter(e => e.type === 'start' && e.args.at(-1) === result.containerId).length, 1, 'recovered container is never restarted');
  assert.ok(events.some(e => e.type === 'attach'));
  assert.deepEqual(events.filter(e => e.type === 'running').map(e => e.running), [1, 1], 'recovered work consumes its scheduler slot');
  await runner.close();
});

test('created container after uncertain start is ambiguous and is never rerun', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  await runner.enqueue(job('ocr-start-error', { env: [{ name: 'FAKE_START_FAIL', value: '1' }] }));
  const result = await settled(f, 'ocr-start-error');
  assert.equal(result.status, 'ambiguous'); assert.equal(result.reason, 'launch_uncertain');
  assert.equal((await f.events()).filter(e => e.type === 'start').length, 1);
  assert.equal((await f.events()).filter(e => e.type === 'rm').length, 1);
  assert.equal((await runner.enqueue(job('ocr-another-name'))).created, false);
});

test('nonzero exit and timeout retain failure and clean only their owned containers', { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const foreign = { Name: 'unrelated', Id: 'f'.repeat(64), State: { Running: true, Status: 'running', ExitCode: 0 }, Config: { Env: [], Labels: {} } };
  await fs.writeFile(path.join(f.daemon, 'unrelated.container'), JSON.stringify(foreign));
  const runner = f.make({ deadlineSeconds: 1 }); await runner.init();
  await runner.enqueue(job('ocr-bad-exit', { env: [{ name: 'FAKE_EXIT', value: '7' }] }));
  const failed = await settled(f, 'ocr-bad-exit');
  assert.equal(failed.status, 'failed'); assert.equal(failed.exitCode, 7);
  await runner.enqueue(job('ocr-timeout', { env: [{ name: 'FAKE_HOLD_MS', value: '60000' }, { name: 'FAKE_IGNORE_STOP', value: '1' }] }));
  const timeout = await settled(f, 'ocr-timeout');
  assert.equal(timeout.status, 'failed'); assert.equal(timeout.reason, 'timed_out');
  const events = await f.events();
  assert.ok(events.some(e => e.type === 'stop'));
  assert.ok(events.some(e => e.type === 'kill'));
  assert.ok(events.filter(e => ['stop', 'kill', 'rm'].includes(e.type)).every(e => e.args.at(-1) !== foreign.Id));
  assert.equal(JSON.parse(await fs.readFile(path.join(f.daemon, 'unrelated.container'))).State.Running, true);
});

test('shutdown cancels the exact active container while preserving queued jobs for restart', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  await runner.enqueue(job('ocr-active', { env: [{ name: 'FAKE_HOLD_MS', value: '60000' }] }));
  await until(async () => (await f.events()).some(e => e.type === 'running'));
  await runner.enqueue(job('ocr-queued', { pr: 8 }));
  await runner.close();
  assert.equal((await f.read('ocr-active')).reason, 'cancelled');
  assert.equal((await f.read('ocr-queued')).status, 'queued');
  const next = f.make(); await next.init();
  assert.equal((await settled(f, 'ocr-queued')).status, 'succeeded');
});

async function seed(f, name, { running = false, exitCode = 0, missing = false, expired = false, foreign = false,
  manual = false, id = 'b'.repeat(64) } = {}) {
  const task = job(name);
  if (manual) task.env.push({ name: 'OCR_MANUAL_REVIEW', value: 'true' });
  const record = { version: 1, job: task, status: 'running', createdAt: new Date().toISOString(),
    startedAt: new Date(Date.now() - (expired ? 10000 : 0)).toISOString(), runId: 'old-run',
    containerName: 'ocrjob-' + name };
  await fs.writeFile(path.join(f.root, 'state/jobs', name + '.json'), JSON.stringify(record));
  if (!missing) {
    const { createHash } = await import('node:crypto');
    const labels = { 'ocr-bridge.root': createHash('sha256').update(f.root).digest('hex'),
      'ocr-bridge.run': 'old-run', 'ocr-bridge.job': name };
    if (foreign) labels['ocr-bridge.run'] = 'not-our-run';
    const c = { Name: record.containerName, Id: id,
      State: { Running: running, Status: running ? 'running' : 'exited', ExitCode: exitCode },
      Config: { Labels: labels, Env: [...Object.entries(credentials).map(([k,v]) => k + '=' + v),
        ...(manual ? ['OCR_MANUAL_REVIEW=true'] : [])] } };
    await fs.writeFile(path.join(f.daemon, c.Name + '.container'), JSON.stringify(c));
  }
}

test('manual recovery distinguishes a running request from stale automatic and queued manual work', { timeout: 10000 }, async t => {
  for (const authority of ['new-head', 'closed', 'unknown']) await t.test(authority, async sub => {
    const f = await fixture(sub); const original = f.make(); await original.init(); await original.close();
    await seed(f, 'ocr-manual-recover-a', { running: true, manual: true, id: 'c'.repeat(64) });
    await seed(f, 'ocr-automatic-recover-a', { running: true, id: 'd'.repeat(64) });
    await fs.writeFile(path.join(f.root, 'state/jobs/ocr-manual-queued-a.json'), JSON.stringify({ version: 1,
      job: job('ocr-manual-queued-a', { env: [{ name: 'OCR_MANUAL_REVIEW', value: 'true' }] }),
      status: 'queued', createdAt: new Date().toISOString() }));
    let checks = 0;
    const runner = f.make({ maxRunning: 2, verifyHead: true, checkJob: async () => {
      checks++;
      if (authority === 'unknown') throw new Error('provider authority unavailable');
      return authority === 'closed' ? { state: 'closed', head: null } : { state: 'open', head: 'b'.repeat(40) };
    } });
    if (authority === 'unknown') {
      await assert.rejects(runner.init(), { code: 'job_preflight_failed' });
      for (const name of ['ocr-manual-recover-a', 'ocr-automatic-recover-a', 'ocr-manual-queued-a']) {
        assert.equal((await f.read(name)).cancelReason, undefined);
      }
      assert.deepEqual(await f.events(), []);
      return;
    }
    await runner.init();
    const manual = await settled(f, 'ocr-manual-recover-a');
    const automatic = await settled(f, 'ocr-automatic-recover-a');
    const queued = await settled(f, 'ocr-manual-queued-a');
    assert.equal(checks, 1, 'authority is cached, while its cancellation decision is applied per record');
    assert.equal(manual.status, authority === 'closed' ? 'failed' : 'succeeded');
    assert.equal(manual.cancelReason, authority === 'closed' ? 'pr_closed' : undefined);
    assert.equal(automatic.reason, authority === 'closed' ? 'pr_closed' : 'pr_superseded');
    assert.equal(queued.reason, authority === 'closed' ? 'pr_closed' : 'pr_superseded');
    const events = await f.events();
    assert.equal(events.some(e => e.type === 'create' || e.type === 'start'), false);
    const terminations = events.filter(e => e.type === 'termination-intent');
    assert.equal(terminations.length, authority === 'closed' ? 2 : 1);
    assert.ok(terminations.every(e => e.cancelReason === (authority === 'closed' ? 'pr_closed' : 'pr_superseded')));
    assert.equal(manual.cleanupPending, false); assert.equal(automatic.cleanupPending, false);
  });
});

for (const scenario of [
  { label: 'running reattachment', running: true, expected: 'succeeded' },
  { label: 'terminal exit', exitCode: 9, expected: 'failed' },
  { label: 'lost container', missing: true, expected: 'ambiguous' },
  { label: 'expired running container', running: true, expired: true, expected: 'failed' },
]) test('restart recovery: ' + scenario.label, { timeout: 10000 }, async t => {
  const f = await fixture(t); const original = f.make(); await original.init(); await original.close();
  await seed(f, 'ocr-recover', scenario);
  const runner = f.make({ deadlineSeconds: 2, resolveEnv: () => { assert.fail('recovery must not mint fresh credentials or recreate'); } });
  await runner.init();
  const result = await settled(f, 'ocr-recover');
  assert.equal(result.status, scenario.expected);
  if (scenario.expired) assert.equal(result.reason, 'timed_out');
  assert.equal((await f.events()).filter(e => ['create', 'start'].includes(e.type)).length, 0);
  if (!scenario.missing) {
    const log = await fs.readFile(path.join(f.root, 'results/ocr-recover/review.log'), 'utf8');
    for (const value of Object.values(credentials)) assert.ok(!log.includes(value));
  }
  if (scenario.missing) assert.equal(await runner.inFlight('owner/repo', 7, HEAD), true, 'ambiguous outcomes block automatic duplicate posting');
});

test('foreign container at the expected name is never stopped, removed or treated as success', { timeout: 10000 }, async t => {
  const f = await fixture(t); const original = f.make(); await original.init(); await original.close();
  await seed(f, 'ocr-foreign', { running: true, foreign: true });
  const runner = f.make(); await runner.init();
  const result = await settled(f, 'ocr-foreign'); assert.equal(result.status, 'ambiguous');
  assert.ok(!(await f.events()).some(e => ['stop', 'kill', 'rm'].includes(e.type)));
});

const prClosed = () => Object.assign(new Error('closed'), { code: 'pr_closed' });

test('force-push return head creates an idempotent generation without changing the original record or artifacts', { timeout: 10000 }, async t => {
  const f = await fixture(t); let head = HEAD;
  const runner = f.make({ verifyHead: true, maxQueued: 1,
    checkJob: async task => ({ state: 'open', head: task.pr === 99 ? HEAD : head }) });
  await runner.init();
  await runner.enqueue(job('ocr-return-blocker', { pr: 99, env: [{ name: 'FAKE_HOLD_MS', value: '60000' }] }));
  await until(async () => (await f.events()).some(e => e.type === 'running'));
  const a = job('ocr-return-a');
  await runner.enqueue(a);
  for (const kind of ['workspaces', 'results']) {
    const dir = path.join(f.root, kind, a.name); await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, 'retained'), 'original A evidence');
  }
  head = 'b'.repeat(40); await runner.enqueue(job('ocr-return-b', { head }));
  const original = await f.read(a.name);
  assert.equal(original.reason, 'pr_superseded');
  head = HEAD;
  const returned = await runner.enqueue(a);
  assert.equal(returned.created, true); assert.equal(returned.name, 'ocr-return-a-g1');
  assert.equal((await f.read('ocr-return-b')).reason, 'pr_superseded');
  assert.deepEqual(await runner.enqueue(a), { created: false, name: returned.name });
  assert.deepEqual(await f.read(a.name), original);
  for (const kind of ['workspaces', 'results']) assert.equal(await fs.readFile(path.join(f.root, kind, a.name, 'retained'), 'utf8'), 'original A evidence');
  head = 'b'.repeat(40); const again = await runner.enqueue(job('ocr-return-b', { head }));
  assert.equal(again.name, 'ocr-return-b-g1');
  head = HEAD; const twice = await runner.enqueue(a);
  assert.equal(twice.name, 'ocr-return-a-g2');
  assert.deepEqual(await runner.enqueue(a), { created: false, name: twice.name });
  assert.deepEqual(await f.read(a.name), original);
});

test('force-push return head can advance while the original superseded worker is still cleaning up', { timeout: 10000 }, async t => {
  const f = await fixture(t); let head = HEAD, release, entered;
  const gate = new Promise(r => { release = r; }), waiting = new Promise(r => { entered = r; });
  const runner = f.make({ verifyHead: true, checkJob: async () => ({ state: 'open', head }) });
  await runner.init();
  await runner.enqueue(job('ocr-return-running', { env: [{ name: 'FAKE_HOLD_MS', value: '60000' }] }));
  await until(async () => (await f.events()).some(e => e.type === 'running'));
  const terminate = runner._terminate.bind(runner);
  runner._terminate = async record => { if (record.job.name === 'ocr-return-running') { entered(); await gate; } return terminate(record); };
  try {
    head = 'b'.repeat(40); await runner.enqueue(job('ocr-return-running-b', { head })); await waiting;
    assert.equal((await f.read('ocr-return-running')).cancelReason, 'pr_superseded');
    head = HEAD; const returned = await runner.enqueue(job('ocr-return-running'));
    assert.equal(returned.created, true); assert.equal(returned.name, 'ocr-return-running-g1');
    assert.deepEqual(await runner.enqueue(job('ocr-return-running')), { created: false, name: returned.name });
  } finally { release(); }
  assert.equal((await settled(f, 'ocr-return-running')).reason, 'pr_superseded');
  assert.equal((await settled(f, 'ocr-return-running-g1')).status, 'succeeded');
});

test('verified supersession rejects out-of-order and unavailable authority before changing queued work', { timeout: 10000 }, async t => {
  const f = await fixture(t); let head = HEAD, unavailable = false;
  const runner = f.make({ verifyHead: true, maxQueued: 1, checkJob: async task => {
    if (unavailable) throw new Error('provider unavailable');
    return { state: 'open', head: task.pr === 99 ? HEAD : head };
  } });
  await runner.init();
  await runner.enqueue(job('ocr-supersede-blocker', { pr: 99, env: [{ name: 'FAKE_HOLD_MS', value: '60000' }] }));
  await until(async () => (await f.events()).some(e => e.type === 'running'));
  await runner.enqueue(job('ocr-supersede-old'));
  head = 'b'.repeat(40); unavailable = true;
  await assert.rejects(runner.enqueue(job('ocr-supersede-new', { head })));
  assert.equal((await f.read('ocr-supersede-old')).cancelReason, undefined);
  unavailable = false;
  let successorPersisted = false;
  const save = runner._save.bind(runner);
  runner._save = async record => {
    if (record.job.name === 'ocr-supersede-old' && record.cancelReason) {
      assert.equal((await f.read('ocr-supersede-new')).job.head, head);
      successorPersisted = true;
    }
    return save(record);
  };
  await runner.enqueue(job('ocr-supersede-new', { head }));
  assert.equal(successorPersisted, true);
  assert.equal((await f.read('ocr-supersede-old')).reason, 'pr_superseded');
  await assert.rejects(runner.enqueue(job('ocr-late-old')), { code: 'pr_superseded' });
  assert.equal((await f.read('ocr-supersede-new')).cancelReason, undefined);
  assert.equal((await runner.enqueue(job('ocr-same-new', { head }))).created, false);
  assert.equal(await runner.inFlight('owner/repo', 7, head, { provider: 'github', manual: true, instruction: '' }), true);
  assert.equal(await runner.inFlight('owner/repo', 7, head, { provider: 'github', manual: true, instruction: 'security' }), false);
  assert.equal(await runner.inFlight('owner/repo', 7, head, { provider: 'github', manual: true, instruction: '', forceFull: true }), false);
});

test('verified running supersession uses owned cleanup and preserves provider PR and manual identities', { timeout: 10000 }, async t => {
  const f = await fixture(t); let head = HEAD;
  const runner = f.make({ verifyHead: true, checkJob: async task => ({ state: 'open',
    head: task.env.some(e => e.name === 'GIT_PROVIDER' && e.value === 'gitea') || task.pr !== 7 || task.repo !== 'owner/repo' ? task.head : head }) });
  await runner.init();
  await runner.enqueue(job('ocr-running-old', { env: [{ name: 'FAKE_HOLD_MS', value: '60000' }] }));
  await until(async () => (await f.events()).some(e => e.type === 'running'));
  for (const [name, extra] of [['ocr-sup-other-pr', { pr: 8 }], ['ocr-sup-other-repo', { repo: 'other/repo' }],
    ['ocr-sup-other-provider', { env: [{ name: 'GIT_PROVIDER', value: 'gitea' }, { name: 'GIT_HOST', value: 'git.example.test' }] }]]) await runner.enqueue(job(name, extra));
  const manual = instruction => [{ name: 'OCR_MANUAL_REVIEW', value: 'true' }, { name: 'OCR_INSTRUCTION', value: instruction }];
  await runner.enqueue(job('ocr-manual-one', { env: manual('security') }));
  assert.equal((await runner.enqueue(job('ocr-manual-duplicate', { env: manual('security') }))).created, false);
  assert.equal((await runner.enqueue(job('ocr-manual-two', { env: manual('performance') }))).created, true);
  head = 'b'.repeat(40);
  await runner.enqueue(job('ocr-running-new', { head }));
  assert.equal((await f.read('ocr-manual-one')).cancelReason, undefined, 'automatic delivery must not cancel manual work');
  const old = await settled(f, 'ocr-running-old');
  assert.equal(old.reason, 'pr_superseded'); assert.equal(old.cancelReason, 'pr_superseded');
  assert.equal(await runner.credentialBinding('ocr-running-old'), null);
  assert.ok((await f.events()).some(e => e.type === 'termination-intent' && e.cancelReason === 'pr_superseded'));
  for (const name of ['ocr-sup-other-pr', 'ocr-sup-other-repo', 'ocr-sup-other-provider']) assert.equal((await settled(f, name)).status, 'succeeded');
});

test('recovery verifies each retained head and resumes persisted supersession cleanup', { timeout: 10000 }, async t => {
  const f = await fixture(t); const original = f.make(); await original.init(); await original.close();
  await seed(f, 'ocr-sup-recover', { running: true });
  const nextHead = 'b'.repeat(40);
  await fs.writeFile(path.join(f.root, 'state/jobs/ocr-sup-successor.json'), JSON.stringify({ version: 1,
    job: job('ocr-sup-successor', { head: nextHead }), status: 'queued', createdAt: new Date().toISOString() }));
  const runner = f.make({ verifyHead: true, checkJob: async () => ({ state: 'open', head: nextHead }) });
  await runner.init();
  assert.equal((await settled(f, 'ocr-sup-recover')).reason, 'pr_superseded');
  assert.equal((await settled(f, 'ocr-sup-successor')).status, 'succeeded');
  await runner.close();
  const record = await f.read('ocr-sup-recover'); record.cleanupPending = true;
  await fs.writeFile(path.join(f.root, 'state/jobs/ocr-sup-recover.json'), JSON.stringify(record));
  const resumed = f.make({ verifyHead: true, checkJob: () => assert.fail('terminal cancellation must not query authority') });
  await resumed.init();
  await until(async () => !(await f.read('ocr-sup-recover')).cleanupPending);
  assert.equal((await f.read('ocr-sup-recover')).status, 'failed');
  assert.equal((await f.read('ocr-sup-recover')).reason, 'pr_superseded');
});

test('launch rechecks head after asynchronous credentials without creating a stale container', { timeout: 10000 }, async t => {
  let entered, release; const waiting = new Promise(r => { entered = r; }), gate = new Promise(r => { release = r; });
  let head = HEAD;
  const f = await fixture(t); const runner = f.make({ verifyHead: true,
    checkJob: async () => ({ state: 'open', head }), resolveEnv: async () => { entered(); await gate; return credentials; } });
  await runner.init(); await runner.enqueue(job('ocr-stale-before-launch')); await waiting;
  head = 'b'.repeat(40); release();
  assert.equal((await settled(f, 'ocr-stale-before-launch')).reason, 'pr_superseded');
  assert.equal((await f.events()).some(e => e.type === 'create'), false);
});

test('cancelPR matches provider/repo/positive PR exactly, revokes credentials and is idempotent', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  await runner.enqueue(job('ocr-close-running', { env: [{ name: 'FAKE_HOLD_MS', value: '60000' }] }));
  await until(async () => (await f.events()).some(e => e.type === 'running'));
  await runner.enqueue(job('ocr-close-queued', { head: 'b'.repeat(40) }));
  await runner.enqueue(job('ocr-other-repo', { repo: 'other/repo' }));
  await runner.enqueue(job('ocr-other-pr', { pr: 8 }));
  await runner.enqueue(job('ocr-other-provider', { head: 'c'.repeat(40), env: [
    { name: 'GIT_PROVIDER', value: 'gitea' }, { name: 'GIT_HOST', value: 'git.example.test' }] }));
  assert.deepEqual(await runner.cancelPR({ provider: 'github', repo: 'OWNER/REPO', pr: 7 }), { cancelled: 2 });
  for (const name of ['ocr-close-running', 'ocr-close-queued']) {
    const record = await settled(f, name); assert.equal(record.status, 'failed');
    assert.equal(record.reason, 'pr_closed'); assert.equal(record.cancelReason, 'pr_closed');
    assert.equal(await runner.credentialBinding(name), null);
  }
  assert.ok((await f.events()).filter(e => e.type === 'termination-intent').every(e => e.cancelReason === 'pr_closed'));
  assert.deepEqual(await runner.cancelPR({ provider: 'github', repo: 'owner/repo', pr: 7 }), { cancelled: 0 });
  for (const name of ['ocr-other-repo', 'ocr-other-pr', 'ocr-other-provider']) assert.equal((await settled(f, name)).status, 'succeeded');
  assert.equal((await f.events()).filter(e => e.type === 'create' && e.args.includes('ocrjob-ocr-close-queued')).length, 0);
  assert.equal((await runner.enqueue(job('ocr-close-running'))).created, false);
  for (const input of [{ provider: 'bad', repo: 'owner/repo', pr: 7 }, { provider: 'github', repo: 'bad', pr: 7 },
    { provider: 'github', repo: 'owner/repo', pr: '7' }, { provider: 'github', repo: 'owner/repo', pr: 0 }, null]) {
    await assert.rejects(runner.cancelPR(input), { code: 'invalid_pr' });
  }
});

test('cancelPR during credentials settles before resolver returns and never resurrects the job', { timeout: 10000 }, async t => {
  let release, entered; const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const f = await fixture(t); const runner = f.make({ resolveEnv: async () => { entered(); await gate; return credentials; } });
  await runner.init(); await runner.enqueue(job('ocr-credential-cancel')); await started;
  try {
    assert.deepEqual(await runner.cancelPR({ provider: 'github', repo: 'owner/repo', pr: 7 }), { cancelled: 1 });
    assert.equal((await f.read('ocr-credential-cancel')).reason, 'pr_closed');
  } finally { release(); }
  await delay(30);
  assert.equal((await f.read('ocr-credential-cancel')).status, 'failed');
  assert.equal((await f.events()).length, 0);
});

test('cancelPR while create is in progress inspects and removes without starting', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  await runner.enqueue(job('ocr-create-cancel', { env: [{ name: 'FAKE_CREATE_HOLD_MS', value: '150' }] }));
  await until(async () => (await f.events()).some(e => e.type === 'create'));
  const cancelled = runner.cancelPR({ provider: 'github', repo: 'owner/repo', pr: 7 });
  await until(async () => (await f.read('ocr-create-cancel')).cancelReason === 'pr_closed');
  assert.equal(await runner.credentialBinding('ocr-create-cancel'), null);
  await cancelled;
  assert.equal((await settled(f, 'ocr-create-cancel')).reason, 'pr_closed');
  assert.equal((await f.events()).some(e => e.type === 'start'), false);
  assert.equal((await f.events()).filter(e => e.type === 'rm').length, 1);
});

test('checkJob closed preflight persists cancellation without credentials or Docker', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make({ checkJob: async () => { throw prClosed(); }, resolveEnv: () => assert.fail('closed PR credentials') });
  await runner.init(); await runner.enqueue(job('ocr-already-closed'));
  assert.equal((await settled(f, 'ocr-already-closed')).reason, 'pr_closed');
  assert.equal((await f.read('ocr-already-closed')).cancelReason, 'pr_closed');
  assert.deepEqual(await f.events(), []);
});

test('recovery memoizes PR evidence, saves closure before owned cleanup and never launches queued markers', { timeout: 10000 }, async t => {
  const f = await fixture(t); const initial = f.make(); await initial.init(); await initial.close();
  await seed(f, 'ocr-recover-closed', { running: true });
  await fs.writeFile(path.join(f.root, 'state/jobs/ocr-marked-queue.json'), JSON.stringify({ version: 1,
    job: job('ocr-marked-queue'), status: 'queued', createdAt: new Date().toISOString() }));
  let checks = 0;
  const runner = f.make({ checkJob: async () => { checks++; throw prClosed(); } });
  await runner.init();
  for (const name of ['ocr-recover-closed', 'ocr-marked-queue']) assert.equal((await settled(f, name)).reason, 'pr_closed');
  assert.equal(checks, 1);
  assert.equal((await f.events()).some(e => ['create', 'start', 'attach'].includes(e.type)), false);
  await runner.close();
  const next = f.make({ checkJob: () => assert.fail('settled closure must not replay') }); await next.init();
});

test('persisted cancellation recovery keeps foreign ownership ambiguous and queued cleanup inspect-free', { timeout: 10000 }, async t => {
  const f = await fixture(t); const initial = f.make(); await initial.init(); await initial.close();
  await seed(f, 'ocr-foreign-closed', { running: true, foreign: true });
  const record = await f.read('ocr-foreign-closed'); record.cancelReason = 'pr_closed';
  await fs.writeFile(path.join(f.root, 'state/jobs/ocr-foreign-closed.json'), JSON.stringify(record));
  await fs.writeFile(path.join(f.root, 'state/jobs/ocr-queued-closed.json'), JSON.stringify({ version: 1,
    job: job('ocr-queued-closed'), status: 'queued', cancelReason: 'pr_closed', createdAt: new Date().toISOString() }));
  const runner = f.make({ checkJob: () => assert.fail('persisted closure must not query again') }); await runner.init();
  assert.equal((await settled(f, 'ocr-foreign-closed')).status, 'ambiguous');
  assert.equal((await settled(f, 'ocr-queued-closed')).reason, 'pr_closed');
  assert.equal((await f.events()).some(e => ['stop', 'kill', 'rm', 'create', 'start'].includes(e.type)), false);
  assert.ok((await f.events()).filter(e => e.type === 'inspect').every(e => e.args.at(-1) !== 'ocrjob-ocr-queued-closed'));
});

test('unknown recovery preflight releases flock and never signals existing open container', { timeout: 10000 }, async t => {
  const f = await fixture(t); const initial = f.make(); await initial.init(); await initial.close();
  await seed(f, 'ocr-open-recovery', { running: true });
  const refused = f.make({ checkJob: async () => { throw new Error('provider unavailable private details'); } });
  await assert.rejects(refused.init(), { code: 'job_preflight_failed' });
  assert.deepEqual(await f.events(), []);
  const open = f.make({ checkJob: async () => {} }); await open.init();
  assert.equal((await settled(f, 'ocr-open-recovery')).status, 'succeeded');
  assert.equal((await f.events()).some(e => ['create', 'start', 'stop', 'kill'].includes(e.type)), false);
});

test('unknown queued preflight fails closed without Docker', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make({ checkJob: async () => { throw new Error('unknown provider state'); } });
  await runner.init(); await runner.enqueue(job('ocr-unknown-preflight'));
  assert.equal((await settled(f, 'ocr-unknown-preflight')).reason, 'launch_preflight_failed');
  assert.deepEqual(await f.events(), []);
});


test('persisted cancellation recovers exact owned running cleanup without replay', { timeout: 10000 }, async t => {
  const f = await fixture(t); const initial = f.make(); await initial.init(); await initial.close();
  await seed(f, 'ocr-owned-marked', { running: true });
  const record = await f.read('ocr-owned-marked'); record.cancelReason = 'pr_closed';
  await fs.writeFile(path.join(f.root, 'state/jobs/ocr-owned-marked.json'), JSON.stringify(record));
  const runner = f.make({ checkJob: () => assert.fail('retained cancellation needs no fresh provider evidence') });
  await runner.init();
  assert.equal((await settled(f, 'ocr-owned-marked')).reason, 'pr_closed');
  const events = await f.events();
  assert.equal(events.filter(e => e.type === 'stop').length, 1);
  assert.equal(events.filter(e => e.type === 'rm').length, 1);
  assert.equal(events.some(e => ['create', 'start', 'attach'].includes(e.type)), false);
  assert.ok(events.filter(e => e.type === 'termination-intent').every(e => e.cancelReason === 'pr_closed'));
});

test('cancellation accepted after exit zero cannot be overwritten by successful finalization', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  let entered, release;
  const waiting = new Promise(resolve => { entered = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  const original = runner._logger.bind(runner);
  runner._logger = async (...args) => {
    const logger = await original(...args);
    return { ...logger, close: async () => { entered(); await gate; await logger.close(); } };
  };
  await runner.enqueue(job('ocr-finish-race')); await waiting;
  const cancellation = runner.cancelPR({ provider: 'github', repo: 'owner/repo', pr: 7 });
  try { await until(async () => (await f.read('ocr-finish-race')).cancelReason === 'pr_closed'); }
  finally { release(); }
  await cancellation;
  const result = await settled(f, 'ocr-finish-race');
  assert.equal(result.exitCode, 0); assert.equal(result.status, 'failed'); assert.equal(result.reason, 'pr_closed');
});


test('queued closed PR settles without a worker slot while unrelated open work remains running', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make({ maxRunning: 1, maxQueued: 1 }); await runner.init();
  await runner.enqueue(job('ocr-open-slot', { pr: 12, env: [{ name: 'FAKE_HOLD_MS', value: '60000' }] }));
  await until(async () => (await f.events()).some(e => e.type === 'running'));
  await runner.enqueue(job('ocr-close-no-slot'));
  assert.deepEqual(await runner.cancelPR({ provider: 'github', repo: 'owner/repo', pr: 7 }), { cancelled: 1 });
  assert.equal((await f.read('ocr-close-no-slot')).reason, 'pr_closed');
  assert.equal((await f.read('ocr-close-no-slot')).status, 'failed');
  assert.equal((await f.read('ocr-open-slot')).status, 'running');
  assert.equal(runner.workers.size, 1); assert.equal(runner.workers.has('ocr-close-no-slot'), false);
  assert.equal((await f.events()).some(e => e.type === 'create' && e.args.includes('ocrjob-ocr-close-no-slot')), false);
  await runner.enqueue(job('ocr-next-queue', { pr: 9 }));
});

test('startup closes queued PR without consuming the recovered open container slot', { timeout: 10000 }, async t => {
  const f = await fixture(t); const initial = f.make(); await initial.init(); await initial.close();
  await seed(f, 'ocr-root-open', { running: true });
  const active = await f.read('ocr-root-open'); active.job.pr = 12;
  await fs.writeFile(path.join(f.root, 'state/jobs/ocr-root-open.json'), JSON.stringify(active));
  const containerFile = path.join(f.daemon, 'ocrjob-ocr-root-open.container');
  const container = JSON.parse(await fs.readFile(containerFile)); container.Config.Env.push('FAKE_HOLD_MS=60000');
  await fs.writeFile(containerFile, JSON.stringify(container));
  await fs.writeFile(path.join(f.root, 'state/jobs/ocr-start-closed.json'), JSON.stringify({ version: 1,
    job: job('ocr-start-closed'), status: 'queued', createdAt: new Date().toISOString() }));
  const runner = f.make({ maxRunning: 1, maxQueued: 1, checkJob: async task => { if (task.pr === 7) throw prClosed(); } });
  await runner.init();
  assert.equal((await f.read('ocr-start-closed')).status, 'failed');
  assert.equal((await f.read('ocr-start-closed')).reason, 'pr_closed');
  assert.equal((await f.read('ocr-root-open')).status, 'running');
  assert.equal(runner.workers.size, 1); assert.equal(runner.workers.has('ocr-start-closed'), false);
  assert.equal((await f.events()).some(e => ['create', 'start', 'stop', 'kill'].includes(e.type)), false);
});

test('cancelPR confirms current authority only after acquiring the serial owner', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  await runner.enqueue(job('ocr-authority-open', { pr: 12, env: [{ name: 'FAKE_HOLD_MS', value: '60000' }] }));
  await until(async () => (await f.events()).some(e => e.type === 'running'));
  await runner.enqueue(job('ocr-authority-target'));
  const before = await f.read('ocr-authority-target');
  let release, entered, closed = true, checks = 0;
  const gate = new Promise(resolve => { release = resolve; });
  const enteredGate = new Promise(resolve => { entered = resolve; });
  const held = runner._exclusive(async () => { entered(); await gate; }); await enteredGate;
  const cancellation = runner.cancelPR({ provider: 'github', repo: 'owner/repo', pr: 7 }, async () => { checks++; return closed; });
  try { await delay(10); assert.equal(checks, 0); closed = false; }
  finally { release(); }
  await held;
  assert.deepEqual(await cancellation, { cancelled: 0 }); assert.equal(checks, 1);
  assert.deepEqual(await f.read('ocr-authority-target'), before);
  assert.equal((await f.read('ocr-authority-open')).status, 'running');
  assert.equal((await f.events()).some(e => ['stop', 'kill', 'rm'].includes(e.type)), false);
});

test('unknown cancellation authority rejects without mutations and false never unmarks retained cancellation', { timeout: 10000 }, async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  await runner.enqueue(job('ocr-authority-holder', { pr: 12, env: [{ name: 'FAKE_HOLD_MS', value: '60000' }] }));
  await until(async () => (await f.events()).some(e => e.type === 'running'));
  await runner.enqueue(job('ocr-authority-unknown'));
  const identity = { provider: 'github', repo: 'owner/repo', pr: 7 };
  const before = await f.read('ocr-authority-unknown');
  const unavailable = Object.assign(new Error('authority unavailable'), { code: 'provider_unavailable' });
  await assert.rejects(runner.cancelPR(identity, async () => { throw unavailable; }), error => error === unavailable);
  assert.deepEqual(await f.read('ocr-authority-unknown'), before);
  for (const invalid of [null, true, 'closed']) await assert.rejects(runner.cancelPR(identity, invalid), { code: 'invalid_confirmation' });
  assert.deepEqual(await runner.cancelPR(identity, async () => true), { cancelled: 1 });
  const cancelled = await f.read('ocr-authority-unknown');
  assert.deepEqual(await runner.cancelPR(identity, async () => false), { cancelled: 0 });
  assert.deepEqual(await f.read('ocr-authority-unknown'), cancelled);
  assert.equal(cancelled.cancelReason, 'pr_closed');
});

test('managed collection accepts only the job checkout, expected cache and exact two revision request', async t => {
  const { collectionRange } = await import('./source-collection.mjs');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ocr-collect-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const repo = path.join(root, 'repo'), cache = path.join(root, 'cache'), request = path.join(root, 'request');
  const alternate = path.join(repo, '.git/objects/info/alternates'), objects = path.join(cache, 'repo.git/objects');
  await fs.mkdir(objects, { recursive: true });
  await fs.mkdir(path.dirname(alternate), { recursive: true });
  const base = 'b'.repeat(40);
  await fs.writeFile(request, base + '\n' + HEAD + '\n');
  await fs.writeFile(alternate, objects + '\n');
  const read = () => collectionRange(request, repo, cache, HEAD);
  assert.equal(await read(), base);
  await fs.writeFile(alternate, objects + '\n/other\n');
  await assert.rejects(read());
  await fs.writeFile(alternate, objects + '\n');
  for (const input of [base + '\n' + base + '\n', '--flag\n' + HEAD + '\n', base + '\n' + HEAD + '\nextra']) {
    await fs.writeFile(request, input);
    await assert.rejects(read());
  }
  await fs.rename(request, request + '.old');
  await fs.symlink(request + '.old', request);
  await assert.rejects(read());
});

test('interrupted collection stops and removes only the exact owned run, or nothing when absent', async () => {
  const { cleanupCollection } = await import('./source-collection.mjs');
  const id = 'a'.repeat(64), run = 'b'.repeat(36), seen = [];
  const command = async args => {
    seen.push(args);
    if (args[0] === 'ps') {
      assert.ok(args.includes('label=ocr-bridge.collect=' + run));
      assert.ok(args.includes('name=^/ocr-collect-' + run + '$'));
      return seen.length === 1 ? id : '';
    }
    assert.equal(args.at(-1), id);
    return 'true';
  };
  await cleanupCollection(command, run);
  await cleanupCollection(command, run);
  await assert.rejects(cleanupCollection(command, 'invalid'));
  assert.deepEqual(seen.map(args => args[0]), ['ps', 'inspect', 'stop', 'rm', 'ps']);
});

test('collector scratch is private, local to its run and retained until the producer stops', async t => {
  const { collectionScratch, cleanupCollection } = await import('./source-collection.mjs');
  const run = randomUUID(), other = randomUUID();
  const absent = async () => '';
  t.after(async () => {
    await cleanupCollection(absent, run);
    await cleanupCollection(absent, other);
  });
  const create = id => collectionScratch(id, process.getuid(), process.getgid());
  await assert.rejects(create('../unsafe'));
  const first = await create(run), second = await create(other);
  assert.match(first, /^\/dev\/shm\//);
  assert.equal((await fs.stat(first)).mode & 0o777, 0o700);
  await fs.writeFile(path.join(first, 'file'), 'retained');
  await assert.rejects(create(run));
  await assert.rejects(cleanupCollection(async args => {
    if (args[0] === 'ps') return 'a'.repeat(64);
    if (args[0] === 'inspect') return 'true';
    throw Error('stop failed');
  }, run), /stop failed/);
  assert.equal(await fs.readFile(path.join(first, 'file'), 'utf8'), 'retained');
  await cleanupCollection(absent, run);
  await assert.rejects(fs.stat(first), {code:'ENOENT'});
  assert.ok((await fs.stat(second)).isDirectory());
});

for (const depth of ['quick','deep']) test(depth + ' checkpoint survives an image change once with only pinned read-only inputs', async t => {
  const f = await fixture(t);
  const digest = c => 'sha256:' + c.repeat(64);
  const cfg = { image: digest('a'), analysisImage: digest('b'), verifyHead: true,
    checkJob: async () => ({state:'open',head:HEAD}),
    resolveEnv: async () => ({...credentials, OCR_REVIEW_DEPTH:depth, FAKE_EXIT:'75', FAKE_HOLD_MS:'700'}) };
  const old = f.make(cfg);
  await old.init();
  const name = 'ocr-upgrade';
  await old.enqueue(job(name));
  await until(async () => (await f.events()).some(e => e.type === 'running'));
  const tmp = path.join(f.root,'tmp',name);
  const id = randomUUID();
  const dir = path.join(tmp,'ocr-home/.opencodereview/sessions/workspace-repo');
  await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(dir,id+'.jsonl'),'journal');
  await fs.writeFile(path.join(tmp,'result.json'), JSON.stringify({session_id:id}));
  await fs.writeFile(path.join(tmp,'review.session'),id);
  await fs.writeFile(path.join(f.root,'results',name,'collection/evidence.json'),'bundle');
  await fs.writeFile(path.join(tmp,'review.active'),'result');
  await old.close();
  assert.equal((await f.read(name)).reason,'checkpointed');
  assert.equal(await fs.readFile(path.join(tmp,'review.stop'),'utf8'),'result');
  const updated = { ...cfg, image:digest('c'), resolveEnv: async () => ({ ...credentials, OCR_REVIEW_DEPTH:depth }) };
  const next = f.make(updated); await next.init();
  const child = 'ocr-resume-' + (await f.read(name)).runId;
  const done = await settled(f,child);
  assert.equal(done.status,'succeeded');
  assert.equal(done.deadlineAt,(await f.read(name)).deadlineAt);
  assert.equal(done.resumeOf,name);
  const parent = await f.read(name);
  for (const mismatch of [{resumeOf:'unknown'}, {deadlineAt:done.deadlineAt+1},
    {job:{...done.job,head:'b'.repeat(40)}}]) {
    await assert.rejects(next._resumeInputs({...done,...mismatch},{OCR_REVIEW_DEPTH:depth},parent.cacheKey),
      {code:'invalid_resume_parent'});
  }
  await assert.rejects(next._resumeInputs(done,{OCR_REVIEW_DEPTH:depth === 'deep' ? 'quick' : 'deep'},parent.cacheKey),
    {code:'invalid_resume_parent'});
  const priorJournal=path.join(dir,id+'.jsonl');
  await fs.rename(priorJournal,priorJournal+'.saved');
  await fs.symlink(priorJournal+'.saved',priorJournal);
  await assert.rejects(next._resumeInputs(done,{OCR_REVIEW_DEPTH:depth},parent.cacheKey),{code:'invalid_resume_file'});
  await next.close();
  const restart = f.make(updated); await restart.init(); await restart.close();
  const creates = (await f.events()).filter(e=>e.type==='create');
  assert.equal(creates.length,2);
  const args = creates[1].args;
  assert.equal(args.at(-1),updated.image);
  assert.ok(args.includes('OCR_RESUME_SESSION='+id));
  for (const file of ['result.json',id+'.jsonl']) assert.ok(args.some(a=>a.includes('/'+file+',target=/ocr-resume/') && a.endsWith(',readonly')));
  assert.ok(!args.some(a=>a.includes('source='+tmp+',')));
  assert.equal(await fs.readFile(path.join(f.root,'results',child,'collection/evidence.json'),'utf8'),'bundle');
});

test('aborted collector defers cleanup to durable terminal path and retains reason across cleanup failure', async t => {
  const { collectForWorker } = await import('./source-collection.mjs');
  const f = await fixture(t);
  const runner = f.make(); await runner.init();
  const record = { job: job('cleanup-private'), status: 'running', collecting: true, runId: randomUUID() };
  let attempts = 0;
  const command = async () => { if (++attempts === 1) throw new Error('collector unavailable'); return ''; };
  await collectForWorker({ command, record, root: f.root, output: f.root, signal: AbortSignal.abort() });
  assert.equal(attempts, 0);
  runner._command = command;
  await assert.rejects(runner._finish(record, 'failed', 'pr_closed'), /collector unavailable/);
  const saved = await f.read(record.job.name);
  assert.equal(saved.reason, 'pr_closed');
  assert.equal(saved.cleanupPending, true);
  runner._inspect = async () => null;
  await runner._execute(saved, new AbortController().signal);
  assert.equal((await f.read(record.job.name)).cleanupPending, false);
  assert.equal(attempts, 2);
});

test('only manual deep at the same PR revision gets the private read-only question file', async t => {
  const f = await fixture(t); const runner = f.make(); await runner.init();
  const request = { repo: 'owner/repo', pr: 7, base: 'main', head: HEAD,
    cfg: { runner: 'docker', llmUrl: 'https://gateway.example.test/v1', llmModel: 'code-review',
      concurrency: '2', maxNits: '3', incremental: 'true', language: 'English' } };
  const quick = buildReviewJob(request);
  await runner.enqueue(quick);
  const { cacheKey } = await settled(f, quick.name);
  const file = path.join(f.root, 'tmp', quick.name, 'review-questions.json');
  await fs.writeFile(file, 'private', { mode: 0o600 });
  const deep = { ...request, manual: true, instruction: 'deep check callers' };
  for (const delta of [{ head: 'c'.repeat(40) }, { base: 'other' }, { pr: 8 }, { repo: 'other/app' },
    { manual: false }, { instruction: 'deeper' }]) {
    assert.equal(await runner._questionFile(buildReviewJob({ ...deep, ...delta }), cacheKey), undefined);
  }
  const input = buildReviewJob(deep);
  assert.ok(cacheKey);
  // Older jobs retained the authority fields on the job before recording the derived key.
  delete runner.records.get(quick.name).cacheKey;
  assert.equal(await runner._questionFile(input, 'wrong'), undefined);
  await runner.enqueue(input);
  assert.equal((await settled(f, input.name)).status, 'succeeded');
  const mounts = (await f.events()).filter(e => e.type === 'create').flatMap(e => e.args.filter(a => a.includes('/ocr-private')));
  assert.deepEqual(mounts, ['type=bind,source=' + file + ',target=/ocr-private/review-questions.json,readonly']);
  await fs.unlink(file);
  await fs.symlink('/etc/passwd', file);
  await assert.rejects(runner._questionFile(input, cacheKey), { code: 'invalid_question_file' });
});

test('only successful jobs invoke receiver-side synchronization after durable cleanup', async t => {
  const f = await fixture(t);
  const seen = [];
  const runner = f.make({ onSuccess: async (request, startedAt) => {
    const saved = await f.read(request.name);
    seen.push([request.name, startedAt === Date.parse(saved.startedAt), saved.status, saved.cleanupPending]);
    throw new Error('permission denied');
  } });
  await runner.init();
  await runner.enqueue(job('sync-eligible'));
  await until(() => seen.length === 1 && !runner.workers.size);
  assert.deepEqual(seen, [['sync-eligible',true,'succeeded',false]]);
  assert.equal((await f.read('sync-eligible')).status,'succeeded');
  const bad = job('sync-ineligible',{head:'b'.repeat(40)});
  bad.env.push({name:'FAKE_START_FAIL',value:'1'});
  await runner.enqueue(bad);
  assert.notEqual((await settled(f,bad.name)).status,'succeeded');
  assert.equal(seen.length,1);
});

test('quiet window coalesces automatic pushes across restart without holding the worker', async t => {
  const f = await fixture(t);
  let head = HEAD;
  const cfg = {verifyHead:true, debounceMs:60000, checkJob: async () => ({state:'open',head})};
  const old=f.make(cfg); await old.init();
  await old.enqueue(job('ocr-burst-a'));
  head='b'.repeat(40);
  await old.enqueue(job('ocr-burst-b',{head}));
  assert.equal((await f.read('ocr-burst-a')).reason,'pr_superseded');
  const record=await f.read('ocr-burst-b');
  assert.ok(record.notBefore > Date.now());
  await old.close();
  const next=f.make(cfg);await next.init();
  assert.equal(next.workers.size,0);
  await next.enqueue(job('ocr-urgent',{head,pr:8,env:[{name:'OCR_MANUAL_REVIEW',value:'true'}]}));
  assert.equal((await settled(f,'ocr-urgent')).status,'succeeded');
  assert.equal((await f.read('ocr-burst-b')).status,'queued');
  assert.ok(await next.inFlight('owner/repo',7,head,{manual:true,provider:'github'}));
  assert.equal((await settled(f,'ocr-burst-b')).status,'succeeded');
  assert.equal((await f.events()).filter(e=>e.type==='create').length,2);
  await next.close();
});

test('debounce wakes the newest automatic job once',async t=>{
  const f=await fixture(t);
  const runner=f.make({debounceMs:100,verifyHead:true,checkJob:async()=>({state:'open',head:HEAD})});
  await runner.init();await runner.enqueue(job('ocr-wake'));
  const done=await settled(f,'ocr-wake');
  assert.ok(Date.parse(done.startedAt)>=done.notBefore);
  await runner.close();
});

test('superseding a running review flushes its private journal for the new head only', async t=>{
  const f=await fixture(t);
  let head=HEAD;
  const runner=f.make({image:'sha256:'+'1'.repeat(64),analysisImage:'sha256:'+'2'.repeat(64),verifyHead:true,
    checkJob:async()=>({state:'open',head}), resolveEnv:async j=>({...credentials,OCR_REVIEW_DEPTH:'quick',
      ...(j.head===HEAD?{FAKE_EXIT:'75',FAKE_HOLD_MS:'1200'}:{})})});
  await runner.init();
  const name='ocr-superseded-parent';
  await runner.enqueue(job(name));
  await until(async () => (await f.events()).some(e=>e.type==='running'));
  const tmp=path.join(f.root,'tmp',name),id=randomUUID();
  const dir=path.join(tmp,'ocr-home/.opencodereview/sessions/workspace-repo');
  await fs.mkdir(dir,{recursive:true});
  await fs.writeFile(path.join(dir,id+'.jsonl'),'journal');
  await fs.writeFile(path.join(tmp,'result.json'),'partial');
  await fs.writeFile(path.join(tmp,'review.session'),id);
  await fs.writeFile(path.join(tmp,'revision.policy'),'a'.repeat(64));
  await fs.writeFile(path.join(f.root,'results',name,'collection/evidence.json'),'old');
  await fs.writeFile(path.join(tmp,'review.active'),'result');
  head='b'.repeat(40);
  await runner.enqueue(job('ocr-next-revision',{head}));
  assert.equal(await fs.readFile(path.join(tmp,'review.stop'),'utf8'),'result');
  assert.equal((await settled(f,'ocr-next-revision')).status,'succeeded');
  const parent=await f.read(name);
  assert.equal(parent.reason,'pr_superseded');
  assert.equal(parent.exitCode,75);
  const args=(await f.events()).filter(e=>e.type==='create').at(-1).args;
  assert.ok(args.includes('OCR_PRIOR_SESSION='+id));
  assert.ok(args.includes('OCR_REVISION_HEAD='+HEAD));
  assert.equal(args.filter(a=>a.includes('target=/ocr-prior/')&&a.endsWith(',readonly')).length,3);
  assert.ok(!args.some(a=>a.includes('target=/ocr-resume/')));
  await runner.close();
});

test('first automatic baseline survives pushes, hands only complete work to the newest head, then yields to supersession', async t => {
  const f = await fixture(t);
  let head = HEAD;
  const runner = f.make({ image:'sha256:'+'1'.repeat(64), analysisImage:'sha256:'+'2'.repeat(64),
    verifyHead:true, debounceMs:90000, checkJob:async()=>({state:'open',head}),
    resolveEnv:async()=>({...credentials, OCR_REVIEW_DEPTH:'quick', OCR_NO_PUBLIC_CHECKPOINT:'1', FAKE_HOLD_MS:'1500'}) });
  const input = name => {
    const j = job(name,{head});
    j.env.push({name:'OCR_CHECKPOINT',value:'true'});
    return j;
  };
  await runner.init();
  const name = 'ocr-first';
  await runner.enqueue(input(name));
  assert.ok((await f.read(name)).notBefore > Date.now()+80000);
  await runner.inFlight('owner/repo',7,head,{manual:true,provider:'github'});
  await until(async()=> (await f.events()).some(e=>e.type==='running'));
  const first = await f.read(name);
  const pin = path.join(f.root,'cache/git',first.cacheKey,'repo.git/refs/heads/ocr-retained',name);
  await fs.mkdir(pin,{recursive:true});
  const base='e'.repeat(40);
  await fs.writeFile(path.join(pin,'base'),base+'\n');
  await fs.writeFile(path.join(pin,'head'),HEAD+'\n');
  const id=randomUUID();
  const selected=['finding.rs','question.rs','clean.rs'].map((p,i)=>({path:p,item_id:String(i).repeat(64),fingerprint:'a'.repeat(64)}));
  const data={status:'complete',session_id:id,comments:[{path:'finding.rs'}],warnings:[{type:'investigation_needed',file:'question.rs'}],
    manifest:{run_id:id,operation:'review',terminal_state:'complete',schema_version:'ocr.run-manifest/v1',
      input:{resolved_head:HEAD,resolved_base:base},coverage:{selected,completed:selected,reused:[],failed:[],waived:[],excluded:[]}}};
  await fs.writeFile(path.join(f.root,'tmp',name,'result.json'), JSON.stringify(data));
  await fs.writeFile(path.join(f.root,'results',name,'collection/evidence.json'), JSON.stringify({head_sha:HEAD,base_sha:base}));
  head='b'.repeat(40); await runner.enqueue(input('ocr-between'));
  head=HEAD;
  assert.equal((await runner.enqueue(input(name))).created,false);
  assert.equal((await f.read('ocr-between')).reason,'pr_superseded');
  head='b'.repeat(40); await runner.enqueue(input('ocr-between-again'));
  head='c'.repeat(40); await runner.enqueue(input('ocr-latest'));
  assert.equal((await f.read(name)).cancelReason,undefined);
  assert.equal((await f.read('ocr-between-again')).reason,'pr_superseded');
  assert.ok(!(await f.read('ocr-latest')).notBefore);
  await until(async()=> (await f.events()).filter(e=>e.type==='running').length===2);
  assert.equal((await f.read(name)).status,'succeeded');
  const args=(await f.events()).filter(e=>e.type==='create').at(-1).args;
  const prior=JSON.parse(args.find(a=>a.startsWith('OCR_PRIVATE_BASELINE=')).split('=')[1]);
  assert.equal(prior.head,HEAD);
  assert.deepEqual(prior.revisit,['finding.rs','question.rs']);
  head='d'.repeat(40); await runner.enqueue(input('ocr-successor'));
  const wait=(await f.read('ocr-successor')).notBefore-Date.now();
  assert.ok(wait>15000 && wait<=20000);
  assert.equal((await settled(f,'ocr-latest')).reason,'pr_superseded');
  await runner.close();
});

test('running baseline reattaches across a newer head but still responds to closure', async t => {
  for (const state of ['open','closed']) await t.test(state,async sub=>{
    const f=await fixture(sub), first=f.make(); await first.init(); await first.close();
    const name='ocr-pinned';
    await seed(f,name,{running:true});
    const record=await f.read(name);
    await fs.writeFile(path.join(f.root,'state/jobs',name+'.json'), JSON.stringify({...record,baseline:true}));
    const runner=f.make({verifyHead:true,checkJob:async()=>({state,head:'b'.repeat(40)})});
    await runner.init();
    assert.equal((await settled(f,name)).reason,state==='open'?'exit_zero':'pr_closed');
    await runner.close();
  });
});

test('incomplete or misbound private baselines cannot advance coverage', async t=>{
  const f=await fixture(t), runner=f.make();
  await runner.init();
  const record={job:job('ocr-denied'),cacheKey:'a'.repeat(64)}, container={env:[]};
  const tmp=path.join(f.root,'tmp',record.job.name);
  await fs.mkdir(tmp);
  const id=randomUUID(), selected=[{path:'a',item_id:'a'.repeat(64),fingerprint:'b'.repeat(64)}];
  const good={status:'complete',session_id:id,manifest:{run_id:id,operation:'review',terminal_state:'complete',
    schema_version:'ocr.run-manifest/v1',input:{resolved_head:HEAD,resolved_base:'e'.repeat(40)},
    coverage:{selected,completed:selected,reused:[],failed:[],waived:[],excluded:[]}}};
  for(const change of [{status:'partial'},{status:'failed'},{session_id:randomUUID()},
      {warnings:[{type:'review_filter_unavailable'}]},
      {manifest:{...good.manifest,input:{...good.manifest.input,resolved_head:'b'.repeat(40)}}}]) {
    await fs.writeFile(path.join(tmp,'result.json'), JSON.stringify({...good,...change}));
    assert.equal(await runner._completedBaseline(record,container),undefined);
  }
  await runner.close();
});

test('same-head reopen admits one verified generation after close and restart', async t => {
  const f = await fixture(t), task = job('ocr-reopen');
  let state = 'open';
  const cfg = { verifyHead: true, debounceMs: 60000, checkJob: async () => ({ state, head: HEAD }) };
  let runner = f.make(cfg);
  await runner.init();
  await runner.enqueue(task);
  for (const generation of [1, 2]) {
    await runner.cancelPR({ provider: 'github', repo: 'owner/repo', pr: 7 });
    await runner.close();
    runner = f.make(cfg);
    await runner.init();
    state = 'closed';
    await assert.rejects(runner.enqueue(task), { code: 'pr_closed' });
    state = 'open';
    const name = task.name + '-g' + generation;
    assert.deepEqual(await runner.enqueue(task), { created: true, name });
    assert.deepEqual(await runner.enqueue(task), { created: false, name });
    assert.equal((await f.read(task.name)).reason, 'pr_closed');
  }
  await runner.close();
});
