// run-review.sh against a local origin: the unchanged-rebase skip, the
// severity rubric in the generated rule file, and the optional git grep
// wrapper (git-shim.sh).
//
// `ocr` and the poster are stubs that record how they were called; git is real.
// The script's GitHub remote URL is redirected to a local bare repository with
// GIT_CONFIG_* url.insteadOf, so nothing touches the network.
import test from 'node:test';
import { checkpointPolicy } from './review-context.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync, spawn } from 'node:child_process';

const here = path.dirname(new URL(import.meta.url).pathname);
const script = path.join(here, 'run-review.sh');
const shim = path.join(here, 'git-shim.sh');
const REAL_GIT = execFileSync('sh', ['-c', 'command -v git']).toString().trim();
const timeoutSetting = process.env.OCR_TEST_COMMAND_TIMEOUT_MS ?? '10000';
const commandTimeoutMs = Number(timeoutSetting);
if (!/^\d+$/.test(timeoutSetting) || !Number.isSafeInteger(commandTimeoutMs)
    || commandTimeoutMs < 10000 || commandTimeoutMs > 120000) {
  throw new Error('OCR_TEST_COMMAND_TIMEOUT_MS must be an integer from 10000 through 120000');
}

const gitEnv = {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid',
  GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid',
  GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
};
const git = (cwd, ...args) => execFileSync(REAL_GIT, args, {
  cwd, env: { ...process.env, ...gitEnv }, stdio: ['ignore', 'pipe', 'pipe'],
}).toString().trim();

const write = (dir, file, text) => {
  fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
  fs.writeFileSync(path.join(dir, file), text);
};

