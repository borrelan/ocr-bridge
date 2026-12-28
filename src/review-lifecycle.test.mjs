import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { deflateRawSync } from 'node:zlib';
import { commentBody } from './post-review.mjs';
import { legacyFingerprint, readLifecycle, encodeLifecycle, planLifecycle } from './review-lifecycle.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const head = value => value.repeat(40);
const context = (n = 1, extra = {}) => ({ repo: 'owner/repo', pr: 7, head: head(String(n)),
  base: head('a'), runId: 'run-' + n, startedAt: n * 1000, policySha: sha('rules'), ...extra });
const finding = (extra = {}) => ({ path: 'src/a.js', start_line: 3, end_line: 3,
  severity: 'high', category: 'bug', existing_code: 'call(x)', content: 'Explodes on x', ...extra });
const plan = (previous = null, findings = [finding()], ctx = context(), extra = {}) => planLifecycle({
  previous, findings, context: ctx, coveredPaths: new Set(['src/a.js', 'src/b.js']),
  allowResolution: true, legacyComments: [], ...extra,
});
const rawMarker = value => '<!-- ocr-lifecycle:v1 '
  + deflateRawSync(Buffer.from(typeof value === 'string' ? value : JSON.stringify(value))).toString('base64url') + ' -->';
const finite = code => error => {
  assert.equal(error.code, code);
  assert.doesNotMatch(error.message, /PRIVATE|secret|provider stack|Explodes/);
  assert.equal(Object.hasOwn(error, 'cause'), false);
  return true;
};

test('legacy fingerprint is byte compatible with the existing publisher', () => {
  const input = finding({ category: ' Bug ', existing_code: ' call(x) ', content: ' Explodes on x ', severity: 'HIGH' });
  assert.equal(legacyFingerprint(input), 'eb8c3a91a0025f8fcaea7866eb7d158062efe0b0dc959cb5f699b4346ae25031');
  assert.equal(legacyFingerprint({ ...input, start_line: 99 }), legacyFingerprint(input));
  assert.notEqual(legacyFingerprint({ ...input, severity: 'critical' }), legacyFingerprint(input));
  assert.equal(legacyFingerprint({ ...input, content: '', message: ' Explodes on x ' }), legacyFingerprint(input));
});

test('codec losslessly preserves schema, Unicode, embedded markers and delivery receipts', () => {
  const ledger = plan(null, [finding({ content: '雪\n<!-- ocr-lifecycle:v99 PRIVATE -->\n<script>x</script>' })]).ledger;
  ledger.phase = 'publishing';
  ledger.items[0].delivery = 'uncertain';
  ledger.items[0].comment = { id: 19, nodeId: 'NODE_19', url: 'https://github.com/o/r/pull/7#discussion_r19',
    head: head('1'), path: 'src/a.js', line: 3 };
  const marker = encodeLifecycle(ledger);
  assert.match(marker, /^<!-- ocr-lifecycle:v1 [A-Za-z0-9_-]+ -->$/);
  assert.equal((marker.match(/ocr-lifecycle/g) || []).length, 1);
  assert.ok(marker.length <= 60000);
  assert.deepEqual(readLifecycle('Summary\r\n' + marker + '\r\n', context()), ledger);
});

test('absent metadata is null; duplicate, inline, corrupt and future metadata never resets state', () => {
  const marker = encodeLifecycle(plan().ledger);
  assert.equal(readLifecycle('ordinary &lt;!-- ocr-lifecycle:v1 text --&gt;', context()), null);
  for (const [body, code] of [
    [marker + '\n' + marker, 'duplicate_lifecycle_marker'],
    ['prefix ' + marker, 'invalid_lifecycle_marker'],
    [marker + ' suffix', 'invalid_lifecycle_marker'],
    [marker.replace(':v1 ', ':v2 '), 'unsupported_lifecycle_version'],
    ['<!-- ocr-lifecycle:v1 !!! -->', 'invalid_lifecycle_marker'],
    ['<!-- ocr-lifecycle:v1 eA -->', 'invalid_lifecycle_payload'],
    [rawMarker('PRIVATE provider stack'), 'invalid_lifecycle_payload'],
  ]) assert.throws(() => readLifecycle(body, context()), finite(code));
  assert.throws(() => readLifecycle(marker, { repo: 'other/repo', pr: 7 }), finite('lifecycle_scope_mismatch'));
  assert.throws(() => readLifecycle(marker, { repo: 'owner/repo', pr: 8 }), finite('lifecycle_scope_mismatch'));
});

