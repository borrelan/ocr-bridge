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