const commit = (dir, file, text, message) => {
  write(dir, file, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
};

// Default fixture base has no project rule. Compute its identity from the
// review settings, separately from the worker's current environment.
const fixturePolicy = () => checkpointPolicy('',
  { OCR_LLM_MODEL: 'm', OCR_REPORT_STYLE: 'native' }).policy;

// A work repo plus a bare origin; `publish` pushes main and a PR head ref.
const setup = async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-run-'));
  const work = path.join(root, 'work');
  const origin = path.join(root, 'origin.git');
  fs.mkdirSync(work);
  git(root, 'init', '-q', '--bare', origin);
  git(origin, 'config', 'uploadpack.allowAnySHA1InWant', 'true');
  git(work, 'init', '-q', '-b', 'main');
  git(work, 'remote', 'add', 'origin', origin);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  // ocr stub: `config set` is a no-op; `review` logs its argv and writes a
  // result to --output.
  write(bin, 'ocr', `#!/usr/bin/env bash
if [ "$1" = config ]; then printf '%s\\n' "$*" >> "${root}/ocr-config.log"; fi
if [ "$1" = review ]; then
  printf '%s\\n' "$*" >> "${root}/ocr.log"
  while [ $# -gt 0 ]; do [ "$1" = --output ] && out="$2"; shift; done
  printf '{"status":"complete","comments":[]}' > "$out"
fi
exit 0
`);
  fs.chmodSync(path.join(bin, 'ocr'), 0o755);
  const poster = path.join(root, 'poster.mjs');
  fs.writeFileSync(poster, `import fs from 'node:fs';
fs.appendFileSync(${JSON.stringify(path.join(root, 'poster.log'))},
  JSON.stringify({ argv: process.argv.slice(2), head: process.env.OCR_REVIEWED_HEAD,
    base: process.env.OCR_BASE_SHA, previous: process.env.CHECKPOINT_SHA,
    policy: process.env.OCR_REVIEW_POLICY_SHA,
    result: process.argv[2]?.startsWith('--') ? undefined : JSON.parse(fs.readFileSync(process.argv[2], 'utf8')) }) + '\\n');
if (process.argv[2] === '--review-context') {
  if (process.env.CONTEXT_FAIL === '1') process.exit(1);
  console.log(JSON.stringify({policySha:'e'.repeat(64),contextualPaths:0}));
}
process.exit(Number(process.env.POSTER_EXIT || 0));
`);
  const publish = (refs) => {
    for (const [ref, sha] of Object.entries(refs)) {
      git(work, 'push', '-q', '-f', 'origin', `${sha}:${ref}`);
    }
  };
  const portFile = path.join(root, 'api-port');
  const api = spawn(process.execPath, ['--input-type=module', '-e', `
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const root = process.argv[1];
const server = http.createServer((req, res) => {
  fs.appendFileSync(path.join(root, 'api-requests.log'), req.method + ' ' + req.url + '\\n');
  res.setHeader('Content-Type', 'application/json');
  if (req.method !== 'GET' || !['/repos/o/r/pulls/7', '/repos/o/r/pulls/8'].includes(req.url.toLowerCase())) {
    res.writeHead(404); res.end('{}'); return;
  }
  const file = path.join(root, 'pr-state.json');
  const value = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { state: 'open' };
  res.writeHead(value.httpStatus || 200); res.end(JSON.stringify(value));
});
server.listen(0, '127.0.0.1', () => fs.writeFileSync(path.join(root, 'api-port'), String(server.address().port)));
`, root], { stdio: 'ignore' });
  let startupError;
  api.once('error', error => { startupError = error; });
  t.after(async () => {
    if (api.exitCode === null && api.signalCode === null && api.pid) {
      const exited = new Promise(resolve => api.once('exit', resolve));
      api.kill('SIGKILL'); await exited;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const readyBy = Date.now() + 3000;
  while (!fs.existsSync(portFile)) {
    if (startupError || api.exitCode !== null || api.signalCode !== null || Date.now() >= readyBy)
      throw new Error('fixture API failed to become ready');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  const githubApi = 'http://127.0.0.1:' + fs.readFileSync(portFile, 'utf8');
  const policy = fixturePolicy();
  const runOptions = env => ({
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        ...gitEnv,
        GIT_CONFIG_GLOBAL: path.join(root, 'gitconfig'),
        GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: `url.${origin}.insteadOf`,
        GIT_CONFIG_VALUE_0: 'https://github.com/o/r.git',
        GIT_TOKEN: 't', REPO: 'o/r', PR_NUMBER: '7', GIT_PROVIDER: 'github', GITHUB_API_URL: githubApi,
        OCR_LLM_URL: 'http://llm.invalid/v1', OCR_LLM_MODEL: 'm', OCR_LLM_TOKEN: 'x',
        OCR_TMPDIR: path.join(root, 'tmp'),
        OCR_WORKDIR: path.join(root, 'workspace'),
        OCR_POSTER: poster,
        ...(env.CHECKPOINT_SHA && { CHECKPOINT_POLICY_SHA: policy }),
        ...env,
      },
      encoding: 'utf8',
      timeout: commandTimeoutMs,
    });
  const readResult = result => {
    const read = (name) => (fs.existsSync(path.join(root, name))
      ? fs.readFileSync(path.join(root, name), 'utf8').trim().split('\n').filter(Boolean)
      : []);
    return {
      status: result.status,
      stderr: result.stderr,
      reviews: read('ocr.log'),
      configs: read('ocr-config.log'),
      posts: read('poster.log').map((line) => JSON.parse(line)),
    };
  };
  const run = (env, args = []) => readResult(spawnSync('bash', [script, ...args], runOptions(env)));
  const runAsync = (env, args = []) => new Promise((resolve, reject) => {
    const child = spawn('bash', [script, ...args], runOptions(env));
    let stderr = '';
    child.stdout.resume(); child.stderr.on('data', chunk => { stderr += chunk; });
    child.once('error', reject);
    child.once('close', status => resolve(readResult({ status, stderr })));
    t.after(async () => {
      if (child.exitCode === null && child.signalCode === null) {
        const exited = new Promise(resolve => child.once('close', resolve));
        child.kill('SIGKILL'); await exited;
      }
    });
  });
  return { root, work, publish, run, runAsync, githubApi };
};

const reset = (root) => {
  for (const name of ['ocr.log', 'ocr-config.log', 'poster.log']) fs.rmSync(path.join(root, name), { force: true });
};

const cacheFixture = async t => {
  const f = await setup(t);
  const base = commit(f.work, 'base.txt', 'base\n', 'base');
  const head = commit(f.work, 'src/a.rs', 'fn first() {}\n', 'first');
  f.publish({ 'refs/heads/main': base, 'refs/pull/7/head': head });
  const cache = path.join(f.root, 'cache'); fs.mkdirSync(cache);
  const env = (name, extra = {}) => ({ BASE_REF: 'main', HEAD_SHA: head, OCR_GIT_CACHE_DIR: cache,
    OCR_JOB_NAME: name, OCR_TMPDIR: path.join(f.root, name + '-tmp'),
    OCR_WORKDIR: path.join(f.root, name + '-repo'), ...extra });
  return { ...f, base, head, cache, env, bare: path.join(cache, 'repo.git') };
};

test('shared cache reuses objects, pins both endpoints and preserves force-pushed old checkouts through GC', async t => {
  const f = await cacheFixture(t);
  const first = f.run(f.env('first'));
  assert.equal(first.status, 0, first.stderr);
  const old = path.join(f.root, 'first-repo');
  assert.equal(fs.readFileSync(path.join(old, '.git/objects/info/alternates'), 'utf8').trim(), path.join(f.bare, 'objects'));
  assert.match(git(old, 'count-objects', '-v'), /^count: 0\nsize: 0\nin-pack: 0\npacks: 0\n/);
  assert.equal(git(f.root, '--git-dir=' + f.bare, 'config', 'gc.auto'), '0');
  assert.equal(git(f.root, '--git-dir=' + f.bare, 'config', 'maintenance.auto'), 'false');
  const lockInode = fs.statSync(path.join(f.cache, 'lock')).ino;
  git(f.work, 'checkout', '-q', '-B', 'replacement', f.base);
  const replacement = commit(f.work, 'src/a.rs', 'fn replacement() {}\n', 'replacement');
  git(f.work, 'checkout', '-q', '-B', 'new-base', f.base);
  const newBase = commit(f.work, 'unrelated.txt', 'new base\n', 'new base');
  f.publish({ 'refs/heads/main': newBase, 'refs/pull/7/head': replacement });
  const second = f.run(f.env('second', { HEAD_SHA: replacement }));
  assert.equal(second.status, 0, second.stderr);
  const current = path.join(f.root, 'second-repo');
  assert.equal(git(current, 'rev-parse', 'HEAD'), replacement);
  assert.equal(git(current, 'rev-parse', 'origin/main'), newBase);
  assert.equal(fs.readFileSync(path.join(current, 'src/a.rs'), 'utf8'), 'fn replacement() {}\n');
  for (const [name, base, head] of [['first', f.base, f.head], ['second', newBase, replacement]]) {
    assert.equal(git(f.root, '--git-dir=' + f.bare, 'rev-parse', 'refs/heads/ocr-retained/' + name + '/base'), base);
    assert.equal(git(f.root, '--git-dir=' + f.bare, 'rev-parse', 'refs/heads/ocr-retained/' + name + '/head'), head);
  }
  execFileSync('flock', ['-x', path.join(f.cache, 'lock'), REAL_GIT, '--git-dir=' + f.bare, 'gc', '--prune=now'], { env: { ...process.env, ...gitEnv }, stdio: 'pipe' });
  assert.equal(git(old, 'rev-parse', 'HEAD'), f.head);
  assert.equal(git(old, 'show', 'HEAD:src/a.rs'), 'fn first() {}');
  assert.equal(fs.readFileSync(path.join(old, 'src/a.rs'), 'utf8'), 'fn first() {}\n');
  assert.equal(fs.statSync(path.join(f.cache, 'lock')).ino, lockInode);
  assert.doesNotMatch(fs.readFileSync(path.join(f.bare, 'config'), 'utf8'), /git-test-private|llm-test-private|\[credential/);
});

test('same-repository concurrent bootstraps serialize fetches and retain independent checkouts', async t => {
  const f = await cacheFixture(t);
  const otherHead = commit(f.work, 'src/b.rs', 'fn other() {}\n', 'other head');
  f.publish({ 'refs/pull/8/head': otherHead });
  const events = path.join(f.root, 'cache-fetch-events');
  write(f.root, 'bin/git', `#!${process.execPath}
const fs=require('node:fs'), cp=require('node:child_process');
const args=process.argv.slice(2), fetch=args.includes('fetch')&&args.some(x=>x.startsWith('--git-dir='));
if(fetch){fs.appendFileSync(${JSON.stringify(events)},'start\\n');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);}
const result=cp.spawnSync(${JSON.stringify(REAL_GIT)},args,{stdio:'inherit'});
if(fetch)fs.appendFileSync(${JSON.stringify(events)},'end\\n');
process.exit(result.status??1);
`);
  fs.chmodSync(path.join(f.root, 'bin/git'), 0o755);
  const results = await Promise.all([f.runAsync(f.env('parallel-a')),
    f.runAsync(f.env('parallel-b', { PR_NUMBER: '8', HEAD_SHA: otherHead }))]);
  for (const r of results) assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(events, 'utf8').trim().split('\n'), ['start', 'end', 'start', 'end']);
  for (const [name, head] of [['parallel-a', f.head], ['parallel-b', otherHead]]) {
    assert.equal(git(path.join(f.root, name + '-repo'), 'rev-parse', 'HEAD'), head);
  }
  git(path.join(f.root, 'parallel-a-repo'), 'update-ref', 'refs/heads/private', f.base);
  assert.throws(() => git(path.join(f.root, 'parallel-b-repo'), 'rev-parse', '--verify', 'refs/heads/private'));
});

test('cache checkpoint fetch pins an out-of-range commit before borrowing it', async t => {
  const f = await cacheFixture(t);
  git(f.work, 'checkout', '-q', '-b', 'checkpoint', f.base);
  const checkpoint = commit(f.work, 'checkpoint.txt', 'old separate history\n', 'checkpoint');
  f.publish({ 'refs/keep/checkpoint': checkpoint });
  const r = f.run(f.env('checkpoint-job', { CHECKPOINT_SHA: checkpoint, CHECKPOINT_BASE_SHA: f.base }));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(git(f.root, '--git-dir=' + f.bare, 'rev-parse', 'refs/heads/ocr-retained/checkpoint-job/checkpoint-' + checkpoint), checkpoint);
  assert.equal(git(path.join(f.root, 'checkpoint-job-repo'), 'show', checkpoint + ':checkpoint.txt'), 'old separate history');
  assert.match(r.reviews[0], new RegExp(`--from ${f.base} `), 'nonancestor checkpoint retains the full comparison');
});

test('checkpoint with unrelated history falls back to the pinned full range', async t => {
  const f = await cacheFixture(t);
  git(f.work, 'checkout', '-q', '--orphan', 'unrelated');
  const checkpoint = commit(f.work, 'checkpoint.txt', 'unrelated history\n', 'orphan');
  f.publish({ 'refs/keep/unrelated': checkpoint });
  const result = f.run(f.env('orphan-job', { CHECKPOINT_SHA: checkpoint, CHECKPOINT_BASE_SHA: f.base }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.reviews.length, 1);
  assert.match(result.reviews[0], new RegExp(`--from ${f.base} `));
});

test('checkpoint cannot hide a whitespace-only change to a string literal', async t => {
  const { root, work, publish, run } = await setup(t);
  fs.mkdirSync(path.join(root, 'tmp'));
  const base = commit(work, 'base.txt', 'base\n', 'base');
  const previous = commit(work, 'title.go', 'const title = "a b"\n', 'previous');
  const head = commit(work, 'title.go', 'const title = "ab"\n', 'change title');
  publish({ 'refs/heads/main': base, 'refs/pull/7/head': head });
  const result = run({ BASE_REF: 'main', HEAD_SHA: head, CHECKPOINT_SHA: previous, CHECKPOINT_BASE_SHA: base });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.reviews.length, 1);
  assert.match(result.reviews[0], new RegExp(`--from ${previous} `));
  assert.ok(result.posts.every(p => !p.argv.includes('--carry-forward')));
});

test('same-head checkpoint never feeds an empty range to OCR', async t => {
  const f = await cacheFixture(t);
  const result = f.run(f.env('same-head', { CHECKPOINT_SHA: f.head, CHECKPOINT_BASE_SHA: f.base }));
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.reviews.length, 1);
  assert.match(result.reviews[0], new RegExp(`--from ${f.base} `));
});

test('missing and changed checkpoint policy require the full comparison', async t => {
  const f = await cacheFixture(t);
  const head = commit(f.work, 'src/b.rs', 'fn second() {}\n', 'second');
  f.publish({ 'refs/pull/7/head': head });
  for (const [name, overrides] of [
    ['legacy', { CHECKPOINT_POLICY_SHA: '' }], ['changed', { CHECKPOINT_POLICY_SHA: 'a'.repeat(64) }],
    ['effort', { OCR_EFFORT: 'high' }], ['forced', { OCR_MANUAL_REVIEW: 'true', OCR_FORCE_FULL: 'true' }],
    ['short', { CHECKPOINT_SHA: f.head.slice(0, 7) }],
  ]) {
    reset(f.root);
    const result = f.run(f.env(name, { HEAD_SHA: head, CHECKPOINT_SHA: f.head,
      CHECKPOINT_BASE_SHA: f.base, ...overrides }));
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.reviews.length, 1);
    assert.match(result.reviews[0], new RegExp(`--from ${f.base} `), name);
  }
});

test('cache shared clones retain gitlinks without initializing submodules', async t => {
  const f = await cacheFixture(t);
  write(f.work, '.gitmodules', '[submodule "nested"]\n path = nested\n url = file:///must-not-access-submodule\n');
  git(f.work, 'add', '.gitmodules');
  git(f.work, 'update-index', '--add', '--cacheinfo', '160000,' + f.head + ',nested');
  git(f.work, 'commit', '-q', '-m', 'gitlink');
  const head = git(f.work, 'rev-parse', 'HEAD');
  f.publish({ 'refs/pull/7/head': head });
  const r = f.run(f.env('gitlink-job', { HEAD_SHA: head }));
  assert.equal(r.status, 0, r.stderr);
  const checkout = path.join(f.root, 'gitlink-job-repo');
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), head);
  assert.match(git(checkout, 'ls-files', '--stage', 'nested'), /^160000 /);
  assert.equal(fs.existsSync(path.join(checkout, '.git/modules')), false);
  assert.equal(fs.existsSync(path.join(checkout, 'nested/.git')), false);
});