test('codec rejects trailing compressed data and invalid UTF-8 without private causes', () => {
  const good = deflateRawSync(Buffer.from(JSON.stringify(plan().ledger)));
  const trailing = '<!-- ocr-lifecycle:v1 ' + Buffer.concat([good, Buffer.from('PRIVATE')]).toString('base64url') + ' -->';
  assert.throws(() => readLifecycle(trailing, context()), finite('invalid_lifecycle_payload'));
  const invalid = '<!-- ocr-lifecycle:v1 ' + deflateRawSync(Buffer.from([0xff, 0xfe])).toString('base64url') + ' -->';
  assert.throws(() => readLifecycle(invalid, context()), finite('invalid_lifecycle_payload'));
});

test('codec enforces both inflation and complete marker bounds without truncation', () => {
  const large = plan(null, [finding({ content: 'x'.repeat(2 * 1024 * 1024) })]).ledger;
  assert.throws(() => encodeLifecycle(large), finite('lifecycle_too_large'));
  assert.throws(() => readLifecycle(rawMarker(large), context()), finite('lifecycle_too_large'));
  const noisy = plan(null, [finding({ content: randomBytes(70000).toString('hex') })]).ledger;
  assert.throws(() => encodeLifecycle(noisy), finite('lifecycle_too_large'));
  assert.throws(() => readLifecycle('<!-- ocr-lifecycle:v1 ' + 'x'.repeat(60000) + ' -->', context()), finite('lifecycle_too_large'));
});

test('strict schema rejects unknown/private fields, invalid enums, receipts and duplicate identities', () => {
  const good = plan().ledger;
  const mutations = [
    l => { l.secret = 'PRIVATE'; }, l => { l.schema = 'future'; },
    l => { delete l.phase; }, l => { l.phase = 'maybe'; },
    l => { delete l.run.policySha; }, l => { l.run.policySha = 'bad'; },
    l => { l.items[0].delivery = 'maybe'; }, l => { delete l.items[0].delivery; },
    l => { l.items[0].finding.ocrId = 'PRIVATE'; },
    l => { l.items[0].finding.token = 'PRIVATE'; },
    l => { l.items[0].finding.start_line = -1; },
    l => { l.items[0].state = 'closed'; },
    l => { l.items[0].reopened = 0.1; },
    l => { l.items[0].comment = { id: 0 }; },
    l => { l.items[0].comment = { id: 1, token: 'PRIVATE' }; },
    l => { l.items[0].comment = { id: 1, url: 'https://user:PRIVATE@host/' }; },
    l => { l.items.push(structuredClone(l.items[0])); },
  ];
  for (const mutate of mutations) {
    const invalid = structuredClone(good); mutate(invalid);
    assert.throws(() => readLifecycle(rawMarker(invalid), context()), finite('invalid_lifecycle_schema'));
    assert.throws(() => encodeLifecycle(invalid), finite('invalid_lifecycle_schema'));
  }
  const legacyPolicy = structuredClone(good); legacyPolicy.run.policySha = null;
  assert.deepEqual(readLifecycle(encodeLifecycle(legacyPolicy), context()), legacyPolicy);
});

