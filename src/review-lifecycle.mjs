// Scoped lifecycle metadata and private snapshots. The caller owns App authentication, coverage
// admission, transport receipts, and publishing/published intent persistence.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { deflateRawSync, inflateRawSync } from 'node:zlib';

/** @typedef {{path:string,start_line?:number,end_line?:number,severity?:string,category?:string,
 * existing_code?:string,content?:string,suggestion_code?:string,demoted_from?:string}} NativeFinding */
/** @typedef {NativeFinding & {ocrId?:string}} FindingInput */
/** @typedef {'new'|'open'|'updated'|'resolved'|'reopened'|'not-rechecked'} Change */
/** @typedef {'none'|'pending'|'uncertain'|'confirmed'|'unplaced'} Delivery */
/** @typedef {{id:number,nodeId?:string,url?:string,head?:string,path?:string,line?:number}} CommentReceipt */
/** @typedef {{id:string,key:string,finding:NativeFinding,state:'open'|'resolved',firstSeen:string|null,
 * lastSeen:string|null,resolvedAt:string|null,reopened:number,lastRun:string,change:Change,
 * assessmentKey?:string|null,delivery:Delivery,comment:CommentReceipt|null}} LifecycleItem */
/** @typedef {{id:string,head:string,base:string,startedAt:number,policySha:string|null}} LifecycleRun */
/** @typedef {{schema:'ocr.finding-lifecycle/v1',repo:string,pr:number,phase:'publishing'|'published',
 * run:LifecycleRun,items:LifecycleItem[]}} LifecycleLedger */
/** @typedef {{repo:string,pr:number,head:string,base:string,runId:string,startedAt:number,policySha:string|null}} LifecycleContext */
/** @typedef {{id:number,path:string,body:string,commit_id?:string,original_commit_id?:string,
 * line?:number,start_line?:number,node_id?:string,html_url?:string,in_reply_to_id?:number}} LegacyComment */
/** @typedef {{id:string,finding:NativeFinding,change:Change,untrusted?:boolean}} Observation */
/** @typedef {{code:string,message:string}} LifecycleWarning */
/** @typedef {{previous?:LifecycleLedger|null,findings:FindingInput[],context:LifecycleContext,
 * coveredPaths:ReadonlySet<string>|readonly string[],allowResolution:boolean,legacyComments?:LegacyComment[]}} PlanInput */
/** @typedef {{ledger:LifecycleLedger,observations:Observation[],warnings:LifecycleWarning[]}} LifecyclePlan */

const SCHEMA = 'ocr.finding-lifecycle/v1';
const MAX_JSON_BYTES = 2 * 1024 * 1024;
const MAX_MARKER_CHARS = 60000;
const SHA = /^[a-f0-9]{40}$/i;
const HASH = /^[a-f0-9]{64}$/i;
const FIELDS = ['path', 'start_line', 'end_line', 'severity', 'category', 'existing_code',
  'content', 'suggestion_code', 'demoted_from'];
const CHANGES = ['new', 'open', 'updated', 'resolved', 'reopened', 'not-rechecked'];
const DELIVERIES = ['none', 'pending', 'uncertain', 'confirmed', 'unplaced'];
const MESSAGES = {
  invalid_lifecycle_input: 'Lifecycle input was invalid.',
  invalid_lifecycle_schema: 'Lifecycle metadata did not match its schema.',
  invalid_lifecycle_marker: 'Lifecycle marker was invalid.',
  duplicate_lifecycle_marker: 'Multiple lifecycle markers were present.',
  unsupported_lifecycle_version: 'Lifecycle marker version was unsupported.',
  invalid_lifecycle_payload: 'Lifecycle payload was invalid.',
  lifecycle_scope_mismatch: 'Lifecycle metadata belonged to another review.',
  lifecycle_too_large: 'Lifecycle metadata exceeded its size limit.',
  stale_generation: 'Lifecycle generation was stale or inconsistent.',
};
class LifecycleError extends Error {
  constructor(code) { super(MESSAGES[code]); this.code = code; }
}
const fail = code => { throw new LifecycleError(code); };
const requireValue = (value, code) => { if (!value) fail(code); };
const protectedCall = (fn, code) => {
  try { return fn(); }
  catch (error) { if (error instanceof LifecycleError) throw error; fail(code); }
};
const plain = value => value !== null && typeof value === 'object'
  && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const keys = (value, required, optional = []) => plain(value)
  && required.every(key => Object.hasOwn(value, key))
  && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