test('cache bootstrap deadline reaps its writer and releases the persistent flock', async t => {
  const f = await cacheFixture(t);
  const pidFile = path.join(f.root, 'blocked-git-pid');
  write(f.root, 'bin/git', `#!${process.execPath}
const fs=require('node:fs'),cp=require('node:child_process'),args=process.argv.slice(2);
if(args.includes('fetch')&&args.some(x=>x.startsWith('--git-dir='))){
 fs.writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setInterval(()=>{},1000);
}else{const r=cp.spawnSync(${JSON.stringify(REAL_GIT)},args,{stdio:'inherit'});process.exit(r.status??1);}
`);
  fs.chmodSync(path.join(f.root, 'bin/git'), 0o755);
  const deadlineMs = commandTimeoutMs > 10000 ? 60000 + Math.floor(commandTimeoutMs / 2) : 62000;
  const r = f.run(f.env('deadline-job', { OCR_JOB_DEADLINE_AT: String(Date.now() + deadlineMs) }));
  assert.notEqual(r.status, 0, r.stderr); assert.deepEqual(r.reviews, []); assert.deepEqual(r.posts, []);
  assert.match(r.stderr, /execution budget exhausted/);
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  try { assert.match(fs.readFileSync('/proc/' + pid + '/stat', 'utf8'), /\) [ZX] /); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
  const lock = spawnSync('flock', ['-n', path.join(f.cache, 'lock'), 'true'], { encoding: 'utf8', timeout: 1000 });
  assert.equal(lock.status, 0, lock.stderr);
});

test('cache path/configuration substitution and stale requested heads fail without OCR or publication', async t => {
  for (const kind of ['missing', 'symlink', 'lock', 'repository', 'origin', 'config', 'stale']) {
    await t.test(kind, async t => {
      const f = await cacheFixture(t);
      if (['origin', 'config', 'stale'].includes(kind)) {
        const initial = f.run(f.env('initial')); assert.equal(initial.status, 0, initial.stderr); reset(f.root);
      }
      const outside = path.join(f.root, 'outside'); fs.mkdirSync(outside);
      if (kind === 'missing' || kind === 'symlink') {
        fs.rmdirSync(f.cache);
        if (kind === 'symlink') fs.symlinkSync(outside, f.cache);
      } else if (kind === 'lock') fs.symlinkSync(path.join(outside, 'lock'), path.join(f.cache, 'lock'));
      else if (kind === 'repository') fs.symlinkSync(outside, f.bare);
      else if (kind === 'origin') git(f.root, '--git-dir=' + f.bare, 'config', 'remote.origin.url', 'https://other.example.test/other/repo.git');
      else if (kind === 'config') {
        fs.renameSync(path.join(f.bare, 'config'), path.join(outside, 'config'));
        fs.symlinkSync(path.join(outside, 'config'), path.join(f.bare, 'config'));
      } else {
        const moved = commit(f.work, 'new.txt', 'new\n', 'moved'); f.publish({ 'refs/pull/7/head': moved });
      }
      const r = f.run(f.env('rejected'));
      assert.notEqual(r.status, 0, r.stderr); assert.deepEqual(r.reviews, []); assert.deepEqual(r.posts, []);
    });
  }
});

const evidenceFixture = async t => {
  const f = await setup(t);
  fs.mkdirSync(path.join(f.root, 'tmp'));
  const base = commit(f.work, 'base.txt', 'base\n', 'base');
  const head = commit(f.work, 'src/a.rs', 'fn a() {}\n', 'change');
  f.publish({ 'refs/heads/main': base, 'refs/pull/7/head': head });
  const evidenceRoot = path.join(f.root, 'image evidence');
  const evidencePath = path.join(evidenceRoot, 'o', 'r', head + '.json');
  const bundle = { schema_version: 2, base_sha: base, head_sha: head, checks: [] };
  const argvLog = path.join(f.root, 'review-argv.log');
  const inferenceLog = path.join(f.root, 'inference.log');
  // This fake models the native validation boundary, not a bridge schema parser.
  write(f.root, 'bin/ocr', `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== 'review') process.exit(0);
const { execFileSync } = require('node:child_process');
const resolve = (...argv) => execFileSync(${JSON.stringify(REAL_GIT)}, argv, {encoding:'utf8'}).trim();
const comparisonBase = resolve('merge-base', args[args.indexOf('--from') + 1], args[args.indexOf('--to') + 1]);
const comparisonHead = resolve('rev-parse', args[args.indexOf('--to') + 1]);
fs.writeFileSync(${JSON.stringify(path.join(f.root, 'comparison.json'))}, JSON.stringify({base:process.env.OCR_FROM_SHA, trustedBase:process.env.OCR_BASE_SHA, mode:process.env.OCR_REVIEW_MODE}));
fs.appendFileSync(${JSON.stringify(path.join(f.root, 'ocr.log'))}, args.join(' ') + '\\n');
fs.appendFileSync(${JSON.stringify(argvLog)}, JSON.stringify(args) + '\\n');
const index = args.indexOf('--evidence');
if (index !== -1) {
  try {
    const bundle = JSON.parse(fs.readFileSync(args[index + 1], 'utf8'));
    if (bundle.schema_version !== 2 || bundle.base_sha !== comparisonBase
        || bundle.head_sha !== comparisonHead) throw new Error('mismatched evidence');
  } catch {
    console.error('native evidence rejected before inference');
    process.exit(78);
  }
}
fs.appendFileSync(${JSON.stringify(inferenceLog)}, 'inference\\n');
if (process.env.TEST_RECOVER) {
 const retry = args.includes('--resume');
 const session = '11111111-1111-4111-8111-111111111111';
 const mode = process.env.TEST_RECOVER;
 const complete = retry && mode !== 'partial';
 const status = complete ? 'complete' : 'partial';
 const a = {item_id:'a'.repeat(64),fingerprint:'b'.repeat(64),path:'a.rs'};
 const b = {item_id:'c'.repeat(64),fingerprint:'d'.repeat(64),path:'b.rs'};
 const coverage = {selected:[a,b],completed:complete?[b]:[a],reused:complete?[a]:[],failed:complete?[]:[b],excluded:[],waived:[]};
 if (complete && mode === 'mismatch') { coverage.reused = [b]; coverage.completed = [a]; }
 const input = {resolved_base:comparisonBase,resolved_head:mode==='stale'?'0'.repeat(40):comparisonHead};
 const manifest = {schema_version:'ocr.run-manifest/v1',run_id:session,terminal_state:status,input,coverage};
 if (retry) { manifest.parent_run_id=mode==='wrong'?'other':session;manifest.run_id='22222222-2222-4222-8222-222222222222'; }
 fs.writeFileSync(args[args.indexOf('--output')+1],JSON.stringify({session_id:manifest.run_id,status,manifest,comments:[],warnings:complete?[]:[{type:'review_filter_unavailable'}]}));
 process.exit(complete?0:1);
}
if (process.env.TEST_FAIL_PRIMARY === '1'
    && fs.readFileSync(${JSON.stringify(argvLog)}, 'utf8').trim().split('\\n').length === 1) process.exit(7);
fs.writeFileSync(args[args.indexOf('--output') + 1], JSON.stringify({status:'complete',comments:[]}));
`);
  const calls = () => fs.existsSync(argvLog)
    ? fs.readFileSync(argvLog, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  return { ...f, base, head, evidenceRoot, evidencePath, bundle, calls,
    inferred: () => fs.existsSync(inferenceLog),
    env: { BASE_REF: 'main', HEAD_SHA: head, OCR_EVIDENCE_ROOT: evidenceRoot, CHECKPOINT_POLICY_SHA: fixturePolicy() } };
};

test('diverged base binds assessment and evidence to the effective merge-base', async t => {
  const f = await evidenceFixture(t);
  git(f.work, 'checkout', '-q', 'main');
  git(f.work, 'reset', '--hard', f.base);
  const tip = commit(f.work, 'base.txt', 'advanced\n', 'advance base');
  f.publish({'refs/heads/main':tip});
  write(f.evidenceRoot, 'o/r/' + f.head + '.json', JSON.stringify(f.bundle));
  const result = f.run(f.env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(f.calls()[0][f.calls()[0].indexOf('--from') + 1], f.base);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root,'comparison.json'))), {base:f.base,trustedBase:tip,mode:'full'});
});