test('four runs preserve issues, update explicit references, resolve assessed absence and reopen once', () => {
  const a = finding(), b = finding({ path: 'src/b.js', content: 'Drops the record' });
  const one = plan(null, [a]).ledger;
  const idA = one.items[0].id;
  one.items[0].comment = { id: 11 }; one.items[0].delivery = 'confirmed';
  const two = plan(one, [a, b], context(2)).ledger;
  const idB = two.items.find(i => i.finding.path === 'src/b.js').id;
  two.items.find(i => i.id === idB).comment = { id: 12 };
  two.items.find(i => i.id === idB).delivery = 'confirmed';
  const old = structuredClone(two);
  const changedA = { ...a, start_line: 55, end_line: 56, severity: 'critical', content: 'Still crashes on null', ocrId: idA };
  const three = plan(two, [changedA], context(3));
  assert.deepEqual(two, old, 'planning cannot mutate caller state');
  const nextA = three.ledger.items.find(i => i.id === idA), nextB = three.ledger.items.find(i => i.id === idB);
  assert.equal(nextA.change, 'updated'); assert.equal(nextA.comment.id, 11);
  assert.equal(nextA.firstSeen, head('1')); assert.equal(nextA.lastSeen, head('3'));
  assert.equal(nextA.delivery, 'confirmed'); assert.equal(Object.hasOwn(nextA.finding, 'ocrId'), false);
  assert.equal(nextB.state, 'resolved'); assert.equal(nextB.resolvedAt, head('3'));
  assert.equal(nextB.lastSeen, head('2'));
  assert.deepEqual(three.observations.map(o => o.id), [idA]);
  const four = plan(three.ledger, [changedA, b], context(4));
  const reopened = four.ledger.items.find(i => i.id === idB);
  assert.equal(four.ledger.items.length, 2);
  assert.equal(reopened.state, 'open'); assert.equal(reopened.change, 'reopened');
  assert.equal(reopened.reopened, 1); assert.equal(reopened.resolvedAt, null); assert.equal(reopened.comment.id, 12);
  assert.deepEqual(plan(four.ledger, [changedA, b], context(4)).ledger, four.ledger);
  four.observations[0].finding.content = 'different';
  assert.equal(four.ledger.items.find(i => i.id === idA).finding.content, changedA.content);
});

test('strict root cause retains identity across location/severity and keeps distinct explanations', () => {
  const one = plan().ledger;
  const key = sha(JSON.stringify(['src/a.js', 'bug', 'call(x)', 'Explodes on x']));
  assert.equal(one.items[0].key, key);
  assert.equal(one.items[0].id, sha(JSON.stringify(['owner/repo', 7, key])));
  const updated = plan(one, [finding({ start_line: 30, end_line: 30, severity: 'low' })], context(2));
  assert.equal(updated.ledger.items.length, 1);
  assert.equal(updated.ledger.items[0].id, one.items[0].id);
  assert.equal(updated.ledger.items[0].key, one.items[0].key);
  assert.equal(updated.ledger.items[0].change, 'updated');
  const distinct = plan(null, [finding(), finding({ content: 'Different cause' })]);
  assert.equal(distinct.ledger.items.length, 2);
  assert.notEqual(distinct.ledger.items[0].id, distinct.ledger.items[1].id);
  assert.equal(plan(null, [finding()], context(1, { repo: 'other/repo' })).ledger.items[0].id === one.items[0].id, false);
});

test('unreferenced paraphrases stay distinct; unknown, malformed and cross-path references disable closure', () => {
  const a = finding(), b = finding({ path: 'src/b.js', content: 'B' });
  const initial = plan(null, [a, b]).ledger;
  const id = initial.items[0].id;
  for (const [ocrId, extra] of [[sha('unknown'), {}], ['PRIVATE invalid', {}], [id, { path: 'src/renamed.js' }]]) {
    const result = plan(initial, [finding({ content: 'New explanation', ocrId, ...extra })], context(2));
    assert.ok(result.warnings.length > 0);
    assert.equal(result.ledger.items.length, 3);
    assert.equal(result.ledger.items.find(i => i.id === id).change, 'not-rechecked');
    assert.ok(result.ledger.items.every(i => i.state === 'open'));
    assert.equal(Object.hasOwn(result.observations[0].finding, 'ocrId'), false);
  }
  const paraphrase = plan(initial, [finding({ content: 'New explanation' })], context(2), { allowResolution: false });
  assert.equal(paraphrase.ledger.items.length, 3);
});

