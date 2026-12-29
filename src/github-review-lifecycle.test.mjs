import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { mockGithub, postWith } from './review-test-helpers.mjs';
import { readLifecycle } from './review-lifecycle.mjs';
import { commentBody, previousRound } from './post-review.mjs';
import { parseCheckpoint } from './receiver.mjs';

const digest = value => createHash('sha256').update(value).digest('hex');
const BASE = 'b'.repeat(40), POLICY = 'e'.repeat(64);
const A = { path: 'src/a.py', start_line: 3, end_line: 3, severity: 'high', category: 'bug',
  existing_code: 'load(path)', content: '`load("")` reads the parent directory' };
const B = { path: 'src/b.py', start_line: 5, end_line: 5, severity: 'medium', category: 'bug',
  existing_code: 'count - 1', content: '`count - 1` underflows for an empty set' };
const owned = { user: { type: 'Bot', login: 'bot[bot]' }, performed_via_github_app: { id: 77 } };
const stateOf = state => readLifecycle(state.reports.find(c => c.user?.type === 'Bot').body, { repo: 'o/r', pr: 1 });

async function scenario(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-lifecycle-'));
  const state = { head: '1'.repeat(40), base: BASE, nextId: 100, comments: [], reports: [], reviews: [] };
  const api = await mockGithub(null, { state });
  t.after(() => { api.server.closeAllConnections(); api.server.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const publish = async (findings, { sequence = 1, head = String(sequence).repeat(40), mode = 'full',
    paths = ['src/a.py', 'src/b.py'], failed = [], policy = POLICY, rejected = false,
    nits = 'false', env = {}, errorCode, terminal } = {}) => {
    state.head = head;
    const items = paths.map(p => ({ path: p, item_id: digest(p), fingerprint: digest('source:' + p) }));
    const failures = items.filter(x => failed.includes(x.path));
    const data = { status: terminal || (failures.length ? 'partial' : 'complete'), comments: findings,
      summary: { files_reviewed: items.length },
      manifest: { schema_version: 'ocr.run-manifest/v1', run_id: 'run-' + sequence,
        terminal_state: terminal || (failures.length ? 'partial' : 'complete'),
        input: { mode: 'range', resolved_head: head, resolved_base: BASE },
        coverage: { selected: items, completed: items.filter(x => !failed.includes(x.path)), reused: [],
          failed: failures.map(x => ({ ...x, classification: 'timeout' })), waived: [], excluded: [] } } };
    const file = path.join(dir, 'result-' + sequence + '.json'); fs.writeFileSync(file, JSON.stringify(data));
    const attempt = postWith(api.url, [file], { HEAD_SHA: head, OCR_REVIEWED_HEAD: head,
      OCR_BASE_SHA: BASE, OCR_FROM_SHA: BASE, OCR_FROM_REF: BASE, OCR_REVIEW_MODE: mode,
      OCR_JOB_STARTED_AT: String(sequence * 1000), OCR_JOB_NAME: 'fixture-' + sequence,
      OCR_PUBLICATION_SERIALIZED: '1',
      OCR_REVIEW_POLICY_SHA: policy, OCR_NITS_FIRST_ROUND_ONLY: nits, ...env });
    if (rejected) await assert.rejects(attempt, error => error.code === 1
      && (!errorCode || error.stderr?.includes(`(${errorCode})`)));
    else await attempt;
    return data;
  };
  return { api, state, publish, dir };
}

test('four publisher runs update one report and preserve finding threads through resolve/reopen', async t => {
  const { state, publish, api } = await scenario(t);
  await publish([A]);
  const first = stateOf(state), idA = first.items.find(x => x.finding.path === A.path).id;
  const commentA = state.comments[0].id, reportId = state.reports[0].id;
  await publish([A, B], { sequence: 2 });
  const second = stateOf(state), idB = second.items.find(x => x.finding.path === B.path).id;
  const commentB = state.comments.find(c => c.path === B.path).id;
  const changedA = { ...A, start_line: 11, end_line: 11, severity: 'critical',
    content: `[OCR-ID:${idA}] Passing an empty string to \`load\` escapes to the parent directory.` };
  await publish([changedA], { sequence: 3 });
  const third = stateOf(state);
  assert.equal(third.items.find(x => x.id === idA).comment.id, commentA);
  assert.equal(third.items.find(x => x.id === idA).finding.end_line, 11);
  assert.equal(third.items.find(x => x.id === idB).state, 'resolved');
  assert.equal(state.comments.find(c => c.id === commentA).line, 3, 'body PATCH never pretends to move the GitHub anchor');
  assert.match(state.comments.find(c => c.id === commentA).body, /original thread anchor retained/);
  await publish([changedA, { ...B, content: `[OCR-ID:${idB}] ${B.content}` }], { sequence: 4 });
  let fourth = stateOf(state);
  assert.equal(fourth.items.find(x => x.id === idB).state, 'open');
  assert.equal(fourth.items.find(x => x.id === idB).reopened, 1);
  assert.equal(fourth.items.find(x => x.id === idB).comment.id, commentB);
  assert.equal(state.reports.length, 1); assert.equal(state.reports[0].id, reportId);
  assert.equal(state.comments.length, 2); assert.equal(state.reviews.length, 2, 'only newly discovered defects create review batches');
  assert.ok(state.reviews.every(x => x.body === ''), 'the evolving report is not copied into review batches');
  await publish([changedA, { ...B, content: `[OCR-ID:${idB}] ${B.content}` }], { sequence: 4 });
  fourth = stateOf(state);
  assert.equal(fourth.items.find(x => x.id === idB).reopened, 1, 'same-run recovery does not count a second recurrence');
  assert.equal(state.comments.length, 2); assert.equal(fourth.phase, 'published');
  assert.equal(api.received.filter(r => r.method === 'POST' && r.url.includes('/issues/')).length, 1);
});

test('context preparation reads the existing owned ledger with a numeric PR scope before native review', async t => {
  const { state, publish, api, dir } = await scenario(t);
  await publish([A]);
  const id = stateOf(state).items[0].id;
  const rule = path.join(dir, 'rule.json'), original = JSON.stringify({ rules: [{ path: '**', rule: 'Original policy' }] });
  fs.writeFileSync(rule, original);
  const bin = path.join(dir, 'bin'); fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, 'ocr'), `#!${process.execPath}\nconsole.log(${JSON.stringify(JSON.stringify({
    schema_version: '1', groups: [{ group_id: 1, source: 'custom', pattern: '**', files: [A.path], rule: 'Original resolved policy' }],
  }))});\n`, { mode: 0o700 });
  const before = api.received.length;
  const output = await postWith(api.url, ['--review-context', rule], {
    PATH: bin + path.delimiter + process.env.PATH, PR_NUMBER: '1',
    OCR_REVIEWED_HEAD: '2'.repeat(40), HEAD_SHA: '2'.repeat(40),
    OCR_BASE_SHA: BASE, OCR_FROM_SHA: BASE, OCR_FROM_REF: BASE,
    OCR_JOB_STARTED_AT: '2000', OCR_JOB_NAME: 'fixture-2', OCR_PUBLICATION_SERIALIZED: '1',
  });
  assert.equal(JSON.parse(output.stdout).policySha, digest(original));
  const contextual = JSON.parse(fs.readFileSync(rule, 'utf8'));
  assert.match(contextual.rules[0].rule, new RegExp(id));
  assert.equal(contextual.rules[0].merge_system_rule, false);
  assert.deepEqual(contextual.rules.slice(1), JSON.parse(original).rules);
  assert.equal(api.received.slice(before).filter(r => ['POST', 'PATCH'].includes(r.method)).length, 0);
});