test('incremental evidence selects the exact range, retains a matching full comparison, and refuses stale evidence', async t => {
  for (const kind of ['exact','full','stale']) {
    const f = await evidenceFixture(t);
    write(f.work, 'src/a.rs', 'fn a() { b(); }\n');
    const next = commit(f.work, 'src/b.rs', 'fn b() {}\n', 'next');
    f.publish({'refs/pull/7/head':next});
    const exact = 'o/r/' + f.head + '..' + next + '.json';
    const full = 'o/r/' + next + '.json';
    write(f.evidenceRoot, full, JSON.stringify({...f.bundle,head_sha:next}));
    if (kind !== 'full') write(f.evidenceRoot,exact,JSON.stringify({...f.bundle,base_sha:kind==='stale'?'a'.repeat(40):f.head,head_sha:next}));
    const result = f.run({...f.env,HEAD_SHA:next,CHECKPOINT_SHA:f.head,CHECKPOINT_BASE_SHA:f.base});
    assert.equal(result.status,kind==='stale'?1:0,result.stderr);
    assert.equal(f.inferred(),kind!=='stale');
    const args=f.calls()[0];
    assert.equal(args[args.indexOf('--evidence')+1],path.join(f.evidenceRoot,kind==='full'?full:exact));
    if(kind!=='stale') assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root,'comparison.json'))),{base:kind==='full'?f.base:f.head,trustedBase:f.base,mode:kind==='full'?'full':'incremental'});
  }
});

test('incremental head-only stale evidence refuses inference instead of losing evidence', async t => {
  const f = await evidenceFixture(t);
  write(f.work, 'src/a.rs', 'fn a() { b(); }\n');
  const next = commit(f.work, 'src/b.rs', 'fn b() {}\n', 'next');
  f.publish({'refs/pull/7/head':next});
  write(f.evidenceRoot, 'o/r/' + next + '.json', JSON.stringify({...f.bundle,base_sha:'a'.repeat(40),head_sha:next}));
  const result = f.run({...f.env,HEAD_SHA:next,CHECKPOINT_SHA:f.head,CHECKPOINT_BASE_SHA:f.base});
  assert.equal(result.status,1,result.stderr);
  assert.equal(f.inferred(),false);
  assert.deepEqual(f.calls(),[]);
  assert.match(result.stderr,/trusted image evidence lookup failed/);
});

test('manual review without a checkpoint retains the full evidence comparison', async t => {
  const f = await evidenceFixture(t);
  write(f.evidenceRoot, 'o/r/' + f.head + '.json', JSON.stringify(f.bundle));
  const result = f.run({...f.env,OCR_MANUAL_REVIEW:'1'});
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root,'comparison.json'))),{base:f.base,trustedBase:f.base,mode:'full'});
});

test('absent exact image evidence preserves review argv with the pinned comparison base', async t => {
  const f = await evidenceFixture(t);
  write(f.evidenceRoot, 'o/r/' + 'f'.repeat(40) + '.json', JSON.stringify(f.bundle));
  write(f.evidenceRoot, 'other/r/' + f.head + '.json', JSON.stringify(f.bundle));
  const r = f.run(f.env);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(f.calls(), [['review', '--from', f.base, '--to', 'origin/pr-7',
    '--format', 'json', '--audience', 'agent', '--output', path.join(f.root, 'tmp/result.json'),
    '--concurrency', '8', '--rule', path.join(f.root, 'tmp/rule.json')]]);
  assert.equal(r.posts.length, 1);
});

test('exact image evidence is one argv pair shared by primary and fallback', async t => {
  const f = await evidenceFixture(t);
  write(f.evidenceRoot, 'o/r/' + f.head + '.json', JSON.stringify(f.bundle));
  const r = f.run({ ...f.env, TEST_FAIL_PRIMARY: '1', OCR_LLM_FALLBACK_MODEL: 'backup' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.calls().length, 2);
  for (const args of f.calls()) {
    assert.equal(args.filter(arg => arg === '--evidence').length, 1);
    assert.equal(args[args.indexOf('--evidence') + 1], f.evidencePath);
  }
  assert.equal(r.posts.length, 1);
});

test('image evidence lookup normalizes repository casing only', async t => {
  const f = await evidenceFixture(t);
  write(f.evidenceRoot, 'o/r/' + f.head + '.json', JSON.stringify(f.bundle));
  const r = f.run({ ...f.env, REPO: 'O/R', GIT_CONFIG_VALUE_0: 'https://github.com/O/R.git' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(f.calls().length, 1);
  const args = f.calls()[0];
  assert.equal(args[args.indexOf('--evidence') + 1], f.evidencePath);
});

test('symlink and nonregular image evidence are rejected before native review', async t => {
  for (const kind of ['file symlink', 'directory symlink', 'directory', 'relative root']) {
    await t.test(kind, async t => {
      const f = await evidenceFixture(t);
      const outside = path.join(f.root, 'outside');
      write(outside, f.head + '.json', JSON.stringify(f.bundle));
      if (kind === 'directory symlink') {
        fs.mkdirSync(path.join(f.evidenceRoot, 'o'), { recursive: true });
        fs.symlinkSync(outside, path.join(f.evidenceRoot, 'o/r'));
      } else if (kind === 'directory') fs.mkdirSync(f.evidencePath, { recursive: true });
      else if (kind === 'file symlink') {
        fs.mkdirSync(path.dirname(f.evidencePath), { recursive: true });
        fs.symlinkSync(path.join(outside, f.head + '.json'), f.evidencePath);
      }
      const r = f.run({ ...f.env, ...(kind === 'relative root' ? { OCR_EVIDENCE_ROOT: 'image evidence' } : {}) });
      assert.equal(r.status, 1, r.stderr);
      assert.deepEqual(f.calls(), []);
      assert.equal(f.inferred(), false);
      assert.equal(r.posts.length, 1);
      assert.equal(r.posts[0].result.status, 'failed');
    });
  }
});

test('unsafe repository or head identity cannot select image evidence', async t => {
  for (const bad of [{ REPO: 'o/../r' }, { HEAD_SHA: '../' + 'a'.repeat(40) }]) {
    const f = await evidenceFixture(t);
    const r = f.run({ ...f.env, ...bad });
    assert.equal(r.status, 1, r.stderr);
    assert.deepEqual(f.calls(), []);
    assert.equal(f.inferred(), false);
    assert.deepEqual(r.posts, []);
  }
});

test('native malformed or mismatched evidence rejection never becomes an evidence-free fallback', async t => {
  for (const kind of ['malformed', 'base', 'head']) {
    const f = await evidenceFixture(t);
    const raw = kind === 'malformed' ? '{' : JSON.stringify({ ...f.bundle,
      ...(kind === 'base' ? { base_sha: 'a'.repeat(40) } : { head_sha: 'b'.repeat(40) }) });
    write(f.evidenceRoot, 'o/r/' + f.head + '.json', raw);
    const r = f.run({ ...f.env, OCR_LLM_FALLBACK_MODEL: 'backup' });
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /native evidence rejected before inference/);
    assert.equal(f.inferred(), false);
    assert.equal(f.calls().length, 2);
    for (const args of f.calls()) assert.equal(args[args.indexOf('--evidence') + 1], f.evidencePath);
    assert.equal(r.posts.length, 1);
    assert.equal(r.posts[0].result.status, 'failed');
  }
});

test('new native jobs compose historical context before inference and pass the original policy identity', async t => {
  const f = await setup(t);
  fs.mkdirSync(path.join(f.root, 'tmp'));
  const base = commit(f.work, 'base.txt', 'base\n', 'base');
  const head = commit(f.work, 'src/a.rs', 'fn a() {}\n', 'change');
  f.publish({ 'refs/heads/main': base, 'refs/pull/7/head': head });
  const env = { BASE_REF: 'main', HEAD_SHA: head, OCR_JOB_STARTED_AT: String(Date.now()), OCR_PUBLICATION_SERIALIZED: '1' };
  const result = f.run(env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.posts.length, 2);
  assert.equal(result.posts[0].argv[0], '--review-context');
  assert.equal(result.posts[1].policy, 'e'.repeat(64));
  assert.equal(result.reviews.length, 1);
  reset(f.root);
  const failed = f.run({ ...env, CONTEXT_FAIL: '1' });
  assert.equal(failed.status, 1, failed.stderr);
  assert.equal(failed.reviews.length, 0, 'failed history composition cannot start inference');
  assert.equal(failed.posts.length, 2, 'one context attempt and one finite failure publication');
  assert.equal(failed.posts[1].result.status, 'failed');
});

test('the job deadline publishes the native partial result and never starts a fallback', async t => {
  const f = await setup(t);
  fs.mkdirSync(path.join(f.root, 'tmp'));
  const base = commit(f.work, 'base.txt', 'base\n', 'base');
  const head = commit(f.work, 'src/a.rs', 'fn a() {}\n', 'change');
  f.publish({ 'refs/heads/main': base, 'refs/pull/7/head': head });
  write(f.root, 'bin/ocr', `#!${process.execPath}
const fs=require('node:fs');
if(process.argv[2]!=='review')process.exit(0);
fs.appendFileSync(${JSON.stringify(path.join(f.root, 'ocr.log'))}, 'review\\n');
const out=process.argv[process.argv.indexOf('--output')+1];
process.on('SIGINT',()=>{fs.writeFileSync(out,JSON.stringify({status:'partial',comments:[{path:'src/a.rs',line:1,content:'retained native finding'}],manifest:{coverage:{failed:[{path:'src/b.rs'}]}}}));process.exit(1)});
setInterval(()=>{},1000);
`);
  fs.chmodSync(path.join(f.root, 'bin/ocr'), 0o755);
  const r = f.run({ BASE_REF: 'main', HEAD_SHA: head, OCR_JOB_DEADLINE_AT: String(Date.now() + 62000), OCR_LLM_FALLBACK_MODEL: 'backup' });
  assert.equal(r.status, 124, r.stderr);
  assert.equal(r.reviews.length, 1); assert.equal(r.posts.length, 1);
  assert.equal(r.posts[0].result.status, 'partial');
  assert.equal(r.posts[0].result.comments[0].content, 'retained native finding');
  assert.equal(r.posts[0].result.manifest.coverage.failed.length, 1);
});

test('a failed preparation posts a finite failure instead of disappearing', async t => {
  const f = await setup(t);
  fs.mkdirSync(path.join(f.root, 'tmp'));
  const base = commit(f.work, 'base.txt', 'base\n', 'base');
  f.publish({ 'refs/heads/main': base });
  const r = f.run({ BASE_REF: 'main', HEAD_SHA: 'a'.repeat(40) });
  assert.equal(r.status, 1); assert.equal(r.reviews.length, 0); assert.equal(r.posts.length, 1);
  assert.equal(r.posts[0].result.status, 'failed');
  assert.equal(r.posts[0].result.warnings[0].code, 'review_preparation_failed');
});

test('a preparation command-substitution failure publishes once from the owning shell', async t => {
  const f = await setup(t);
  fs.mkdirSync(path.join(f.root, 'tmp'));
  const base = commit(f.work, 'base.txt', 'base\n', 'base');
  const head = commit(f.work, 'src/a.rs', 'fn a() {}\n', 'change');
  f.publish({ 'refs/heads/main': base, 'refs/pull/7/head': head });
  write(f.root, 'bin/git', '#!/usr/bin/env bash\nif [ "$1" = rev-parse ]; then exit 7; fi\nexec ' + JSON.stringify(REAL_GIT) + ' "$@"\n');
  fs.chmodSync(path.join(f.root, 'bin/git'), 0o755);
  const r = f.run({ BASE_REF: 'main', HEAD_SHA: head });
  assert.equal(r.status, 1); assert.equal(r.posts.length, 1, r.stderr);
  assert.equal(r.posts[0].result.warnings[0].code, 'review_preparation_failed');
});

test('quick review isolates the initial diff and only an explicit manual deep command opts in', async t => {
  const { root, work, publish, run } = await setup(t);
  fs.mkdirSync(path.join(root, 'tmp'));
  const base = commit(work, 'base.txt', 'base\n', 'base');
  const head = commit(work, 'src/a.rs', 'fn a() {}\n', 'change');
  publish({ 'refs/heads/main': base, 'refs/pull/7/head': head });
  const env = { BASE_REF: 'main', HEAD_SHA: head, OCR_REVIEW_DEPTH: 'quick', OCR_ANALYSIS: 'true', OCR_EFFORT: 'high' };
  for (const [manual, instruction, deep] of [['false', 'deep', false], ['true', 'deeper', false], ['true', 'deep check callers', true]]) {
    const result = run({ ...env, OCR_MANUAL_REVIEW: manual, OCR_INSTRUCTION: instruction });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.reviews[0].includes('--quick'), !deep);
    assert.equal(result.reviews[0].includes('--effort high'), deep);
    assert.equal(result.reviews[0].includes('--analysis'), deep);
    reset(root);
  }
  assert.equal(run({ ...env, OCR_REVIEW_DEPTH: 'typo' }).status, 2);
});

test('extended reporting is explicit and native keeps the original analysis workload', async (t) => {
  const { root, work, publish, run } = await setup(t);
  fs.mkdirSync(path.join(root, 'tmp'));
  const base = commit(work, 'base.txt', 'base\n', 'base');
  const head = commit(work, 'src/a.rs', 'fn a() {}\n', 'change');
  publish({ 'refs/heads/main': base, 'refs/pull/7/head': head });
  const env = { BASE_REF: 'main', HEAD_SHA: head };
  let result = run(env);
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.reviews[0], /--analysis/);
  assert.equal(result.configs.some((line) => line.includes('llm.extra_headers')), false);
  reset(root);
  result = run(env, ['--extended']);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.reviews[0], /--analysis(?: |$)/);
  assert.doesNotMatch(result.reviews[0], /--(?:analysis-)?max-tokens-budget/);
  reset(root);
  result = run({ ...env, OCR_REPORT_STYLE: 'extended', OCR_ANALYSIS: 'false',
    OCR_ANALYSIS_MAX_TOKENS_BUDGET: '100000',
    OCR_LLM_EXTRA_HEADERS: 'x-example-session={ocr_session_key}' });
  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.reviews[0], /--analysis/);
  assert.ok(result.configs.includes('config set llm.extra_headers x-example-session={ocr_session_key}'));
  reset(root);
  result = run({ ...env, OCR_REPORT_STYLE: 'invalid' });
  assert.equal(result.status, 2);
  assert.deepEqual(result.reviews, []);
  assert.deepEqual(result.posts, []);
});

