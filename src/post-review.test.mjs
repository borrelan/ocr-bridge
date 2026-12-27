import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import {
  severityRank,
  severityPrefix as formatSeverityPrefix,
  commentBody as formatCommentBody,
  shouldSkipPath,
  dedupeFindings,
  normalizeFindings,
  toInlineComments as formatInlineComments,
  overlaps,
  filterIncremental,
  filterIncrementalByBody,
  buildSummary as formatSummary,
  checkpointFrom,
  resolveOutdated,
  previousRound,
  quotesCode,
  demoteUnquoted,
  carryForwardSummary as formatCarryForward,
  MARKER,
  githubTokenSource,
  main as publishMain,
} from './post-review.mjs';
import { parseCheckpoint } from './receiver.mjs';
import { mockGithub, postWith } from './review-test-helpers.mjs';

const run = promisify(execFile);
const here = path.dirname(new URL(import.meta.url).pathname);
// Existing enriched assertions explicitly opt in; production defaults stay native.
const severityPrefix = (value) => formatSeverityPrefix(value, 'extended');
const commentBody = (finding, options = {}) => formatCommentBody(finding, { style: 'extended', ...options });
const toInlineComments = (findings, options = {}) => formatInlineComments(findings, { style: 'extended', ...options });
const buildSummary = (options) => formatSummary({ style: 'extended', ...options });
const carryForwardSummary = (body, options) => formatCarryForward(body, { style: 'extended', ...options });

// Native v1 manifests partition selected identities into terminal outcomes.
const coverageItems = (count, offset = 0) => Array.from({ length: count }, (_, i) => ({
  item_id: (i + offset + 1).toString(16).padStart(64, '0'), path: `src/file-${i + offset}.py`,
  fingerprint: createHash('sha256').update('fixture-source:' + (i + offset)).digest('hex'),
}));
const inlineOf = (received) => received
  .filter((r) => r.method === 'POST' && r.url.includes('/reviews'))
  .flatMap((r) => JSON.parse(r.body).comments.map((c) => c.body));
const nativeManifest = (coverage = {}, terminal_state = 'complete') => {
  const selected = coverageItems(1);
  return { schema_version: 'ocr.run-manifest/v1', terminal_state,
    coverage: { selected, completed: selected, reused: [], failed: [], waived: [], excluded: [], ...coverage } };
};

test('severity mapping', () => {
  assert.equal(severityPrefix('critical'), 'Critical — ');
  assert.equal(severityPrefix('high'), 'High — ');
  assert.equal(severityPrefix('medium'), 'Medium — ');
  assert.equal(severityPrefix('low'), 'Low — ');
  assert.equal(severityPrefix(''), '');
  assert.ok(severityRank('critical') > severityRank('low'));
});

test('skips generated/lockfile paths', () => {
  assert.ok(shouldSkipPath('web/package-lock.json'));
  assert.ok(shouldSkipPath('node_modules/x/index.js'));
  assert.ok(shouldSkipPath('src/foo.pb.go'));
  assert.ok(!shouldSkipPath('src/app.py'));
});

test('dedupes one finding per root cause, keeping the highest severity', () => {
  const findings = [
    { path: 'a.py', category: 'bug', existing_code: 'x=1', severity: 'medium', content: 'same defect' },
    { path: 'a.py', category: 'bug', existing_code: 'x=1', severity: 'high', content: 'same defect' },
    { path: 'a.py', category: 'bug', existing_code: 'y=2', severity: 'low', content: 'other' },
  ];
  const out = dedupeFindings(findings);
  assert.equal(out.length, 2);
  assert.equal(out.find((f) => f.content === 'same defect').severity, 'high');
});

test('normalizes: filters paths, Important first, caps nits', () => {
  const findings = [
    { path: 'src/a.py', severity: 'low', content: 'n1', existing_code: '1' },
    { path: 'src/a.py', severity: 'low', content: 'n2', existing_code: '2' },
    { path: 'src/a.py', severity: 'low', content: 'n3', existing_code: '3' },
    { path: 'src/a.py', severity: 'low', content: 'n4', existing_code: '4' },
    { path: 'src/a.py', severity: 'critical', content: 'big' },
    { path: 'web/package-lock.json', severity: 'critical', content: 'skip' },
  ];
  const { inline, deferred } = normalizeFindings(findings, { maxNits: 3 });
  assert.equal(inline.length, 4);
  assert.equal(inline[0].content, 'big');
  assert.equal(deferred.length, 1);
});

test('builds inline comments with start/end and suggestions', () => {
  const [comment] = toInlineComments([{
    path: 'a.py',
    start_line: 3,
    end_line: 5,
    severity: 'high',
    content: 'bad',
    suggestion_code: 'fixed',
  }]);
  assert.equal(comment.line, 5);
  assert.equal(comment.start_line, 3);
  assert.match(comment.body, /^High — bad/);
  assert.match(comment.body, /```suggestion\nfixed\n```/);
});

test('incremental overlap', () => {
  const existing = [{ path: 'a.py', line: 10, start_line: 8, body: 'x' }];
  assert.ok(overlaps({ path: 'a.py', line: 9 }, existing[0]));
  assert.ok(!overlaps({ path: 'b.py', line: 9 }, existing[0]));
  const filtered = filterIncremental(
    [
      { path: 'a.py', line: 9, body: 'x' },
      { path: 'a.py', line: 20, body: 'y' },
    ],
    existing,
  );
  assert.equal(filtered.length, 1);
  assert.equal(filtered[0].line, 20);
});

test('gitea inline shape uses new_position', () => {
  const [comment] = toInlineComments([{
    path: 'a.py',
    start_line: 3,
    end_line: 5,
    severity: 'high',
    content: 'bad',
  }], { provider: 'gitea' });
  assert.equal(comment.new_position, 5);
  assert.equal(comment.path, 'a.py');
  assert.equal(comment.line, undefined);
  assert.equal(comment.side, undefined);
});

test('gitea incremental dedupe matches path + body', () => {
  const existing = [{ path: 'a.py', body: 'Nit — same' }];
  const filtered = filterIncrementalByBody(
    [
      { path: 'a.py', body: 'Nit — same' },
      { path: 'a.py', body: 'Nit — other' },
      { path: 'b.py', body: 'Nit — same' },
    ],
    existing,
  );
  assert.equal(filtered.length, 2);
});

test('end-to-end poster against a mock GitHub API', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, body });
      const json = (code, payload) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && req.url.includes('/pulls/1/comments')) return json(200, []);
      if (req.method === 'GET' && req.url.includes('/issues/1/comments')) return json(200, []);
      if (req.method === 'POST' && req.url.includes('/pulls/1/reviews')) return json(200, { id: 2 });
      if (req.method === 'POST' && req.url.includes('/issues/1/comments')) return json(200, { id: 3 });
      return json(404, { message: 'not found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-test-'));
  const result = path.join(dir, 'result.json');
  fs.writeFileSync(result, JSON.stringify({
    status: 'success',
    llm: { model: 'openai/SGLang' },
    summary: { files_reviewed: 2, total_tokens: 100, elapsed: '12s' },
    comments: [
      {
        path: 'src/a.py',
        start_line: 3,
        end_line: 4,
        severity: 'high',
        content: '`load()` with an empty path returns the parent directory',
        suggestion_code: 'ok',
      },
      {
        path: 'web/package-lock.json',
        start_line: 1,
        end_line: 1,
        severity: 'critical',
        content: 'skip',
      },
    ],
  }));

  try {
    await run(process.execPath, ['post-review.mjs', result], {
      cwd: here,
      env: {
        ...process.env,
        GITHUB_API_URL: `http://127.0.0.1:${port}`,
        OCR_GITHUB_APP_ID: '77',
        OCR_REPORT_STYLE: 'extended',
        GIT_PROVIDER: 'github',
        OCR_RECEIVER_URL: '',
        OCR_RESOLVE_OUTDATED: 'false',
        GIT_TOKEN: 't',
        REPO: 'o/r',
        PR_NUMBER: '1',
        HEAD_SHA: 'abc1234',
        OCR_INCREMENTAL: 'true',
      },
    });
  } finally {
    server.close();
  }

  const review = received.find((r) => r.method === 'POST' && r.url.includes('/reviews'));
  assert.ok(review, 'posted a review');
  const payload = JSON.parse(review.body);
  assert.equal(payload.comments.length, 1, 'lockfile finding was filtered');
  assert.match(payload.comments[0].body, /^High — /);

  const summary = received.find(
    (r) => r.method === 'POST' && r.url.includes('/issues/1/comments'),
  );
  assert.ok(summary, 'posted the sticky summary');
  assert.match(JSON.parse(summary.body).body, /ocr-summary/);
});