const positive = value => Number.isSafeInteger(value) && value > 0;
const nonempty = value => typeof value === 'string' && value.length > 0;
const validSha = value => typeof value === 'string' && SHA.test(value);
const validHash = value => typeof value === 'string' && HASH.test(value);
const sameSha = (a, b) => typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase();
const scopeValid = value => plain(value) && typeof value.repo === 'string'
  && /^[a-z0-9_.-]+\/[a-z0-9_.-]+$/i.test(value.repo)
  && !value.repo.split('/').some(part => part === '.' || part === '..') && positive(value.pr);
const hash = value => createHash('sha256').update(value).digest('hex');
const findingParts = finding => [
  finding.path, String(finding.category || '').trim().toLowerCase(),
  String(finding.existing_code || '').trim(), String(finding.content || finding.message || '').trim(),
];
const findingKey = finding => JSON.stringify(findingParts(finding));
const evidenceKey = finding => {
  const parts = findingParts(finding);
  return parts[2] ? JSON.stringify(parts.slice(0, 3)) : null;
};
const rootKey = finding => hash(findingKey(finding));
const scopedId = (context, key, ...domain) => hash(JSON.stringify([context.repo, context.pr, key, ...domain]));
const safeUrl = value => {
  if (!nonempty(value) || /[\x00-\x20\x7f]/.test(value)) return false;
  try { const url = new URL(value); return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password; }
  catch { return false; }
};

function findingValid(finding) {
  return keys(finding, ['path'], FIELDS.slice(1)) && nonempty(finding.path)
    && FIELDS.slice(1).every(field => !Object.hasOwn(finding, field)
      || (field.endsWith('_line') ? positive(finding[field]) : typeof finding[field] === 'string'))
    && !(finding.start_line && finding.end_line && finding.start_line > finding.end_line);
}

function receiptValid(receipt) {
  return receipt === null || (keys(receipt, ['id'], ['nodeId', 'url', 'head', 'path', 'line'])
    && positive(receipt.id)
    && (!Object.hasOwn(receipt, 'nodeId') || nonempty(receipt.nodeId))
    && (!Object.hasOwn(receipt, 'url') || safeUrl(receipt.url))
    && (!Object.hasOwn(receipt, 'head') || validSha(receipt.head))
    && (!Object.hasOwn(receipt, 'path') || nonempty(receipt.path))
    && (!Object.hasOwn(receipt, 'line') || positive(receipt.line)));
}

function validateLedger(ledger) {
  const code = 'invalid_lifecycle_schema';
  requireValue(keys(ledger, ['schema', 'repo', 'pr', 'phase', 'run', 'items'])
    && ledger.schema === SCHEMA && scopeValid(ledger)
    && ['publishing', 'published'].includes(ledger.phase)
    && keys(ledger.run, ['id', 'head', 'base', 'startedAt', 'policySha'])
    && nonempty(ledger.run.id) && validSha(ledger.run.head) && validSha(ledger.run.base)
    && positive(ledger.run.startedAt) && (ledger.run.policySha === null || validHash(ledger.run.policySha))
    && Array.isArray(ledger.items), code);
  const ids = new Set(), comments = new Set();
  for (const item of ledger.items) {
    requireValue(keys(item, ['id', 'key', 'finding', 'state', 'firstSeen', 'lastSeen', 'resolvedAt',
      'reopened', 'lastRun', 'change', 'delivery', 'comment'], ['assessmentKey'])
      && (!Object.hasOwn(item, 'assessmentKey') || item.assessmentKey === null || validHash(item.assessmentKey))
      && validHash(item.id) && validHash(item.key) && findingValid(item.finding)
      && item.key.toLowerCase() === rootKey(item.finding)
      && ['open', 'resolved'].includes(item.state)
      && [item.firstSeen, item.lastSeen, item.resolvedAt].every(value => value === null || validSha(value))
      && (item.state === 'open' ? item.resolvedAt === null : validSha(item.resolvedAt))
      && Number.isSafeInteger(item.reopened) && item.reopened >= 0 && typeof item.lastRun === 'string'
      && CHANGES.includes(item.change) && DELIVERIES.includes(item.delivery) && receiptValid(item.comment), code);
    requireValue(!ids.has(item.id.toLowerCase()) && (!item.comment || !comments.has(item.comment.id)), code);
    ids.add(item.id.toLowerCase());
    if (item.comment) comments.add(item.comment.id);
  }
}