test('large review budgets are opt-in and independent of the per-group context ceiling', async (t) => {
  const { root, work, publish, run } = await setup(t);
  fs.mkdirSync(path.join(root, 'tmp'));
  const base = commit(work, 'base.txt', 'base\n', 'base');
  const head = commit(work, 'src/a.rs', 'fn a() {}\n', 'change');
  publish({ 'refs/heads/main': base, 'refs/pull/7/head': head });
  for (const style of ['native', 'extended']) {
    for (const [review, analysis] of [[undefined, undefined], ['0', '0'],
      ['500000', '250000'], ['123', undefined], [undefined, '456']]) {
      reset(root);
      const r = run({ BASE_REF: 'main', HEAD_SHA: head, OCR_REPORT_STYLE: style,
        OCR_ANALYSIS: 'true', OCR_MAX_TOKENS: '64000', OCR_TASK_TIMEOUT: '0',
        ...(review === undefined ? {} : { OCR_MAX_TOKENS_BUDGET: review }),
        ...(analysis === undefined ? {} : { OCR_ANALYSIS_MAX_TOKENS_BUDGET: analysis }),
      });
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.reviews.length, 1);
      assert.match(r.reviews[0], new RegExp(`--from ${base} --to origin/pr-7 `));
      assert.match(r.reviews[0], /--analysis(?: |$)/);
      assert.match(r.reviews[0], /--max-tokens 64000(?: |$)/);
      assert.match(r.reviews[0], /--timeout 0(?: |$)/);
      assert.doesNotMatch(r.reviews[0], /--resume|--exclude/);
      if (review === undefined) assert.doesNotMatch(r.reviews[0], /--max-tokens-budget/);
      else assert.match(r.reviews[0], new RegExp(`--max-tokens-budget ${review}(?: |$)`));
      if (analysis === undefined) assert.doesNotMatch(r.reviews[0], /--analysis-max-tokens-budget/);
      else assert.match(r.reviews[0], new RegExp(`--analysis-max-tokens-budget ${analysis}(?: |$)`));
    }
  }
});

for (const variant of ['caller', 'dependency', 'rebase']) {
  test('checkpoint includes both sides after changing a ' + variant, async t => {
    const { root, work, publish, run } = await setup(t);
    fs.mkdirSync(path.join(root, 'tmp'));
    const caller = 'src/caller.js';
    const dependency = 'src/lib.js';
    write(work, caller, 'use(0)\n');
    const base = commit(work, dependency, 'function use(n) { return n }\n', 'base');
    git(work, 'checkout', '-q', '-b', 'pr');
    const updateCaller = () => commit(work, caller, 'use(1)\n', 'caller');
    const updateLibrary = () => commit(work, dependency, 'function use(n) { return 1/(1-n) }\n', 'library');
    const previous = variant === 'caller' ? updateLibrary() : updateCaller();
    let tip = base;
    if (variant === 'rebase') {
      git(work, 'checkout', '-q', 'main');
      tip = updateLibrary();
      git(work, 'checkout', '-q', 'pr');
      git(work, 'rebase', '-q', 'main');
    } else if (variant === 'caller') updateCaller();
    else updateLibrary();
    const head = git(work, 'rev-parse', 'HEAD');
    publish({ 'refs/heads/main': tip, 'refs/pull/7/head': head, 'refs/keep/previous': previous });
    const result = run({ BASE_REF: 'main', HEAD_SHA: head, CHECKPOINT_SHA: previous, CHECKPOINT_BASE_SHA: base });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.reviews.length, 1);
    assert.match(result.reviews[0], new RegExp('--from ' + tip + ' '));
  });
}

