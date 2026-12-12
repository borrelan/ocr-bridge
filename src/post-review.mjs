// Post an OpenCodeReview JSON result back to a GitHub or Gitea pull request.
//
// Reports retain OCR's severity, coverage and finding evidence. GitHub updates
// only this App's summary and deduplicates by finding identity plus anchor.
// Policy parity with PR-Agent:
//  - severity ordering, capped low-severity inline findings on the first review;
//  - optionally, a high/critical finding without quoted code becomes medium
//    (OCR_DEMOTE_UNQUOTED_IMPORTANT, off by default);
//  - `--carry-forward` moves the checkpoint to a rebased, patch-identical head
//    without a review (run-review.sh decides; OCR_SKIP_UNCHANGED_REBASE);
//  - one finding per exact cause description (path + category + code + content);
//  - generated/lockfile/vendor paths dropped;
//  - incremental inline dedupe against existing bot review comments;
//  - sticky summary comment (updated in place) + failed/deferred findings.
//
// Node stdlib only. GIT_PROVIDER selects GitHub (default) or Gitea; the inline
// comment shape differs (`line`/`side` vs `new_position`).

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { appId, ownedGithubComment } from './comment-identity.mjs';

const DEFAULT_API = 'https://api.github.com';
export const MARKER = '<!-- ocr-summary -->';
// Machine-readable cross-push checkpoint embedded in the sticky summary.
export const CHECKPOINT_PREFIX = '<!-- ocr-checkpoint:';
const CHECKPOINT_LINE_RE = /^<!--\s*ocr-checkpoint:[^>]*-->\s*$/gm;
// How many reviews of this PR actually ran the model. Round 1 may post nits
// inline; later rounds keep them in the summary (OCR_NITS_FIRST_ROUND_ONLY).
export const ROUND_RE = /<!--\s*ocr-round:\s*(\d+)\s*-->/;
// A rebase that left the patch unchanged carries the previous review forward
// instead of re-running the model; this line says so in the summary.
const CARRIED_MARKER = '<!-- ocr-carried -->';
const CARRIED_LINE_RE = /^<!-- ocr-carried -->.*$\n?/gm;
const SKIP_TEXT = 'No reviewable code changes';

// Bound diagnostic lists. Finding fallback evidence is never truncated.
const MAX_DETAILS = 10;
const MAX_ANALYSIS = 20_000;

const SEVERITY_RANK = { critical: 4, high: 3, medium: 2, low: 1 };
const DEFAULT_SKIP = [
  String.raw`(^|/)(node_modules|vendor|dist|build|out|target|\.venv|venv|__pycache__)/`,
  String.raw`(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|poetry\.lock|uv\.lock|Pipfile\.lock|go\.sum|Cargo\.lock|composer\.lock|Gemfile\.lock)$`,
  String.raw`\.(min\.js|min\.css|map|pb\.go|generated\.(go|ts|js))$`,
  String.raw`(^|/)\.?generated/`,
];

export const severityRank = (severity) =>
  SEVERITY_RANK[String(severity || '').toLowerCase()] ?? 0;

export const severityPrefix = (severity, style = 'native') => {
  if (style === 'native') {
    const rank = severityRank(severity);
    return rank >= 3 ? 'Important — ' : rank >= 1 ? 'Nit — ' : '';
  }
  const value = String(severity || '').toLowerCase();
  return severityRank(value) ? `${value[0].toUpperCase()}${value.slice(1)} — ` : '';
};