test('end-to-end poster against a mock Gitea API', async () => {
  const received = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({
        method: req.method,
        url: req.url,
        body,
        auth: req.headers.authorization,
      });
      const json = (code, payload) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (req.method === 'GET' && req.url.includes('/pulls/1/reviews')) return json(200, []);
      if (req.method === 'POST' && req.url.includes('/pulls/1/reviews')) return json(200, { id: 2 });
      if (req.method === 'GET' && req.url.includes('/issues/1/comments')) return json(200, []);
      if (req.method === 'POST' && req.url.includes('/issues/1/comments')) return json(200, { id: 3 });
      return json(404, { message: 'not found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-gitea-post-'));
  const result = path.join(dir, 'result.json');
  fs.writeFileSync(result, JSON.stringify({
    status: 'success',
    llm: { model: 'SGLang' },
    summary: { files_reviewed: 1, total_tokens: 10, elapsed: '3s' },
    comments: [{
      path: 'src/a.py',
      start_line: 3,
      end_line: 4,
      severity: 'high',
      content: '`parse("")` raises IndexError',
    }],
  }));

  try {
    await run(process.execPath, ['post-review.mjs', result], {
      cwd: here,
      env: {
        ...process.env,
        GIT_PROVIDER: 'gitea',
        OCR_RECEIVER_URL: '',
        GITEA_API_URL: `http://127.0.0.1:${port}/api/v1`,
        GITEA_BOT_LOGIN: 'alice',
        GIT_TOKEN: 'pat',
        REPO: 'o/r',
        PR_NUMBER: '1',
        HEAD_SHA: 'abc1234',
        OCR_INCREMENTAL: 'true',
      },
    });
  } finally {
    server.close();
  }

  const review = received.find((r) => r.method === 'POST' && r.url.includes('/reviews'));
  assert.ok(review, 'posted a gitea review');
  assert.equal(review.auth, 'token pat', 'gitea uses the token auth scheme');
  const payload = JSON.parse(review.body);
  assert.equal(payload.event, 'COMMENT');
  assert.equal(payload.comments[0].new_position, 4);
  assert.equal(payload.comments[0].line, undefined);

  const summary = received.find(
    (r) => r.method === 'POST' && r.url.includes('/issues/1/comments'),
  );
  assert.ok(summary, 'posted the gitea sticky summary');
  assert.match(JSON.parse(summary.body).body, /ocr-summary/);
});

test('routing: severity threshold and categories move findings to the summary', () => {
  const findings = [
    { path: 'a.py', severity: 'high', category: 'bug', content: 'high bug' },
    { path: 'a.py', severity: 'medium', category: 'bug', content: 'medium bug' },
    { path: 'a.py', severity: 'low', category: 'style', content: 'low style' },
    { path: 'a.py', severity: 'low', category: 'documentation', content: 'low doc' },
  ];
  const routed = normalizeFindings(findings, { routeSeverityBelow: 'low' });
  assert.deepEqual(routed.inline.map((f) => f.content), ['high bug', 'medium bug']);
  assert.deepEqual(
    routed.deferred.map((f) => f.content),
    ['low style', 'low doc'],
  );

  const byCategory = normalizeFindings(findings, { routeCategories: ['style', 'BUG'] });
  assert.deepEqual(byCategory.inline.map((f) => f.content), ['low doc']);
  assert.deepEqual(
    byCategory.deferred.map((f) => f.content),
    ['high bug', 'medium bug', 'low style'],
  );
});

test('checkpoint gating: only a fully covered run may advance it', () => {
  const env = { OCR_REVIEWED_HEAD: 'abc1234', OCR_BASE_SHA: 'def5678' };
  const complete = { status: 'complete', manifest: nativeManifest() };
  assert.deepEqual(checkpointFrom(complete, env), { head: 'abc1234', base: 'def5678' });
  assert.equal(checkpointFrom(complete, { ...env, OCR_CHECKPOINT: 'false' }), null);
  assert.equal(checkpointFrom(complete, { OCR_REVIEWED_HEAD: 'abc1234' }), null);
  assert.equal(
    checkpointFrom({ ...complete, status: 'partial' }, env),
    null,
  );
  assert.equal(
    checkpointFrom({ status: 'complete', manifest: { coverage: { failed: [{ path: 'a.py' }] } } }, env),
    null,
  );
  assert.equal(checkpointFrom({ status: 'skipped' }, env), null);
});

test('resolve_outdated: unsupported modes perform no GraphQL or credential calls', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => assert.fail('unsupported mode reached GraphQL'));
  const token = t.mock.fn(async () => 't');
  for (const mode of ['off', '0', 'no', '', undefined, 'false', 'invalid', 'TRUE', 'REPORT',
    ' true', 'report ', null, false, true, 0]) {
    assert.deepEqual(await resolveOutdated({
      provider: 'github', token, repo: 'o/r', pr: 1,
      findings: [], botLogin: 'ocr-app[bot]', mode,
    }), { resolved: 0, wouldResolve: 0, skipped: 0 }, `mode ${String(mode)}`);
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal(token.mock.callCount(), 0);
  }
});