test('unreferenced same-evidence prose changes cannot falsely resolve historical findings', () => {
  const initial = plan().ledger, originalId = initial.items[0].id;
  const rephrased = finding({ content: 'An empty argument escapes the requested directory' });
  const result = plan(initial, [rephrased], context(2));
  assert.equal(result.ledger.items.length, 2);
  assert.notEqual(result.observations[0].id, originalId);
  const old = result.ledger.items.find(i => i.id === originalId);
  assert.equal(old.state, 'open'); assert.equal(old.change, 'not-rechecked');
  assert.ok(result.warnings.some(w => w.code === 'ambiguous_match'));
  const replay = plan(result.ledger, [rephrased], context(2));
  assert.deepEqual(replay.ledger, result.ledger);
  assert.ok(replay.warnings.some(w => w.code === 'ambiguous_match'));
  const explicit = plan(result.ledger, [{ ...rephrased, ocrId: originalId }], context(3));
  assert.equal(explicit.warnings.length, 0);
  assert.equal(explicit.observations[0].id, originalId);
  assert.equal(explicit.ledger.items.find(i => i.id === originalId).change, 'updated');
  assert.equal(explicit.ledger.items.find(i => i.id !== originalId).state, 'resolved');
});

test('same evidence on fresh or observed findings is not ambiguous; empty or different evidence does not block closure', () => {
  const a = finding(), b = finding({ content: 'A distinct second cause' });
  assert.equal(plan(null, [a, b]).warnings.length, 0);
  const initial = plan().ledger;
  for (const inputs of [[a, b], [b, a]]) {
    const result = plan(initial, inputs, context(2));
    assert.equal(result.warnings.length, 0);
    assert.equal(result.ledger.items.length, 2);
  }
  for (const changed of [b, { ...b, category: 'other' }, { ...b, existing_code: 'different(x)' },
    { ...b, path: 'src/b.js' }]) {
    const previous = plan(null, [finding({ existing_code: '   ' })]).ledger;
    const result = plan(previous, [changed], context(2));
    assert.equal(result.warnings.length, 0);
    assert.equal(result.ledger.items[0].state, 'resolved');
  }
  for (const changed of [{ ...b, category: 'other' }, { ...b, existing_code: 'different(x)' }, { ...b, path: 'src/b.js' }]) {
    const result = plan(initial, [changed], context(2));
    assert.equal(result.warnings.length, 0);
    assert.equal(result.ledger.items[0].state, 'resolved');
  }
});

test('conflicting explicit references preserve every cause and leave the prior item unassessed', () => {
  const initial = plan().ledger, id = initial.items[0].id;
  const inputs = [finding({ ocrId: id, content: 'Cause one' }), finding({ ocrId: id, content: 'Cause two' })];
  const result = plan(initial, inputs, context(2));
  assert.equal(result.ledger.items.length, 3);
  assert.equal(result.ledger.items.find(i => i.id === id).change, 'not-rechecked');
  assert.equal(result.observations.length, 2);
  assert.equal(new Set(result.observations.map(o => o.id)).size, 2);
  assert.ok(result.warnings.some(w => w.code === 'ambiguous_reference'));
  assert.deepEqual(plan(result.ledger, inputs, context(2)).ledger, result.ledger);
});

