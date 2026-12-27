// GitHub finding lifecycle and delivery. The owned sticky is authoritative;
// stable-ID markers on inline comments are receipts, never a second ledger.
import { apiRequest, githubComments } from './review-api.mjs';
import { ownedGithubComment, parseCheckpoint } from './comment-identity.mjs';
import { reviewCoverage, reportStatus } from './review-coverage.mjs';
import { readLifecycle, encodeLifecycle, planLifecycle, legacyFingerprint } from './review-lifecycle.mjs';

const SUMMARY = '<!-- ocr-summary -->';
const sha = value => typeof value === 'string' && /^[0-9a-f]{40}$/i.test(value);
const fault = code => Object.assign(new Error(`Review lifecycle: ${code}.`), { code });
const safe = value => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;')
  .replace(/>/g, '&gt;').replace(/[\r\n]/g, ' ').replace(/`/g, '&#96;').replace(/\|/g, '&#124;');
const positiveId = value => Number.isSafeInteger(value) && value > 0;

// Old unbound reports retain the legacy publisher. New native jobs supply the
// runtime-owned timestamp; missing proof must never overwrite an existing ledger.
export function lifecycleContext(data, env = process.env) {
  const input = data.manifest?.input;
  const head = env.OCR_REVIEWED_HEAD, base = env.OCR_BASE_SHA;
  const startedAt = Number(env.OCR_JOB_STARTED_AT);
  if (env.OCR_PUBLICATION_SERIALIZED !== '1' || !sha(head) || !sha(base) || env.HEAD_SHA !== head
      || !sha(env.OCR_FROM_SHA)
      || !['full', 'incremental', 'scoped'].includes(env.OCR_REVIEW_MODE)
      || !Number.isSafeInteger(startedAt) || startedAt <= 0) return null;
  if (env.OCR_REVIEW_MODE === 'scoped' && env.OCR_FROM_SHA !== env.OCR_FULL_FROM_SHA)
    throw fault('assessment_range_mismatch');
  if (input && (input.resolved_head !== head || input.resolved_base !== env.OCR_FROM_SHA)) throw fault('assessment_range_mismatch');
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(env.REPO || '')
      || !/^[1-9][0-9]*$/.test(env.PR_NUMBER || '')) throw fault('invalid_scope');
  const runId = data.manifest?.run_id || env.OCR_JOB_NAME;
  if (typeof runId !== 'string' || !runId || runId.length > 200) return null;
  return { repo: env.REPO, pr: Number(env.PR_NUMBER), head, base, runId, startedAt,
    policySha: /^[0-9a-f]{64}$/.test(env.OCR_REVIEW_POLICY_SHA || '') ? env.OCR_REVIEW_POLICY_SHA : null,
    from: env.OCR_FROM_SHA, mode: env.OCR_REVIEW_MODE,
    assessed: Boolean(input && data.manifest?.schema_version === 'ocr.run-manifest/v1') };
}

export async function discoverHistory(api, token, repo, pr, ownership = process.env) {
  const all = await githubComments(api, token, `/repos/${repo}/issues/${pr}/comments`);
  const reports = all.filter(c => ownedGithubComment(c, ownership)
    && String(c.body || '').split(/\r?\n/).includes(SUMMARY));
  // Validate every owned candidate, including malformed or future metadata;
  // an older legacy summary must not hide a damaged authoritative ledger.
  const candidates = reports.map(sticky => ({ sticky, ledger: readLifecycle(sticky.body, { repo, pr }) }));
  const modern = candidates.filter(candidate => candidate.ledger);
  if (modern.length > 1) throw fault('multiple_ledgers');
  const chosen = modern[0] || candidates.sort((a, b) => a.sticky.id - b.sticky.id)[0];
  const sticky = chosen?.sticky || null;
  if (sticky && !positiveId(sticky.id)) throw fault('invalid_report_identity');
  const ledger = chosen?.ledger || null;
  return { sticky, ledger };
}

const sourceLink = (context, finding) => {
  const file = finding.path.split('/').map(encodeURIComponent).join('/');
  const line = Number(finding.end_line ?? finding.start_line);
  return `/${context.repo}/blob/${context.head}/${file}${Number.isSafeInteger(line) && line > 0 ? '#L' + line : ''}`;
};

const commentReceipt = comment => ({ id: comment.id,
  ...(typeof comment.node_id === 'string' ? { nodeId: comment.node_id } : {}),
  ...(typeof comment.html_url === 'string' && /^https:\/\//.test(comment.html_url) ? { url: comment.html_url } : {}),
  ...(sha(comment.commit_id) ? { head: comment.commit_id } : {}),
  ...(typeof comment.path === 'string' ? { path: comment.path } : {}),
  ...(positiveId(comment.line ?? comment.original_line) ? { line: comment.line ?? comment.original_line } : {}),
});

const receiptIndex = comments => {
  const ids = new Map();
  for (const comment of comments) {
    const matches = [...String(comment.body || '').matchAll(/^<!-- ocr-issue: ([0-9a-f]{64}) -->$/gm)];
    if (!matches.length) continue;
    if (matches.length !== 1 || ids.has(matches[0][1])) throw fault('ambiguous_receipt');
    ids.set(matches[0][1], comment);
  }
  return ids;
};

/** Publish through the existing serialized worker. `format` owns presentation. */
export async function publishGithubLifecycle({ api, token, context, data, findings, style, format,
  checkpoint, round, nitsSummaryOnly }) {
  const { repo, pr } = context;
  const request = (path, options) => apiRequest(api, 'github', token, path, options);
  const checkHead = async () => {
    const pull = await request(`/repos/${repo}/pulls/${pr}`);
    if (!sha(pull?.head?.sha) || pull.head.sha !== context.head) throw fault('stale_head');
  };
  await checkHead();
  const history = await discoverHistory(api, token, repo, pr);
  const priorCheckpoint = parseCheckpoint(history.sticky?.body);
  let sticky = history.sticky;
  const roots = list => list.filter(c => ownedGithubComment(c) && !c.in_reply_to_id && positiveId(c.id));
  let comments = roots(await githubComments(api, token, `/repos/${repo}/pulls/${pr}/comments`));
  let receipts = receiptIndex(comments);
  if (!history.ledger && receipts.size) throw fault('lifecycle_history_missing');
  const coverage = reviewCoverage(data);
  const { repo: scopeRepo, pr: scopePr, head, base, runId, startedAt, policySha } = context;
  const plan = planLifecycle({ previous: history.ledger, findings: findings.admitted,
    context: { repo: scopeRepo, pr: scopePr, head, base, runId, startedAt, policySha },
    coveredPaths: [...coverage.coveredPaths],
    allowResolution: context.assessed && reportStatus(data) === 'Complete' && coverage.complete
      && (context.mode === 'full' || context.mode === 'scoped'),
    legacyComments: comments });
  const ledger = plan.ledger;
  const entries = new Map(ledger.items.map(item => [item.id, item]));
  const selected = new Set(findings.selected.map(legacyFingerprint));
  const selectedIds = new Set(plan.observations.filter(o => selected.has(legacyFingerprint(o.finding))).map(o => o.id));
  const failed = [];
  const warnings = [...plan.warnings];
  let posted = 0, updated = 0, suppressed = 0;
  const current = new Set(plan.observations.map(o => o.id));
  const inlineBody = entry => {
    const state = entry.state === 'resolved' ? 'Resolved by complete review'
      : entry.change === 'reopened' ? 'Reopened' : 'Open';
    const observed = entry.state === 'resolved' ? entry.resolvedAt : entry.lastSeen;
    return `${format.finding(entry.finding)}\n\n**Finding status: ${state}.**`
      + ` Last assessed at \`${safe(observed || 'unknown')}\`.`
      + `\nLatest reviewed location (original thread anchor retained): [\`${safe(entry.finding.path)}:${safe(entry.finding.end_line ?? entry.finding.start_line ?? '?')}\`](${sourceLink(context, entry.finding)}).`
      + '\nReview evidence only; execution of a fix is not demonstrated.'
      + `\n\n<!-- ocr-issue: ${entry.id} -->`;
  };
  const reconcileReceipts = () => {
    receipts = receiptIndex(comments);
    for (const entry of ledger.items) {
      const receipt = receipts.get(entry.id) || (entry.comment && comments.find(c => c.id === entry.comment.id));
      if (receipt) {
        const marker = /^<!-- ocr-issue: ([0-9a-f]{64}) -->$/m.exec(receipt.body || '')?.[1];
        if ((marker && marker !== entry.id) || receipt.path !== (entry.comment?.path || entry.finding.path)) throw fault('receipt_identity_mismatch');
        entry.comment = commentReceipt(receipt); entry.delivery = 'confirmed';
      } else if (entry.comment) throw fault('finding_receipt_missing');
    }
  };
  reconcileReceipts();
  const cumulative = () => {
    const counts = Object.fromEntries(['new', 'updated', 'reopened', 'resolved', 'not-rechecked'].map(k => [k, 0]));
    for (const entry of ledger.items) if (Object.hasOwn(counts, entry.change)) counts[entry.change]++;
    const lines = ['', '#### Finding history', '',
      `${ledger.items.filter(x => x.state === 'open').length} open · ${ledger.items.filter(x => x.state === 'resolved').length} resolved by review`,
      `${counts.new} new · ${counts.updated} updated · ${counts.reopened} reopened · ${counts['not-rechecked']} not rechecked.`, '',
      'Resolved means no longer reported in a complete full review of that file under the same review policy; it is not executed fix verification.', '',
      '| Finding | Status | Last observed |', '| --- | --- | --- |'];
    for (const entry of ledger.items) {
      const link = entry.comment ? `/${repo}/pull/${pr}#discussion_r${entry.comment.id}` : sourceLink(context, entry.finding);
      const label = `${safe(entry.finding.path)}:${safe(entry.finding.end_line ?? entry.finding.start_line ?? '?')}`;
      lines.push(`| [\`${label}\`](${link}) · ${safe(entry.finding.content || entry.finding.message || '').slice(0, 240)} | ${safe(entry.change)}${entry.change === 'not-rechecked' ? ' (previously ' + entry.state + ')' : ''} | \`${safe(entry.lastSeen || 'unknown').slice(0, 12)}\` |`);
    }
    const historical = ledger.items.filter(entry => !entry.comment && !current.has(entry.id));
    if (historical.length) {
      lines.push('', '<details><summary>Earlier findings retained without an inline thread</summary>', '');
      for (const entry of historical) lines.push(`##### \`${safe(entry.finding.path)}\` · ${safe(entry.change)}`, '', format.finding(entry.finding), '');
      lines.push('</details>');
    }
    return lines.join('\n');
  };
  const render = final => {
    ledger.phase = final && !failed.length && !warnings.length ? 'published' : 'publishing';
    const operational = final ? warnings : [...warnings, { code: 'publication_in_progress', message: 'Finding updates are being reconciled; this publication is not complete.' }];
    const body = format.summary({ data, admitted: findings.admitted, posted, total: findings.admitted.length,
      suppressed, excluded: findings.excluded, duplicates: findings.duplicates, failed,
      deferred: findings.deferred, checkpoint: final && !failed.length && !warnings.length ? checkpoint : null,
      retainedCheckpoint: priorCheckpoint, retainedDeepCheckpoint: parseCheckpoint(history.sticky?.body, 'deep'),
      round, nitsSummaryOnly, context: format.context, publicationWarnings: operational, style })
      + cumulative() + '\n\n' + encodeLifecycle(ledger);
    if (body.length > 65536) throw fault('report_exceeds_github_limit');
    return body;
  };
  const save = async final => {
    await checkHead();
    const latest = await discoverHistory(api, token, repo, pr);
    if (latest.ledger && (latest.ledger.run.startedAt > context.startedAt
        || latest.ledger.run.startedAt === context.startedAt && latest.ledger.run.id !== context.runId)) throw fault('stale_generation');
    if (sticky && latest.sticky?.id !== sticky.id) throw fault('report_identity_changed');
    sticky = latest.sticky;
    const body = render(final);
    try {
      if (sticky) await request(`/repos/${repo}/issues/comments/${sticky.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body }) });
      else await request(`/repos/${repo}/issues/${pr}/comments`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body }) });
    } catch (error) {
      if (error.code === 'credential_refresh_failed') throw error;
      // A successful read-back can reconcile a committed write whose response died.
    }
    const saved = await discoverHistory(api, token, repo, pr);
    if (!saved.sticky || saved.sticky.body !== body) throw fault('report_write_uncertain');
    sticky = saved.sticky;
  };
  // First persist the logical identities and delivery intent. A crashed create
  // can then be recovered by its remote receipt without another POST.
  await save(false);
  for (const entry of ledger.items) {
    const existing = receipts.get(entry.id) || (entry.comment && comments.find(c => c.id === entry.comment.id));
    if (!existing || !(current.has(entry.id) || entry.change === 'resolved')) continue;
    if (current.has(entry.id) && selectedIds.has(entry.id)) suppressed++;
    const body = inlineBody(entry);
    if (body === existing.body) continue;
    await checkHead();
    try {
      await request(`/repos/${repo}/pulls/comments/${existing.id}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body }) });
      updated++;
    } catch (error) {
      if (error.code === 'credential_refresh_failed') throw error;
      warnings.push({ code: 'finding_update_uncertain', message: 'An existing finding update could not be confirmed. Its original thread was retained.' });
      if (current.has(entry.id) && selectedIds.has(entry.id)) {
        suppressed--;
        failed.push({ path: entry.finding.path, line: entry.finding.end_line ?? entry.finding.start_line, body });
      }
    }
  }
  const pending = [];
  for (const o of plan.observations) {
    const entry = entries.get(o.id);
    if (entry.comment || !selectedIds.has(o.id)) continue;
    const inline = format.inline(entry.finding)[0];
    if (!inline || entry.delivery === 'uncertain') {
      failed.push({ path: entry.finding.path, line: entry.finding.end_line ?? entry.finding.start_line, body: inlineBody(entry) });
      if (entry.delivery === 'uncertain') warnings.push({ code: 'publication_uncertain', message: 'An earlier create has no confirmed receipt; it was not replayed.' });
      else entry.delivery = 'unplaced';
      continue;
    }
    pending.push({ entry, inline: { ...inline, body: inlineBody(entry) } });
  }
  const submit = async batch => {
    for (const { entry } of batch) entry.delivery = 'uncertain';
    await save(false);
    let status;
    try {
      await checkHead();
      const response = await request(`/repos/${repo}/pulls/${pr}/reviews`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ commit_id: context.head, event: 'COMMENT', body: '', comments: batch.map(x => x.inline) }) });
      if (!positiveId(response?.id)) throw fault('invalid_create_response');
    } catch (error) {
      if (error.code === 'credential_refresh_failed' || ['stale_head', 'stale_generation'].includes(error.code)) throw error;
      status = error.status;
    }
    if ([400, 422].includes(status)) {
      for (const { entry } of batch) entry.delivery = 'pending';
      if (batch.length > 1) {
        for (let i = 0; i < batch.length; i++) {
          await submit([batch[i]]);
          if (warnings.some(w => w.code === 'publication_uncertain')) {
            for (const item of batch.slice(i + 1)) { item.entry.delivery = 'pending'; failed.push(item.inline); }
            break;
          }
        }
        return;
      }
      batch[0].entry.delivery = 'unplaced'; failed.push(batch[0].inline); return;
    }
    try {
      comments = roots(await githubComments(api, token, `/repos/${repo}/pulls/${pr}/comments`));
      reconcileReceipts();
    } catch (error) {
      if (error.code === 'credential_refresh_failed') throw error;
    }
    for (const { entry, inline } of batch) {
      if (entry.comment) posted++;
      else { failed.push(inline); warnings.push({ code: 'publication_uncertain', message: 'New finding publication lacks a confirmed receipt; no automatic replay was attempted.' }); }
    }
  };
  for (let i = 0; i < pending.length; i += 50) {
    await submit(pending.slice(i, i + 50));
    if (warnings.some(w => w.code === 'publication_uncertain')) {
      for (const item of pending.slice(i + 50)) { item.entry.delivery = 'pending'; failed.push(item.inline); }
      break;
    }
  }
  // A routing change, absent observation or retry must not hide an uncertain
  // earlier create. Only its authenticated remote receipt clears uncertainty.
  if (ledger.items.some(entry => entry.delivery === 'uncertain')
      && !warnings.some(w => w.code === 'publication_uncertain')) {
    warnings.push({ code: 'publication_uncertain', message: 'An earlier finding create still has no confirmed receipt; publication remains incomplete.' });
  }
  await save(true);
  if (failed.length || warnings.length) throw fault('publication_incomplete');
  return { posted, updated, suppressed, sticky, ledger };
}