/** Exact compatibility with the historical publisher, including message fallback.
 * @param {NativeFinding & {message?:string}} finding @returns {string} */
export function legacyFingerprint(finding) {
  return protectedCall(() => {
    requireValue(plain(finding), 'invalid_lifecycle_input');
    return hash(JSON.stringify([findingKey(finding), String(finding.severity || '').toLowerCase()]));
  }, 'invalid_lifecycle_input');
}

export const lifecycleLeaf = (repo, pr) => 'state/findings-' + hash(JSON.stringify([repo.toLowerCase(), Number(pr)]));

function readSnapshot(dir, digest) {
  requireValue(dir && path.isAbsolute(dir), 'invalid_lifecycle_payload');
  const fd = fs.openSync(path.join(dir, digest), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const stat = fs.fstatSync(fd);
    requireValue(stat.isFile() && stat.size <= MAX_JSON_BYTES, 'invalid_lifecycle_payload');
    const bytes = Buffer.alloc(stat.size);
    requireValue(fs.readSync(fd, bytes) === bytes.length && hash(bytes) === digest, 'invalid_lifecycle_payload');
    return JSON.parse(bytes.toString('utf8'));
  } finally { fs.closeSync(fd); }
}

/** Parse only caller-authenticated summary text; this function does not grant App ownership.
 * @param {string} body @param {{repo:string,pr:number}} scope @returns {LifecycleLedger|null} */
export function readLifecycle(body, scope, dir = process.env.OCR_LIFECYCLE_DIR) {
  return protectedCall(() => {
    requireValue(typeof body === 'string' && scopeValid(scope), 'invalid_lifecycle_input');
    const mentions = [...body.matchAll(/<!--\s*ocr-lifecycle\b/gi)];
    if (!mentions.length) return null;
    requireValue(mentions.length === 1, 'duplicate_lifecycle_marker');
    const line = body.split(/\r?\n/).find(value => /<!--\s*ocr-lifecycle\b/i.test(value));
    requireValue(line.length <= MAX_MARKER_CHARS, 'lifecycle_too_large');
    const version = /<!-- ocr-lifecycle:(v[^\s]+) /.exec(line)?.[1];
    const ref = /^<!-- ocr-lifecycle:v2 sha256=([a-f0-9]{64}) -->$/.exec(line);
    if (ref) {
      const ledger = readSnapshot(dir, ref[1]);
      validateLedger(ledger);
      requireValue(ledger.repo === scope.repo && ledger.pr === scope.pr, 'lifecycle_scope_mismatch');
      return ledger;
    }
    if (version && version !== 'v1') fail('unsupported_lifecycle_version');
    const match = /^<!-- ocr-lifecycle:v1 ([A-Za-z0-9_-]+) -->$/.exec(line);
    requireValue(match, 'invalid_lifecycle_marker');
    let ledger;
    try {
      const compressed = Buffer.from(match[1], 'base64url');
      requireValue(compressed.toString('base64url') === match[1], 'invalid_lifecycle_payload');
      const decoded = inflateRawSync(compressed, { maxOutputLength: MAX_JSON_BYTES, info: true });
      requireValue(decoded.engine.bytesWritten === compressed.length, 'invalid_lifecycle_payload');
      ledger = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(decoded.buffer));
    } catch (error) {
      if (error instanceof LifecycleError) throw error;
      fail(error?.code === 'ERR_BUFFER_TOO_LARGE' ? 'lifecycle_too_large' : 'invalid_lifecycle_payload');
    }
    validateLedger(ledger);
    requireValue(ledger.repo === scope.repo && ledger.pr === scope.pr, 'lifecycle_scope_mismatch');
    return ledger;
  }, 'invalid_lifecycle_payload');
}