test('resolve_outdated: only the bot\'s own uncovered outdated threads', async () => {
  const bot = 'ocr-app[bot]';
  // GraphQL reports the App's login without the `[bot]` suffix REST uses.
  const comment = (login, line) => ({
    author: { login: login.replace(/\[bot\]$/, ''), __typename: login === bot ? 'Bot' : 'User' },
    path: 'a.py', line, originalLine: line,
  });
  const threads = [
    { id: 'stale', isResolved: false, isOutdated: true, comments: { nodes: [comment(bot, 5)] } },
    { id: 'done', isResolved: true, isOutdated: true, comments: { nodes: [comment(bot, 6)] } },
    { id: 'current', isResolved: false, isOutdated: false, comments: { nodes: [comment(bot, 7)] } },
    {
      id: 'replied',
      isResolved: false,
      isOutdated: true,
      comments: { nodes: [comment(bot, 8), comment('alice', 8)] },
    },
    { id: 'covered', isResolved: false, isOutdated: true, comments: { nodes: [comment(bot, 20)] } },
  ];
  const mutations = [];
  let queries = 0;
  for (const thread of threads) thread.comments.pageInfo = { hasNextPage: false };
  threads.push({
    id: 'unseen-replies', isResolved: false, isOutdated: true,
    comments: { nodes: [comment(bot, 30)], pageInfo: { hasNextPage: true } },
  });
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      const { query, variables } = JSON.parse(body);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (query.includes('resolveReviewThread')) {
        mutations.push(variables.id);
        return res.end(JSON.stringify({ data: { resolveReviewThread: { thread: { isResolved: true } } } }));
      }
      queries += 1;
      return res.end(JSON.stringify({
        data: { repository: { pullRequest: { reviewThreads: { nodes: threads } } } },
      }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  process.env.GITHUB_GRAPHQL_URL = `http://127.0.0.1:${server.address().port}/graphql`;
  const args = {
    provider: 'github',
    token: 't',
    repo: 'o/r',
    pr: 1,
    botLogin: bot,
    findings: [{ path: 'a.py', line: 21, start_line: 19 }],
  };
  try {
    assert.deepEqual(
      await resolveOutdated({ ...args, mode: 'report' }),
      { resolved: 0, wouldResolve: 1, skipped: 3 },
    );
    assert.deepEqual(mutations, [], 'report mode mutates nothing');
    assert.equal(queries, 1, 'report mode queries once');

    assert.deepEqual(
      await resolveOutdated({ ...args, mode: 'true' }),
      { resolved: 1, wouldResolve: 0, skipped: 3 },
    );
    assert.deepEqual(mutations, ['stale']);
    assert.equal(queries, 2, 'true mode queries before the owned mutation');

    // Off, Gitea, or an unknown bot login: no GraphQL call at all.
    for (const extra of [{ mode: 'false' }, { mode: 'true', provider: 'gitea' }, { mode: 'true', botLogin: '' }]) {
      assert.deepEqual(
        await resolveOutdated({ ...args, ...extra }),
        { resolved: 0, wouldResolve: 0, skipped: 0 },
      );
    }
    assert.deepEqual(mutations, ['stale']);
    assert.equal(queries, 2, 'disabled provider or identity cannot query');
  } finally {
    delete process.env.GITHUB_GRAPHQL_URL;
    server.close();
  }
});

test('summary embeds the cross-push checkpoint only when given', () => {
  const base = {
    data: { status: 'complete', llm: { model: 'm' }, summary: {}, comments: [], manifest: nativeManifest() },
    posted: 0,
    total: 0,
    failed: [],
    deferred: [],
  };
  const withCp = buildSummary({ ...base, checkpoint: { head: 'abc1234', base: 'def5678' } });
  assert.match(withCp, /<!-- ocr-checkpoint: abc1234 base=def5678 -->/);
  assert.doesNotMatch(buildSummary(base), /ocr-checkpoint/);
});

test('summary surfaces coverage failures, warnings and cached tokens', () => {
  const text = buildSummary({
    data: {
      status: 'partial',
      message: 'Review partially complete: 2 finding(s); 1 of 3 selected item(s) failed.',
      llm: { model: 'test-model' },
      summary: {
        files_reviewed: 2, total_tokens: 1000, cache_read_tokens: 400, elapsed: '1m0s',
      },
      comments: [],
      warnings: [{ file: 'a.py', message: 'subtask timed out', type: 'warning' }],
      manifest: {
        coverage: {
          failed: [{ path: 'b.py', classification: 'timeout', reason: 'task deadline exceeded' }],
        },
      },
    },
    posted: 0,
    total: 2,
    failed: [],
    deferred: [],
  });
  assert.match(text, /1m0s/);
  assert.match(text, /1000 tokens \(400 cached\)/);
  assert.match(text, /Not reviewed/);
  assert.match(text, /`b\.py` — timeout: task deadline exceeded/);
  assert.match(text, /Reviewer warnings/);
  assert.match(text, /`a\.py` — subtask timed out/);
});

test('skip summary explains that nothing was reviewable', () => {
  const text = buildSummary({
    data: { message: 'Review skipped: no items were selected.', llm: { model: 'SGLang' } },
    posted: 0,
    total: 0,
    failed: [],
    deferred: [],
  });
  assert.match(text, /No reviewable code changes/);
  assert.doesNotMatch(text, /model `SGLang`/);
});

test('previous round: the marker wins, a legacy summary counts once, a skip counts zero', () => {
  assert.equal(previousRound(undefined), 0);
  assert.equal(previousRound('unrelated comment'), 0);
  assert.equal(previousRound(`${MARKER}\nReviewed 3 file(s)`), 1);
  assert.equal(previousRound(`${MARKER}\nNo reviewable code changes — docs only`), 0);
  assert.equal(previousRound(`${MARKER}\nReviewed\n<!-- ocr-round: 4 -->`), 4);
  const text = buildSummary({
    data: { llm: { model: 'm' }, summary: {} }, posted: 0, total: 0, failed: [], deferred: [], round: 2,
  });
  assert.equal(previousRound(text), 2);
});

test('an Important finding that quotes no code is demoted to a nit', () => {
  assert.equal(quotesCode({ content: '`foo(0)` returns -1' }), true);
  assert.equal(quotesCode({ content: 'this might be wrong' }), false);
  const findings = [
    { path: 'a.rs', severity: 'high', content: 'could race under load' },
    { path: 'a.rs', severity: 'critical', content: '`split(",")` drops the last field' },
    { path: 'a.rs', severity: 'low', content: 'naming' },
  ];
  const demoted = demoteUnquoted(findings);
  assert.equal(demoted[0].severity, 'medium');
  assert.equal(demoted[0].demoted_from, 'high');
  assert.equal(demoted[1].severity, 'critical');
  assert.equal(demoted[2], findings[2]);
  const { inline } = normalizeFindings(findings, { maxNits: 0, demote: true });
  assert.deepEqual(inline.map((f) => f.content), ['`split(",")` drops the last field', 'could race under load']);
  assert.equal(normalizeFindings(findings, { maxNits: 0 }).inline.length, 2, 'off without demote');
});

test('carry-forward moves the checkpoint, keeps the review and replaces an earlier note', () => {
  const original = buildSummary({
    data: { status: 'complete', llm: { model: 'm' }, summary: { files_reviewed: 2 },
      manifest: nativeManifest({ selected: coverageItems(2), completed: coverageItems(2) }) },
    posted: 1,
    total: 1,
    failed: [],
    deferred: [],
    round: 1,
    checkpoint: { head: 'a'.repeat(40), base: 'b'.repeat(40) },
  });
  const once = carryForwardSummary(original, {
    head: 'c'.repeat(40), base: 'd'.repeat(40), previousHead: 'a'.repeat(40),
  });
  assert.deepEqual(parseCheckpoint(once), { head: 'c'.repeat(40), base: 'd'.repeat(40) });
  assert.equal((once.match(/ocr-checkpoint/g) || []).length, 1);
  assert.match(once, /Rebased, patch unchanged; previous review carried forward/);
  assert.match(once, /`aaaaaaa` → `ccccccc`/);
  assert.match(once, /Reviewed 2 file\(s\)/);
  assert.equal(previousRound(once), 1, 'a carry is not a new round');

  const twice = carryForwardSummary(once, {
    head: 'e'.repeat(40), base: 'f'.repeat(40), previousHead: 'c'.repeat(40),
  });
  assert.equal((twice.match(/carried forward/g) || []).length, 1);
  assert.deepEqual(parseCheckpoint(twice), { head: 'e'.repeat(40), base: 'f'.repeat(40) });
});

const findingsResult = (dir) => {
  const result = path.join(dir, 'result.json');
  fs.writeFileSync(result, JSON.stringify({
    status: 'complete',
    llm: { model: 'm' },
    summary: { files_reviewed: 1 },
    manifest: nativeManifest(),
    comments: [
      { path: 'src/a.py', start_line: 3, end_line: 3, severity: 'high', content: '`f(None)` raises TypeError' },
      { path: 'src/a.py', start_line: 9, end_line: 9, severity: 'low', content: 'rename tmp' },
      { path: 'src/b.py', start_line: 1, end_line: 1, severity: 'medium', content: 'add a docstring' },
    ],
  }));
  return result;
};

test('a long review publishes once with refreshed credentials instead of its expired launch token', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-long-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const api = await mockGithub('', { requiredToken: 'fresh-token', launchToken: 'expired-token' });
  t.after(() => { api.server.closeAllConnections(); api.server.close(); });
  await assert.rejects(postWith(api.url, [findingsResult(dir)], { GIT_TOKEN: 'expired-token', OCR_JOB_NAME: '' }),
    error => error.code === 1 && /publication failed/.test(error.stderr));
  assert.equal(api.received.filter(r => r.method === 'POST').length, 0, 'expired launch credentials cannot publish');
  await postWith(api.url, [findingsResult(dir)], { OCR_RECEIVER_URL: api.url,
    OCR_JOB_NAME: 'ocr-long-review', GIT_TOKEN: 'expired-token' });
  assert.equal(api.received.filter(r => r.url === '/credentials').length, 1);
  assert.equal(api.received.filter(r => r.method === 'POST' && r.url.includes('/pulls/1/reviews')).length, 1);
  assert.equal(api.received.filter(r => r.method === 'POST' && r.url.includes('/issues/1/comments')).length, 1);
});

test('credential renewal remains job-bound and refreshes during extended publication', async t => {
  let clock = 100000, mode = 'ok';
  t.mock.method(Date, 'now', () => clock);
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      requests.push({ auth: req.headers.authorization, body: JSON.parse(body) });
      res.writeHead(mode === 'denied' ? 401 : 200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(mode === 'bad' ? { token: 'bad\nheader' } : { token: 'fresh-' + requests.length }));
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const source = githubTokenSource({ OCR_RECEIVER_URL: `http://127.0.0.1:${server.address().port}`,
    OCR_JOB_NAME: 'ocr-long-review', GIT_TOKEN: 'launch-token' });
  assert.equal(await source(), 'fresh-1');
  clock += 44 * 60 * 1000;
  assert.equal(await source(), 'fresh-1');
  assert.equal(requests.length, 1);
  clock += 2 * 60 * 1000;
  assert.equal(await source(), 'fresh-2');
  assert.deepEqual(requests, Array.from({ length: 2 }, () => ({ auth: 'Bearer launch-token', body: { job: 'ocr-long-review' } })));
  clock += 46 * 60 * 1000; mode = 'denied';
  await assert.rejects(source(), /credential refresh failed/);
  const deniedCount = requests.length;
  mode = 'bad';
  await assert.rejects(source(), /credential refresh failed/);
  assert.equal(requests.length, deniedCount, 'a failed invocation never refreshes or falls back again');
  const invalid = githubTokenSource({ OCR_RECEIVER_URL: `http://127.0.0.1:${server.address().port}`,
    OCR_JOB_NAME: 'ocr-long-review', GIT_TOKEN: 'launch-token' });
  await assert.rejects(invalid(), /credential response was invalid/);
  const invalidCount = requests.length;
  await assert.rejects(invalid(), /credential response was invalid/);
  assert.equal(requests.length, invalidCount);
  assert.equal(githubTokenSource({ GIT_TOKEN: 'legacy' }), 'legacy');
});

test('late renewal failure aborts inline and optional thread phases without further requests or success reports', async t => {
  let clock = 100000;
  t.mock.method(Date, 'now', () => clock);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-renewal-stop-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const phase of ['inline', 'threads']) {
    let renewals = 0;
    clock = 100000;
    const api = await mockGithub('', { requiredToken: 'fresh-token', launchToken: 'expired-token',
      credentialResponse: () => ++renewals === 1
        ? { status: 200, body: { token: 'fresh-token' } } : { status: 401, body: {} },
      summaryResponse: { id: 3, user: { login: 'bot[bot]', type: 'Bot' }, performed_via_github_app: { id: 77 } },
      onRequest: req => {
        if ((phase === 'inline' && req.url.includes('/pulls/1/comments'))
          || (phase === 'threads' && req.method === 'POST' && req.url.includes('/issues/1/comments'))) clock += 46 * 60 * 1000;
      } });
    const env = { GITHUB_API_URL: api.url, GITHUB_GRAPHQL_URL: api.url + '/graphql', GIT_PROVIDER: 'github',
      GIT_TOKEN: 'expired-token', OCR_RECEIVER_URL: api.url, OCR_JOB_NAME: 'ocr-long-review',
      OCR_GITHUB_APP_ID: '77', OCR_BOT_LOGIN: '', REPO: 'o/r', PR_NUMBER: '1', HEAD_SHA: 'a'.repeat(40),
      OCR_REVIEWED_HEAD: 'a'.repeat(40), OCR_BASE_SHA: 'b'.repeat(40), OCR_INCREMENTAL: 'true',
      OCR_REPORT_STYLE: 'extended', OCR_RESOLVE_OUTDATED: 'true' };
    const saved = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
    const argv = process.argv;
    try {
      Object.assign(process.env, env); process.argv = ['node', 'post-review.mjs', findingsResult(dir)];
      await assert.rejects(publishMain(), { code: 'credential_refresh_failed' });
      assert.equal(renewals, 2);
      assert.equal(api.received.at(-1).url, '/credentials');
      assert.equal(api.received.some(req => req.url === '/report'), false);
      if (phase === 'inline') assert.equal(api.received.some(req => req.method === 'POST' && req.url.includes('/reviews')), false);
    } finally {
      process.argv = argv;
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name]; else process.env[name] = value;
      }
      api.server.closeAllConnections(); api.server.close();
    }
  }
});