test('reference conflicts never overwrite retained identity even when a strict key collides', () => {
  const initial = plan().ledger, id = initial.items[0].id;
  const inputs = [finding({ ocrId: id }), finding({ ocrId: id, content: 'Another cause' })];
  const result = plan(initial, inputs, context(2));
  assert.equal(result.ledger.items.length, 3);
  assert.equal(result.ledger.items.find(i => i.id === id).change, 'not-rechecked');
  assert.equal(result.ledger.items.find(i => i.id === id).lastSeen, head('1'));
  assert.ok(result.observations.every(o => o.id !== id));
  assert.deepEqual(plan(result.ledger, inputs, context(2)).ledger, result.ledger);
  const unknown = plan(initial, [finding({ ocrId: sha('unknown') })], context(2));
  assert.equal(unknown.ledger.items.length, 1);
  assert.equal(unknown.observations[0].id, id);
  assert.ok(unknown.warnings.some(w => w.code === 'unknown_reference'));
});

test('absence requires explicit scope, unchanged base and nonnull unchanged policy', () => {
  const initial = plan().ledger;
  for (const [extra, ctx, mutate] of [
    [{ allowResolution: false }, context(2)],
    [{ coveredPaths: new Set(['unrelated.js']) }, context(2)],
    [{}, context(2, { base: head('b') })],
    [{}, context(2, { policySha: sha('other rules') })],
    [{}, context(2), l => { l.run.policySha = null; }],
  ]) {
    const previous = structuredClone(initial); mutate?.(previous);
    const result = plan(previous, [], ctx, extra);
    assert.equal(result.ledger.items[0].state, 'open');
    assert.equal(result.ledger.items[0].change, 'not-rechecked');
    assert.equal(result.ledger.items[0].lastSeen, head('1'));
  }
  assert.equal(plan(initial, [], context(2)).ledger.items[0].state, 'resolved');
});

test('same-run resolution and observations are idempotent; stale or contradictory generations are refused', () => {
  const initial = plan().ledger;
  assert.deepEqual(plan(initial).ledger, initial);
  const resolved = plan(initial, [], context(2)).ledger;
  assert.deepEqual(plan(resolved, [], context(2)).ledger, resolved);
  for (const ctx of [context(1, { startedAt: 999 }), context(1, { runId: 'other' }),
    context(1, { head: head('2') }), context(1, { base: head('b') }),
    context(1, { policySha: sha('changed') })]) {
    assert.throws(() => plan(initial, [], ctx), finite('stale_generation'));
  }
});

test('failed preparation with null policy cannot resolve absence and null-policy replay is consistent', () => {
  const initial = plan().ledger;
  const failed = plan(initial, [], context(2, { policySha: null }));
  assert.equal(failed.ledger.items[0].state, 'open');
  assert.equal(failed.ledger.items[0].change, 'not-rechecked');
  assert.equal(failed.ledger.run.policySha, null);
  assert.deepEqual(plan(failed.ledger, [], context(2, { policySha: null })).ledger, failed.ledger);
  const unknown = plan(null, [finding()], context(1, { policySha: null })).ledger;
  assert.equal(plan(unknown, [], context(2, { policySha: null })).ledger.items[0].state, 'open');
  assert.equal(plan(unknown, [], context(2)).ledger.items[0].state, 'open');
});

test('transport phases and all delivery states survive matching and strict encoding', () => {
  for (const delivery of ['none', 'pending', 'uncertain', 'confirmed', 'unplaced']) {
    const initial = plan().ledger;
    initial.phase = 'publishing'; initial.items[0].delivery = delivery;
    const result = plan(readLifecycle(encodeLifecycle(initial), context()), [finding()], context(2));
    assert.equal(result.ledger.phase, 'published');
    assert.equal(result.ledger.items[0].delivery, delivery);
  }
  assert.equal(plan().ledger.items[0].delivery, 'none');
});

const legacy = (extra = {}) => ({ id: 81, path: 'src/a.js', line: 3,
  body: 'Important — Explodes on x\n\n<!-- ocr-finding: ' + legacyFingerprint(finding()) + ' -->',
  commit_id: head('b'), node_id: 'NODE81', html_url: 'https://github.com/owner/repo/pull/7#discussion_r81', ...extra });