/** @param {LifecycleLedger} ledger @returns {string} */
export function encodeLifecycle(ledger, dir = process.env.OCR_LIFECYCLE_DIR) {
  return protectedCall(() => {
    validateLedger(ledger);
    const json = Buffer.from(JSON.stringify(ledger), 'utf8');
    requireValue(json.length <= MAX_JSON_BYTES, 'lifecycle_too_large');
    if (dir) {
      requireValue(path.isAbsolute(dir), 'invalid_lifecycle_input');
      const digest = hash(json);
      const tmp = path.join(dir, randomUUID());
      const fd = fs.openSync(tmp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, json);
        fs.fsyncSync(fd);
        fs.renameSync(tmp, path.join(dir, digest));
      } finally {
        fs.closeSync(fd);
        fs.rmSync(tmp, { force: true });
      }
      const parent = fs.openSync(dir, 'r');
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
      readSnapshot(dir, digest);
      return '<!-- ocr-lifecycle:v2 sha256=' + digest + ' -->';
    }
    const marker = '<!-- ocr-lifecycle:v1 ' + deflateRawSync(json).toString('base64url') + ' -->';
    requireValue(marker.length <= MAX_MARKER_CHARS, 'lifecycle_too_large');
    return marker;
  }, 'invalid_lifecycle_schema');
}

const WARNING_MESSAGES = {
  invalid_reference: 'A finding reference was invalid; absence resolution was withheld.',
  unknown_reference: 'A finding reference was unknown; absence resolution was withheld.',
  cross_path_reference: 'A finding reference crossed paths; absence resolution was withheld.',
  ambiguous_reference: 'Conflicting finding references were kept separate; absence resolution was withheld.',
  ambiguous_match: 'Historical finding identity was ambiguous; absence resolution was withheld.',
  invalid_legacy_comment: 'A malformed historical finding comment was not imported.',
};

// Undo only publisher-owned escapes, in reverse order. Decode ampersands
// last so a literal entity in model text survives the round trip.
const decodeProse = text => text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&');
const decodeInline = text => decodeProse(text.replaceAll('&#96;', '`').replaceAll('&#124;', '|'));