for (const changedTree of [true, false]) {
  test('equal patch after rebase ' + (changedTree ? 'requires review when the base tree changes' : 'carries forward with identical trees'), async t => {
    const { root, work, publish, run } = await setup(t);
    fs.mkdirSync(path.join(root, 'tmp'));
    const m1 = commit(work, 'base.txt', 'one\n', 'base');
    git(work, 'checkout', '-q', '-b', 'pr');
    const p1 = commit(work, 'src/a.rs', 'fn step(a) {}\n', 'pr change');
    git(work, 'checkout', '-q', 'main');
    if (changedTree) commit(work, 'contract.txt', 'new contract', 'main changes');
    else git(work, 'commit', '-q', '--allow-empty', '-m', 'main moves without tree changes');
    const m2 = git(work, 'rev-parse', 'HEAD');
    git(work, 'checkout', '-q', 'pr');
    git(work, 'rebase', '-q', 'main');
    const p1r = git(work, 'rev-parse', 'HEAD');
    assert.notEqual(p1r, p1);
    publish({ 'refs/heads/main': m2, 'refs/pull/7/head': p1r });
    // p1 must stay fetchable by id, as on GitHub after a force-push.
    publish({ 'refs/keep/p1': p1 });

    const carried = run({
      BASE_REF: 'main', HEAD_SHA: p1r, CHECKPOINT_SHA: p1, CHECKPOINT_BASE_SHA: m1,
    });
    assert.equal(carried.status, 0, carried.stderr);
    if (changedTree) {
      assert.equal(carried.reviews.length, 1);
      assert.match(carried.reviews[0], new RegExp(`--from ${m2} `));
      assert.ok(carried.posts.every(post => !post.argv.includes('--carry-forward')));
      return;
    }
    assert.match(carried.stderr, /rebased, patch unchanged/);
    assert.deepEqual(carried.reviews, [], 'the model did not run');
    assert.deepEqual(carried.posts, [{ argv: ['--carry-forward'], head: p1r, base: m2, previous: p1 }]);

    // Disabled: the same push is reviewed in full.
    reset(root);
    const off = run({
      BASE_REF: 'main', HEAD_SHA: p1r, CHECKPOINT_SHA: p1, CHECKPOINT_BASE_SHA: m1,
      OCR_SKIP_UNCHANGED_REBASE: 'false',
    });
    assert.equal(off.status, 0, off.stderr);
    assert.equal(off.reviews.length, 1);
    assert.match(off.reviews[0], new RegExp(`--from ${m2} `));

    // A failed carry-forward (no summary to update) falls back to a review.
    reset(root);
    const fallback = run({
      BASE_REF: 'main', HEAD_SHA: p1r, CHECKPOINT_SHA: p1, CHECKPOINT_BASE_SHA: m1, POSTER_EXIT: '1',
    });
    assert.match(fallback.stderr, /carry-forward failed; reviewing instead/);
    assert.equal(fallback.reviews.length, 1);
  });
}

test('a changed patch is reviewed, incrementally when the base did not move', async t => {
  const { root, work, publish, run } = await setup(t);
  fs.mkdirSync(path.join(root, 'tmp'));
  const m1 = commit(work, 'base.txt', 'one\n', 'base');
  git(work, 'checkout', '-q', '-b', 'pr');
  const p1 = commit(work, 'src/a.rs', 'fn step(a) {}\n', 'pr change');
  const p2 = commit(work, 'src/a.rs', 'fn step(a) { a }\n', 'fix');
  publish({ 'refs/heads/main': m1, 'refs/pull/7/head': p2 });

  const result = run({ BASE_REF: 'main', HEAD_SHA: p2, CHECKPOINT_SHA: p1, CHECKPOINT_BASE_SHA: m1 });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /patch changed since/);
  assert.equal(result.reviews.length, 1);
  assert.match(result.reviews[0], new RegExp(`--from ${p1} `));
  assert.equal(result.posts[0].argv[0].endsWith('result.json'), true);
});

test('a stacked PR retargeted onto main after its lower PR squash-merged is carried', async t => {
  const { root, work, publish, run } = await setup(t);
  fs.mkdirSync(path.join(root, 'tmp'));
  const m1 = commit(work, 'base.txt', 'one\n', 'base');
  git(work, 'checkout', '-q', '-b', 'lower');
  const a1 = commit(work, 'src/lower.rs', 'fn lower() {}\n', 'lower');
  git(work, 'checkout', '-q', '-b', 'upper');
  const b1 = commit(work, 'src/upper.rs', 'fn upper() {}\n', 'upper');
  // Squash-merge the lower PR, then rebase the upper one onto main.
  git(work, 'checkout', '-q', 'main');
  git(work, 'merge', '-q', '--squash', 'lower');
  git(work, 'commit', '-q', '-m', 'lower (#1)');
  const m2 = git(work, 'rev-parse', 'HEAD');
  git(work, 'checkout', '-q', 'upper');
  git(work, 'rebase', '-q', '--onto', 'main', 'lower');
  const b1r = git(work, 'rev-parse', 'HEAD');
  publish({ 'refs/heads/main': m2, 'refs/pull/7/head': b1r, 'refs/pull/1/head': a1, 'refs/keep/b1': b1 });

  // The checkpoint was written while the PR targeted `lower` (base = a1).
  const result = run({ BASE_REF: 'main', HEAD_SHA: b1r, CHECKPOINT_SHA: b1, CHECKPOINT_BASE_SHA: a1 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.reviews, []);
  assert.equal(result.posts[0].argv[0], '--carry-forward');
  assert.equal(result.posts[0].base, m2);
});

test('severity rubric is appended to every rule and a trailing catch-all', async t => {
  const { root, work, publish, run } = await setup(t);
  fs.mkdirSync(path.join(root, 'tmp'));
  write(work, '.opencodereview/rule.json', JSON.stringify({
    rules: [{ path: '**/.claude/**', rule: 'Generated directory.' }],
  }));
  const m1 = commit(work, 'base.txt', 'one\n', 'base');
  const p1 = commit(work, 'src/a.rs', 'fn a() {}\n', 'pr');
  publish({ 'refs/heads/main': m1, 'refs/pull/7/head': p1 });
  const ruleFile = path.join(root, 'tmp', 'rule.json');

  const on = run({ BASE_REF: 'main', HEAD_SHA: p1, OCR_INSTRUCTION: 'focus on io' });
  assert.equal(on.status, 0, on.stderr);
  const rules = JSON.parse(fs.readFileSync(ruleFile, 'utf8')).rules;
  assert.equal(rules.length, 2);
  assert.match(rules[0].rule, /^Generated directory\.\n\nSeverity rubric/);
  assert.match(rules[0].rule, /quote the code path/);
  assert.match(rules[0].rule, /focus on io$/);
  assert.equal(rules[1].path, '**');
  assert.equal(rules[1].merge_system_rule, true);
  assert.match(rules[1].rule, /^Severity rubric/);

  reset(root);
  const off = run({ BASE_REF: 'main', HEAD_SHA: p1, OCR_SEVERITY_RUBRIC: 'false' });
  assert.equal(off.status, 0, off.stderr);
  assert.deepEqual(JSON.parse(fs.readFileSync(ruleFile, 'utf8')).rules, [
    { path: '**/.claude/**', rule: 'Generated directory.' },
  ]);
});

test('git wrapper retries an uncompilable PCRE grep as a fixed string', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-shim-'));
  git(root, 'init', '-q', '-b', 'main');
  const head = commit(root, 'a.rs', 'fn falls(&self, ground: i32) {}\n[profile]\n', 'init');
  const grep = (...pattern) => spawnSync('bash', [shim, '--no-pager', 'grep', '-i', '-P', '-n', '-e', ...pattern, head, '--'], {
    cwd: root, env: { ...process.env, ...gitEnv, OCR_REAL_GIT: REAL_GIT }, encoding: 'utf8',
  });

  // Unbalanced ( and [ in literal text the model sent with use_perl_regexp.
  const paren = grep('falls(&self, ground:');
  assert.equal(paren.status, 0, paren.stderr);
  assert.match(paren.stdout, /a\.rs:1:fn falls\(&self, ground: i32\)/);
  const bracket = grep('[profile');
  assert.equal(bracket.status, 0, bracket.stderr);
  assert.match(bracket.stdout, /a\.rs:2:\[profile\]/);

  // A valid regex still runs as PCRE; no match is still exit 1.
  const regex = grep('falls\\(.*ground');
  assert.equal(regex.status, 0);
  assert.match(regex.stdout, /a\.rs:1:/);
  assert.equal(grep('nothing(').status, 1);

  // Every other git command passes straight through.
  const other = spawnSync('bash', [shim, 'log', '-1', '--format=%H'], {
    cwd: root, env: { ...process.env, ...gitEnv, OCR_REAL_GIT: REAL_GIT }, encoding: 'utf8',
  });
  assert.equal(other.stdout.trim(), head);
});