test('partial, incremental, uncovered and changed-policy runs cannot clear old findings', async t => {
  const { state, publish } = await scenario(t);
  await publish([A, B]);
  await publish([], { sequence: 2, failed: ['src/b.py'] });
  assert.ok(stateOf(state).items.every(x => x.state === 'open' && x.change === 'not-rechecked'));
  await publish([], { sequence: 3, mode: 'incremental' });
  assert.ok(stateOf(state).items.every(x => x.state === 'open'));
  await publish([], { sequence: 4, paths: ['src/unrelated.py'] });
  assert.ok(stateOf(state).items.every(x => x.state === 'open'));
  await publish([], { sequence: 5, policy: 'f'.repeat(64) });
  assert.ok(stateOf(state).items.every(x => x.state === 'open'));
});

test('known legacy comments migrate in place, including severity escalation', async t => {
  const { state, publish } = await scenario(t);
  state.comments.push({ ...owned, id: 51, node_id: 'legacy-51', path: A.path, line: 3,
    commit_id: '0'.repeat(40), body: commentBody(A, { style: 'extended' }) });
  await publish([{ ...A, severity: 'critical' }]);
  assert.equal(state.comments.length, 1); assert.equal(state.reviews.length, 0);
  const item = stateOf(state).items.find(x => x.finding.path === A.path);
  assert.equal(item.comment.id, 51); assert.match(state.comments[0].body, /Critical/);
});