test('nits once: the first review posts nits inline, later reviews keep them in the summary', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-rounds-'));
  const result = findingsResult(dir);
  const summaryOf = (received) => JSON.parse(received
    .find((r) => (r.method === 'PATCH' || r.method === 'POST') && r.url.includes('/issues/')).body).body;

  const first = await mockGithub(null);
  try {
    await postWith(first.url, [result]);
  } finally {
    first.server.close();
  }
  assert.equal(inlineOf(first.received).length, 3);
  assert.match(summaryOf(first.received), /<!-- ocr-round: 1 -->/);

  const later = await mockGithub(`${MARKER}\nReviewed\n<!-- ocr-round: 1 -->`);
  try {
    await postWith(later.url, [result]);
  } finally {
    later.server.close();
  }
  assert.deepEqual(inlineOf(later.received), [
    commentBody({ path: 'src/a.py', start_line: 3, end_line: 3, severity: 'high', content: '`f(None)` raises TypeError' }),
    commentBody({ path: 'src/b.py', start_line: 1, end_line: 1, severity: 'medium', content: 'add a docstring' }),
  ]);
  const summary = summaryOf(later.received);
  assert.match(summary, /<!-- ocr-round: 2 -->/);
  assert.match(summary, /<details><summary>Additional findings \(low-severity inline limit and configured routes/);
  assert.match(summary, /`src\/a\.py:9`/);
  assert.match(summary, /Low — rename tmp/);
  assert.match(summary, /\| Medium \| 1 \|/);

  const off = await mockGithub(`${MARKER}\nReviewed\n<!-- ocr-round: 1 -->`);
  try {
    await postWith(off.url, [result], { OCR_NITS_FIRST_ROUND_ONLY: 'false' });
  } finally {
    off.server.close();
  }
  assert.equal(inlineOf(off.received).length, 3);
});

test('demoting unquoted Important findings is opt-in', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-demote-'));
  const result = path.join(dir, 'result.json');
  fs.writeFileSync(result, JSON.stringify({
    status: 'complete',
    llm: { model: 'm' },
    summary: { files_reviewed: 1 },
    manifest: nativeManifest(),
    comments: [
      { path: 'docs/a.md', start_line: 2, end_line: 2, severity: 'high', content: 'The install step is wrong' },
    ],
  }));

  const byDefault = await mockGithub(null);
  try {
    await postWith(byDefault.url, [result]);
  } finally {
    byDefault.server.close();
  }
  assert.deepEqual(inlineOf(byDefault.received), [commentBody({
    path: 'docs/a.md', start_line: 2, end_line: 2, severity: 'high', content: 'The install step is wrong',
  })]);

  const enabled = await mockGithub(null);
  try {
    await postWith(enabled.url, [result], { OCR_DEMOTE_UNQUOTED_IMPORTANT: 'true' });
  } finally {
    enabled.server.close();
  }
  assert.deepEqual(inlineOf(enabled.received), [commentBody({
    path: 'docs/a.md', start_line: 2, end_line: 2, severity: 'medium', content: 'The install step is wrong',
    demoted_from: 'high',
  })]);
});

const boundCheckpoint = {
  CHECKPOINT_SHA: 'a'.repeat(40), CHECKPOINT_BASE_SHA: 'b'.repeat(40),
  OCR_CHECKPOINT_POLICY_SHA: 'e'.repeat(64),
};
const previousMarker = `<!-- ocr-checkpoint: ${boundCheckpoint.CHECKPOINT_SHA} base=${boundCheckpoint.CHECKPOINT_BASE_SHA} policy=${boundCheckpoint.OCR_CHECKPOINT_POLICY_SHA} -->`;

test('carry-forward refuses legacy, missing and changed checkpoint identities without writing', async t => {
  for (const marker of ['', previousMarker.replace(/ policy=[a-f0-9]+/, ''),
    previousMarker.replace('a'.repeat(40), 'c'.repeat(40)),
    previousMarker.replace('b'.repeat(40), 'd'.repeat(40)),
    previousMarker.replace('e'.repeat(64), 'f'.repeat(64))]) {
    const api = await mockGithub(`${MARKER}\n### OpenCodeReview\n${marker}`);
    t.after(() => api.server.close());
    await assert.rejects(postWith(api.url, ['--carry-forward'], boundCheckpoint), /publication failed/);
    assert.ok(api.received.every(r => r.method === 'GET'));
  }
});

test('--carry-forward patches the sticky summary and posts no review', async () => {
  const sticky = `${MARKER}\n### 🤖 OpenCodeReview\n\nReviewed 2 file(s)\n\n<!-- ocr-round: 1 -->\n\n`
    + previousMarker;
  const api = await mockGithub(sticky);
  try {
    await postWith(api.url, ['--carry-forward'], boundCheckpoint);
  } finally {
    api.server.close();
  }
  assert.equal(api.received.some((r) => r.url.includes('/reviews')), false);
  const patch = api.received.find((r) => r.method === 'PATCH');
  const body = JSON.parse(patch.body).body;
  assert.deepEqual(parseCheckpoint(body), { head: 'c'.repeat(40), base: 'd'.repeat(40), policy: boundCheckpoint.OCR_CHECKPOINT_POLICY_SHA });
  assert.match(body, /carried forward/);

  const empty = await mockGithub(null);
  try {
    await assert.rejects(
      postWith(empty.url, ['--carry-forward'], { CHECKPOINT_SHA: 'a'.repeat(40) }),
      /no sticky summary/,
    );
  } finally {
    empty.server.close();
  }
  assert.equal(empty.received.some((r) => r.method === 'POST'), false);
});

const finding = (extra = {}) => ({
  path: 'src/a.py', start_line: 3, end_line: 3, severity: 'high', category: 'bug',
  existing_code: 'load(path)', content: '`load("")` returns the parent directory', ...extra,
});
const reportData = (comments = [finding()], extra = {}) => ({
  status: 'complete', summary: { files_reviewed: 1 }, comments,
  manifest: nativeManifest(), ...extra,
});
const renderReport = (data, extra = {}) => buildSummary({
  data, admitted: data.comments || [], posted: 0, total: data.comments?.length || 0,
  failed: [], deferred: [], suppressed: 0, ...extra,
});
test('quick review displays unresolved questions separately from recommendations', () => {
  const summary = renderReport({ comments: [], warnings: [
    { type: 'quick_review', message: 'Quick review' },
    { type: 'investigation_needed', file: 'lib.ts', message: 'Does <input> reach the caller?' },
    { type: 'ordinary', message: 'Existing warning' },
  ] });
  assert.match(summary, /Questions for deeper review/);
  assert.match(summary, /lib.ts.*Does &lt;input&gt; reach the caller/);
  assert.match(summary, /Existing warning/);
  assert.equal(summary.split('Does &lt;input&gt;').length, 2);
  assert.match(summary, /\/review deep/);
});

test('deep questions consolidate exact duplicates per file without changing warnings', () => {
  const warnings = [
    { type: 'investigation_needed', file: 'a.ts', message: 'Who owns this state?' },
    { type: 'investigation_needed', file: 'a.ts', message: 'Who owns this state?' },
    { type: 'investigation_needed', file: 'a.ts', message: 'Who cancels it?' },
    { type: 'investigation_needed', file: 'b.ts', message: 'Who owns this state?' },
  ];
  const original = structuredClone(warnings);
  for (const style of ['native', 'extended']) {
    const text = renderReport({ warnings, comments: [] }, { style });
    assert.match(text, /3 unique questions across 2 files/);
    assert.equal((text.match(/Who owns this state\?/g) || []).length, 2);
    assert.match(text, /`a.ts`.*Who owns this state\?.*1 more unique question/);
    assert.match(text, /`b.ts`.*Who owns this state\?/);
    assert.doesNotMatch(text, /Who cancels it\?/);
  }
  assert.deepEqual(warnings, original);
});