test('owned marked legacy roots migrate across severity variants without changing comment identity', () => {
  const old = legacy();
  const seeded = plan(null, [], context(), { legacyComments: [old] }).ledger;
  assert.equal(seeded.items.length, 1);
  assert.equal(seeded.items[0].firstSeen, head('b'));
  assert.equal(seeded.items[0].lastSeen, head('b'));
  assert.equal(seeded.items[0].delivery, 'confirmed');
  assert.equal(seeded.items[0].finding.content.includes('<!-- ocr-finding:'), false);
  const migrated = plan(seeded, [finding({ severity: 'critical' })], context(2), { legacyComments: [old] });
  assert.equal(migrated.ledger.items.length, 1);
  assert.equal(migrated.observations[0].id, seeded.items[0].id);
  assert.equal(migrated.ledger.items[0].comment.id, 81);
  assert.equal(migrated.ledger.items[0].firstSeen, head('b'));
  assert.equal(migrated.ledger.items[0].lastSeen, head('2'));
  assert.equal(migrated.ledger.items[0].finding.severity, 'critical');
});

test('an imported root needs two compatible complete assessments before absence resolves it', () => {
  const imported = plan(null, [], context(), { legacyComments: [legacy()] }).ledger;
  const item = imported.items[0];
  assert.equal(item.state, 'open');
  assert.equal(item.lastSeen, head('b'));
  const persisted = readLifecycle(encodeLifecycle(imported), context());
  assert.equal(plan(persisted, [], context(2)).ledger.items[0].state, 'resolved');
  for (const [options, overrides] of [
    [{}, { allowResolution: false }], [{}, { coveredPaths: [] }],
    [{ policySha: sha('different') }, {}], [{ base: head('c') }, {}],
  ]) {
    assert.equal(plan(persisted, [], context(2, options), overrides).ledger.items[0].state, 'open');
  }
  // A snapshot written by the old importer has no policy provenance.
  delete item.assessmentKey;
  item.lastRun = '';
  const partial = plan(imported, [], context(2), { allowResolution: false }).ledger;
  const baseline = plan(partial, [], context(3)).ledger;
  assert.equal(baseline.items[0].state, 'open');
  assert.equal(plan(baseline, [], context(4)).ledger.items[0].state, 'resolved');
});

test('legacy categories and prose reverse exactly one layer of their own publisher encoding', () => {
  const special = 'a&b <tag> `| &amp; &lt; &gt; &#96; &#124; &#39;';
  const original = finding({ category: special, content: special });
  const body = commentBody(original, { style: 'extended' });
  const item = plan(null, [], context(), { legacyComments: [legacy({ body })] }).ledger.items[0];
  assert.equal(item.finding.category, special);
  assert.equal(item.finding.content, special);
  assert.equal(item.key, plan(null, [original]).ledger.items[0].key);
  assert.equal(commentBody(item.finding, { style: 'extended' }), body);
});

test('legacy ranges survive import and conflicting or duplicate receipts cannot merge causes', () => {
  const old = legacy({ start_line: 2, line: 4 });
  const seed = plan(null, [], context(), { legacyComments: [old] }).ledger.items[0];
  assert.equal(seed.finding.start_line, 2); assert.equal(seed.finding.end_line, 4);
  const ambiguous = plan(null, [finding()], context(), { legacyComments: [old, legacy({ id: 82 })] });
  assert.equal(ambiguous.ledger.items.length, 3);
  assert.ok(ambiguous.warnings.some(w => w.code === 'ambiguous_match'));
  assert.equal(ambiguous.ledger.items.filter(i => i.comment).length, 2);
  const inconsistent = plan(null, [finding()], context(), {
    legacyComments: [old, { ...old, path: 'different.js' }],
  });
  assert.equal(inconsistent.ledger.items.length, 2);
  assert.ok(inconsistent.warnings.some(w => w.code === 'ambiguous_match'));
});