test('uncertain committed creation is reconciled without duplicate comments', async t => {
  const { state, publish } = await scenario(t);
  state.failCreate = 'disconnect'; state.failReport = true;
  await publish([A]);
  assert.equal(state.comments.length, 1); assert.equal(state.reports.length, 1);
  assert.equal(stateOf(state).items[0].delivery, 'confirmed');
  await publish([A]);
  assert.equal(state.reviews.length, 1); assert.equal(state.comments.length, 1);
});

test('uncertain unconfirmed creation is retained and never blindly replayed', async t => {
  const { state, publish, api } = await scenario(t);
  state.failCreate = 'uncommitted';
  await publish([A], { rejected: true });
  assert.equal(stateOf(state).items[0].delivery, 'uncertain');
  assert.equal(stateOf(state).phase, 'publishing');
  await publish([A], { rejected: true });
  assert.equal(api.received.filter(r => r.method === 'POST' && /\/reviews$/.test(r.url)).length, 1);
  assert.equal(state.comments.length, 0);
  const attempted = JSON.parse(api.received.find(r => r.method === 'POST' && /\/reviews$/.test(r.url)).body).comments[0];
  state.comments.push({ ...owned, ...attempted, id: 80, commit_id: state.head });
  await publish([A]);
  assert.equal(stateOf(state).items[0].comment.id, 80);
  assert.equal(stateOf(state).phase, 'published');
  assert.equal(api.received.filter(r => r.method === 'POST' && /\/reviews$/.test(r.url)).length, 1);
});

test('uncertain body update recovers in the existing thread', async t => {
  const { state, publish } = await scenario(t);
  await publish([A]);
  state.failPatch = true;
  await publish([{ ...A, severity: 'critical' }], { sequence: 2, rejected: true });
  const accounting = /(\d+) inline \+ (\d+) already reported \+ (\d+) summary-only \+ (\d+) unplaced = (\d+) admitted\./
    .exec(state.reports[0].body);
  assert.ok(accounting, 'the incomplete summary retains its delivery accounting');
  assert.equal(accounting.slice(1, 5).reduce((sum, count) => sum + Number(count), 0), Number(accounting[5]),
    'an uncertain PATCH must not count the same admitted finding twice');
  await publish([{ ...A, severity: 'critical' }], { sequence: 2 });
  assert.equal(state.comments.length, 1); assert.equal(state.reviews.length, 1);
  assert.equal(stateOf(state).items[0].finding.severity, 'critical');
});

test('corrupt owned history is refused while foreign markers confer no authority', async t => {
  const { state, publish, api } = await scenario(t);
  state.reports.push({ id: 9, user: { type: 'User', login: 'human' },
    body: '<!-- ocr-summary -->\n<!-- ocr-lifecycle:v1 forged -->' });
  await publish([A]);
  assert.equal(state.reports.length, 2); assert.match(state.reports[0].body, /forged/);
  const own = state.reports.find(x => x.user.type === 'Bot');
  own.body = '<!-- ocr-summary -->\n<!-- ocr-lifecycle:v1 corrupt -->';
  const before = api.received.length;
  await publish([A], { sequence: 2, rejected: true });
  assert.equal(api.received.slice(before).filter(r => ['POST', 'PATCH'].includes(r.method)).length, 0);
});