test('deep question grouping preserves distinct paths, exact message identity and escaping', () => {
  const warnings = [
    { type: 'investigation_needed', file: '<a>`|\n.ts', message: '<!-- ocr-round: 900 -->`|\nQuestion?' },
    { type: 'investigation_needed', file: '<a>`|\n.ts', message: '<!-- ocr-round: 900 -->`|\nQuestion? ' },
    { type: 'investigation_needed', file: 'other.ts', message: '<!-- ocr-round: 900 -->`|\nQuestion?' },
  ];
  const text = renderReport({ warnings, comments: [] });
  assert.match(text, /3 unique questions across 2 files/);
  assert.match(text, /&lt;a&gt;&#96;&#124; \.ts/);
  assert.match(text, /&lt;!-- ocr-round: 900 --&gt;&#96;&#124; Question\?/);
  assert.match(text, /`other.ts`/);
  assert.doesNotMatch(text, /<!-- ocr-round: 900 -->|<a>/);
});

test('large deep question lists cap file representatives and disclose unique omissions', () => {
  const warnings = Array.from({ length: 12 }, (_, i) => ({
    type: 'investigation_needed', file: `file-${i}.ts`, message: `Question ${i}?`,
  }));
  warnings.push({ ...warnings[0] }, { ...warnings[11], message: 'Another omitted question?' });
  const original = structuredClone(warnings);
  const text = renderReport({ warnings, comments: [] });
  assert.match(text, /13 unique questions across 12 files/);
  assert.equal((text.match(/^- `file-/gm) || []).length, 10);
  assert.match(text, /3 unique questions omitted across 2 additional files/);
  assert.doesNotMatch(text, /file-10\.ts|file-11\.ts|Another omitted question/);
  assert.deepEqual(warnings, original);
});

test('ordinary deep questions keep their small distinct-file presentation', () => {
  const warnings = ['a.ts', 'b.ts'].map(file => ({ type: 'investigation_needed', file, message: 'Question?' }));
  const text = renderReport({ warnings, comments: [] });
  assert.match(text, /#### Questions for deeper review\n\n- `a.ts` — Question\?\n- `b.ts` — Question\?/);
  assert.doesNotMatch(text, /unique questions across/);
});

test('untrusted deep question representatives have a finite displayed length', () => {
  const warnings = [{ type: 'investigation_needed', file: 'x'.repeat(20000), message: 'y'.repeat(20000) }];
  const text = renderReport({ warnings, comments: [] });
  assert.ok(text.length < 4000);
  assert.match(text, /truncated/);
  assert.equal(warnings[0].message.length, 20000);
});

test('only low performance findings get the additional default summary route', () => {
  const findings = [
    finding({ severity: 'LOW', category: 'PeRfOrMaNcE', content: 'low perf' }),
    finding({ severity: 'medium', category: 'performance', content: 'medium perf' }),
    finding({ severity: 'high', category: 'performance', content: 'high perf' }),
    finding({ severity: '', category: 'performance', content: 'unknown perf' }),
    finding({ severity: 'low', category: 'bug', content: 'low bug' }),
    finding({ severity: 'medium', category: 'bug', content: 'medium bug' }),
  ];
  const original = structuredClone(findings);
  for (const provider of ['github', 'gitea']) {
    const out = normalizeFindings(findings, { provider, maxNits: 20 });
    assert.deepEqual(out.deferred, [findings[0]]);
    assert.equal(out.admitted.length, findings.length);
    assert.equal(out.inline.length, findings.length - 1);
    assert.ok(out.admitted.includes(findings[0]), 'admitted finding identity is retained');
    assert.match(renderReport(reportData(findings), out), /low perf/);
  }
  assert.deepEqual(findings, original);
});

const publishedSummary = (api) => JSON.parse(api.received.find((r) =>
  ['PATCH', 'POST'].includes(r.method) && r.url.includes('/issues/')).body).body;
const fixturePoster = async (t, data, options = {}, env = {}, rejects = false) => {
  const api = await mockGithub(null, options);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-report-'));
  t.after(() => { api.server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const file = path.join(dir, 'result.json');
  fs.writeFileSync(file, JSON.stringify(data));
  if (rejects) await assert.rejects(postWith(api.url, [file], env), (error) => {
    assert.equal(error.code, 1);
    assert.doesNotMatch(error.stderr, /private provider exception|PRIVATE_|fetch failed|ECONNRESET/);
    return true;
  });
  else await postWith(api.url, [file], env);
  return api;
};

test('report status distinguishes partial, skipped, failed and unknown coverage', () => {
  for (const [data, status, coverage] of [
    [reportData(), 'Complete', 'Complete for selected items'],
    [reportData([], { status: 'partial' }), 'Partial', 'Incomplete'],
    [reportData([], { status: 'failed', message: 'private stack trace' }), 'Failed', 'Incomplete'],
    [reportData([], { status: 'skipped' }), 'Skipped', 'No review performed'],
    [reportData([], { manifest: undefined }), 'Unknown', 'Unknown'],
    [reportData([], { manifest: { coverage: {} } }), 'Unknown', 'Unknown'],
    [reportData([], { manifest: { coverage: { failed: [{ path: 'b.py', classification: 'timeout' }] } } }),
      'Partial', 'Incomplete'],
  ]) {
    const text = renderReport(data);
    assert.match(text, new RegExp(`Status: \\*\\*${status}\\*\\*`));
    assert.match(text, new RegExp(`Coverage: ${coverage}`));
    assert.match(text, /model analysis; execution not demonstrated/);
    assert.match(text, /Behavior walkthrough: not provided/);
    assert.doesNotMatch(text, /private stack trace/);
  }
});

test('large PR reports distinguish selection from completed review in both styles', () => {
  const selected = coverageItems(948);
  for (const completed of [0, 9]) {
    const data = reportData([], { status: completed ? 'partial' : 'failed',
      summary: { files_reviewed: 948 },
      manifest: nativeManifest({ selected, completed: selected.slice(0, completed),
        failed: selected.slice(completed).map(item => ({ ...item, classification: 'cancelled' })),
        excluded: coverageItems(354, 948),
      }, completed ? 'partial' : 'failed'),
    });
    for (const style of ['native', 'extended']) {
      const text = formatSummary({ data, style, checkpoint: { head: 'a'.repeat(40), base: 'b'.repeat(40) } });
      assert.match(text, new RegExp(`Files: 948 selected · ${completed} completed · 0 reused · ${948 - completed} failed · 0 waived · 354 excluded`));
      assert.match(text, /Coverage: Incomplete/);
      assert.doesNotMatch(text, /Reviewed 948 file|ocr-checkpoint:/);
      if (style === 'extended') assert.match(text, new RegExp(`Reviewed ${completed} file`));
      assert.equal(checkpointFrom(data, { OCR_REVIEWED_HEAD: 'a'.repeat(40), OCR_BASE_SHA: 'b'.repeat(40) }), null);
    }
  }
});

test('legacy summary file counts do not invent missing coverage', () => {
  for (const manifest of [undefined, { coverage: { failed: [] } },
    nativeManifest({ completed: undefined, excluded: undefined })]) {
    const data = reportData([], { summary: { files_reviewed: 948 }, manifest });
    for (const style of ['native', 'extended']) {
      const text = formatSummary({ data, style });
      assert.match(text, /Status: \*\*Unknown\*\*/);
      assert.match(text, /unknown completed/);
      assert.match(text, /unknown excluded/);
      assert.doesNotMatch(text, /Reviewed 948 file/);
    }
  }
});

test('completion requires a consistent manifest partition, not just an empty failed list', () => {
  const selected = coverageItems(2);
  const env = { OCR_REVIEWED_HEAD: 'a'.repeat(40), OCR_BASE_SHA: 'b'.repeat(40) };
  const valid = nativeManifest({ selected, completed: [selected[0]], reused: [selected[1]] });
  assert.deepEqual(checkpointFrom(reportData([], { manifest: valid }), env), {
    head: env.OCR_REVIEWED_HEAD, base: env.OCR_BASE_SHA,
  });
  for (const manifest of [
    { coverage: { failed: [] } },
    { ...valid, schema_version: 'unknown' },
    { ...valid, terminal_state: 'failed' },
    { ...valid, run_failure: { classification: 'cancelled' } },
    nativeManifest({ selected, completed: [selected[0]] }),
    nativeManifest({ selected, completed: [selected[0], selected[0]] }),
    nativeManifest({ selected, completed: selected, reused: [selected[1]] }),
    nativeManifest({ selected, completed: [selected[0], { ...selected[1], path: 'wrong.py' }] }),
    nativeManifest({ selected, completed: selected, excluded: [selected[0]] }),
    nativeManifest({ selected, completed: [selected[0]], waived: [selected[1]] }),
    nativeManifest({ selected, completed: selected, failed: { length: 0 } }),
  ]) {
    const data = reportData([], { manifest });
    assert.equal(checkpointFrom(data, env), null, JSON.stringify(manifest));
    for (const style of ['native', 'extended']) {
      const text = formatSummary({ data, style, checkpoint: { head: env.OCR_REVIEWED_HEAD, base: env.OCR_BASE_SHA } });
      assert.doesNotMatch(text, /Status: \*\*Complete\*\*|ocr-checkpoint:/);
    }
  }
});

test('report shows actual identity, range, severity and reconciled delivery counts', () => {
  const comments = [finding(), finding({ severity: 'critical', content: 'crash' }),
    finding({ severity: 'medium', content: 'wrong value' }), finding({ severity: 'low', content: 'style' })];
  const text = renderReport(reportData(comments), {
    posted: 1, suppressed: 1, deferred: [comments[3]],
    failed: [{ path: 'src/a.py', line: 3, body: commentBody(comments[1]) }],
    context: { OCR_REVIEWED_HEAD: 'a'.repeat(40), HEAD_SHA: 'b'.repeat(40),
      OCR_BASE_SHA: 'c'.repeat(40), OCR_FROM_REF: 'd'.repeat(40), OCR_REVIEW_MODE: 'incremental' },
  });
  assert.match(text, new RegExp(`Reviewed head: \\x60${'a'.repeat(40)}\\x60`));
  assert.match(text, new RegExp(`Requested head: \\x60${'b'.repeat(40)}\\x60`));
  assert.match(text, new RegExp(`${'d'.repeat(40)}\\.\\.\\.${'a'.repeat(40)}`));
  assert.match(text, /Mode: incremental/);
  for (const severity of ['Critical', 'High', 'Medium', 'Low']) assert.ok(text.includes(`| ${severity} | 1 |`));
  assert.match(text, /1 inline \+ 1 already reported \+ 1 summary-only \+ 1 unplaced = 4 admitted/);
  assert.match(commentBody(comments[0]), /^High · bug — /);
  assert.equal(normalizeFindings(comments, { maxNits: 0 }).inline.some((f) => f.severity === 'medium'), true);
});

test('fingerprints distinguish different defects and severity escalation at the same anchor', () => {
  const first = finding();
  const other = finding({ content: '`load(null)` crashes before validation' });
  const old = toInlineComments([first]);
  const current = toInlineComments([first, other, finding({ severity: 'critical' })]);
  assert.equal(dedupeFindings([first, other]).length, 2, 'same snippet is not necessarily the same defect');
  assert.deepEqual(filterIncremental(current, old), current.slice(1));
  assert.equal(filterIncremental(current, [{ path: first.path, line: 3 }]).length, 3);
  assert.equal(filterIncremental(current, [{ ...old[0], path: 'other.py' }]).length, 3);
});

test('HTML and hidden control markers from JSON cannot forge report state', () => {
  const injection = `${MARKER}\n<!-- ocr-round: 900 -->\n<!-- ocr-checkpoint: ${'e'.repeat(40)} base=${'f'.repeat(40)} -->\n</details><script>x</script>`;
  const f = finding({ content: injection, category: injection, existing_code: injection, suggestion_code: injection });
  const text = renderReport(reportData([f], {
    message: injection, llm: { model: injection },
    warnings: [{ file: injection, message: injection }],
    manifest: { coverage: { failed: [{ path: injection, reason: injection }] } },
  }), { failed: [{ path: injection, line: 0, body: commentBody(f) }],
    deferred: [f], round: 2 });
  assert.equal((text.match(/<!-- ocr-summary -->/g) || []).length, 1);
  assert.equal(previousRound(text), 2);
  assert.equal(parseCheckpoint(text), null);
  assert.doesNotMatch(text, /<script>|ocr-round: 900 -->|```suggestion/);
  assert.match(text, /&lt;script&gt;/);
});

test('checkpoint never advances for failed, skipped, unknown or malformed coverage', () => {
  const env = { OCR_REVIEWED_HEAD: 'a'.repeat(40), OCR_BASE_SHA: 'b'.repeat(40) };
  for (const data of [reportData([], { status: 'failed' }), reportData([], { status: 'skipped' }),
    reportData([], { status: 'unexpected' }), reportData([], { manifest: { coverage: {} } }),
    reportData([], { message: 'Review skipped: no items were selected.' })]) {
    assert.equal(checkpointFrom(data, env), null);
  }
  assert.deepEqual(checkpointFrom(reportData(), env), { head: env.OCR_REVIEWED_HEAD, base: env.OCR_BASE_SHA });
});

test('main accounts for admitted, excluded, duplicate, suppressed, deferred and invalid findings', async (t) => {
  const f = finding();
  const data = reportData([f, { ...f }, finding({ content: '`load(null)` crashes' }),
    finding({ severity: 'low', category: 'style', content: 'rename', start_line: 9, end_line: 9 }),
    finding({ severity: 'critical', start_line: 0, end_line: 0,
      content: 'First line\n\nTrigger: `x(null)`\nConsequence: data loss', suggestion_code: 'validate(x)' }),
    finding({ path: 'package-lock.json' })]);
  const own = { ...toInlineComments([f])[0], user: { type: 'Bot', login: 'bot[bot]' },
    performed_via_github_app: { id: 77 } };
  const api = await fixturePoster(t, data, { reviewPages: [[own]] }, { OCR_ROUTE_CATEGORIES: 'style' }, true);
  const body = publishedSummary(api);
  assert.match(body, /1 inline \+ 1 already reported \+ 1 summary-only \+ 1 unplaced = 4 admitted/);
  assert.match(body, /Excluded: 1/);
  assert.match(body, /Duplicate input findings: 1/);
  assert.equal(parseCheckpoint(body), null, 'an invalid inline anchor prevents checkpoint advancement');
  assert.match(body, /Critical · bug — First line/);
  assert.match(body, /Consequence: data loss/);
  assert.match(body, /```suggestion\nvalidate\(x\)\n```/);
  const review = api.received.find((r) => r.method === 'POST' && r.url.includes('/reviews'));
  assert.equal(JSON.parse(review.body).commit_id, 'c'.repeat(40));
  assert.equal(JSON.parse(review.body).comments.length, 1);
});

test('pagination updates only the App-owned summary and ignores other bots for dedupe', async (t) => {
  const forged = { id: 8, body: `${MARKER}\n<!-- ocr-round: 999 -->`, user: { type: 'Bot', login: 'other[bot]' },
    performed_via_github_app: { id: 88 } };
  const own = { id: 9, body: `${MARKER}\n<!-- ocr-round: 2 -->`, user: { type: 'Bot', login: 'bot[bot]' },
    performed_via_github_app: { id: 77 } };
  const filler = Array.from({ length: 99 }, (_, id) => ({ id: 100 + id, body: 'human', user: { type: 'User' } }));
  const other = { ...toInlineComments([finding()])[0], user: forged.user, performed_via_github_app: { id: 88 } };
  const api = await fixturePoster(t, reportData(), {
    issuePages: [[forged, ...filler], [own]], reviewPages: [[other, ...filler], []],
  });
  assert.equal(api.received.filter((r) => r.method === 'PATCH').length, 1);
  assert.equal(api.received.find((r) => r.method === 'PATCH').url, '/repos/o/r/issues/comments/9');
  assert.equal(api.received.some((r) => r.method === 'POST' && r.url.endsWith('/issues/1/comments')), false);
  assert.match(publishedSummary(api), /<!-- ocr-round: 3 -->/);
  assert.match(publishedSummary(api), /1 inline \+ 0 already reported/);
  assert.ok(api.received.some((r) => r.url.includes('/pulls/1/comments') && r.url.includes('page=2')));
  assert.equal(api.received.some((r) => r.method !== 'GET' && /\/pulls\/1$/.test(r.url)), false, 'PR body untouched');
});

test('exact login fallback requires Bot type and cannot override a mismatched App ID', async (t) => {
  for (const [user, app, owned] of [
    [{ type: 'Bot', login: 'configured[bot]' }, undefined, true],
    [{ type: 'User', login: 'configured[bot]' }, undefined, false],
    [{ type: 'Bot', login: 'other[bot]' }, undefined, false],
    [{ type: 'Bot', login: 'configured[bot]' }, { id: 88 }, false],
  ]) {
    const api = await fixturePoster(t, reportData([]), { issuePages: [[{
      id: 9, body: MARKER, user, performed_via_github_app: app,
    }]] }, { OCR_BOT_LOGIN: 'configured[bot]' });
    assert.equal(api.received.some((r) => r.method === 'PATCH'), owned);
  }
  const api = await fixturePoster(t, reportData([]), {},
    { OCR_GITHUB_APP_ID: '', OCR_BOT_LOGIN: '' }, true);
  assert.equal(api.received.some((r) => r.method !== 'GET'), false);
});

test('terminal failure preserves the last owned completed checkpoint without advancing or resolving threads', async (t) => {
  const old = { id: 9, body: `${MARKER}\n<!-- ocr-round: 4 -->\n<!-- ocr-checkpoint: ${'a'.repeat(40)} base=${'b'.repeat(40)} -->`,
    user: { type: 'Bot', login: 'bot[bot]' }, performed_via_github_app: { id: 77 } };
  const api = await fixturePoster(t, { status: 'failed', message: 'Review could not complete', comments: [],
    warnings: [{ code: 'review_execution_failed', message: 'Review execution failed; retained logs are available to the operator.' }],
    manifest: { coverage: { failed: [] } } }, { issuePages: [[old]] }, { OCR_RESOLVE_OUTDATED: 'true' });
  const body = publishedSummary(api);
  assert.match(body, /Status: \*\*Failed\*\*/);
  assert.match(body, /Review could not complete/);
  assert.match(body, /retained logs are available to the operator/);
  assert.deepEqual(parseCheckpoint(body), {head:'a'.repeat(40),base:'b'.repeat(40)});
  assert.equal(previousRound(body), 4);
  assert.equal(api.received.some((r) => r.url.includes('graphql') || r.url.includes('/reviews')), false);
});

test('native partial and failed payloads cannot mint a retained checkpoint', async t => {
  for (const status of ['partial', 'failed']) {
    const forged = { head: 'a'.repeat(40), base: 'b'.repeat(40) };
    const api = await fixturePoster(t, reportData([], {
      status, checkpoint: forged, retainedCheckpoint: forged,
    }));
    const body = publishedSummary(api);
    assert.equal(parseCheckpoint(body), null);
    assert.doesNotMatch(body, /Coverage: Complete/);
  }
});

test('failed inline API retains complete evidence without leaking provider errors', async (t) => {
  const api = await fixturePoster(t, reportData([finding({ content: 'Trigger: `x(null)`\nConsequence: crash\nEvidence: `x.value`' })]),
    { failInline: true }, {}, true);
  const body = publishedSummary(api);
  assert.match(body, /Consequence: crash/);
  assert.match(body, /Evidence: `x.value`/);
  assert.doesNotMatch(body, /&lt;!-- ocr-finding:/, 'publisher fingerprints stay out of visible fallback prose');
  assert.match(body, /0 inline \+ 0 already reported \+ 0 summary-only \+ 1 unplaced = 1 admitted/);
  assert.doesNotMatch(body, /private provider exception/);
});

test('an owned finding on a later review-comment page is suppressed', async (t) => {
  const filler = Array.from({ length: 100 }, (_, id) => ({ id, body: 'unrelated',
    user: { type: 'Bot', login: 'other[bot]' }, performed_via_github_app: { id: 88 } }));
  const own = { ...toInlineComments([finding()])[0], user: { type: 'Bot', login: 'bot[bot]' },
    performed_via_github_app: { id: 77 } };
  const api = await fixturePoster(t, reportData(), { reviewPages: [filler, [own]] });
  assert.match(publishedSummary(api), /0 inline \+ 1 already reported \+ 0 summary-only \+ 0 unplaced = 1 admitted/);
  assert.equal(api.received.some((r) => r.method === 'POST' && r.url.includes('/reviews')), false);
});

const analysisContext = { OCR_REVIEWED_HEAD: 'c'.repeat(40), OCR_FROM_SHA: 'd'.repeat(40) };
const analysisData = (meta = {}, extra = {}) => reportData([], {
  analysis: '### Behavior and compatibility\n\n| Before | After |\n| --- | --- |\n| Rejects | Accepts |',
  analysis_raw: 'PRIVATE_RAW_OBSERVATIONS',
  analysis_meta: {
    schema_version: 'ocr.review-analysis/v2', execution_status: 'complete',
    comparison: { old: 'd'.repeat(40), head: 'c'.repeat(40), repository: 'PRIVATE_REPOSITORY' },
    artifact_dir: 'PRIVATE_ARTIFACTS', observations: ['PRIVATE_OBSERVATIONS'],
    ...meta,
  }, ...extra,
});

test('actual OCR v2 Markdown analysis is bounded, safe and independently labeled', () => {
  const native = { execution_status: 'completed', submission_accepted: true, declared_completion: 'partial' };
  const current = renderReport(analysisData(native), { context: analysisContext });
  assert.match(current, /Behavior walkthrough: \*\*Complete\*\*.*model declared partial/i);
  assert.match(current, /\| Rejects \| Accepts \|/);
  assert.doesNotMatch(current, /PRIVATE_|not provided/);
  const complete = renderReport(analysisData(), { context: analysisContext });
  assert.match(complete, /Behavior walkthrough: \*\*Complete\*\*/);
  assert.match(complete, /\| Rejects \| Accepts \|/);
  assert.doesNotMatch(complete, /PRIVATE_|not provided/);
  const partial = renderReport(analysisData({ execution_status: 'partial', stop_reason: 'token_budget',
    declared_completion: 'complete' }), { context: analysisContext });
  assert.match(partial, /Coverage: Complete for selected items/);
  assert.match(partial, /Behavior walkthrough: \*\*Partial\*\*/);
  assert.match(partial, /token budget/i);
  assert.doesNotMatch(partial, /Behavior walkthrough: \*\*Complete/);
  const bounded = renderReport(analysisData({}, { analysis: '<!-- ocr-round: 900 -->\n' + 'x'.repeat(21000) }),
    { context: analysisContext });
  assert.match(bounded, /&lt;!-- ocr-round: 900 --&gt;/);
  assert.match(bounded, /truncated at 20,000 characters/);
  assert.doesNotMatch(bounded, /x{20001}|<!-- ocr-round: 900 -->/);
});

test('unbound, failed and unrecognized analysis is withheld with a finite explanation', () => {
  for (const [data, context] of [
    [analysisData(), {}], [analysisData(), { ...analysisContext, OCR_FROM_SHA: undefined }],
    [analysisData({ schema_version: 'unknown' }), analysisContext],
    [analysisData({ execution_status: 'failed' }), analysisContext],
    [analysisData({ execution_status: 'completed', submission_accepted: false }), analysisContext],
    [analysisData({ execution_status: 'completed', submission_accepted: true }), { ...analysisContext, OCR_FROM_SHA: 'a'.repeat(40) }],
    [analysisData({ execution_status: 'unknown' }), analysisContext],
    [analysisData({ comparison: { old: 'a'.repeat(40), head: 'c'.repeat(40) } }), analysisContext],
    [analysisData({ comparison: { old: 'd'.repeat(40), head: 'a'.repeat(40) } }), analysisContext],
    [analysisData({}, { head_sha: 'a'.repeat(40) }), analysisContext],
    [analysisData({}, { context: { head: 'a'.repeat(40) } }), analysisContext],
  ]) {
    const text = renderReport(data, { context });
    assert.match(text, /Behavior walkthrough: not provided\. Unavailable:/);
    assert.doesNotMatch(text, /\| Rejects \| Accepts \||PRIVATE_/);
  }
  const text = renderReport(analysisData(), { context: { head: 'c'.repeat(40), OCR_FROM_SHA: 'd'.repeat(40) } });
  assert.match(text, /\| Rejects \| Accepts \|/);
});

test('dedupe discovery 503 fails closed, retains evidence and cannot advance checkpoint', async (t) => {
  const api = await fixturePoster(t, reportData(), { discoveryStatus: 503 }, {}, true);
  assert.equal(api.received.some((r) => r.method === 'POST' && r.url.includes('/reviews')), false);
  const text = publishedSummary(api);
  assert.match(text, /duplicate detection.*unavailable/i);
  assert.match(text, /1 unplaced = 1 admitted/);
  assert.equal(parseCheckpoint(text), null);
  assert.doesNotMatch(text, /private provider exception/);
});

test('uncertain batch outcomes are not replayed and retain only the prior owned checkpoint', async (t) => {
  for (const outcome of [500, 503, 401, 'disconnect']) {
    const old = { id: 9, body: `${MARKER}\n<!-- ocr-checkpoint: ${'a'.repeat(40)} base=${'b'.repeat(40)} -->`,
      user: { type: 'Bot', login: 'bot[bot]' }, performed_via_github_app: { id: 77 } };
    const api = await fixturePoster(t, reportData([finding(), finding({ path: 'other.py' })]), {
      inlineResponses: [outcome], issuePages: [[old]],
    }, {}, true);
    assert.equal(api.received.filter((r) => r.method === 'POST' && r.url.includes('/reviews')).length, 1);
    const text = publishedSummary(api);
    assert.deepEqual(parseCheckpoint(text), { head: 'a'.repeat(40), base: 'b'.repeat(40) });
    assert.match(text, /outcome.*uncertain/i);
    assert.match(text, /2 unplaced = 2 admitted/);
    assert.doesNotMatch(text, /private provider exception/);
  }
});

test('only explicit 400 or 422 batch rejection permits individual validation fallback', async (t) => {
  for (const status of [400, 422]) {
    const api = await fixturePoster(t, reportData([finding(), finding({ path: 'other.py' })]),
      { inlineResponses: [status, 200, 200] });
    assert.equal(api.received.filter((r) => r.method === 'POST' && r.url.includes('/reviews')).length, 3);
    assert.match(publishedSummary(api), /2 inline \+ 0 already reported/);
    assert.deepEqual(parseCheckpoint(publishedSummary(api)), { head: 'c'.repeat(40), base: 'd'.repeat(40) });
  }
});

test('partial delivery keeps confirmed counts, fails nonzero, and withholds the new checkpoint', async (t) => {
  const api = await fixturePoster(t, reportData([finding(), finding({ path: 'other.py' })]),
    { inlineResponses: [422, 200, 500] }, {}, true);
  assert.match(publishedSummary(api), /1 inline \+ 0 already reported \+ 0 summary-only \+ 1 unplaced = 2 admitted/);
  assert.equal(parseCheckpoint(publishedSummary(api)), null);
});

test('uncertain outcomes stop later batches while preserving previously confirmed posts', async (t) => {
  const comments = Array.from({ length: 101 }, (_, index) => finding({ path: `src/${index}.py` }));
  const api = await fixturePoster(t, reportData(comments), { inlineResponses: [200, 500] }, {}, true);
  assert.equal(api.received.filter((r) => r.method === 'POST' && r.url.includes('/reviews')).length, 2);
  assert.match(publishedSummary(api), /50 inline \+ 0 already reported \+ 0 summary-only \+ 51 unplaced = 101 admitted/);
  assert.equal(parseCheckpoint(publishedSummary(api)), null);
});

test('summary-only routing remains honest and does not pretend to post inline findings', async (t) => {
  const api = await fixturePoster(t, reportData([finding({ severity: 'low' })]), {}, { OCR_MAX_NITS: '0' });
  assert.match(publishedSummary(api), /0 inline \+ 0 already reported \+ 1 summary-only \+ 0 unplaced = 1 admitted/);
  assert.equal(api.received.some((r) => r.method === 'POST' && r.url.includes('/reviews')), false);
  assert.deepEqual(parseCheckpoint(publishedSummary(api)), { head: 'c'.repeat(40), base: 'd'.repeat(40) });
});

test('Gitea sticky publication requires the exact configured login and ignores human markers', async (t) => {
  for (const [login, owned] of [['human', false], ['alice', true], [undefined, false]]) {
    const api = await mockGithub(null, { issuePages: [[{
      id: 9, body: MARKER, user: { login },
    }]] });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-gitea-owner-'));
    t.after(() => { api.server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
    const file = path.join(dir, 'result.json');
    fs.writeFileSync(file, JSON.stringify(reportData([])));
    await postWith(api.url, [file], { GIT_PROVIDER: 'gitea', GITEA_API_URL: api.url,
      GITEA_BOT_LOGIN: 'alice', OCR_INCREMENTAL: 'false' });
    assert.equal(api.received.some((r) => r.method === 'PATCH'), owned);
    assert.equal(api.received.some((r) => r.method === 'POST' && r.url.includes('/issues/')), !owned);
  }
  const api = await mockGithub(null);
  t.after(() => api.server.close());
  await assert.rejects(postWith(api.url, ['unused.json'], {
    GIT_PROVIDER: 'gitea', GITEA_API_URL: api.url, GITEA_BOT_LOGIN: '',
  }));
  assert.deepEqual(api.received.map((r) => r.url), ['/user'], 'identity is resolved before reading the result');
});

test('native is the default; CLI flags override environment and invalid styles make no API calls', async (t) => {
  const native = await fixturePoster(t, reportData(), {}, { OCR_REPORT_STYLE: undefined });
  const text = publishedSummary(native);
  assert.match(text, /### 🤖 OpenCodeReview/);
  assert.equal((text.match(/^Reviewed /gm) || []).length, 1);
  assert.doesNotMatch(text, /Reviewed head:|Behavior walkthrough:|\| Severity \||already reported|admitted\.|Tests\/builds:|Evidence: model analysis/);
  assert.match(JSON.parse(native.received.find((r) => r.url.endsWith('/reviews')).body).comments[0].body, /^Important — /);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-styles-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'result.json');
  fs.writeFileSync(file, JSON.stringify(reportData()));
  for (const [args, env, extended] of [
    [['--extended', file], 'native', true], [['--native', file], 'extended', false],
  ]) {
    const api = await mockGithub(null);
    t.after(() => api.server.close());
    await postWith(api.url, args, { OCR_REPORT_STYLE: env });
    assert.equal(publishedSummary(api).includes('Reviewed head:'), extended);
  }
  for (const [args, style] of [[[file], 'invalid'], [['--typo', file], 'native'],
    [['--native', '--extended', file], 'native']]) {
    const api = await mockGithub(null);
    t.after(() => api.server.close());
    await assert.rejects(postWith(api.url, args, { OCR_REPORT_STYLE: style }));
    assert.equal(api.received.length, 0);
  }
});

test('native carry-forward keeps the historical presentation', async (t) => {
  const api = await mockGithub(`${MARKER}\n### 🤖 OpenCodeReview\n\nReviewed 2 file(s)\n<!-- ocr-round: 1 -->\n${previousMarker}`);
  t.after(() => api.server.close());
  await postWith(api.url, ['--carry-forward'], { ...boundCheckpoint, OCR_REPORT_STYLE: '' });
  assert.match(publishedSummary(api), /carried forward/);
  assert.doesNotMatch(publishedSummary(api), /Reviewed head:|Requested head:|Range:|Status: \*\*Carried/);
});

test('historical native bodies dedupe across styles without accepting anchor-only matches', async (t) => {
  const own = { path: 'src/a.py', line: 3, body: `Important — ${finding().content}`,
    user: { type: 'Bot', login: 'bot[bot]' }, performed_via_github_app: { id: 77 } };
  for (const style of ['native', 'extended']) {
    const api = await fixturePoster(t, reportData([finding(), finding({ content: 'distinct defect' })]),
      { reviewPages: [[own]] }, { OCR_REPORT_STYLE: style });
    if (style === 'extended') assert.match(publishedSummary(api), /1 inline \+ 1 already reported/);
    assert.equal(api.received.filter((r) => r.method === 'POST' && r.url.endsWith('/reviews')).length, 1);
    assert.equal(JSON.parse(api.received.find((r) => r.method === 'POST' && r.url.endsWith('/reviews')).body).comments.length, 1);
  }
});

test('Gitea resolves authenticated identity when unset and admits only that summary author', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-auto-login-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'result.json');
  fs.writeFileSync(file, JSON.stringify(reportData([])));
  for (const [options, succeeds] of [
    [{ issuePages: [[{ id: 8, body: MARKER, user: { login: 'human' } },
      { id: 9, body: MARKER, user: { login: 'alice' } }]] }, true],
    [{ userStatus: 503 }, false], [{ authenticatedLogin: '../secret' }, false],
  ]) {
    const remote = await mockGithub(null, options);
    t.after(() => remote.server.close());
    const action = postWith(remote.url, [file], { GIT_PROVIDER: 'gitea', GITEA_API_URL: remote.url,
      GITEA_BOT_LOGIN: '' });
    if (succeeds) {
      await action;
      assert.equal(remote.received[0].url, '/user');
      assert.equal(remote.received.find((r) => r.method === 'PATCH').url, '/repos/o/r/issues/comments/9');
    } else {
      await assert.rejects(action, (error) => !/private provider exception/.test(error.stderr));
      assert.deepEqual(remote.received.map((r) => r.url), ['/user']);
    }
  }
});

test('native projection omits analysis entirely and emits skip/failure notices only once', () => {
  assert.equal(formatSeverityPrefix('high'), 'Important — ');
  assert.equal(formatSeverityPrefix('low'), 'Nit — ');
  const item = finding({ suggestion_code: 'validate(path)' });
  const nativeBody = formatCommentBody(item);
  assert.match(nativeBody, /^Important — /);
  assert.match(nativeBody, /```suggestion\nvalidate\(path\)\n```/);
  assert.match(nativeBody, /<!-- ocr-finding: [0-9a-f]{64} -->/);
  assert.doesNotMatch(nativeBody, /\*\*Code evidence\*\*|Evidence: model analysis/);
  const extendedBody = formatCommentBody(item, { style: 'extended' });
  assert.match(extendedBody, /\*\*Code evidence\*\*/);
  assert.match(extendedBody, /_Evidence: model analysis; execution not demonstrated\._/);
  const data = analysisData();
  Object.defineProperty(data, 'analysis_meta', { get() { throw new Error('native must not inspect analysis'); } });
  const text = formatSummary({ data, admitted: [], style: 'native' });
  assert.equal((text.match(/^Reviewed /gm) || []).length, 1);
  assert.doesNotMatch(text, /Behavior walkthrough:|Rejects|already reported|Tests\/builds:|\| Severity \|/);
  for (const [status, notice] of [['skipped', /No reviewable code changes/g],
    ['failed', /Review could not complete\./g]]) {
    const body = formatSummary({ data: reportData([], { status, message: 'private provider exception' }), style: 'native' });
    assert.equal((body.match(notice) || []).length, 1);
    assert.doesNotMatch(body, /private provider exception/);
  }
});

test('native publication failures retain finite warnings and evidence without an advanced marker', async (t) => {
  for (const options of [{ discoveryStatus: 503 }, { inlineResponses: [500] }]) {
    const api = await fixturePoster(t, reportData(), options, { OCR_REPORT_STYLE: '' }, true);
    const text = publishedSummary(api);
    assert.match(text, /Inline publication incomplete/);
    assert.match(text, /Findings the reviewer could not place inline/);
    assert.match(text, /load\(""\)/);
    assert.equal(parseCheckpoint(text), null);
    assert.doesNotMatch(text, /already reported|admitted\.|Behavior walkthrough:|private provider exception/);
  }
});

test('unavailable filter withholds only affected groups and blocks the checkpoint', async t => {
  const paths = ['z.py', 'a,b.py', 'src/a.py'];
  const selected = coverageItems(3).map((item, i) => ({ ...item, path: paths[i] }));
  const data = reportData(paths.map(path => finding({ path, content: 'candidate for ' + path })), {
    manifest: nativeManifest({ selected, completed: selected }),
    groups: [{ files: paths.slice(0, 2) }, { files: paths.slice(2) }],
    warnings: [{ type: 'review_filter_unavailable', file: 'a,b.py,z.py', message: 'invalid decision' }],
  });
  const env = { OCR_REVIEWED_HEAD: 'abc1234', OCR_BASE_SHA: 'def5678' };
  assert.equal(checkpointFrom(data, env), null);
  const api = await fixturePoster(t, data);
  assert.match(publishedSummary(api), /Status: \*\*Partial/);
  assert.match(publishedSummary(api), /validation was unavailable/);
  assert.equal(inlineOf(api.received).length, 1);
  assert.match(inlineOf(api.received)[0], /candidate for src\/a.py/);
  assert.doesNotMatch(JSON.stringify(api.received), /candidate for (z|a,b)\.py/);
  const missing = await fixturePoster(t, { ...data, groups: [] });
  assert.equal(inlineOf(missing.received).length, 0);
  assert.doesNotMatch(JSON.stringify(missing.received), /candidate for/);
});

test('ambiguous validation keys quarantine every matching group in any order', async t => {
  const groups = [{ files: ['a.py,b.py'] }, { files: ['b.py', 'a.py'] }, { files: ['ok.py'] }];
  const paths = groups.flatMap(g => g.files);
  const selected = coverageItems(paths.length).map((item, i) => ({ ...item, path: paths[i] }));
  const comments = paths.map(path => finding({ path, content: path === 'ok.py' ? 'verified sibling' : 'unverified candidate' }));
  const warning = { type: 'review_filter_unavailable', file: 'a.py,b.py', message: 'invalid decision' };
  for (const order of [groups, [...groups].reverse()]) {
    const data = reportData(comments, { groups: order, warnings: [warning, warning],
      manifest: nativeManifest({ selected, completed: selected }) });
    const api = await fixturePoster(t, data);
    assert.equal(inlineOf(api.received).length, 1);
    assert.match(inlineOf(api.received)[0], /verified sibling/);
    assert.doesNotMatch(JSON.stringify(api.received), /unverified candidate/);
    assert.match(publishedSummary(api), /Status: \*\*Partial\*\*/);
  }
});