function importLegacy(ledger, comments, context, warn) {
  const matches = [];
  const seen = new Map();
  for (const comment of comments) {
    if (!plain(comment) || comment.in_reply_to_id != null) continue;
    if (typeof comment.body !== 'string') continue;
    // Modern receipt reconciliation belongs to the publisher, including late
    // receipts whose ledger item still has comment:null after an uncertain POST.
    if (/<!--\s*ocr-issue\b/i.test(comment.body)) continue;
    const mentions = [...comment.body.matchAll(/<!--\s*ocr-finding\b/gi)];
    if (!mentions.length) continue;
    const body = comment.body.replace(/\r\n/g, '\n');
    const marker = /^<!-- ocr-finding: ([a-f0-9]{64}) -->$/m.exec(body);
    if (mentions.length !== 1 || !marker || !positive(comment.id) || !nonempty(comment.path)) {
      warn('invalid_legacy_comment'); continue;
    }
    const signature = JSON.stringify([comment.path, body, comment.commit_id, comment.original_commit_id]);
    if (seen.has(comment.id)) {
      if (seen.get(comment.id) !== signature) {
        warn('ambiguous_match');
        for (let index = matches.length - 1; index >= 0; index--) {
          if (matches[index].item.comment?.id === comment.id) matches.splice(index, 1);
        }
      }
      continue;
    }
    seen.set(comment.id, signature);
    const legacyId = hash(JSON.stringify([context.repo, context.pr, 'legacy', comment.id]));
    let item = ledger.items.find(value => value.comment?.id === comment.id || value.id === legacyId);
    if (!item) {
      const provenance = validSha(comment.commit_id) ? comment.commit_id
        : validSha(comment.original_commit_id) ? comment.original_commit_id : null;
      // Undo one publisher encoding layer. Never interpret arbitrary HTML entities.
      let prose = body.replace(marker[0], '').trim();
      const extended = prose.endsWith('_Evidence: model analysis; execution not demonstrated._');
      if (extended) prose = prose.replace(/\n\n_Evidence: model analysis; execution not demonstrated\._$/, '');
      const finding = { path: comment.path };
      const label = /^(Critical|High|Medium|Low|Unknown severity)(?: · ([^\n]*?))? — /.exec(prose);
      if (extended && label) {
        prose = prose.slice(label[0].length);
        if (label[1] !== 'Unknown severity') finding.severity = label[1].toLowerCase();
        if (label[2]) finding.category = decodeInline(label[2]);
      } else if (/^(Important|Nit) — /.test(prose)) {
        finding.severity = prose.startsWith('Important') ? 'high' : 'low';
        prose = prose.replace(/^(Important|Nit) — /, '');
      }
      const demotion = extended && /\n\nOriginal severity: (high|critical) \(configured rubric\)\.$/i.exec(prose);
      if (demotion) {
        finding.demoted_from = demotion[1];
        prose = prose.slice(0, demotion.index);
      }
      const suggestion = /\n\n(`{3,})suggestion\n([\s\S]*)\n\1$/.exec(prose);
      if (suggestion) {
        finding.suggestion_code = suggestion[2];
        prose = prose.slice(0, suggestion.index);
      }
      const evidence = extended && /\n\n\*\*Code evidence\*\*\n\n(`{3,})\n([\s\S]*)\n\1$/.exec(prose);
      if (evidence) {
        finding.existing_code = evidence[2];
        prose = prose.slice(0, evidence.index);
      }
      finding.content = decodeProse(prose);
      if (positive(comment.line)) {
        finding.start_line = positive(comment.start_line) && comment.start_line <= comment.line ? comment.start_line : comment.line;
        finding.end_line = comment.line;
      } else if (positive(comment.start_line)) finding.start_line = comment.start_line;
      const receipt = { id: comment.id, path: comment.path };
      if (positive(comment.line)) receipt.line = comment.line;
      if (provenance) receipt.head = provenance;
      if (nonempty(comment.node_id)) receipt.nodeId = comment.node_id;
      if (safeUrl(comment.html_url)) receipt.url = comment.html_url;
      item = { id: legacyId, key: rootKey(finding), finding, state: 'open',
        firstSeen: provenance, lastSeen: provenance, resolvedAt: null, reopened: 0, lastRun: '',
        change: 'not-rechecked', delivery: 'confirmed', comment: receipt };
      ledger.items.push(item);
    }
    matches.push({ fingerprint: marker[1], path: comment.path, item });
  }
  return matches;
}

/** Pure planning: coverage and reference provenance must already be admitted by the caller.
 * ocrId is transient. Legacy comments MUST be filtered through App ownership first.
 * @param {PlanInput} input @returns {LifecyclePlan} */