test('worker rechecks an admitted open PR and refuses a queued closed PR before all work', async t => {
  const f = await setup(t);
  const admitted = spawnSync(process.execPath, [path.join(here, 'review-api.mjs'), '--check-open'], {
    env: { ...process.env, GIT_TOKEN: 't', GIT_PROVIDER: 'github', REPO: 'o/r', PR_NUMBER: '7', GITHUB_API_URL: f.githubApi },
    encoding: 'utf8', timeout: 5000,
  });
  assert.equal(admitted.status, 0, admitted.stderr);
  fs.writeFileSync(path.join(f.root, 'pr-state.json'), JSON.stringify({ state: 'closed', merged: false }));
  const result = f.run({ BASE_REF: 'main', HEAD_SHA: 'a'.repeat(40) });
  assert.equal(result.status, 3, result.stderr);
  assert.deepEqual(result.reviews, []); assert.deepEqual(result.configs, []); assert.deepEqual(result.posts, []);
  assert.equal(fs.existsSync(path.join(f.root, 'workspace')), false);
  assert.equal(fs.existsSync(path.join(f.root, 'tmp')), false);
  assert.equal(fs.readFileSync(path.join(f.root, 'api-requests.log'), 'utf8').trim().split('\n').length, 2);
});

test('merged PR worker exits canceled without OCR configuration or publication', async t => {
  const f = await setup(t);
  fs.writeFileSync(path.join(f.root, 'pr-state.json'), JSON.stringify({ state: 'closed', merged: true }));
  const result = f.run({ BASE_REF: 'main', HEAD_SHA: 'a'.repeat(40) });
  assert.equal(result.status, 3, result.stderr);
  assert.deepEqual(result.reviews, []); assert.deepEqual(result.configs, []); assert.deepEqual(result.posts, []);
});

test('unknown or unavailable current PR state fails closed before OCR or publication', async t => {
  const f = await setup(t);
  for (const state of [{ state: 'unknown' }, { httpStatus: 503 }]) {
    fs.writeFileSync(path.join(f.root, 'pr-state.json'), JSON.stringify(state));
    const result = f.run({ BASE_REF: 'main', HEAD_SHA: 'a'.repeat(40) });
    assert.equal(result.status, 1, result.stderr);
    assert.deepEqual(result.reviews, []); assert.deepEqual(result.configs, []); assert.deepEqual(result.posts, []);
  }
});

test('managed collection binds the fresh checkout to the review and fails closed before inference', async t => {
  const f = await cacheFixture(t);
  for (const name of ['valid', 'failed', 'stale']) {
    const root = path.join(f.root, name + '-output');
    fs.mkdirSync(root);
    const args = f.env(name, { OCR_REVIEW_DEPTH: 'quick', OCR_COLLECTION_DIR: root });
    const review = f.runAsync(args);
    const request = path.join(args.OCR_TMPDIR, 'collect.request');
    for (let i = 0; i < 150 && !fs.existsSync(request); i++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(fs.readFileSync(request, 'utf8'), f.base + '\n' + f.head + '\n');
    const output = path.join(root, 'evidence.json');
    if (name === 'failed') fs.writeFileSync(path.join(root, 'failed'), 'failed');
    else fs.writeFileSync(output, JSON.stringify({ schema_version: 2, head_sha: f.head,
      base_sha: name === 'valid' ? f.base : '0'.repeat(40), checks: [{ status: 'completed' }] }));
    const result = await review;
    if (name === 'valid') {
      assert.equal(result.status, 0, result.stderr);
      assert.ok(result.reviews[0].includes('--evidence ' + output));
      assert.equal(fs.existsSync(path.join(args.OCR_WORKDIR, 'src/a.rs')), false);
      assert.equal(git(args.OCR_WORKDIR, 'rev-parse', 'HEAD'), f.head);
      assert.equal(git(args.OCR_WORKDIR, 'show', 'HEAD:src/a.rs'), 'fn first() {}');
      assert.equal(git(args.OCR_WORKDIR, 'ls-files', 'src/a.rs'), 'src/a.rs');
    } else {
      assert.notEqual(result.status, 0);
      assert.equal(result.reviews.length, 0);
    }
    fs.rmSync(path.join(f.root, 'ocr.log'), { force: true });
  }
});

test('quick verifier recovery reuses the original session with the same range and evidence at most once', async t => {
  for (const mode of ['success', 'partial', 'wrong', 'mismatch', 'stale', 'budget']) {
    const f = await evidenceFixture(t);
    write(f.evidenceRoot, 'o/r/' + f.head + '.json', JSON.stringify(f.bundle));
    const r = f.run({ ...f.env, TEST_RECOVER: mode, OCR_REVIEW_DEPTH:'quick',
      OCR_LLM_FALLBACK_MODEL:'backup', OCR_MAX_TOKENS_BUDGET:mode==='budget'?'1000':'0' });
    assert.equal(r.posts.length, 1, r.stderr);
    assert.equal(r.status, mode==='success'?0:1, r.stderr);
    assert.equal(r.posts[0].result.status,mode==='success'?'complete':'partial', mode + ': ' + r.stderr);
    assert.equal(f.calls().length, ['stale','budget'].includes(mode)?1:2);
    assert.ok(!r.configs.some(c=>c.includes('backup')));
    const [parent, child] = f.calls();
    if (!['stale','budget'].includes(mode)) {
      assert.ok(child.includes('--resume'));
      assert.equal(child[child.indexOf('--resume')+1],'11111111-1111-4111-8111-111111111111');
      for (const opt of ['--from','--to','--rule','--evidence']) {
        assert.ok(parent.includes(opt) && child.includes(opt));
        assert.equal(child[child.indexOf(opt)+1],parent[parent.indexOf(opt)+1]);
      }
    }
  }
});

test('direct cached runs retain distinct bases for the same head', async t => {
  const f = await cacheFixture(t);
  const direct = name => f.run(f.env(name, { OCR_JOB_NAME: '' }));
  const first = direct('one');
  assert.equal(first.status, 0, first.stderr);
  git(f.work, 'checkout', '-q', '-B', 'advanced', f.base);
  const advanced = commit(f.work, 'other.txt', 'next\n', 'advance base');
  f.publish({ 'refs/heads/main': advanced, 'refs/pull/7/head': f.head });
  const second = direct('two');
  assert.equal(second.status, 0, second.stderr);
  const pins = git(f.root, '--git-dir=' + f.bare, 'for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/ocr-retained');
  assert.deepEqual(pins.split('\n').filter(line => line.endsWith('/base')).map(line => line.split(' ')[0]).sort(),
    [f.base, advanced].sort());
});

test('quick push reassesses changed code and direct callers but skips unrelated prior files', async t => {
  const f = await cacheFixture(t);
  write(f.work, 'src/caller.rs', 'fn call() { price(0); }\n');
  write(f.work, 'src/unrelated.rs', 'fn independently_reviewed() {}\n');
  const previous = commit(f.work, 'src/lib.rs', 'fn price(n: i32) -> i32 { n }\n', 'previous PR');
  const head = commit(f.work, 'src/lib.rs', 'fn price(n: i32) -> i32 { 1/n }\n', 'new contract');
  f.publish({ 'refs/pull/7/head': head });
  const policy = checkpointPolicy('',
    { OCR_LLM_MODEL: 'm', OCR_REPORT_STYLE: 'native', OCR_REVIEW_DEPTH: 'quick' }).policy;
  const env = f.env('updates', { HEAD_SHA: head, CHECKPOINT_SHA: previous, CHECKPOINT_BASE_SHA: f.base,
    CHECKPOINT_POLICY_SHA: policy, OCR_REVIEW_DEPTH: 'quick' });
  const result = f.run(env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.reviews[0], new RegExp('--from ' + f.base + ' '));
  const rule = JSON.parse(fs.readFileSync(path.join(env.OCR_TMPDIR,'rule.json')));
  assert.deepEqual(rule.exclude.sort(), ['src/a.rs','src/unrelated.rs']);
  assert.match(result.stderr, /incremental.*2 unchanged/);
  reset(f.root);
  const later = commit(f.work, 'src/new.rs', 'fn independent() {}\n', 'new file');
  f.publish({ 'refs/pull/7/head': later });
  const next = f.run({ ...env, ...f.env('later'), HEAD_SHA: later, CHECKPOINT_SHA: head });
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.reviews[0], new RegExp('--from ' + head + ' '));
});

test('quick impact selection protects path identity, imports, reverse calls and reverted files', async t => {
  const f = await cacheFixture(t);
  const check = async (previous, head) => {
    const source = "import { updateScope } from " + JSON.stringify(new URL('./review-context.mjs', import.meta.url).href)
      + ";console.log(JSON.stringify(await updateScope(...process.argv.slice(1))))";
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', source, f.base, previous, head],
      { cwd: f.work, encoding: 'utf8' }));
  };
  write(f.work, 'src/Price.js', 'export function other() {}\n');
  write(f.work, 'src/cost.js', 'export function cost() { return 1 }\n');
  write(f.work, 'src/consumer.js', "import value from './price.js';\n");
  write(f.work, 'src/*.js', 'export const wildcard = 0;\n');
  const prior = commit(f.work, 'src/price.js', 'export default 0;\n', 'previous');
  const head = commit(f.work, 'src/price.js', 'export default cost();\n', 'update');
  assert.deepEqual(await check(prior,head), { mode: 'scoped', exclude: ['src/a.rs'] });
  git(f.work, 'rm', 'src/price.js');
  git(f.work, 'commit', '-qm', 'revert addition');
  assert.deepEqual(await check(head,git(f.work,'rev-parse','HEAD')), { mode: 'delta' });
});