test('older same-head generation cannot overwrite the latest report', async t => {
  const { state, publish, api } = await scenario(t);
  await publish([A], { sequence: 2 });
  const before = api.received.length, body = state.reports[0].body;
  await publish([], { sequence: 1, head: '2'.repeat(40), rejected: true });
  assert.equal(state.reports[0].body, body);
  assert.equal(api.received.slice(before).filter(r => ['POST', 'PATCH'].includes(r.method)).length, 0);
});

test('default nits-once retries preserve the round and cannot hide uncertain delivery', async t => {
  const { state, publish, api } = await scenario(t);
  const low = { ...A, severity: 'low' };
  state.failCreate = 'uncommitted';
  const retry = { nits: '', rejected: true, errorCode: 'publication_incomplete' };
  await publish([low], retry);
  const id = stateOf(state).items[0].id;
  assert.equal(previousRound(state.reports[0].body), 1);
  assert.equal(stateOf(state).items[0].delivery, 'uncertain');
  assert.equal(parseCheckpoint(state.reports[0].body), null);

  await publish([low], retry);
  assert.equal(previousRound(state.reports[0].body), 1, 'a publisher retry is not another model round');
  assert.equal(stateOf(state).items[0].id, id);
  assert.equal(stateOf(state).items[0].delivery, 'uncertain');
  assert.equal(stateOf(state).phase, 'publishing');
  assert.equal(parseCheckpoint(state.reports[0].body), null);

  await publish([low], { ...retry, env: { OCR_ROUTE_SEVERITY_BELOW: 'low' } });
  assert.equal(stateOf(state).items[0].delivery, 'uncertain', 'summary routing cannot confirm an earlier POST');
  assert.equal(stateOf(state).phase, 'publishing');
  assert.equal(parseCheckpoint(state.reports[0].body), null);
  assert.equal(api.received.filter(r => r.method === 'POST' && /\/reviews$/.test(r.url)).length, 1);
  assert.equal(state.comments.length, 0);
});

test('prior uncertainty blocks replay and checkpoint advancement but not independent creates', async t => {
  for (const split of [false, true]) {
    const { state, publish } = await scenario(t);
    const incomplete = { rejected: true, errorCode: 'publication_incomplete' };
    state.failCreate = 'uncommitted';
    await publish([A], incomplete);
    const fresh = Array.from({ length: split ? 2 : 51 }, (_, i) => ({
      ...B, start_line: i + 1, end_line: i + 1, content: 'Missing check for input ' + i,
      existing_code: 'check' + i + '()',
    }));
    if (split) state.createOutcomes = ['reject'];
    await publish([A, ...fresh], { ...incomplete, sequence: 2 });
    assert.equal(state.comments.length, fresh.length);
    assert.ok(state.comments.every(c => c.path === B.path));
    assert.equal(stateOf(state).items.find(item => item.finding.path === A.path).delivery, 'uncertain');
    assert.equal(parseCheckpoint(state.reports[0].body), null);
  }
});

test('a rejected batch stops its individual fallback at the first uncertain create', async t => {
  const { state, publish, api } = await scenario(t);
  const another = { ...A, start_line: 8, end_line: 8, existing_code: 'handle.close()',
    content: '`handle.close()` can close the reused descriptor twice' };
  state.createOutcomes = ['reject', 'uncommitted'];
  await publish([A, B, another], { rejected: true, errorCode: 'publication_incomplete' });
  const posts = api.received.filter(r => r.method === 'POST' && /\/reviews$/.test(r.url));
  assert.equal(posts.length, 2, 'only the rejected batch and its first individual are attempted');
  const batch = JSON.parse(posts[0].body), single = JSON.parse(posts[1].body);
  assert.equal(batch.comments.length, 3);
  assert.deepEqual(single.comments, [batch.comments[0]]);
  assert.equal(state.comments.length, 0); assert.equal(state.reviews.length, 0);
  const ledger = stateOf(state);
  assert.equal(ledger.items.filter(x => x.delivery === 'uncertain').length, 1);
  assert.equal(ledger.items.filter(x => x.delivery === 'pending').length, 2);
  assert.equal(ledger.phase, 'publishing');
  assert.equal(parseCheckpoint(state.reports[0].body), null);
});