export function planLifecycle(input) {
  return protectedCall(() => {
    const code = 'invalid_lifecycle_input';
    requireValue(plain(input), code);
    const { previous = null, findings, context, coveredPaths, allowResolution, legacyComments = [] } = input;
    requireValue(keys(context, ['repo', 'pr', 'head', 'base', 'runId', 'startedAt', 'policySha'])
      && scopeValid(context) && validSha(context.head) && validSha(context.base)
      && nonempty(context.runId) && positive(context.startedAt) && (context.policySha === null || validHash(context.policySha))
      && Array.isArray(findings) && Array.isArray(legacyComments) && typeof allowResolution === 'boolean'
      && (coveredPaths instanceof Set || Array.isArray(coveredPaths)), code);
    requireValue([...coveredPaths].every(nonempty), code);
    if (previous !== null) {
      validateLedger(previous);
      requireValue(previous.repo === context.repo && previous.pr === context.pr, 'lifecycle_scope_mismatch');
      const sameRun = previous.run.id === context.runId;
      requireValue(context.startedAt >= previous.run.startedAt
        && (context.startedAt !== previous.run.startedAt || sameRun)
        && (!sameRun || (context.startedAt === previous.run.startedAt
          && sameSha(previous.run.head, context.head) && sameSha(previous.run.base, context.base)
          && (previous.run.policySha === null && context.policySha === null
            || sameSha(previous.run.policySha, context.policySha)))), 'stale_generation');
    }
    const ledger = previous ? structuredClone(previous)
      : { schema: SCHEMA, repo: context.repo, pr: context.pr, phase: 'published', run: null, items: [] };
    const warnings = [], warningCodes = new Set();
    let unsafeReferences = false;
    const warn = warningCode => {
      if (warningCode !== 'invalid_legacy_comment') unsafeReferences = true;
      if (!warningCodes.has(warningCode)) {
        warningCodes.add(warningCode);
        warnings.push({ code: warningCode, message: WARNING_MESSAGES[warningCode] });
      }
    };
    // Interleaved depths can have different policy and base identities. Preserve
    // the last actual assessment even across runs that never touched its path.
    const keyFor = run => run.policySha && hash(JSON.stringify([run.base.toLowerCase(), run.policySha.toLowerCase()]));
    const assessmentKey = keyFor(context);
    for (const item of ledger.items) {
      if (item.lastRun === previous.run.id) {
        const priorKey = keyFor(previous.run);
        if (!Object.hasOwn(item, 'assessmentKey')) item.assessmentKey = priorKey;
        else if (item.assessmentKey !== priorKey) item.assessmentKey = null;
      }
    }
    const legacy = importLegacy(ledger, legacyComments, context, warn);
    const byId = new Map(ledger.items.map(item => [item.id.toLowerCase(), item]));
    const blocked = new Set(), claims = new Map();
    const inputs = findings.map(input => {
      requireValue(plain(input), code);
      const finding = Object.fromEntries(FIELDS.filter(field => input[field] !== undefined).map(field => [field, input[field]]));
      requireValue(findingValid(finding), code);
      const value = { finding, key: rootKey(finding), signature: JSON.stringify(finding),
        hasReference: input.ocrId !== undefined, forceStrict: false, target: null };
      if (input.ocrId !== undefined) {
        if (!validHash(input.ocrId)) { warn('invalid_reference'); value.forceStrict = true; }
        else {
          const id = input.ocrId.toLowerCase(), target = byId.get(id);
          if (!target) { warn('unknown_reference'); value.forceStrict = true; }
          else {
            const group = claims.get(id) || new Set(); group.add(value.signature); claims.set(id, group);
            if (target.finding.path !== finding.path) {
              warn('cross_path_reference'); value.forceStrict = true; blocked.add(id);
            } else value.target = target;
          }
        }
      }
      return value;
    });
    for (const [id, group] of claims) if (group.size > 1) { blocked.add(id); warn('ambiguous_reference'); }
    const observations = new Map(), observed = new Set();
    for (const input of inputs) {
      let item = input.target;
      if (item && blocked.has(item.id.toLowerCase())) { item = null; input.forceStrict = true; }
      if (!item) {
        const strict = ledger.items.filter(candidate => candidate.key === input.key && !blocked.has(candidate.id.toLowerCase()));
        if (strict.length === 1 && (!input.forceStrict || !claims.has(strict[0].id.toLowerCase()))) item = strict[0];
        else if (strict.length > 1) { warn('ambiguous_match'); input.forceStrict = true; }
        if (!item && !input.forceStrict) {
          const fingerprints = new Set(['critical', 'high', 'medium', 'low', '',
            input.finding.severity, input.finding.demoted_from].map(severity => legacyFingerprint({ ...input.finding, severity })));
          const candidates = [...new Set(legacy.filter(candidate => candidate.path === input.finding.path
            && candidate.item.finding.path === input.finding.path
            && fingerprints.has(candidate.fingerprint) && !blocked.has(candidate.item.id.toLowerCase())).map(candidate => candidate.item))];
          if (candidates.length === 1) item = candidates[0];
          else if (candidates.length > 1) { warn('ambiguous_match'); input.forceStrict = true; }
        }
      }
      if (!item) {
        let id = scopedId(context, input.key), existing = byId.get(id);
        // Conflicting references cannot overwrite an identity retained as not-rechecked.
        // Domain separation is deterministic and depends only on this scoped cause.
        let collision = 0;
        while (blocked.has(id) || (existing && input.forceStrict && existing.lastRun !== context.runId && collision === 0)) {
          id = scopedId(context, input.key, 'reference-conflict', collision++); existing = byId.get(id);
        }
        item = existing;
        if (!item) {
          item = { id, key: input.key, finding: structuredClone(input.finding), state: 'open',
            firstSeen: context.head, lastSeen: context.head, resolvedAt: null, reopened: 0,
            lastRun: context.runId, change: 'new', delivery: 'none', comment: null };
          ledger.items.push(item); byId.set(id, item);
        }
      }
      const alreadyThisRun = item.lastRun === context.runId;
      if (!alreadyThisRun) {
        if (item.state === 'resolved') { item.reopened += 1; item.change = 'reopened'; }
        else item.change = JSON.stringify(item.finding) === input.signature ? 'open' : 'updated';
      }
      item.finding = structuredClone(input.finding); item.key = input.key;
      item.assessmentKey = assessmentKey;
      item.state = 'open'; item.resolvedAt = null; item.lastSeen = context.head; item.lastRun = context.runId;
      observed.add(item.id);
      observations.set(item.id, { id: item.id, finding: structuredClone(input.finding), change: item.change,
        ...(input.forceStrict && { untrusted: true }) });
    }
    // Compare only unobserved history, after all current observations are known.
    // Shared evidence is a reason to withhold closure, never authority to merge.
    const unobservedEvidence = new Set((previous?.items || []).filter(item => !observed.has(item.id))
      .map(item => evidenceKey(item.finding)).filter(Boolean));
    if (inputs.some(input => !input.hasReference && unobservedEvidence.has(evidenceKey(input.finding)))) warn('ambiguous_match');
    const assessed = new Set(coveredPaths);
    const canAssess = allowResolution && assessmentKey && !unsafeReferences;
    for (const item of ledger.items) {
      if (observed.has(item.id) || item.lastRun === context.runId) continue;
      item.change = 'not-rechecked';
      if (!canAssess || item.state !== 'open' || !assessed.has(item.finding.path)) continue;
      if (item.lastRun === '' && !Object.hasOwn(item, 'assessmentKey')) {
        // Legacy roots have no policy provenance. Establish a baseline without
        // inventing a sighting or closing on the first covered absence.
        item.assessmentKey = assessmentKey;
        item.lastRun = context.runId;
      } else if (previous && item.assessmentKey === assessmentKey) {
        item.state = 'resolved'; item.resolvedAt = context.head; item.change = 'resolved'; item.lastRun = context.runId;
      }
    }
    ledger.phase = 'published';
    ledger.run = { id: context.runId, head: context.head, base: context.base, startedAt: context.startedAt, policySha: context.policySha };
    validateLedger(ledger);
    return { ledger, observations: [...observations.values()], warnings };
  }, 'invalid_lifecycle_input');
}