test('manual deep reuses only its compatible deep checkpoint and retains analysis', async t => {
  const f = await cacheFixture(t);
  const previous = commit(f.work,'src/b.rs','fn unrelated() {}\n','first deep');
  const head = commit(f.work,'src/a.rs','fn first() { panic!() }\n','update');
  f.publish({ 'refs/pull/7/head': head });
  const env = { HEAD_SHA: head, CHECKPOINT_SHA: previous, CHECKPOINT_BASE_SHA: f.base,
    OCR_REVIEW_DEPTH:'quick', OCR_MANUAL_REVIEW:'true', OCR_INSTRUCTION:'deep', OCR_ANALYSIS:'true' };
  const policy = checkpointPolicy('',{ ...env, OCR_REVIEW_DEPTH:'deep', OCR_LLM_MODEL:'m', OCR_REPORT_STYLE:'native' }).policy;
  const run = (name, extra={}) => {
    reset(f.root);
    const args = f.env(name, { ...env, CHECKPOINT_POLICY_SHA:policy, ...extra });
    const result = f.run(args);
    assert.equal(result.status,0,result.stderr);
    return result;
  };
  const update = run('deep-update');
  assert.match(update.reviews[0],/--analysis/);
  assert.doesNotMatch(update.reviews[0],/--quick/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(f.root,'deep-update-tmp/rule.json'))).exclude,['src/b.rs']);
  assert.equal(run('deep-duplicate',{CHECKPOINT_SHA:head}).reviews.length,0);
  assert.equal(run('new-guidance',{OCR_INSTRUCTION:'deep check callers'}).reviews.length,1);
  assert.equal(run('wrong-policy',{CHECKPOINT_SHA:head,CHECKPOINT_POLICY_SHA:'c'.repeat(64)}).reviews.length,1);
});

test('manual quick updates reuse exact guidance, skip duplicates and honor explicit full', async t => {
  const f = await cacheFixture(t);
  const head = commit(f.work,'src/b.rs','fn separate() {}\n','new path');
  f.publish({ 'refs/pull/7/head': head });
  for (const [name, instruction] of [['plain',''],['guided','check callers']]) {
    const env = { HEAD_SHA:head, CHECKPOINT_SHA:f.head, CHECKPOINT_BASE_SHA:f.base,
      OCR_REVIEW_DEPTH:'quick', OCR_MANUAL_REVIEW:'true', OCR_INSTRUCTION:instruction };
    const policy = checkpointPolicy('',{ ...env, OCR_LLM_MODEL:'m', OCR_REPORT_STYLE:'native' }).policy;
    const run = (suffix, extra={}) => {
      reset(f.root);
      const r = f.run(f.env(name+suffix, { ...env, CHECKPOINT_POLICY_SHA:policy, ...extra }));
      assert.equal(r.status,0,r.stderr);
      return r.reviews;
    };
    assert.match(run('delta')[0],new RegExp('--from '+f.head+' '));
    assert.deepEqual(run('same',{CHECKPOINT_SHA:head}),[]);
    assert.match(run('full',{OCR_FORCE_FULL:'true', CHECKPOINT_SHA:head})[0],new RegExp('--from '+f.base+' '));
    assert.match(run('changed',{OCR_INSTRUCTION:'different'})[0],new RegExp('--from '+f.base+' '));
  }
});

test('managed manual deep hands off a settled partial without posting', async t => {
  const f = await cacheFixture(t);
  const output = path.join(f.root, 'collection');
  fs.mkdirSync(output);
  write(output,'evidence.json', JSON.stringify({ schema_version:2, base_sha:f.base, head_sha:f.head, checks:[{status:'completed'}] }));
  const id = '11111111-1111-4111-8111-111111111111';
  const [a,b] = ['a','b'].map(key => ({ item_id:key.repeat(64), fingerprint:key.repeat(64), path:key+'.rs' }));
  const partial = { status:'partial', session_id:id, manifest:{ run_id:id, operation:'review', terminal_state:'partial',
    schema_version:'ocr.run-manifest/v1', input:{resolved_base:f.base,resolved_head:f.head},
    coverage:{selected:[a,b],completed:[a],failed:[b],waived:[],excluded:[],reused:[]} } };
  write(f.root,'bin/ocr', `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== 'review') process.exit(0);
const tmp = process.env.OCR_TMPDIR;
if (!args.includes('--analysis') || !args.includes('--evidence') || args.includes('--quick')
    || fs.readFileSync(tmp+'/review.active','utf8') !== 'result') process.exit(2);
process.on('SIGINT', () => {
  fs.writeFileSync(args[args.indexOf('--output')+1],JSON.stringify(${JSON.stringify(partial)}));
  process.exit(1);
});
fs.writeFileSync(tmp+'/review.stop','result');
setTimeout(() => process.exit(3),3000);
`);
  const args = f.env('deep-stop', { OCR_MANUAL_REVIEW:'true', OCR_INSTRUCTION:'deep check callers',
    OCR_REVIEW_DEPTH:'quick', OCR_ANALYSIS:'true', OCR_COLLECTION_DIR:output });
  const result = f.run(args);
  assert.equal(result.status,75,result.stderr);
  assert.equal(fs.readFileSync(path.join(args.OCR_TMPDIR,'review.session'),'utf8'),id);
  assert.deepEqual(result.posts,[]);
});

test('unfinished revision offers only unaffected paths with compatible evidence', async t => {
  const f = await cacheFixture(t);
  const previous = commit(f.work,'src/b.rs','fn unrelated() {}\n','prior');
  const head = commit(f.work,'src/c.rs','fn call() { first(); }\n','caller');
  const bundle = rev => ({schema_version:2,base_sha:f.base,head_sha:rev,checks:[{tool:'smells',status:'completed',findings:[]}]});
  const paths = (before, after) => {
    const source = "import {revisionPaths} from " + JSON.stringify(new URL('./review-context.mjs', import.meta.url).href)
      + ";console.log(JSON.stringify(await revisionPaths(...JSON.parse(process.argv[1]))))";
    return JSON.parse(execFileSync(process.execPath,['--input-type=module','-e',source,
      JSON.stringify([f.base,previous,after.head_sha,before,after])],{cwd:f.work,encoding:'utf8'}));
  };
  assert.deepEqual(paths(bundle(previous),bundle(head)),['src/b.rs']);
  const changed=bundle(head);changed.checks[0].version='2';
  assert.deepEqual(paths(bundle(previous),changed),[]);
  const related=bundle(head);related.checks[0].findings.push({path:'src/c.rs',related:[{path:'src/b.rs'}]});
  assert.deepEqual(paths(bundle(previous),related),[]);
  const existing = bundle(previous);
  existing.checks[0].findings = structuredClone(related.checks[0].findings);
  assert.deepEqual(paths(existing,related),['src/b.rs']);
  related.checks[0].findings[0].message = 'new';
  assert.deepEqual(paths(existing,related),[]);
  const config=commit(f.work,'config.json','{}','config');
  assert.deepEqual(paths(bundle(previous),bundle(config)),[]);
});

test('private baseline revisits outstanding files, widens on policy or range drift and never carries a sticky', async t=>{
  const f=await cacheFixture(t);
  write(f.work,'question.rs','fn check() {}\n');
  const previous=commit(f.work,'finding.rs','fn issue() {}\n','baseline');
  const head=commit(f.work,'latest.rs','fn latest() {}\n','push');
  f.publish({'refs/pull/7/head':head});
  const settings=checkpointPolicy('',{OCR_LLM_MODEL:'m',OCR_REPORT_STYLE:'native',OCR_REVIEW_DEPTH:'quick'}).policy;
  const baseline={settings,base:f.base,from:f.base,head:previous,revisit:['finding.rs','question.rs']};
  for (const [name,override] of [['valid',{}],['policy',{settings:'0'.repeat(64)}],['range',{from:previous}],['moved',{base:previous}]]) {
    reset(f.root);
    const env=f.env(name,{HEAD_SHA:head,OCR_REVIEW_DEPTH:'quick',OCR_PRIVATE_BASELINE:JSON.stringify({...baseline,...override})});
    const result=f.run(env);
    assert.equal(result.status,0,result.stderr);
    assert.equal(result.reviews.length,1);
    const rule=JSON.parse(fs.readFileSync(path.join(env.OCR_TMPDIR,'rule.json')));
    assert.deepEqual(rule.exclude||[],name==='valid'?['src/a.rs']:[]);
    assert.doesNotMatch(result.stderr,/carrying review/);
  }
});