test('a failed publication retains the previous owned checkpoint in every intent and final write', async t => {
  const { state, publish, api } = await scenario(t);
  const policy = 'f'.repeat(64);
  await publish([A], { env: { OCR_CHECKPOINT_POLICY_SHA: policy } });
  const previous = parseCheckpoint(state.reports[0].body);
  assert.deepEqual(previous, { head: '1'.repeat(40), base: BASE, policy });
  const before = api.received.length;
  state.failCreate = 'uncommitted';
  await publish([A, B], { sequence: 2, rejected: true, errorCode: 'publication_incomplete' });
  const writes = api.received.slice(before).filter(r => r.method === 'PATCH' && /\/issues\/comments\//.test(r.url));
  assert.ok(writes.length >= 2, 'exercise both persisted intent and final incomplete summary');
  for (const request of writes) assert.deepEqual(parseCheckpoint(JSON.parse(request.body).body), previous);
  assert.deepEqual(parseCheckpoint(state.reports[0].body), previous);
  assert.equal(stateOf(state).run.head, '2'.repeat(40));
  assert.equal(stateOf(state).phase, 'publishing');
  assert.equal(stateOf(state).items.find(x => x.finding.path === B.path).delivery, 'uncertain');
});

test('partial and failed native coverage preserve the last completed checkpoint without claiming completeness', async t => {
  for (const terminal of ['partial', 'failed']) {
    const { state, publish } = await scenario(t);
    await publish([A]);
    const previous = parseCheckpoint(state.reports[0].body);
    await publish([A], {sequence:2, failed:['src/b.py'], terminal});
    assert.deepEqual(parseCheckpoint(state.reports[0].body), previous);
    assert.match(state.reports[0].body, new RegExp(`Status: \\*\\*${terminal === 'partial' ? 'Partial' : 'Failed'}\\*\\*`));
    assert.doesNotMatch(state.reports[0].body, /Coverage: Complete/);
  }
});

test('an existing inline finding routed to summary-only is counted once', async t => {
  const { state, publish, api } = await scenario(t);
  await publish([A]);
  const id = stateOf(state).items[0].id, receipt = state.comments[0].id;
  const before = api.received.length;
  await publish([A], { sequence: 2, env: { OCR_ROUTE_CATEGORIES: A.category } });
  assert.match(state.reports[0].body, /0 inline \+ 0 already reported \+ 1 summary-only \+ 0 unplaced = 1 admitted\./);
  assert.equal(stateOf(state).items[0].id, id);
  assert.equal(stateOf(state).items[0].comment.id, receipt);
  assert.equal(stateOf(state).items[0].delivery, 'confirmed');
  assert.equal(state.comments.length, 1);
  assert.equal(api.received.slice(before).filter(r => r.method === 'POST' && /\/reviews$/.test(r.url)).length, 0);
  assert.deepEqual(parseCheckpoint(state.reports[0].body), { head: '2'.repeat(40), base: BASE });
});

test('a legacy summary cannot hide malformed secondary owned lifecycle history', async t => {
  const { state, publish, api } = await scenario(t);
  state.reports.push({ ...owned, id: 9, body: '<!-- ocr-summary -->\nLegacy report\n<!-- ocr-round: 1 -->' },
    { ...owned, id: 10, body: '<!-- ocr-summary -->\n<!--  ocr-lifecycle:v1 corrupt -->' });
  const original = structuredClone(state.reports);
  await publish([A], { rejected: true, errorCode: 'invalid_lifecycle_marker' });
  assert.deepEqual(state.reports, original);
  assert.equal(api.received.filter(r => ['POST', 'PATCH'].includes(r.method)).length, 0);
});

test('capability zero preserves an existing lifecycle ledger without legacy writes', async t => {
  const { state, publish, api } = await scenario(t);
  await publish([A]);
  const original = structuredClone({ reports: state.reports, comments: state.comments });
  const before = api.received.length;
  await publish([A, B], { sequence: 2, rejected: true, env: { OCR_PUBLICATION_SERIALIZED: '0' } });
  assert.deepEqual({ reports: state.reports, comments: state.comments }, original);
  assert.equal(api.received.slice(before).filter(r => ['POST', 'PATCH'].includes(r.method)).length, 0);
});

test('capability zero keeps the legacy publisher available when no lifecycle ledger exists', async t => {
  const { state, publish } = await scenario(t);
  await publish([A], { env: { OCR_PUBLICATION_SERIALIZED: '0' } });
  assert.equal(state.comments.length, 1); assert.equal(state.reviews.length, 1);
  assert.equal(state.reports.length, 1);
  assert.equal(readLifecycle(state.reports[0].body, { repo: 'o/r', pr: 1 }), null);
  assert.doesNotMatch(state.comments[0].body, /ocr-issue:/);
});

test('a live head different from the assessed head prevents all publication writes', async t => {
  const { state, publish, api } = await scenario(t);
  state.liveHead = 'f'.repeat(40);
  await publish([A], { rejected: true, errorCode: 'stale_head' });
  assert.ok(api.received.some(r => r.method === 'GET' && r.url === '/repos/o/r/pulls/1'));
  assert.equal(api.received.filter(r => ['POST', 'PATCH'].includes(r.method)).length, 0);
  assert.equal(state.reports.length, 0); assert.equal(state.comments.length, 0);
});

test('an owned modern receipt without its ledger fails closed instead of rebuilding history', async t => {
  const { state, publish, api } = await scenario(t);
  await publish([A]);
  assert.match(state.comments[0].body, /^<!-- ocr-issue: [0-9a-f]{64} -->$/m);
  const roots = structuredClone(state.comments);
  state.reports.length = 0;
  const before = api.received.length;
  await publish([B], { sequence: 2, rejected: true, errorCode: 'lifecycle_history_missing' });
  assert.equal(api.received.slice(before).filter(r => ['POST', 'PATCH'].includes(r.method)).length, 0);
  assert.deepEqual(state.comments, roots);
  assert.equal(state.reports.length, 0);
});

test('a deleted recorded receipt preserves the prior ledger and never recreates the finding', async t => {
  const { state, publish, api } = await scenario(t);
  await publish([A]);
  const priorReports = structuredClone(state.reports);
  const priorLedger = stateOf(state);
  assert.equal(priorLedger.items[0].comment.id, state.comments[0].id);
  state.comments.length = 0;
  const before = api.received.length;
  await publish([A], { sequence: 2, rejected: true, errorCode: 'finding_receipt_missing' });
  assert.equal(api.received.slice(before).filter(r => ['POST', 'PATCH'].includes(r.method)).length, 0);
  assert.deepEqual(state.reports, priorReports);
  assert.deepEqual(stateOf(state), priorLedger);
  assert.equal(state.comments.length, 0);
  assert.equal(state.reviews.length, 1, 'the deleted inline comment is not recreated');
});

test('legacy history escapes publisher prose once and preserves literal entity text', async t => {
  const { state, publish } = await scenario(t);
  const finding = { ...A, content: 'a < b & c > d and literal &lt; plus <script>' };
  state.comments.push({ ...owned, id: 51, node_id: 'legacy-51', path: A.path, line: 3,
    commit_id: '0'.repeat(40), body: commentBody(finding) });
  await publish([], { paths: [B.path] });
  const imported = stateOf(state).items[0].finding;
  assert.equal(imported.content, finding.content);
  assert.match(commentBody(imported), /a &lt; b &amp; c &gt; d and literal &amp;lt; plus &lt;script&gt;/);
  assert.doesNotMatch(state.reports[0].body, /literal &amp;lt;/);
  assert.doesNotMatch(state.reports[0].body, /<script>/);
});

test('scoped push resolves only a fully reassessed file and preserves the other thread', async t => {
  const { state, publish } = await scenario(t);
  await publish([A,B]);
  const update = { mode: 'scoped', paths: [A.path], env: { OCR_FULL_FROM_SHA: BASE, OCR_SCOPED_PATHS: '1' } };
  await publish([], { ...update, sequence: 2, failed: [A.path] });
  assert.ok(stateOf(state).items.every(item => item.state === 'open'));
  await publish([], { ...update, sequence: 3 });
  const items = stateOf(state).items;
  assert.equal(items.find(item => item.finding.path === A.path).state, 'resolved');
  assert.equal(items.find(item => item.finding.path === B.path).state, 'open');
  assert.equal(state.comments.length, 2);
  assert.match(state.reports[0].body, /1 unchanged path/);
});

test('quick and deep retain independent checkpoints through intervening and partial reviews', async t => {
  const {state, publish} = await scenario(t);
  const checkpoint = depth => parseCheckpoint(state.reports[0].body, depth);
  const deep = { OCR_REVIEW_DEPTH: 'deep', OCR_CHECKPOINT_POLICY_SHA: digest('deep') };
  const quick = { OCR_REVIEW_DEPTH: 'quick', OCR_CHECKPOINT_POLICY_SHA: digest('quick') };
  await publish([A], { env: deep });
  const first = checkpoint('deep');
  assert.equal(first.policy, digest('deep'));
  assert.equal(checkpoint('quick'), null);
  await publish([B], { sequence: 2, env: quick, policy: digest('quick-rules') });
  assert.equal(checkpoint('quick').head, '2'.repeat(40));
  assert.deepEqual(checkpoint('deep'), first);
  await publish([], { sequence: 3, env: deep, failed: [A.path] });
  assert.deepEqual(checkpoint('deep'), first);
  await publish([], { sequence: 4, mode: 'scoped', paths: [A.path],
    env: { ...deep, OCR_FULL_FROM_SHA: BASE, OCR_SCOPED_PATHS: '1' } });
  assert.equal(checkpoint('deep').head, '4'.repeat(40));
  assert.equal(checkpoint('quick').head, '2'.repeat(40));
  assert.equal(stateOf(state).items.find(i => i.finding.path === A.path).state,'resolved');
  assert.equal(stateOf(state).items.find(i => i.finding.path === B.path).state,'open');
});

test('untrusted finding IDs cannot create duplicate threads or resolve unrelated history', async t => {
  const { state, publish } = await scenario(t);
  const env = { OCR_CHECKPOINT_POLICY_SHA: POLICY };
  await publish([A, B], { env });
  const [a, b] = [A, B].map(f => stateOf(state).items.find(i => i.finding.path === f.path).id);
  let sequence = 1;
  for (const id of [a.slice(1), a + '22', digest('unknown'), b, a]) {
    const claims = [{ ...A, content: `[OCR-ID:${id}] ${A.content}` }];
    if (id === a) claims.push({ ...A, content: `[OCR-ID:${a}] another cause` });
    const attempt = { sequence: ++sequence, env, rejected: true, errorCode: 'publication_incomplete' };
    await publish(claims, attempt);
    const beforeReplay = stateOf(state);
    await publish(claims, attempt);
    assert.deepEqual(stateOf(state), beforeReplay);
    assert.equal(state.comments.length, 2);
    assert.equal(stateOf(state).items.find(i => i.id === b).state, 'open');
    assert.equal(parseCheckpoint(state.reports[0].body).head, '1'.repeat(40));
    assert.ok(state.comments.find(c => c.path === A.path).body.includes(A.content));
    assert.match(state.reports[0].body, /Inline publication incomplete/);
    assert.doesNotMatch(state.reports[0].body, /Finding history/);
  }
  assert.match(state.reports[0].body, /another cause/);
  await publish([{ ...A, existing_code: 'save(path)', content: 'Distinct write failure' }], { sequence: ++sequence, env });
  assert.equal(state.comments.length, 3);
  assert.match(state.comments[2].body, /Distinct write failure/);
});

test('legacy import separates raw suggestion code from encoded prose and publisher labels', async t => {
  const { state, publish } = await scenario(t);
  const finding = { ...A, content: 'a < b & literal &lt;', suggestion_code: 'if (a < b && c > d) return "&#96; &lt; ```";' };
  state.comments.push({ ...owned, id: 51, path: A.path, line: 3, commit_id: '0'.repeat(40), body: commentBody(finding) });
  await publish([], { paths: [B.path] });
  const imported = stateOf(state).items[0].finding;
  assert.equal(imported.content, finding.content);
  assert.equal(imported.suggestion_code, finding.suggestion_code);
  assert.ok(commentBody(imported).includes(finding.suggestion_code));
  assert.ok(state.comments[0].body.includes(finding.suggestion_code));
});

test('private history migrates in place, survives cleanup, and never hides a recurrence', async t => {
  const { publish, state, dir } = await scenario(t);
  const env = { OCR_LIFECYCLE_DIR: dir };
  await publish([A]);
  const original = state.reports[0].id;
  await publish([], { sequence: 2, env });
  const body = state.reports[0].body;
  assert.equal(state.reports[0].id, original);
  assert.match(body, /No open findings/);
  assert.doesNotMatch(body, /Finding history|resolved by review|ocr-lifecycle:v1|parent directory|Severity|Tokens/);
  assert.match(body, /ocr-lifecycle:v2 sha256=[a-f0-9]{64}/);
  const ledger = readLifecycle(body, { repo: 'o/r', pr: 1 }, dir);
  assert.equal(ledger.items[0].state, 'resolved');
  assert.equal(state.comments[0].body.includes('Resolved by'), false);
  state.comments.length = 0;
  await publish([A], { sequence: 3, env });
  assert.equal(state.comments.length, 1);
  const updated = readLifecycle(state.reports[0].body, { repo: 'o/r', pr: 1 }, dir);
  assert.equal(updated.items[0].id, ledger.items[0].id);
  assert.equal(updated.items[0].reopened, 1);
  assert.notEqual(updated.items[0].comment.id, ledger.items[0].comment.id);
  assert.match(state.reports[0].body, /1 open finding/);
  assert.throws(() => readLifecycle(state.reports[0].body, { repo: 'o/r', pr: 2 }, dir), { code: 'lifecycle_scope_mismatch' });
  assert.throws(() => readLifecycle(state.reports[0].body, { repo: 'o/r', pr: 1 }, ''), { code: 'invalid_lifecycle_payload' });
  const ref = /sha256=([a-f0-9]{64})/.exec(state.reports[0].body)[1];
  fs.writeFileSync(path.join(dir, ref), 'damaged');
  const before = structuredClone(state.reports);
  await publish([], { sequence: 4, env, rejected: true });
  assert.deepEqual(state.reports, before);
});

test('extended legacy evidence and suggestions stay separate from prose', async t => {
  const { publish, state } = await scenario(t);
  const f = { ...A, existing_code: 'if (a < b && c > d) return "```";', suggestion_code: 'return "&lt;";' };
  state.comments.push({ ...owned, id: 51, path: A.path, line: 3, body: commentBody(f, { style: 'extended' }) });
  await publish([], { paths: [B.path] });
  const imported = stateOf(state).items[0].finding;
  assert.equal(imported.content, f.content);
  assert.equal(imported.existing_code, f.existing_code);
  assert.equal(imported.suggestion_code, f.suggestion_code);
});

test('demoted legacy reports round-trip prose, embedded fences and literal entities', async t => {
  const { state, publish } = await scenario(t);
  for (const [i, codes] of [{ existing_code: 'a < b && b > c' }, { suggestion_code: 'a < b' },
    { existing_code: 'a < b\n```\n&lt;', suggestion_code: 'a < b && b > c' }].entries()) {
    const f = { ...A, content: 'check <x> & &lt;', severity: 'medium', demoted_from: 'high', ...codes };
    const body = commentBody(f, { style: 'extended' });
    state.comments.push({ ...owned, id: i + 1, path: f.path, line: 3, body });
  }
  await publish([], { paths: [B.path] });
  const entries = stateOf(state).items;
  assert.equal(entries.length, 3);
  for (const item of entries) {
    assert.equal(item.finding.demoted_from, 'high');
    assert.equal(commentBody(item.finding, { style: 'extended' }), state.comments[item.comment.id - 1].body);
  }
});