test('late modern receipts are not imported as a second legacy identity', () => {
  const previous = plan().ledger, id = previous.items[0].id;
  previous.phase = 'publishing'; previous.items[0].delivery = 'uncertain';
  const modern = legacy({ body: legacy().body + '\n\n<!-- ocr-issue: ' + id + ' -->' });
  const result = plan(previous, [finding()], context(), { legacyComments: [modern] });
  assert.equal(result.ledger.items.length, 1);
  assert.equal(result.ledger.items[0].id, id);
  assert.equal(result.ledger.items[0].delivery, 'uncertain');
  assert.equal(result.ledger.items[0].comment, null, 'only the publisher may confirm this receipt');
  assert.equal(plan(null, [], context(), { legacyComments: [modern] }).ledger.items.length, 0);
});

test('legacy unknown provenance remains null; replies and unmarked or duplicate-marked comments are not imported', () => {
  const unknown = legacy({ commit_id: 'bad', original_commit_id: undefined, body: '<script>x</script>\n' + legacy().body });
  const imported = plan(null, [], context(), { legacyComments: [unknown] }).ledger.items[0];
  assert.equal(imported.firstSeen, null); assert.equal(imported.lastSeen, null);
  assert.ok(imported.finding.content.includes('<script>'));
  const rendered = commentBody(imported.finding);
  assert.doesNotMatch(rendered, /<script>|&amp;lt;script/);
  assert.match(rendered, /&lt;script&gt;x&lt;\/script&gt;/);
  assert.equal(imported.comment.head, undefined);
  const fallback = plan(null, [], context(), { legacyComments: [legacy({ commit_id: 'bad', original_commit_id: head('c') })] }).ledger.items[0];
  assert.equal(fallback.firstSeen, head('c'));
  for (const comment of [legacy({ in_reply_to_id: 1 }), legacy({ body: 'human-looking unmarked text' }),
    legacy({ body: legacy().body + '\n<!-- ocr-finding: ' + sha('duplicate') + ' -->' })]) {
    assert.equal(plan(null, [], context(), { legacyComments: [comment] }).ledger.items.length, 0);
  }
});

test('allowlisted projection retains native evidence while removing private extra fields and references', () => {
  const input = finding({ suggestion_code: 'check(x)', demoted_from: 'critical',
    privateDiagnostic: 'PRIVATE provider stack', ocrId: sha('unknown') });
  const result = plan(null, [input]);
  assert.equal(result.ledger.items[0].finding.suggestion_code, 'check(x)');
  assert.equal(result.ledger.items[0].finding.demoted_from, 'critical');
  assert.equal(Object.hasOwn(result.ledger.items[0].finding, 'privateDiagnostic'), false);
  assert.equal(JSON.stringify(result.warnings).includes('PRIVATE'), false);
  assert.equal(encodeLifecycle(result.ledger).includes('PRIVATE'), false);
  assert.throws(() => plan(null, [finding({ path: null })]), finite('invalid_lifecycle_input'));
  assert.throws(() => plan(null, [], context(1, { policySha: 'PRIVATE invalid' })), finite('invalid_lifecycle_input'));
  assert.throws(() => planLifecycle(null), finite('invalid_lifecycle_input'));
  assert.throws(() => plan(null, [{ get path() { throw new Error('PRIVATE provider stack'); } }]), finite('invalid_lifecycle_input'));
});

test('cross-depth updates compare each finding to its own last assessment', () => {
  const deep = context(1,{policySha:sha('deep')});
  const d = plan(null,[finding()],deep).ledger;
  const quick = plan(d,[],context(2)).ledger;
  const again = plan(quick,[],context(3)).ledger;
  assert.equal(again.items[0].state,'open');
  const followup = plan(again,[],context(4,{policySha:deep.policySha})).ledger;
  assert.equal(followup.items[0].state,'resolved');
});