// Only the publisher may emit HTML/control comments. Model prose remains Markdown.
const safeMarkdown = (value) => String(value ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const safeInline = (value) => safeMarkdown(value).replace(/[\r\n]/g, ' ')
  .replace(/`/g, '&#96;').replace(/\|/g, '&#124;');
const codeBlock = (value, language = '') => {
  const text = String(value);
  const fence = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((match) => match[0].length + 1)));
  return `${fence}${language}\n${text}\n${fence}`;
};
const validSha = (value) => /^[0-9a-f]{7,40}$/i.test(String(value || ''));
const FINGERPRINT_RE = /^<!-- ocr-finding: ([0-9a-f]{64}) -->$/m;

export const shouldSkipPath = (path, patterns = DEFAULT_SKIP) =>
  patterns.some((pattern) => new RegExp(pattern).test(String(path)));

const findingKey = (finding) => JSON.stringify([
  finding.path, String(finding.category || '').trim().toLowerCase(),
  String(finding.existing_code || '').trim(),
  String(finding.content || finding.message || '').trim(),
]);
const fingerprint = (finding) => createHash('sha256')
  .update(JSON.stringify([findingKey(finding), String(finding.severity || '').toLowerCase()])).digest('hex');

export const dedupeFindings = (findings) => {
  const seen = new Map();
  for (const finding of findings) {
    const key = findingKey(finding);
    const previous = seen.get(key);
    if (!previous || severityRank(finding.severity) > severityRank(previous.severity)) {
      seen.set(key, finding);
    }
  }
  return [...seen.values()];
};

// A high/critical finding must quote the code path it is about (the severity
// rubric in run-review.sh asks for that). One whose text carries no inline code
// span can be demoted to medium by the existing opt-in policy. Medium remains
// a real severity and is eligible for inline GitHub feedback.
export const quotesCode = (finding) =>
  /`[^`\n]+`/.test(String(finding?.content || finding?.message || ''));

export const demoteUnquoted = (findings) => findings.map((finding) => (
  finding && severityRank(finding.severity) >= 3 && !quotesCode(finding)
    ? { ...finding, severity: 'medium', demoted_from: finding.severity }
    : finding
));

export const normalizeFindings = (
  findings,
  {
    maxNits = 3,
    skipPatterns = DEFAULT_SKIP,
    routeSeverityBelow = '',
    routeCategories = [],
    demote = false,
    provider = 'github',
  } = {},
) => {
  const relevant = (demote ? demoteUnquoted(findings) : findings).filter(
    (finding) => finding && finding.path && !shouldSkipPath(finding.path, skipPatterns),
  );
  const unique = dedupeFindings(relevant).sort(
    (a, b) => severityRank(b.severity) - severityRank(a.severity),
  );
  // Routing mirrors the Action's route_severity_below/route_categories: the
  // findings move to the summary instead of being dropped, and findings with an
  // empty/unknown severity or category are never routed.
  const threshold = severityRank(routeSeverityBelow);
  const categories = new Set(
    (routeCategories || []).map((value) => String(value).trim().toLowerCase()).filter(Boolean),
  );
  const routed = (finding) => {
    const rank = severityRank(finding.severity);
    if (threshold > 0 && rank > 0 && rank <= threshold) return true;
    return categories.has(String(finding.category || '').trim().toLowerCase());
  };
  const keepInline = unique.filter((finding) => !routed(finding));
  // Medium and unknown severities are never silently treated as cosmetic nits.
  // Preserve Gitea's existing routing policy.
  const nit = (finding) => provider === 'gitea'
    ? severityRank(finding.severity) < 3 : severityRank(finding.severity) === 1;
  const important = keepInline.filter((finding) => !nit(finding));
  const nits = keepInline.filter(nit);
  const limit = Number.isFinite(maxNits) ? Math.max(0, Math.floor(maxNits)) : 3;
  return {
    inline: [...important, ...nits.slice(0, limit)],
    deferred: [...nits.slice(limit), ...unique.filter(routed)],
    admitted: unique,
    excluded: findings.length - relevant.length,
    duplicates: relevant.length - unique.length,
  };
};

const suggestionBlock = (finding) => {
  const controls = /<!--\s*ocr-/i.test(String(finding.suggestion_code));
  return codeBlock(controls ? safeMarkdown(finding.suggestion_code) : finding.suggestion_code,
    controls ? '' : 'suggestion');
};
// Exact legacy content is admitted only alongside ownership and an overlapping
// anchor. Never recover the old location-only suppression policy.
const nativeFindingBody = (finding) => `${severityPrefix(finding.severity)}${safeMarkdown(
  String(finding.content || finding.message || '').trim())}`
  + (finding.suggestion_code ? `\n\n${suggestionBlock(finding)}` : '');

export const commentBody = (finding, { provider = 'github', style = 'native' } = {}) => {
  const content = String(finding.content || finding.message || '').trim();
  if (provider === 'gitea') return nativeFindingBody(finding);
  const label = severityPrefix(finding.severity, 'extended').replace(/ — $/, '') || 'Unknown severity';
  const category = finding.category ? ` · ${safeInline(finding.category)}` : '';
  const lines = [style === 'native' ? nativeFindingBody(finding)
    : `${label}${category} — ${safeMarkdown(content || 'No explanation provided.')}`];
  if (style === 'extended') {
    if (finding.existing_code) lines.push('', '**Code evidence**', '',
      codeBlock(safeMarkdown(finding.existing_code)));
    if (finding.suggestion_code) {
      // A suggestion containing publisher control comments cannot be offered as a
      // commit-ready edit. Keep its complete text visible as escaped evidence.
      lines.push('', suggestionBlock(finding));
    }
    if (finding.demoted_from) lines.push('', `Original severity: ${safeInline(finding.demoted_from)} (configured rubric).`);
    lines.push('', '_Evidence: model analysis; execution not demonstrated._');
  }
  lines.push('', `<!-- ocr-finding: ${fingerprint(finding)} -->`);
  return lines.join('\n');
};

export const toInlineComments = (findings, { provider = 'github', style = 'native' } = {}) => {
  const comments = [];
  for (const finding of findings) {
    if (!finding.path) continue;
    const end = Number(finding.end_line ?? finding.start_line);
    const start = Number(finding.start_line ?? finding.end_line);
    if (!Number.isInteger(end) || end <= 0 || !Number.isInteger(start) || start <= 0 || start > end) continue;
    const body = commentBody(finding, { provider, style });
    if (!body) continue;
    // GitHub anchors on the new-file line with a side; Gitea takes a single
    // new-file position (no multi-line ranges).
    const comment = provider === 'gitea'
      ? { path: finding.path, new_position: end, body }
      : { path: finding.path, line: end, side: 'RIGHT', body };
    if (provider !== 'gitea' && Number.isFinite(start) && start > 0 && start < end) {
      comment.start_line = start;
      comment.start_side = 'RIGHT';
    }
    comments.push(comment);
  }
  return comments;
};

export const chunk = (items, size) => {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

const interval = (comment) => {
  const start = Number(comment.start_line ?? comment.line);
  const end = Number(comment.line ?? comment.start_line);
  return [Math.min(start, end), Math.max(start, end)];
};

export const overlaps = (a, b) => {
  if (a.path !== b.path) return false;
  const [as, ae] = interval(a);
  const [bs, be] = interval(b);
  if (!Number.isFinite(as) || !Number.isFinite(bs) || as <= 0 || bs <= 0) return false;
  return as <= be && bs <= ae;
};

export const filterIncremental = (comments, existing, findings = []) =>
  comments.filter((comment) => !existing.some((previous) => {
    if (!overlaps(comment, previous)) return false;
    const current = FINGERPRINT_RE.exec(String(comment.body || ''))?.[1];
    const prior = FINGERPRINT_RE.exec(String(previous.body || ''))?.[1];
    if (current && prior) return current === prior;
    if (!prior && current && findings.some((finding) => fingerprint(finding) === current
        && nativeFindingBody(finding) === String(previous.body || '').trim())) return true;
    return Boolean(comment.body && previous.body)
      && String(comment.body).trim() === String(previous.body).trim();
  }));

// Reviews of this PR that ran before, read from the sticky summary. A sticky
// written before the round marker existed counts as one review unless it was
// the "nothing reviewable" summary.
export const previousRound = (body) => {
  const text = String(body || '');
  if (!text.includes(MARKER)) return 0;
  const match = ROUND_RE.exec(text);
  if (match) return Number(match[1]);
  return text.includes(SKIP_TEXT) ? 0 : 1;
};

// OCR 1.14.9's summary.files_reviewed is the dispatchable selection, not the
// completed count. Only the native manifest records terminal file outcomes.
const reviewCoverage = (data) => {
  const manifest = data.manifest;
  const names = ['selected', 'completed', 'reused', 'failed', 'waived', 'excluded'];
  const counts = {}, sets = {};
  for (const name of names) {
    const items = manifest?.coverage?.[name];
    const valid = manifest?.schema_version === 'ocr.run-manifest/v1'
      && Array.isArray(items) && items.every(item => item && typeof item === 'object'
        && typeof item.item_id === 'string' && /^[0-9a-f]{64}$/.test(item.item_id)
        && typeof item.path === 'string' && item.path.length > 0);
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
  return { counts, complete: consistent && counts.selected > 0 && counts.failed === 0 && counts.waived === 0 };
};

const reportStatus = (data) => {
  const status = String(data.status || '').toLowerCase();
  const manifest = data.manifest;
  if (status === 'failed' || manifest?.terminal_state === 'failed' || manifest?.run_failure) return 'Failed';
  if (status === 'partial' || manifest?.terminal_state === 'partial'
      || (Array.isArray(manifest?.coverage?.failed) && manifest.coverage.failed.length > 0)
      || (Array.isArray(manifest?.coverage?.waived) && manifest.coverage.waived.length > 0)) return 'Partial';
  if (status === 'skipped' || /no items were selected/i.test(String(data.message || ''))) return 'Skipped';
  return ['complete', 'success'].includes(status) && manifest?.terminal_state === 'complete' && reviewCoverage(data).complete
    ? 'Complete' : 'Unknown';
};

// Only the qualified public Markdown field may cross this boundary. Metadata
// proves schema/status/range; its private diagnostics are never report content.
const behaviorLines = (data, context) => {
  const unavailable = (reason) => [`Behavior walkthrough: not provided. Unavailable: ${reason}.`];
  const meta = data.analysis_meta;
  if (typeof data.analysis !== 'string' || !data.analysis.trim() || !meta) {
    return unavailable('no qualified analysis was supplied');
  }
  if (meta.schema_version !== 'ocr.review-analysis/v2'
      || !['complete', 'partial', 'failed'].includes(meta.execution_status)) {
    return unavailable('unsupported analysis contract');
  }
  if (meta.execution_status === 'failed') return unavailable('analysis execution failed');
  const heads = [context.OCR_REVIEWED_HEAD, context.head, data.head_sha, data.context?.head]
    .filter((head) => head != null && head !== '');
  const fullSha = (value) => typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value);
  const sameSha = (a, b) => fullSha(a) && fullSha(b) && a.toLowerCase() === b.toLowerCase();
  if (!heads.length || !heads.every((head) => sameSha(head, meta.comparison?.head))
      || !sameSha(context.OCR_FROM_SHA, meta.comparison?.old)) {
    return unavailable('analysis could not be bound to the reviewed commit range');
  }
  const status = meta.execution_status === 'complete' ? 'Complete' : 'Partial';
  return [`Behavior walkthrough: **${status}**${status === 'Partial' && meta.stop_reason === 'token_budget'
    ? ' — token budget reached' : ''}.`, '', safeMarkdown(data.analysis.slice(0, MAX_ANALYSIS)),
  ...(data.analysis.length > MAX_ANALYSIS ? ['', '_Analysis truncated at 20,000 characters._'] : [])];
};

const identityLines = (context) => {
  const head = context.OCR_REVIEWED_HEAD || 'unknown';
  const base = context.OCR_BASE_SHA || 'unknown';
  const from = context.OCR_FROM_REF || 'unknown';
  const mode = ['full', 'incremental', 'carried'].includes(context.OCR_REVIEW_MODE)
    ? context.OCR_REVIEW_MODE : 'unknown';
  return [
    `Reviewed head: \`${safeInline(head)}\` · Base: \`${safeInline(base)}\``,
    `Requested head: \`${safeInline(context.HEAD_SHA || 'unknown')}\``,
    `Range: \`${safeInline(from)}...${safeInline(head)}\` · Mode: ${mode}`,
  ];
};

export const buildSummary = ({
  data, posted = 0, total, admitted, suppressed = 0, excluded = 0, duplicates = 0,
  failed = [], deferred = [], checkpoint, round = 0, nitsSummaryOnly = false,
  context = {}, publicationWarnings = [],
  style = 'native',
}) => {
  const summary = data.summary || {};
  const status = reportStatus(data);
  const files = reviewCoverage(data).counts;
  const count = admitted?.length ?? total ?? 0;
  const incomplete = Array.isArray(data.manifest?.coverage?.failed) ? data.manifest.coverage.failed : [];
  const coverage = status === 'Complete' ? 'Complete for selected items'
    : status === 'Skipped' ? 'No review performed'
      : ['Partial', 'Failed'].includes(status) ? 'Incomplete' : 'Unknown';
  const statusLine = `Status: **${status}**${failed.length || publicationWarnings.length ? ' · Inline publication incomplete' : ''}`;
  const coverageLine = `Coverage: ${coverage}. Excluded files are not evidence of review.`;
  const filesLine = `Files: ${files.selected} selected · ${files.completed} completed · ${files.reused} reused`
    + ` · ${files.failed} failed · ${files.waived} waived · ${files.excluded} excluded.`;
  const lines = [MARKER, '### 🤖 OpenCodeReview', ''];
  if (style === 'extended') {
    lines.push(...identityLines(context), '', statusLine, coverageLine, filesLine, '',
      `Reviewed ${files.completed} file(s): **${count}** finding(s).`,
      `${posted} inline + ${suppressed} already reported + ${deferred.length} summary-only + ${failed.length} unplaced = ${count} admitted.`,
      `Excluded: ${excluded} input finding(s). Duplicate input findings: ${duplicates}.`, '',
      ...behaviorLines(data, context),
      'Evidence: model analysis; execution not demonstrated. Tests/builds: no execution evidence provided.', '',
      '| Severity | Findings |', '| --- | ---: |');
  } else {
    if (status === 'Failed') lines.push('Review could not complete.');
    else if (status === 'Skipped') lines.push(`${SKIP_TEXT} — OCR selected no items.`);
    else if (data.message) lines.push(safeMarkdown(data.message));
    else lines.push(`Reviewed ${files.completed} file(s): **${count}** finding(s)`
      + ` (${posted} inline${failed.length ? `, ${failed.length} in this summary` : ''}`
      + `${deferred.length ? `, ${deferred.length} additional in this summary` : ''}).`);
    lines.push('', statusLine, coverageLine, filesLine);
  }
  for (const severity of style === 'extended' ? ['critical', 'high', 'medium', 'low', 'unknown'] : []) {
    const n = (admitted || []).filter((finding) => severity === 'unknown'
      ? !severityRank(finding.severity) : String(finding.severity).toLowerCase() === severity).length;
    lines.push(`| ${severity[0].toUpperCase()}${severity.slice(1)} | ${admitted ? n : '?'} |`);
  }
  if (style === 'extended') {
    if (status === 'Skipped') lines.push('', `${SKIP_TEXT} — OCR selected no items; exclusion details may be unavailable.`);
    else if (status === 'Failed') lines.push('', 'Review could not complete.');
    else if (data.message) lines.push('', safeMarkdown(data.message));
  }
  if (data.llm?.model && status !== 'Skipped') {
    const cached = Number(summary.cache_read_tokens || 0);
    lines.push('', `<sub>model \`${safeInline(data.llm.model)}\` · ${safeInline(summary.total_tokens ?? '?')} tokens`
      + `${cached ? ` (${safeInline(cached)} cached)` : ''} · ${safeInline(summary.elapsed ?? '?')}</sub>`);
  }
  if (incomplete.length > 0) {
    lines.push('', '<details><summary>Not reviewed</summary>', '');
    for (const item of incomplete.slice(0, MAX_DETAILS)) {
      const why = [item.classification, item.reason].filter(Boolean).join(': ');
      lines.push(`- \`${safeInline(item.path)}\`${why ? ` — ${safeMarkdown(why)}` : ''}`);
    }
    if (incomplete.length > MAX_DETAILS) lines.push(`- …and ${incomplete.length - MAX_DETAILS} more`);
    lines.push('', '</details>');
  }
  const warnings = [...(Array.isArray(data.warnings) ? data.warnings : []), ...publicationWarnings];
  if (warnings.length > 0) {
    lines.push('', '<details><summary>Reviewer warnings</summary>', '');
    for (const warning of warnings.slice(0, MAX_DETAILS)) {
      const where = warning.file ? `\`${safeInline(warning.file)}\` — ` : '';
      const message = warning.code === 'review_execution_failed'
        ? 'Review execution failed; retained logs are available to the operator.'
        : warning.message || 'unknown warning';
      lines.push(`- ${where}${safeMarkdown(message)}`);
    }
    if (warnings.length > MAX_DETAILS) lines.push(`- …and ${warnings.length - MAX_DETAILS} more`);
    lines.push('', '</details>');
  }
  if (failed.length > 0) {
    lines.push('', '<details><summary>Findings the reviewer could not place inline</summary>', '');
    for (const item of failed) {
      lines.push(`#### \`${safeInline(item.path)}:${safeInline(item.line ?? 'unknown')}\``, '',
        safeMarkdown(String(item.body).replace(FINGERPRINT_RE, '').trimEnd())
          .replace(/&amp;(lt|gt|amp);/g, '&$1;'), '');
    }
    lines.push('</details>');
  }
  if (deferred.length > 0) {
    const title = nitsSummaryOnly ? style === 'native'
      ? 'Nits (listed here only: inline threads are opened for nits on the first review)'
      : 'Additional findings (low-severity inline limit and configured routes)' : 'Additional findings';
    lines.push('', `<details><summary>${title}</summary>`, '');
    for (const finding of deferred) {
      lines.push(`#### \`${safeInline(finding.path)}:${safeInline(finding.start_line ?? finding.end_line ?? 'unknown')}\``, '',
        commentBody(finding, { style }), '');
    }
    lines.push('</details>');
  }
  if (Number.isSafeInteger(round) && round > 0) lines.push('', `<!-- ocr-round: ${round} -->`);
  if (status === 'Complete' && validSha(checkpoint?.head) && validSha(checkpoint?.base)) {
    lines.push('', `${CHECKPOINT_PREFIX} ${checkpoint.head} base=${checkpoint.base} -->`);
  }
  return lines.join('\n');
};

// Carry a previous review forward to a rebased head whose patch is unchanged
// (run-review.sh compared `git patch-id --stable` of base...head): move the
// checkpoint to the new head/base and say why no review ran. Everything else in
// the summary, including the round marker, is kept.
export const carryForwardSummary = (body, { head, base, previousHead, fromRef, style = 'native' }) => {
  if (!validSha(head) || !validSha(base)) throw new Error('carry-forward: invalid commit identity');
  const short = (sha) => safeInline(String(sha || '').slice(0, 7));
  const note = `${CARRIED_MARKER} _Rebased, patch unchanged; previous review carried forward_`
    + ` (\`${short(previousHead)}\` → \`${short(head)}\`, base \`${short(base)}\`).`;
  const lines = String(body || '')
    .replace(CHECKPOINT_LINE_RE, '')
    .replace(CARRIED_LINE_RE, '')
    .replace(/^(?:Reviewed head:|Requested head:|Range:|Status:).*\n?/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd()
    .split('\n');
  const header = lines.findIndex((line) => line.startsWith('### '));
  lines.splice(header >= 0 ? header + 1 : lines.length, 0, '', note,
    ...(style === 'extended' ? ['', ...identityLines({ OCR_REVIEWED_HEAD: head,
      OCR_BASE_SHA: base, HEAD_SHA: head, OCR_FROM_REF: fromRef, OCR_REVIEW_MODE: 'carried' }),
    '', 'Status: **Carried**'] : []));
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n')}\n\n${CHECKPOINT_PREFIX} ${head} base=${base} -->`;
};

// The launch token is a job-bound capability for the receiver, even after its
// GitHub expiry. Fresh installation tokens stay only in this publisher's memory.
export function githubTokenSource(env = process.env) {
  const launchToken = env.GIT_TOKEN;
  if (!launchToken || !env.OCR_RECEIVER_URL || !env.OCR_JOB_NAME) return launchToken;
  let endpoint;
  try {
    const base = new URL(env.OCR_RECEIVER_URL);
    if (!['http:', 'https:'].includes(base.protocol) || base.username || base.password) throw new Error();
    endpoint = new URL('/credentials', base);
  } catch {
    throw new Error('Review credential receiver was invalid.');
  }
  let current, renewAt = 0, failed;
  return async () => {
    if (failed) throw failed;
    if (current && Date.now() < renewAt) return current;
    let response, data;
    try {
      response = await fetch(endpoint, {
        method: 'POST', redirect: 'error', cache: 'no-store',
        headers: { Authorization: `Bearer ${launchToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ job: env.OCR_JOB_NAME }), signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        throw new Error();
      }
      data = await response.json();
    } catch {
      failed = Object.assign(new Error('Review credential refresh failed.'), { code: 'credential_refresh_failed' });
      throw failed;
    }
    if (typeof data?.token !== 'string' || !data.token || data.token.length > 16384 || /\s/.test(data.token)) {
      failed = Object.assign(new Error('Review credential response was invalid.'), { code: 'credential_refresh_failed' });
      throw failed;
    }
    current = data.token;
    renewAt = Date.now() + 45 * 60 * 1000;
    return current;
  };
}

const apiRequest = async (api, provider, token, path, opts = {}) => {
  const bearer = typeof token === 'function' ? await token() : token;
  const auth = provider === 'gitea'
    ? { Authorization: `token ${bearer}`, Accept: 'application/json' }
    : {
      Authorization: `Bearer ${bearer}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
  let res;
  try {
    res = await fetch(`${api}${path}`, {
      ...opts,
      headers: { ...auth, ...(opts.headers || {}) },
    });
  } catch {
    throw new Error('Review API request failed.');
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw Object.assign(new Error(`Review API returned HTTP ${res.status}.`), { status: res.status });
  }
  try {
    return res.status === 204 ? null : await res.json();
  } catch {
    throw new Error('Review API response was invalid.');
  }
};

// Numeric pages stay on the configured API origin; never follow arbitrary links
// carrying the installation token. A failed/incomplete lookup aborts discovery.
const githubComments = async (api, token, path) => {
  const comments = [];
  for (let page = 1; page <= 1000; page += 1) {
    const batch = await apiRequest(api, 'github', token, `${path}?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error('Invalid GitHub comments response');
    comments.push(...batch);
    if (batch.length < 100) return comments;
  }
  throw new Error('GitHub comment pagination limit exceeded');
};

// Gitea has no `/pulls/{n}/comments` collection: review comments hang off each
// review. Walk the reviews (optionally only the bot's) to collect them.
const giteaReviewComments = async (api, token, repo, pr, botLogin) => {
  const reviews = await apiRequest(api, 'gitea', token, `/repos/${repo}/pulls/${pr}/reviews`);
  const comments = [];
  for (const review of reviews || []) {
    if (botLogin && review.user?.login && review.user.login !== botLogin) continue;
    try {
      const list = await apiRequest(
        api,
        'gitea',
        token,
        `/repos/${repo}/pulls/${pr}/reviews/${review.id}/comments`,
      );
      comments.push(...(list || []));
    } catch {
      throw new Error('Gitea review comment discovery failed.');
    }
  }
  return comments;
};

const existingComments = async (api, provider, token, repo, pr) => {
  if (provider !== 'gitea') {
    const list = await githubComments(api, token, `/repos/${repo}/pulls/${pr}/comments`);
    return list.filter((comment) => ownedGithubComment(comment));
  }
  const list = await giteaReviewComments(api, token, repo, pr, process.env.GITEA_BOT_LOGIN || '');
  return (list || []).map((comment) => ({
    path: comment.path,
    line: comment.position ?? comment.original_position,
    start_line: comment.start_position ?? comment.original_start_position,
    body: comment.body,
  }));
};

// Gitea's positions are diff offsets, not file lines, so compare the rendered
// body per path instead of an interval.
export const filterIncrementalByBody = (comments, existing) =>
  comments.filter((comment) => !existing.some(
    (previous) => previous.path === comment.path
      && String(previous.body || '').trim() === String(comment.body || '').trim(),
  ));

// Resolve this reviewer's own outdated inline threads (GitHub only). A thread
// is eligible when it is unresolved, marked outdated by GitHub (its lines no
// longer exist), authored entirely by the bot (any human reply opts it out), and
// not covered by a finding from the current run. mode: false | report | true.
// REST names an App's comments `<slug>[bot]`; GraphQL's Bot.login omits the
// suffix. Compare without it so the sticky's author matches thread authors.
const sameLogin = (a, b) => {
  const bare = (login) => String(login || '').replace(/\[bot\]$/, '');
  return Boolean(a) && bare(a) === bare(b);
};

export async function resolveOutdated({ provider, token, repo, pr, findings, botLogin, mode }) {
  const result = { resolved: 0, wouldResolve: 0, skipped: 0 };
  if (provider !== 'github' || !botLogin || !['true', 'report'].includes(mode)) return result;

  const gql = async (query, variables) => {
    const bearer = typeof token === 'function' ? await token() : token;
    const res = await fetch(process.env.GITHUB_GRAPHQL_URL || 'https://api.github.com/graphql', {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.errors) {
      throw Object.assign(new Error('Review thread API request failed.'), { status: res.status });
    }
    return json.data;
  };

  const [owner, name] = String(repo).split('/');
  const data = await gql(
    `query($owner: String!, $name: String!, $num: Int!) {
       repository(owner: $owner, name: $name) {
         pullRequest(number: $num) {
           reviewThreads(first: 100) {
             nodes {
               id isResolved isOutdated
               comments(first: 20) {
                 nodes { author { login __typename } path line originalLine startLine originalStartLine }
                 pageInfo { hasNextPage }
               }
             }
           }
         }
       }
     }`,
    { owner, name, num: Number(pr) },
  );

  const threads = data?.repository?.pullRequest?.reviewThreads?.nodes || [];
  const covered = (thread) => (thread.comments?.nodes || []).some((comment) => {
    const path = comment.path;
    const a = Number(comment.startLine ?? comment.line ?? comment.originalStartLine ?? comment.originalLine);
    const b = Number(comment.line ?? comment.originalLine ?? comment.startLine ?? comment.originalStartLine);
    if (!path || !Number.isFinite(a) || !Number.isFinite(b)) return false;
    const probe = { path, line: Math.max(a, b), start_line: Math.min(a, b) };
    return findings.some((finding) => overlaps(probe, finding));
  });

  for (const thread of threads) {
    if (thread.isResolved || !thread.isOutdated) continue;
    const authors = (thread.comments?.nodes || []).map((comment) => comment.author);
    const ours = thread.comments?.pageInfo?.hasNextPage === false && authors.length > 0
      && authors.every((author) => author?.__typename === 'Bot' && sameLogin(author.login, botLogin));
    if (!ours || covered(thread)) {
      result.skipped += 1;
      continue;
    }
    if (mode === 'report') {
      result.wouldResolve += 1;
      console.error(`resolve_outdated: would resolve thread ${thread.id}`);
      continue;
    }
    try {
      await gql(
        'mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { isResolved } } }',
        { id: thread.id },
      );
      result.resolved += 1;
    } catch (error) {
      if (error.code === 'credential_refresh_failed') throw error;
      console.error('resolve_outdated: thread could not be resolved.');
    }
  }
  if (result.resolved || result.wouldResolve) {
    console.error(
      `resolve_outdated: resolved ${result.resolved}, would resolve ${result.wouldResolve}, `
      + `skipped ${result.skipped}`,
    );
  }
  return result;
}

// Decide whether this run may advance the cross-push checkpoint. Only a run
// that reviewed everything it selected may: any failed item or a partial status
// means the next push must re-review the full range.
export const checkpointFrom = (data, env = process.env) => {
  if (reportStatus(data) !== 'Complete' || String(env.OCR_CHECKPOINT || 'true') === 'false') return null;
  if (!validSha(env.OCR_REVIEWED_HEAD) || !validSha(env.OCR_BASE_SHA)) return null;
  return { head: env.OCR_REVIEWED_HEAD, base: env.OCR_BASE_SHA };
};

const flag = (env, name, fallback = true) => {
  const value = String(env[name] ?? '').trim().toLowerCase();
  if (!value) return fallback;
  return value !== 'false' && value !== '0' && value !== 'no';
};

const ownedSticky = (comment, provider) => provider === 'gitea'
  ? Boolean(process.env.GITEA_BOT_LOGIN) && comment.user?.login === process.env.GITEA_BOT_LOGIN
  : ownedGithubComment(comment);

const findSticky = async (api, provider, token, repo, pr) => {
  const issueComments = provider === 'gitea'
    ? await apiRequest(api, provider, token, `/repos/${repo}/issues/${pr}/comments?per_page=100`)
    : await githubComments(api, token, `/repos/${repo}/issues/${pr}/comments`);
  return (issueComments || []).find((comment) => ownedSticky(comment, provider)
    && String(comment.body || '').split(/\r?\n/).includes(MARKER));
};

const writeSticky = async (api, provider, token, repo, pr, sticky, body) => {
  if (sticky) {
    if (!ownedSticky(sticky, provider)) throw new Error('Refusing to update an unowned summary');
    return apiRequest(api, provider, token, `/repos/${repo}/issues/comments/${sticky.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    });
  } else {
    return apiRequest(api, provider, token, `/repos/${repo}/issues/${pr}/comments`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ body }),
    });
  }
};

const sendReport = async (payload) => {
  const receiver = process.env.OCR_RECEIVER_URL;
  if (!receiver) return;
  try {
    await fetch(`${receiver.replace(/\/$/, '')}/report`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  } catch {
    console.error('report failed: receiver unavailable.');
  }
};

// `post-review.mjs --carry-forward`: the head was rebased without changing its
// patch. Update the existing sticky summary instead of posting a review; exit
// non-zero when there is no summary to carry, so run-review.sh reviews instead.
async function carryForward({ api, provider, token, repo, pr, style }) {
  const head = process.env.OCR_REVIEWED_HEAD;
  const base = process.env.OCR_BASE_SHA;
  const previousHead = process.env.CHECKPOINT_SHA;
  if (!head || !base) {
    console.error('carry-forward: missing OCR_REVIEWED_HEAD/OCR_BASE_SHA');
    process.exit(1);
  }
  const sticky = await findSticky(api, provider, token, repo, pr);
  if (!sticky) {
    console.error('carry-forward: no sticky summary to carry forward');
    process.exit(1);
  }
  const body = carryForwardSummary(sticky.body, { head, base, previousHead,
    fromRef: process.env.OCR_FROM_REF, style });
  await writeSticky(api, provider, token, repo, pr, sticky, body);
  await sendReport({ repo, pr: Number(pr), status: 'carried', tokens: 0, findings: 0, posted: 0 });
  console.error(`carry-forward: summary checkpoint moved ${String(previousHead).slice(0, 7)} -> ${head.slice(0, 7)}`);
}

export async function main() {
  const args = process.argv.slice(2);
  const styleFlag = ['--native', '--extended'].includes(args[0]) ? args.shift().slice(2) : undefined;
  const style = styleFlag ?? (process.env.OCR_REPORT_STYLE || 'native');
  if (!['native', 'extended'].includes(style) || args.length > 1
      || (args[0]?.startsWith('--') && args[0] !== '--carry-forward')) {
    throw new Error('Invalid report style or arguments.');
  }
  const provider = process.env.GIT_PROVIDER || 'github';
  const api = provider === 'gitea'
    ? (process.env.GITEA_API_URL || '').replace(/\/$/, '')
    : (process.env.GITHUB_API_URL || DEFAULT_API);
  const token = provider === 'gitea' ? process.env.GIT_TOKEN : githubTokenSource();
  const repo = process.env.REPO;
  const pr = process.env.PR_NUMBER;
  const sha = process.env.OCR_REVIEWED_HEAD || process.env.HEAD_SHA;

  if (!token || !repo || !pr || !sha || !api) {
    console.error(`post-review: missing token/REPO/PR_NUMBER/HEAD_SHA/api (provider=${provider})`);
    process.exit(1);
  }
  if (provider !== 'gitea' && !appId(process.env.OCR_GITHUB_APP_ID) && !process.env.OCR_BOT_LOGIN) {
    throw new Error('GitHub publication requires OCR_GITHUB_APP_ID or OCR_BOT_LOGIN');
  }
  if (provider === 'gitea' && !process.env.GITEA_BOT_LOGIN) {
    const user = await apiRequest(api, provider, token, '/user');
    if (typeof user?.login !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,254}$/.test(user.login)) {
      throw new Error('Gitea authenticated identity was invalid.');
    }
    process.env.GITEA_BOT_LOGIN = user.login;
  }

  if (args[0] === '--carry-forward') {
    await carryForward({ api, provider, token, repo, pr, style });
    return;
  }

  const resultPath = args[0] || '/tmp/result.json';
  const data = JSON.parse(fs.readFileSync(resultPath, 'utf8'));
  const findings = Array.isArray(data.comments) ? data.comments : [];

  // Only low-severity GitHub findings are subject to the historical nits-once
  // policy. Medium and unknown findings remain inline unless explicitly routed.
  let sticky = await findSticky(api, provider, token, repo, pr);
  const prior = previousRound(sticky?.body);
  const ranModel = !['Skipped', 'Failed'].includes(reportStatus(data));
  const round = ranModel ? prior + 1 : prior;
  const nitsSummaryOnly = prior >= 1 && flag(process.env, 'OCR_NITS_FIRST_ROUND_ONLY');
  if (nitsSummaryOnly) console.error(`round ${round}: nits go to the summary only`);

  const { inline: selected, deferred, admitted, excluded, duplicates } = normalizeFindings(findings, {
    provider,
    maxNits: nitsSummaryOnly ? 0 : Number(process.env.OCR_MAX_NITS || 3),
    // Off by default: on prose-heavy repos and doc reviews a correct Important
    // finding often quotes no code, so the heuristic would demote it.
    demote: flag(process.env, 'OCR_DEMOTE_UNQUOTED_IMPORTANT', false),
    routeSeverityBelow: process.env.OCR_ROUTE_SEVERITY_BELOW || '',
    routeCategories: (process.env.OCR_ROUTE_CATEGORIES || '')
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
  });
  let inline = [];
  const failed = [];
  const publicationWarnings = [];
  for (const finding of selected) {
    const comments = toInlineComments([finding], { provider, style });
    if (comments.length) inline.push(...comments);
    else failed.push({ path: finding.path, line: finding.start_line ?? finding.end_line,
      body: commentBody(finding, { provider, style }) });
  }
  let suppressed = 0;

  if (String(process.env.OCR_INCREMENTAL || 'true') !== 'false') {
    try {
      const botComments = await existingComments(api, provider, token, repo, pr);
      const before = inline.length;
      inline = provider === 'gitea'
        ? filterIncrementalByBody(inline, botComments)
        : filterIncremental(inline, botComments, selected);
      suppressed = before - inline.length;
      if (inline.length !== before) {
        console.error(`incremental: skipped ${before - inline.length} already-posted finding(s)`);
      }
    } catch (error) {
      if (error.code === 'credential_refresh_failed') throw error;
      console.error('incremental lookup failed; inline publication withheld.');
      publicationWarnings.push({ code: 'dedupe_unavailable',
        message: 'Previous review comments could not be inspected; duplicate detection was unavailable. Inline publication was withheld.' });
      failed.push(...inline);
      inline = [];
    }
  }

  const postReview = (comments) => apiRequest(api, provider, token, `/repos/${repo}/pulls/${pr}/reviews`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ commit_id: sha, event: 'COMMENT', body: '', comments }),
  });

  let posted = 0;
  const batches = chunk(inline, 50);
  const uncertain = () => publicationWarnings.push({ code: 'publication_uncertain',
    message: 'Inline publication outcome is uncertain; some findings may already exist. No automatic replay was attempted. Inspect existing comments before retrying.' });
  publication: for (const [index, batch] of batches.entries()) {
    try {
      await postReview(batch);
      posted += batch.length;
    } catch (err) {
      if (err.code === 'credential_refresh_failed') throw err;
      if (![400, 422].includes(err.status)) {
        uncertain();
        failed.push(...batches.slice(index).flat());
        break;
      }
      if (batch.length === 1) {
        failed.push(...batch);
        continue;
      }
      console.error('batch validation rejected; submitting findings individually.');
      for (const [itemIndex, item] of batch.entries()) {
        try {
          await postReview([item]);
          posted += 1;
        } catch (singleErr) {
          if (singleErr.code === 'credential_refresh_failed') throw singleErr;
          if (![400, 422].includes(singleErr.status)) {
            uncertain();
            failed.push(...batch.slice(itemIndex), ...batches.slice(index + 1).flat());
            break publication;
          }
          console.error('inline validation rejected; finding retained in summary.');
          failed.push(item);
        }
      }
    }
  }

  const publicationIncomplete = failed.length > 0 || publicationWarnings.length > 0;
  // Re-read: another job may have created the summary. Failed discovery must
  // not create a duplicate. Only an owned, current checkpoint may be retained
  // when publication fails; core failure still clears it.
  const current = await findSticky(api, provider, token, repo, pr);
  const priorCheckpoint = /^<!-- ocr-checkpoint: ([0-9a-f]{7,40}) base=([0-9a-f]{7,40}) -->$/im
    .exec(String(current?.body || ''));
  const checkpoint = !publicationIncomplete ? checkpointFrom(data)
    : reportStatus(data) === 'Complete' && priorCheckpoint
      ? { head: priorCheckpoint[1], base: priorCheckpoint[2] } : null;

  const summaryBody = buildSummary({
    data, posted, total: admitted.length, admitted, suppressed, excluded, duplicates,
    failed, deferred, checkpoint, round, nitsSummaryOnly, context: process.env, publicationWarnings, style,
  });
  const written = await writeSticky(api, provider, token, repo, pr, current, summaryBody);
  sticky = current || written;

  if (reportStatus(data) === 'Complete' && !publicationIncomplete) try {
    let botLogin = sticky?.user?.login;
    if (!botLogin) {
      const after = await findSticky(api, provider, token, repo, pr);
      botLogin = after?.user?.login;
    }
    // Response identity must be admitted by the same REST ownership boundary.
    if (provider !== 'gitea' && sticky?.user && !ownedGithubComment(sticky)) botLogin = undefined;
    await resolveOutdated({
      provider,
      token,
      repo,
      pr,
      findings: toInlineComments([...selected, ...deferred], { provider, style }),
      botLogin,
      mode: process.env.OCR_RESOLVE_OUTDATED || 'false',
    });
  } catch (error) {
    if (error.code === 'credential_refresh_failed') throw error;
    console.error('resolve_outdated skipped: thread discovery unavailable.');
  }

  await sendReport({
    repo,
    pr: Number(pr),
    status: data.status || 'success',
    tokens: data.summary?.total_tokens,
    elapsed: data.summary?.elapsed,
    findings: admitted.length,
    posted,
  });

  console.error(
    `posted ${posted}/${inline.length} inline comments; summary ${sticky ? 'updated' : 'created'}`,
  );
  if (publicationIncomplete) throw new Error('Review publication incomplete; findings retained in summary.');
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch(() => {
    console.error('post-review: publication failed.');
    process.exit(1);
  });
}
