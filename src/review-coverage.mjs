// OCR 1.14.9's summary.files_reviewed is the dispatchable selection, not the
// completed count. Only the native manifest records terminal file outcomes.
export const reviewCoverage = (data) => {
  const manifest = data.manifest;
  const names = ['selected', 'completed', 'reused', 'failed', 'waived', 'excluded'];
  const counts = {}, sets = {};
  for (const name of names) {
    const items = manifest?.coverage?.[name];
    const valid = manifest?.schema_version === 'ocr.run-manifest/v1'
      && Array.isArray(items) && items.every(item => item && typeof item === 'object'
        && typeof item.item_id === 'string' && /^[0-9a-f]{64}$/.test(item.item_id)
        && typeof item.path === 'string' && item.path.length > 0
        // Native ExcludedItem deliberately has no diff fingerprint.
        && (name === 'excluded' || (typeof item.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(item.fingerprint))));
    const set = valid ? new Map(items.map(item => [item.item_id, item])) : null;
    sets[name] = set?.size === items?.length ? set : null;
    counts[name] = sets[name]?.size ?? 'unknown';
  }
  let consistent = names.every(name => sets[name] !== null);
  const terminal = new Set();
  if (consistent) {
    for (const name of ['completed', 'reused', 'failed', 'waived']) {
      for (const [id, item] of sets[name]) {
        const selected = sets.selected.get(id);
        if (!selected || terminal.has(id) || selected.path !== item.path
            || selected.old_path !== item.old_path || selected.fingerprint !== item.fingerprint) consistent = false;
        terminal.add(id);
      }
    }
    if (terminal.size !== sets.selected.size
        || [...sets.excluded.keys()].some(id => sets.selected.has(id))) consistent = false;
  }
  return { counts, coveredPaths: consistent ? new Set([...sets.completed.values(), ...sets.reused.values()].map(item => item.path)) : new Set(),
    complete: consistent && counts.selected > 0 && counts.failed === 0 && counts.waived === 0 };
};

export const unavailableFilters = data => Array.isArray(data.warnings)
  ? data.warnings.filter(w => w?.type === 'review_filter_unavailable') : [];

export const reportStatus = (data) => {
  const status = String(data.status || '').toLowerCase();
  const manifest = data.manifest;
  if (status === 'failed' || manifest?.terminal_state === 'failed' || manifest?.run_failure) return 'Failed';
  if (unavailableFilters(data).length || status === 'partial' || manifest?.terminal_state === 'partial'
      || (Array.isArray(manifest?.coverage?.failed) && manifest.coverage.failed.length > 0)
      || (Array.isArray(manifest?.coverage?.waived) && manifest.coverage.waived.length > 0)) return 'Partial';
  if (status === 'skipped' || /no items were selected/i.test(String(data.message || ''))) return 'Skipped';
  return ['complete', 'success'].includes(status) && manifest?.terminal_state === 'complete' && reviewCoverage(data).complete
    ? 'Complete' : 'Unknown';
};

// Only a complete child of this exact partial can replace the publication input.
export function reviewRecovery(parent, base, head, child, restart = false) {
  const bound = d => d?.manifest?.input?.resolved_base === base
    && d.manifest.input.resolved_head === head && d.session_id === d.manifest.run_id
    && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(d.session_id);
  if (!bound(parent)) return '';
  // Native SIGINT preserves settled items but classifies the run as failed.
  const cancelled = restart && parent.status === 'failed' && parent.manifest.terminal_state === 'failed'
    && parent.manifest.run_failure?.classification === 'cancelled';
  if (!cancelled && (reportStatus(parent) !== 'Partial' || parent.manifest.terminal_state !== 'partial')) return '';
  if (restart ? parent.manifest.operation !== 'review' : !unavailableFilters(parent).length) return '';
  const { counts, coveredPaths } = reviewCoverage(parent);
  if (!coveredPaths.size || !counts.failed || counts.waived) return '';
  if (child === undefined) return parent.session_id;
  if (!bound(child) || reportStatus(child) !== 'Complete' || child.session_id === parent.session_id
      || child.manifest.parent_run_id !== parent.session_id
      || child.manifest.input.source_artifact_sha256 !== parent.manifest.input.source_artifact_sha256) return '';
  const before = parent.manifest.coverage, after = child.manifest.coverage;
  const same = (items, expected) => {
    const byID = new Map(expected.map(item => [item.item_id, item]));
    return items.length === expected.length && items.every(item => {
      const prior = byID.get(item.item_id);
      return prior && item.path === prior.path && item.old_path === prior.old_path && item.fingerprint === prior.fingerprint;
    });
  };
  return same(after.reused, [...before.completed, ...before.reused]) && same(after.completed, before.failed)
    && same(after.excluded, before.excluded) ? child.session_id : '';
}
