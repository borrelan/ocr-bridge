import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { reviewCoverage, reportStatus } from './review-coverage.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const item = file => ({ item_id: hash(file), path: file, fingerprint: hash('diff:' + file) });
const result = () => {
  const selected = [item('src/a.ts'), item('src/b.ts')];
  return { status: 'complete', manifest: { schema_version: 'ocr.run-manifest/v1', terminal_state: 'complete',
    coverage: { selected, completed: [structuredClone(selected[0])], reused: [structuredClone(selected[1])],
      failed: [], waived: [], excluded: [] } } };
};

test('valid native fingerprints establish coverage while excluded records need no fingerprint', () => {
  const data = result();
  // Native ExcludedItem has item_id/path/old_path?/exclude_reason, not fingerprint.
  data.manifest.coverage.excluded.push({ item_id: hash('vendor/a.ts'), path: 'vendor/a.ts',
    exclude_reason: 'user_exclude' });
  assert.equal(reviewCoverage(data).complete, true);
  assert.deepEqual([...reviewCoverage(data).coveredPaths], ['src/a.ts', 'src/b.ts']);
  assert.equal(reviewCoverage(data).counts.excluded, 1);
  assert.equal(reportStatus(data), 'Complete');
});

test('missing, malformed and mismatched fingerprints never authorize assessed absence', () => {
  for (const invalid of [undefined, null, '', 'a'.repeat(63), 'g'.repeat(64), 123, {}]) {
    for (const name of ['selected', 'completed', 'reused']) {
      const data = result(), entry = data.manifest.coverage[name][0];
      if (invalid === undefined) delete entry.fingerprint;
      else entry.fingerprint = invalid;
      assert.equal(reviewCoverage(data).complete, false, name + ': ' + JSON.stringify(invalid));
      assert.equal(reviewCoverage(data).coveredPaths.size, 0);
      assert.equal(reportStatus(data), 'Unknown');
    }
  }
  const bothMissing = result();
  delete bothMissing.manifest.coverage.selected[0].fingerprint;
  delete bothMissing.manifest.coverage.completed[0].fingerprint;
  assert.equal(reviewCoverage(bothMissing).complete, false, 'undefined equality is not evidence');
  const mismatch = result(); mismatch.manifest.coverage.completed[0].fingerprint = hash('other-diff');
  assert.equal(reviewCoverage(mismatch).complete, false);
});

test('failed and waived partitions also require fingerprints and never qualify completion', () => {
  for (const name of ['failed', 'waived']) {
    const data = result(), coverage = data.manifest.coverage;
    coverage[name] = [{ ...coverage.completed.pop(), classification: 'timeout', reason: 'not complete' }];
    assert.equal(reviewCoverage(data).complete, false);
    assert.equal(reviewCoverage(data).counts[name], 1);
    delete coverage[name][0].fingerprint;
    assert.equal(reviewCoverage(data).counts[name], 'unknown');
    assert.equal(reviewCoverage(data).coveredPaths.size, 0);
  }
});

test('restart requires a settled partial, a matching range and exact child partition', async () => {
  const {reviewRecovery} = await import('./review-coverage.mjs');
  const base='a'.repeat(40), head='b'.repeat(40);
  const parent=result(), child=result();
  for (const [n,d] of [parent, child].entries()) {
    d.session_id=d.manifest.run_id='11111111-1111-4111-8111-11111111111'+n;
    d.manifest.input={resolved_base:base,resolved_head:head,source_artifact_sha256:hash('source')};
    d.manifest.operation='review';
  }
  parent.status=parent.manifest.terminal_state='partial';
  const c=parent.manifest.coverage;
  c.failed=c.completed; c.completed=[];
  child.manifest.parent_run_id=parent.session_id;
  assert.equal(reviewRecovery(parent,base,head),'');
  const restart = (p=parent,d) => reviewRecovery(p,base,head,d,true);
  assert.equal(restart(),parent.session_id);
  assert.equal(restart(parent,child),child.session_id);
  for(const change of [m=>m.input.resolved_base=head,m=>m.input.resolved_head=base,
    m=>m.operation='scan',m=>m.run_failure={},m=>m.coverage.failed=[],m=>m.coverage.reused=[]]) {
    const bad=structuredClone(parent); change(bad.manifest); assert.equal(restart(bad),'');
  }
  parent.status=parent.manifest.terminal_state='failed';
  parent.manifest.run_failure={classification:'cancelled'};
  assert.equal(restart(),parent.session_id);
  assert.equal(reviewRecovery(parent,base,head),'');
  for (const classification of ['internal','budget','timeout',undefined]) {
    parent.manifest.run_failure.classification=classification;
    assert.equal(restart(),'');
  }
  parent.manifest.run_failure.classification='cancelled';
  child.manifest.input.source_artifact_sha256=hash('changed');
  assert.equal(restart(parent,child),'');
});
