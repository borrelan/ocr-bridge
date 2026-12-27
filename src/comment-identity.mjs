// Shared REST ownership check for checkpoint admission and review publication.
export const appId = (value) => /^[1-9][0-9]*$/.test(String(value || '')) ? String(value) : '';

export function ownedGithubComment(comment, env = process.env) {
  if (comment.user?.type !== 'Bot') return false;
  const performedBy = comment.performed_via_github_app?.id;
  if (performedBy != null) {
    return Boolean(appId(env.OCR_GITHUB_APP_ID)) && appId(performedBy) === appId(env.OCR_GITHUB_APP_ID);
  }
  return Boolean(env.OCR_BOT_LOGIN) && comment.user?.login === env.OCR_BOT_LOGIN;
}

// Legacy unbound markers remain readable for history. The worker requires a
// matching policy before it can narrow a range or carry a report forward.
export const CHECKPOINT_RE = /^<!-- ocr-checkpoint: ([0-9a-f]{7,40}) base=([0-9a-f]{7,40})(?: policy=([0-9a-f]{64}))? -->$/i;
export function parseCheckpoint(body, depth = 'quick') {
  const deep = depth === 'deep';
  const prefix = deep ? '<!-- ocr-deep-checkpoint:' : '<!-- ocr-checkpoint:';
  const markers = String(body || '').split(/\r?\n/).filter(line => line.includes(prefix));
  if (markers.length !== 1) return null;
  const match = CHECKPOINT_RE.exec(deep ? markers[0].replace(prefix, '<!-- ocr-checkpoint:') : markers[0]);
  if (!match) return null;
  const [, head, base, policy] = match;
  return policy ? { head, base, policy } : { head, base };
}

// Use the same effective depth for admission, restart and publication.
export function reviewDepth(job, fallback = 'deep') {
  const manual = job.env.some(e => e.name === 'OCR_MANUAL_REVIEW' && e.value === 'true');
  const instruction = job.env.find(e => e.name === 'OCR_INSTRUCTION')?.value || '';
  return manual && /^deep(\s|$)/.test(instruction) ? 'deep' : fallback;
}
