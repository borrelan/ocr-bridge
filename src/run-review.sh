#!/usr/bin/env bash
# OpenCodeReview review job entrypoint.
#
# Expects: GIT_TOKEN, REPO, PR_NUMBER, BASE_REF, HEAD_SHA,
#          OCR_LLM_URL, OCR_LLM_MODEL, OCR_LLM_TOKEN.
# Optional: OCR_USE_ANTHROPIC, OCR_LLM_PROTOCOL, OCR_LLM_EXTRA_BODY,
#           OCR_LLM_TIMEOUT, OCR_CONCURRENCY, OCR_LANGUAGE, OCR_BACKGROUND,
#           OCR_EFFORT, OCR_TASK_TIMEOUT, OCR_MAX_TOKENS_BUDGET, OCR_MAX_TOKENS,
#           OCR_MAX_TOOLS, OCR_EXCLUDE, OCR_ROUTE_SEVERITY_BELOW, OCR_ROUTE_CATEGORIES,
#           OCR_ANALYSIS, OCR_ANALYSIS_MAX_TOKENS_BUDGET,
#           OCR_RESOLVE_OUTDATED, OCR_CHECKPOINT, CHECKPOINT_SHA, CHECKPOINT_BASE_SHA, CHECKPOINT_POLICY_SHA,
#           OCR_SKIP_UNCHANGED_REBASE, OCR_SEVERITY_RUBRIC, OCR_NITS_FIRST_ROUND_ONLY,
#           OCR_DEMOTE_UNQUOTED_IMPORTANT, OCR_TMPDIR, OCR_WORKDIR, OCR_POSTER.
set -Eeuo pipefail

log() { printf '[ocr-job] %s\n' "$*" >&2; }

# Presentation is additive: preserve native output unless explicitly selected.
for option in "$@"; do
  case "$option" in
    --extended) export OCR_REPORT_STYLE=extended ;;
    --native) export OCR_REPORT_STYLE=native ;;
    *) log 'unsupported option (use --extended or --native)'; exit 2 ;;
  esac
done
export OCR_REVIEW_DEPTH="${OCR_REVIEW_DEPTH:-deep}"
case "$OCR_REVIEW_DEPTH" in
  quick)
    if [[ ${OCR_MANUAL_REVIEW:-} == true && ${OCR_INSTRUCTION:-} =~ ^deep([[:space:]]|$) ]]; then
      export OCR_REVIEW_DEPTH=deep
    fi ;;
  deep) ;;
  *) log 'invalid OCR_REVIEW_DEPTH (use quick or deep)'; exit 2 ;;
esac
export OCR_REPORT_STYLE="${OCR_REPORT_STYLE:-native}"
case "$OCR_REPORT_STYLE" in
  native) DEFAULT_ANALYSIS=false ;;
  extended) DEFAULT_ANALYSIS=true ;;
  *) log 'invalid OCR_REPORT_STYLE (use native or extended)'; exit 2 ;;
esac

: "${GIT_TOKEN:?}" "${REPO:?}" "${PR_NUMBER:?}" "${BASE_REF:?}" "${HEAD_SHA:?}"
: "${OCR_LLM_URL:?}" "${OCR_LLM_MODEL:?}" "${OCR_LLM_TOKEN:?}"

# Resolve the worker modules before entering the untrusted checkout.
WORKER="$(realpath -- "${BASH_SOURCE[0]}")"
WORKER_DIR="$(dirname "$WORKER")"
node "$WORKER_DIR/review-api.mjs" --check-open

# Scratch paths. The defaults are the Job's; the overrides exist for
# run-review.test.mjs, which runs this script against a local origin.
TMPD="${OCR_TMPDIR:-/tmp}"
POSTER="${OCR_POSTER:-/usr/local/bin/post-review.mjs}"
export OCR_TMPDIR="$TMPD"
COMMAND=(node "$WORKER_DIR/run-command.mjs")

publish_failure() {
  trap - ERR
  local code="${1:-review_execution_failed}"
  node - "$TMPD/result.json" "$code" <<'FAILURE'
const fs = require('node:fs');
fs.writeFileSync(process.argv[2], JSON.stringify({
  status: 'failed', message: 'Review could not complete', comments: [],
  warnings: [{ code: process.argv[3], message: process.argv[3] === 'review_deadline_exceeded'
    ? 'The job budget expired before review completion.'
    : 'Review execution failed; retained logs are available to the operator.' }],
  manifest: { coverage: { failed: [] } },
}));
FAILURE
  node "$POSTER" "$TMPD/result.json"
  exit 1
}

MAIN_SHELL_PID=$BASHPID
preparation_failed() {
  local rc=$?
  trap - ERR
  if [ "$BASHPID" != "$MAIN_SHELL_PID" ]; then return "$rc"; fi
  log 'review preparation failed'
  if [ "$rc" = 124 ]; then publish_failure review_deadline_exceeded; fi
  publish_failure review_preparation_failed
}
trap preparation_failed ERR

# ocr config set writes under $HOME; keep it writable and ephemeral.
export HOME="$TMPD/ocr-home"
export OCR_HOME="$HOME/.opencodereview"
mkdir -p "$OCR_HOME"

ocr config set llm.url "$OCR_LLM_URL"
ocr config set llm.model "$OCR_LLM_MODEL"
ocr config set llm.use_anthropic "${OCR_USE_ANTHROPIC:-false}"
ocr config set llm.protocol "${OCR_LLM_PROTOCOL:-openai}"
ocr config set llm.auth_header "${OCR_LLM_AUTH_HEADER:-Authorization}"
ocr config set llm.auth_token_cmd 'printf "%s" "$OCR_LLM_TOKEN"'
# Provider-specific headers are opt-in; OCR retains its own native User-Agent.
if [ -n "${OCR_LLM_EXTRA_HEADERS:-}" ]; then
  ocr config set llm.extra_headers "$OCR_LLM_EXTRA_HEADERS"
fi
ocr config set language "${OCR_LANGUAGE:-English}"
if [ -n "${OCR_LLM_EXTRA_BODY:-}" ]; then
  ocr config set llm.extra_body "$OCR_LLM_EXTRA_BODY"
fi
if [ -n "${OCR_LLM_TIMEOUT:-}" ]; then
  ocr config set llm.timeout_sec "$OCR_LLM_TIMEOUT"
fi

WORK="${OCR_WORKDIR:-/workspace/repo}"
rm -rf "$WORK"
mkdir -p "$WORK"
cd "$WORK"

# GitHub authenticates git with a token as the password (`x-access-token`);
# Gitea accepts its access token the same way under the `oauth2` user.
PROVIDER="${GIT_PROVIDER:-github}"
case "$PROVIDER" in
  gitea)
    GIT_SCHEME="${GIT_SCHEME:-http}"
    GIT_HOST="${GIT_HOST:?GIT_HOST is required for gitea}"
    GIT_AUTH_USER="${GIT_AUTH_USER:-oauth2}"
    ;;
  *)
    PROVIDER=github
    GIT_SCHEME="${GIT_SCHEME:-https}"
    GIT_HOST="${GIT_HOST:-github.com}"
    GIT_AUTH_USER="${GIT_AUTH_USER:-x-access-token}"
    ;;
esac

git check-ref-format "refs/heads/${BASE_REF}" >/dev/null || exit 1
export GIT_TERMINAL_PROMPT=0 GIT_AUTH_USER
export GIT_ASKPASS="$TMPD/git-askpass.sh"
cat > "$GIT_ASKPASS" <<'ASKPASS'
#!/usr/bin/env bash
case "$1" in *Username*) printf '%s' "$GIT_AUTH_USER" ;; *) printf '%s' "$GIT_TOKEN" ;; esac
ASKPASS
chmod 700 "$GIT_ASKPASS"

log "provider ${PROVIDER} (${GIT_SCHEME}://${GIT_HOST})"
log "fetching ${REPO} ${BASE_REF} and PR #${PR_NUMBER}"

CACHE_PROGRAM="$(cat <<'CACHE'
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const [operation, cache, work, origin, baseRef, pr, expectedHead, job, checkpoint] = process.argv.slice(1);
const repository = path.join(cache, 'repo.git');
const pinRoot = 'refs/heads/ocr-retained/' + job;
const settings = ['-c', 'core.hooksPath=/dev/null', '-c', 'credential.helper=',
  '-c', 'submodule.recurse=false', '-c', 'fetch.recurseSubmodules=false',
  '-c', 'gc.auto=0', '-c', 'maintenance.auto=false'];
// Git children retain the lock even if their bootstrap parent is interrupted.
const stdio = ['pipe', 'pipe', 'pipe', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 'ignore', 9];
function git(args, input, optional = false) {
  const result = spawnSync('git', [...settings, ...args], { cwd: cache, encoding: 'utf8',
    maxBuffer: 256 * 1024, stdio, input });
  if (result.error || result.status !== 0) {
    if (optional && !result.error) return null;
    throw new Error('cache Git command failed');
  }
  return result.stdout.trim();
}
const bare = (args, input, optional) => git(['--git-dir=' + repository, ...args], input, optional);
const checkout = (args, input) => git(['-C', work, ...args], input);
function guard(file, directory, optional = false) {
  let stat;
  try { stat = fs.lstatSync(file); }
  catch (error) { if (optional && error.code === 'ENOENT') return false; throw error; }
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile())
      || fs.realpathSync(file) !== file || (!directory && stat.nlink !== 1)) throw new Error('unsafe cache entry');
  return true;
}
function commit(ref, optional = false) {
  return bare(['rev-parse', '--verify', ref + '^{commit}'], undefined, optional);
}
function pin(entries) {
  const updates = ['start'];
  for (const [ref, oid] of entries) {
    const prior = commit(ref, true);
    if (prior && prior !== oid) throw new Error('retained cache identity changed');
    updates.push((prior ? 'verify ' : 'create ') + ref + ' ' + oid);
  }
  updates.push('prepare', 'commit', '');
  bare(['update-ref', '--stdin'], updates.join('\n'));
}
try {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/.test(job) || !/^[0-9a-f]{40}$/.test(expectedHead)) throw new Error('invalid cache job');
  guard(cache, true);
  const url = new URL(origin);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('invalid cache origin');
  url.pathname = url.pathname.toLowerCase();
  const canonicalOrigin = url.href;
  if (!guard(repository, true, true)) {
    git(['init', '-q', '--bare', '--template=', repository]);
    bare(['config', 'remote.origin.url', canonicalOrigin]);
    bare(['config', 'gc.auto', '0']);
    bare(['config', 'maintenance.auto', 'false']);
  }
  for (const entry of ['objects', 'refs', 'objects/info', 'objects/pack']) guard(path.join(repository, entry), true);
  for (const entry of ['HEAD', 'config']) guard(path.join(repository, entry), false);
  if (guard(path.join(repository, 'objects/info/alternates'), false, true)) throw new Error('cache may not borrow another store');
  const allowed = { 'core.repositoryformatversion': ['0'], 'core.filemode': ['true', 'false'], 'core.bare': ['true'],
    'gc.auto': ['0'], 'maintenance.auto': ['false'], 'remote.origin.url': [canonicalOrigin] };
  const config = bare(['config', '--local', '--null', '--no-includes', '--list']);
  const seen = new Set();
  for (const entry of config.split('\0').filter(Boolean)) {
    const split = entry.indexOf('\n'), key = entry.slice(0, split), value = entry.slice(split + 1);
    if (seen.has(key) || !allowed[key]?.includes(value)) throw new Error('unexpected cache configuration');
    seen.add(key);
  }
  for (const key of ['core.bare', 'gc.auto', 'maintenance.auto', 'remote.origin.url']) {
    if (!seen.has(key)) throw new Error('incomplete cache configuration');
  }
  if (operation === 'bootstrap') {
    bare(['fetch', '-q', '--atomic', '--no-tags', '--no-recurse-submodules', 'origin',
      '+refs/heads/' + baseRef + ':refs/ocr/current/base', '+refs/pull/' + pr + '/head:refs/ocr/current/pr-' + pr]);
    const base = commit('refs/ocr/current/base'), head = commit('refs/ocr/current/pr-' + pr);
    if (head !== expectedHead) throw new Error('fresh PR head changed');
    pin([[pinRoot + '/base', base], [pinRoot + '/head', head]]);
    git(['clone', '-q', '--shared', '--no-checkout', '--no-tags', '--no-recurse-submodules', '--template=',
      '--single-branch', '--branch', 'ocr-retained/' + job + '/head', repository, work]);
    checkout(['remote', 'set-url', 'origin', origin]);
    checkout(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*']);
    checkout(['update-ref', '--stdin'], 'update refs/remotes/origin/' + baseRef + ' ' + base
      + '\nupdate refs/remotes/origin/pr-' + pr + ' ' + head + '\n');
    if (process.env.OCR_COLLECTION_DIR && process.env.OCR_REVIEW_DEPTH === 'quick') {
      // Managed range reviews and collectors read both revisions from Git.
      checkout(['update-ref', '--no-deref', 'HEAD', head]);
      checkout(['read-tree', head]);
    } else {
      checkout(['checkout', '-q', '--detach', 'refs/remotes/origin/pr-' + pr]);
    }
  } else if (operation === 'checkpoint' && /^[0-9a-f]{7,40}$/.test(checkpoint)) {
    let oid = commit(checkpoint, true);
    if (!oid) {
      bare(['fetch', '-q', '--no-tags', '--no-recurse-submodules', 'origin', checkpoint]);
      oid = commit(checkpoint);
    }
    pin([[pinRoot + '/checkpoint-' + oid, oid]]);
    checkout(['update-ref', 'refs/ocr/checkpoints/' + oid, oid]);
  } else throw new Error('invalid cache operation');
} catch (error) {
  console.error('[ocr-job] repository cache rejected: ' + error.message);
  process.exit(1);
}
CACHE
)"

run_cached_git() {
  "${COMMAND[@]}" bash --noprofile --norc -c 'exec 9<> "$1"; flock -x 9 || exit; shift; exec "$@"' \
    ocr-cache "$OCR_GIT_CACHE_DIR/lock" node -e "$CACHE_PROGRAM" "$1" "$OCR_GIT_CACHE_DIR" "$WORK" \
    "${GIT_SCHEME}://${GIT_HOST}/${REPO}.git" "$BASE_REF" "$PR_NUMBER" "$HEAD_SHA" "$cache_job" "${2:-}"
}

if [ -n "${OCR_GIT_CACHE_DIR:-}" ]; then
  if ! node - "$OCR_GIT_CACHE_DIR" <<'CACHE_PATH'
const fs = require('node:fs'), path = require('node:path');
try {
  const directory = process.argv[2];
  if (!path.isAbsolute(directory) || fs.realpathSync(directory) !== directory
      || !fs.lstatSync(directory).isDirectory()) throw new Error('unsafe cache directory');
  const fd = fs.openSync(path.join(directory, 'lock'), fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW, 0o600);
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) throw new Error('unsafe cache lock');
  } finally { fs.closeSync(fd); }
} catch { console.error('[ocr-job] configured repository cache is missing or unsafe'); process.exit(1); }
CACHE_PATH
  then exit 1; fi
  cache_job="${OCR_JOB_NAME:-direct-$(node -p 'require("node:crypto").randomUUID()')}"
  if ! run_cached_git bootstrap; then exit 1; fi
else
  git init -q
  git remote add origin "${GIT_SCHEME}://${GIT_HOST}/${REPO}.git"
  "${COMMAND[@]}" git fetch -q --no-tags origin "+refs/heads/${BASE_REF}:refs/remotes/origin/${BASE_REF}"
  "${COMMAND[@]}" git fetch -q --no-tags origin "+refs/pull/${PR_NUMBER}/head:refs/remotes/origin/pr-${PR_NUMBER}"
  "${COMMAND[@]}" git checkout -q "refs/remotes/origin/pr-${PR_NUMBER}"
fi

BASE_SHA="$(git rev-parse "origin/${BASE_REF}")"
REVIEWED_HEAD="$(git rev-parse "refs/remotes/origin/pr-${PR_NUMBER}")"
export OCR_BASE_SHA="$BASE_SHA"
export OCR_REVIEWED_HEAD="$REVIEWED_HEAD"
if [ "$REVIEWED_HEAD" != "$HEAD_SHA" ]; then
  log "PR head changed before this job started; refusing to publish a review for a different commit"
  exit 1
fi

is_off() { case "${1:-}" in false|0|no|FALSE|False) return 0 ;; *) return 1 ;; esac; }

# Compare exact old/new object IDs, modes and paths. Stable patch IDs
# discard whitespace even inside literals. Raw records include binary changes.
patch_id() {
  git diff --raw --no-abbrev --no-renames --no-ext-diff --ignore-submodules=none -z "$1...$2" -- 2>/dev/null |
    git hash-object --stdin
}

# The trusted base, never the PR checkout, supplies project policy.
BASE_RULE="$(git ls-tree "$BASE_SHA" -- .opencodereview/rule.json)"
policy_result="$(node --input-type=module - "$WORKER" "$BASE_RULE" <<'POLICY'
import { pathToFileURL } from 'node:url';
const [worker, rule] = process.argv.slice(2);
const { checkpointPolicy } = await import(new URL('./review-context.mjs', pathToFileURL(worker)));
const { policy, compatible } = checkpointPolicy(rule);
process.stdout.write(policy + ' ' + compatible);
POLICY
)"
read -r OCR_CHECKPOINT_POLICY_SHA compatible <<<"$policy_result"
export OCR_CHECKPOINT_POLICY_SHA

# Explicit full affects this comparison only. Compatible guidance and depth
# are part of the policy, so repeat commands need no model call.
if [[ ${OCR_FORCE_FULL:-} == true || $compatible != true ||
      ! ${CHECKPOINT_SHA:-} =~ ^[0-9a-f]{40}$ || ! ${CHECKPOINT_BASE_SHA:-} =~ ^[0-9a-f]{40}$ ]] ||
    is_off "${OCR_CHECKPOINT:-true}"; then
  unset CHECKPOINT_SHA CHECKPOINT_BASE_SHA CHECKPOINT_POLICY_SHA
elif [[ $CHECKPOINT_SHA == "$REVIEWED_HEAD" ]]; then
  if [[ ${OCR_MANUAL_REVIEW:-} == true && $CHECKPOINT_BASE_SHA == "$BASE_SHA" && -z ${OCR_RESUME_SESSION:-} ]]; then
    log "$OCR_REVIEW_DEPTH review already complete for $REVIEWED_HEAD"
    exit 0
  fi
  unset CHECKPOINT_SHA CHECKPOINT_BASE_SHA CHECKPOINT_POLICY_SHA
fi

ensure_commit() {
  if [ -n "${OCR_GIT_CACHE_DIR:-}" ]; then
    run_cached_git checkpoint "$1" || return 1
    git cat-file -e "$1^{commit}" 2>/dev/null
    return
  fi
  git cat-file -e "$1^{commit}" 2>/dev/null \
    || "${COMMAND[@]}" git fetch -q --no-tags origin "$1" >/dev/null 2>&1 || true
  git cat-file -e "$1^{commit}" 2>/dev/null
}

# Skip unchanged rebases. A push that only rebased the PR (onto a newer base,
# or a stacked PR retargeted onto main after its lower PR squash-merged)
# proposes the same patch as the head the last complete review covered. Then
# re-running the model only re-files old findings, so move the checkpoint to the
# new head and stop. Any doubt (no checkpoint, unfetchable commits, an empty or
# different patch, a failed summary update) falls through to a normal review.
if ! is_off "${OCR_SKIP_UNCHANGED_REBASE:-true}" \
  && [ -n "${CHECKPOINT_SHA:-}" ] && [ -n "${CHECKPOINT_BASE_SHA:-}" ] \
  && [ "$REVIEWED_HEAD" = "$HEAD_SHA" ]; then
  if ensure_commit "$CHECKPOINT_SHA" && ensure_commit "$CHECKPOINT_BASE_SHA" \
    && OLD_PATCH="$(patch_id "$CHECKPOINT_BASE_SHA" "$CHECKPOINT_SHA")" \
    && NEW_PATCH="$(patch_id "$BASE_SHA" "$REVIEWED_HEAD")" \
    && EMPTY_PATCH="$(git hash-object --stdin </dev/null)"; then
    if [ "$NEW_PATCH" != "$EMPTY_PATCH" ] && [ "$OLD_PATCH" = "$NEW_PATCH" ] \
      && git diff --quiet --no-ext-diff --no-textconv --ignore-submodules=none "$CHECKPOINT_SHA" "$REVIEWED_HEAD" --; then
      log "rebased, patch unchanged (patch-id ${NEW_PATCH:0:12}); carrying review of ${CHECKPOINT_SHA:0:7} forward"
      if CHECKPOINT_SHA="$CHECKPOINT_SHA" node "$POSTER" --carry-forward; then
        exit 0
      fi
      log "carry-forward failed; reviewing instead"
    else
      log "patch changed since ${CHECKPOINT_SHA:0:7} (patch-id ${OLD_PATCH:0:12} -> ${NEW_PATCH:0:12})"
    fi
  else
    log "checkpoint comparison unavailable; reviewing the full range"
    unset CHECKPOINT_SHA CHECKPOINT_BASE_SHA CHECKPOINT_POLICY_SHA
  fi
fi

# Deep mode keeps its conservative fallback. We cannot exclude a prior path from
# review when its caller or dependency may have changed. Compare raw names
# byte-for-byte, including both sides of renames. Git errors force full review.
covers_prior_paths() {
  node --input-type=module - "$BASE_SHA" "$CHECKPOINT_SHA" "$REVIEWED_HEAD" <<'PATHS'
import { execFileSync } from 'node:child_process';
const [base, previous, head] = process.argv.slice(2);
const names = range => execFileSync('git', ['diff', '--no-ext-diff', '--no-textconv',
  '--no-renames', '--ignore-submodules=none', '--name-only', '-z', range, '--'])
  .toString('latin1').split('\0').filter(Boolean);
const delta = new Set(names(previous + '..' + head));
if (!delta.size || !names(base + '...' + previous).every(name => delta.has(name))) process.exitCode = 1;
PATHS
}

# A completed private baseline has no sticky to carry forward. Use it only
# for the first catch-up under the same base, merge base and reviewer policy.
# Cross-push checkpoint: the previous run left the head it fully covered in the
# sticky summary. Review only checkpoint..head when the repo state still proves
# that range is complete: the base has not moved, the webhook head is what we
# fetched, and the checkpoint is an ancestor. Anything else falls back to the
# full merge-base range (fail-closed).
FROM_REF="origin/${BASE_REF}"
FULL_FROM_SHA="$("${COMMAND[@]}" git merge-base --end-of-options "$BASE_SHA" "$REVIEWED_HEAD")"
scope=full
unset OCR_SCOPED_PATHS
if [[ -n ${OCR_PRIVATE_BASELINE:-} && -z ${CHECKPOINT_SHA:-} && $OCR_REVIEW_DEPTH == quick &&
      ${OCR_MANUAL_REVIEW:-} != true && ${OCR_FORCE_FULL:-} != true ]] && ! is_off "${OCR_CHECKPOINT:-true}"; then
  CHECKPOINT_SHA="$(node --input-type=module - "$WORKER_DIR/review-context.mjs" "$BASE_SHA" "$FULL_FROM_SHA" <<'PRIVATE'
const [module,base,from] = process.argv.slice(2);
const { checkpointPolicy } = await import(module);
const saved = JSON.parse(process.env.OCR_PRIVATE_BASELINE);
if (saved.base === base && saved.from === from && /^[0-9a-f]{40}$/.test(saved.head)
    && saved.settings === checkpointPolicy('').policy && Array.isArray(saved.revisit)
    && saved.revisit.every(p => typeof p === 'string' && p)) process.stdout.write(saved.head);
PRIVATE
)"
  CHECKPOINT_BASE_SHA="$BASE_SHA"
fi
if [ -n "${CHECKPOINT_SHA:-}" ] && [ -n "${CHECKPOINT_BASE_SHA:-}" ] \
  && [ "$BASE_SHA" = "${CHECKPOINT_BASE_SHA}" ] && [ "$REVIEWED_HEAD" = "$HEAD_SHA" ]; then
  if [ -n "${OCR_GIT_CACHE_DIR:-}" ]; then
    ensure_commit "$CHECKPOINT_SHA" >/dev/null 2>&1 || true
  elif ! git cat-file -e "${CHECKPOINT_SHA}^{commit}" 2>/dev/null; then
    "${COMMAND[@]}" git fetch -q --no-tags origin "${CHECKPOINT_SHA}" >/dev/null 2>&1 || true
  fi
  if git cat-file -e "${CHECKPOINT_SHA}^{commit}" 2>/dev/null \
    && git merge-base --is-ancestor "${CHECKPOINT_SHA}" "$REVIEWED_HEAD"; then
    if [ "$OCR_REVIEW_DEPTH" = quick ] || [ "${OCR_MANUAL_REVIEW:-}" = true ]; then
      scope="$(node --input-type=module - "$WORKER_DIR/review-context.mjs" "$FULL_FROM_SHA" "$CHECKPOINT_SHA" "$REVIEWED_HEAD" "$TMPD" <<'SCOPE'
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
const [module, base, previous, head, tmp] = process.argv.slice(2);
const { updateScope } = await import(pathToFileURL(module));
try {
  const saved = JSON.parse(process.env.OCR_PRIVATE_BASELINE || 'null');
  const { mode, exclude } = await updateScope(base, previous, head, false, saved?.revisit);
  if (exclude) fs.writeFileSync(tmp + '/scope.json', JSON.stringify(exclude), { mode: 0o600, flag: 'wx' });
  process.stdout.write(mode);
} catch {
  console.error('[ocr-job] impact comparison unavailable; reviewing the full range');
  process.stdout.write('full');
}
SCOPE
)"
    elif covers_prior_paths; then
      scope=delta
    fi
  fi
  if [ "$scope" = delta ]; then
    FROM_REF="${CHECKPOINT_SHA}"
    log "incremental review from checkpoint ${CHECKPOINT_SHA}"
  elif [ "$scope" = full ]; then
    log "checkpoint ${CHECKPOINT_SHA} unusable; reviewing the full range"
  fi
fi

# The trusted base tip owns policy/checkpoint eligibility; the merge-base owns
# the exact comparison consumed by native OCR, evidence and publication.
EFFECTIVE_BASE="$("${COMMAND[@]}" git merge-base --end-of-options "$FROM_REF" "$REVIEWED_HEAD")"
EVIDENCE_ARGS=()
if [ -n "${OCR_COLLECTION_DIR:-}" ]; then
  # Only the runner writes this read-only mount. The request never names a host path.
  printf '%s\n%s\n' "$EFFECTIVE_BASE" "$REVIEWED_HEAD" >"$TMPD/collect.new"
  mv "$TMPD/collect.new" "$TMPD/collect.request"
  "${COMMAND[@]}" node --input-type=module -e "$(cat <<'COLLECT'
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
const root = process.env.OCR_COLLECTION_DIR;
const file = root + '/evidence.json';
while (!fs.existsSync(file)) {
  if (fs.existsSync(root + '/failed')) process.exit(78);
  await delay(500);
}
const stat = fs.lstatSync(file);
if (!stat.isFile() || stat.size > 8 * 1024 * 1024) process.exit(78);
const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
if (bundle.schema_version !== 2 || bundle.base_sha !== process.argv[1] || bundle.head_sha !== process.argv[2]
  || !Array.isArray(bundle.checks) || !bundle.checks.length
  || bundle.checks.some(c => !['completed', 'skipped'].includes(c.status))) process.exit(78);
COLLECT
)" "$EFFECTIVE_BASE" "$REVIEWED_HEAD"
  EVIDENCE_SELECTION="$OCR_COLLECTION_DIR/evidence.json"$'\n'"$EFFECTIVE_BASE"
else
EVIDENCE_SELECTION="$(node - "$REPO" "$REVIEWED_HEAD" "$EFFECTIVE_BASE" "$FULL_FROM_SHA" <<'EVIDENCE'
const fs = require('node:fs');
const path = require('node:path');
try {
  const [repo, head, effective, full] = process.argv.slice(2);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(repo)
      || ![head, effective, full].every(value => /^[0-9a-f]{40}$/.test(value))) throw new Error('invalid evidence identity');
  const root = process.env.OCR_EVIDENCE_ROOT ?? '/usr/local/share/ocr-bridge/evidence';
  if (!path.isAbsolute(root) || /[\r\n\0]/.test(root)) throw new Error('invalid evidence root');
  const [owner, name] = repo.toLowerCase().split('/');
  const directory = path.join(root, owner, name);
  for (const entry of [root, path.join(root, owner), directory]) {
    let stat;
    try { stat = fs.lstatSync(entry); }
    catch (error) { if (error.code === 'ENOENT') process.exit(0); throw error; }
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error('unsafe evidence directory');
  }
  for (const [leaf, exact] of [[effective + '..' + head + '.json', true], [head + '.json', false]]) {
    const file = path.join(directory, leaf);
    let stat;
    try { stat = fs.lstatSync(file); }
    catch (error) { if (error.code === 'ENOENT') continue; throw error; }
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > 8 * 1024 * 1024) throw new Error('unsafe evidence file');
    let base = effective;
    if (!exact && effective !== full) {
      const bundle = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (![1, 2].includes(bundle.schema_version) || bundle.head_sha !== head
          || ![effective, full].includes(bundle.base_sha)) throw new Error('mismatched evidence');
      base = bundle.base_sha;
    }
    // Native OCR remains responsible for the full schema and exact endpoint validation.
    process.stdout.write(file + '\n' + base);
    break;
  }
} catch {
  console.error('[ocr-job] trusted image evidence lookup failed');
  process.exit(1);
}
EVIDENCE
)"
fi
if [ -n "$EVIDENCE_SELECTION" ]; then
  EVIDENCE_PATH="${EVIDENCE_SELECTION%$'\n'*}"
  EFFECTIVE_BASE="${EVIDENCE_SELECTION##*$'\n'}"
  EVIDENCE_ARGS=(--evidence "$EVIDENCE_PATH")
  if [ "$EFFECTIVE_BASE" = "$FULL_FROM_SHA" ]; then FROM_REF="origin/${BASE_REF}"; fi
fi
export OCR_FROM_REF="$FROM_REF"
export OCR_FROM_SHA="$EFFECTIVE_BASE"
export OCR_REVIEW_MODE=full
export OCR_FULL_FROM_SHA="$FULL_FROM_SHA"
if [ "$scope" = scoped ]; then
  export OCR_REVIEW_MODE=scoped
elif [ "$FROM_REF" = "${CHECKPOINT_SHA:-}" ]; then
  export OCR_REVIEW_MODE=incremental
fi

log "reviewing ${REPO}#${PR_NUMBER} (${FROM_REF}...${HEAD_SHA})"

# Rule policy:
#  - use the *base* ref's .opencodereview/rule.json, never the PR head, so a PR
#    cannot weaken the rules (PR-Agent reads .pr_agent.toml from the base too);
#  - append one broad rule for a manual `/review <instruction>` command, keeping
#    the built-in system rules. The PR title/description is *not* a rule: it goes
#    through `--background` (OCR's documented channel for requirement context).
if git cat-file -e "origin/${BASE_REF}:.opencodereview/rule.json" 2>/dev/null; then
  git show "origin/${BASE_REF}:.opencodereview/rule.json" > "$TMPD/base-rule.json"
else
  printf '{"rules":[]}' > "$TMPD/base-rule.json"
fi
OCR_INSTRUCTION="${OCR_INSTRUCTION:-}" OCR_SEVERITY_RUBRIC="${OCR_SEVERITY_RUBRIC:-true}" node -e '
const fs = require("fs");
let base = { rules: [] };
try {
  base = JSON.parse(fs.readFileSync(process.env.OCR_TMPDIR + "/base-rule.json", "utf8"));
} catch (err) {
  console.error("ignoring invalid base rule.json: " + err.message);
}
// Severity rubric. The OCR CLI defines no meaning for its severity enum, and the
// poster maps high/critical to "Important" threads that must be answered before
// merge. Without a bar the model files speculative findings as Important.
// "false" disables it; any other non-boolean value replaces the default text.
const DEFAULT_RUBRIC = [
  "Severity rubric (applies to every finding).",
  "Use severity high or critical only for a defect you can demonstrate: name the concrete input, state or call sequence that triggers it, state the wrong result it produces (a wrong value, crash, hang, data loss or security exposure), and quote the code path that produces it in backticks.",
  "A finding that lacks any of the three is severity medium or low. So are style, naming, duplication, comments and documentation, test structure, missing tests, and risks phrased as could, might or consider.",
  "When unsure, choose medium.",
].join(" ");
const rubricSetting = (process.env.OCR_SEVERITY_RUBRIC || "true").trim();
const rubric = /^(false|0|no)$/i.test(rubricSetting)
  ? ""
  : (/^(true|1|yes)$/i.test(rubricSetting) ? DEFAULT_RUBRIC : rubricSetting);
// OCR applies the first rule whose path matches a file, so text meant for
// every file (the rubric, a manual `/review <instruction>`) is appended to each
// rule and to a trailing catch-all for files no rule covers.
const scope = process.env.OCR_REVIEW_DEPTH === "quick" ? "Quick review of changed hunks only. List open questions separately." : "";
const shared = [scope, rubric, (process.env.OCR_INSTRUCTION || "").trim()].filter(Boolean).join("\n\n");
const rules = (Array.isArray(base.rules) ? base.rules : []).map((entry) => (
  shared && entry && typeof entry === "object"
    ? { ...entry, rule: [entry.rule, shared].filter(Boolean).join("\n\n") }
    : entry
));
if (shared) {
  rules.push({ path: "**", merge_system_rule: true, rule: shared });
}
// The OCR allowlist rejects some extensions outright (e.g. .gd). An include
// pattern bypasses the unsupported_ext/default_path gates, so operators can opt
// extra file types in without forking the CLI. Excludes are merged the same way:
// the base rule file list is kept and OCR_EXCLUDE adds to it (user excludes are
// the highest-precedence filter, so this is how noisy paths are dropped without
// touching the repositories).
const patterns = (name) => (process.env[name] || "")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);
const include = patterns("OCR_INCLUDE");
const exclude = patterns("OCR_EXCLUDE");
const merged = { ...base, rules };
if (include.length > 0) {
  merged.include = [...new Set([...(Array.isArray(base.include) ? base.include : []), ...include])];
}
if (exclude.length > 0) {
  merged.exclude = [...new Set([...(Array.isArray(base.exclude) ? base.exclude : []), ...exclude])];
}
fs.writeFileSync(process.env.OCR_TMPDIR + "/rule.json", JSON.stringify(merged));
'
RULE_ARGS=(--rule "$TMPD/rule.json")

# Keep policy identity separate from prior-finding context. The latter changes
# every run and must not masquerade as a changed review policy.
if [ -n "${OCR_JOB_STARTED_AT:-}" ] && { [ "$PROVIDER" = github ] || [ -f /ocr-private/review-questions.json ]; }; then
  node "$POSTER" --review-context "$TMPD/rule.json" > "$TMPD/review-context.json"
  OCR_REVIEW_POLICY_SHA="$(node -e 'const fs=require("node:fs"); const v=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); if(!/^[a-f0-9]{64}$/.test(v.policySha))process.exit(1); process.stdout.write(v.policySha)' "$TMPD/review-context.json")"
else
  OCR_REVIEW_POLICY_SHA="$(node -e 'const fs=require("node:fs"),c=require("node:crypto"); process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$TMPD/rule.json")"
fi
export OCR_REVIEW_POLICY_SHA

# Apply per-push selection after hashing trusted policy. Only these jobs
# reassess the full PR diff for each selected path using full-range evidence.
if [ "$scope" = scoped ]; then
  OCR_SCOPED_PATHS="$(node --input-type=module - "$TMPD" <<'SCOPED'
import fs from 'node:fs';
const dir = process.argv[2];
const file = dir + '/rule.json';
const rules = JSON.parse(fs.readFileSync(file));
const excluded = JSON.parse(fs.readFileSync(dir + '/scope.json'));
rules.exclude = [...new Set([...(rules.exclude || []), ...excluded])];
fs.writeFileSync(file, JSON.stringify(rules));
process.stdout.write(String(excluded.length));
SCOPED
)"
  export OCR_SCOPED_PATHS
  log "incremental review from checkpoint $CHECKPOINT_SHA; $OCR_SCOPED_PATHS unchanged paths outside update"
fi

# Revision reuse is optional. Missing or incompatible evidence leaves every
# selected item dispatchable. A superseded run never advances the sticky.
unset OCR_REVISION_SESSION OCR_REVISION_PATHS
if [[ $OCR_REVIEW_DEPTH == quick && -n ${OCR_COLLECTION_DIR:-} && ${OCR_MANUAL_REVIEW:-} != true &&
      ${OCR_FORCE_FULL:-} != true ]] && ! is_off "${OCR_CHECKPOINT:-true}"; then
  if node --input-type=module - "$WORKER_DIR/review-context.mjs" "$TMPD" <<'REVISION'
import fs from 'node:fs';
import { createHash } from 'node:crypto';
const [module,dir] = process.argv.slice(2);
const { revisionPaths } = await import(module);
const env = process.env;
const policy = createHash('sha256').update(JSON.stringify([env.OCR_CHECKPOINT_POLICY_SHA,env.OCR_BASE_SHA,
  env.OCR_FROM_SHA,env.OCR_REVIEW_POLICY_SHA,fs.readFileSync(dir+'/rule.json','utf8')])).digest('hex');
fs.writeFileSync(dir+'/revision.policy',policy,{mode:0o600});
if (!env.OCR_PRIOR_SESSION) process.exit(1);
try {
  if (fs.readFileSync('/ocr-prior/policy','utf8') !== policy) process.exit(1);
  const read = root => JSON.parse(fs.readFileSync(root+'/evidence.json','utf8'));
  const paths = await revisionPaths(env.OCR_FROM_SHA,env.OCR_REVISION_HEAD,env.OCR_REVIEWED_HEAD,
    read('/ocr-prior'),read(env.OCR_COLLECTION_DIR));
  if (!paths.length) process.exit(1);
  fs.writeFileSync(dir+'/revision.paths',JSON.stringify(paths),{mode:0o600,flag:'wx'});
} catch { process.exit(1); }
REVISION
  then
    if [[ ${OCR_PRIOR_SESSION:-} =~ ^[0-9a-f-]{36}$ ]] && mkdir -p "$OCR_HOME/sessions/workspace-repo" &&
        ln -s /ocr-prior/session.jsonl "$OCR_HOME/sessions/workspace-repo/$OCR_PRIOR_SESSION.jsonl"; then
      export OCR_REVISION_SESSION="$OCR_PRIOR_SESSION" OCR_REVISION_PATHS="$TMPD/revision.paths"
    fi
  elif [ -n "${OCR_PRIOR_SESSION:-}" ]; then
    log "no compatible revision checkpoints; reviewing selected items"
  fi
fi

# Requirement/business context (PR title + description) goes through
# `--background`, which OCR injects into the plan and main prompts. The receiver
# already trims it to the recommended 2000 characters; clamp again here so a
# stale receiver cannot push a description large enough to hurt review quality.
BACKGROUND_ARGS=()
if [ -n "${OCR_BACKGROUND:-}" ]; then
  BACKGROUND_ARGS=(--background "${OCR_BACKGROUND:0:2000}")
fi

# Optional review tuning. Every value is passed only when set, so the CLI/template
# defaults still apply otherwise (effort=medium, task timeout=15 min scaled by
# effort, no token budget, template tool-round cap).
TUNING_ARGS=()
if [ "$OCR_REVIEW_DEPTH" = quick ]; then
  TUNING_ARGS+=(--quick)
elif [ "${OCR_ANALYSIS:-$DEFAULT_ANALYSIS}" = true ]; then
  TUNING_ARGS+=(--analysis)
  [ -n "${OCR_ANALYSIS_MAX_TOKENS_BUDGET:-}" ] \
    && TUNING_ARGS+=(--analysis-max-tokens-budget "${OCR_ANALYSIS_MAX_TOKENS_BUDGET}")
fi
[ "$OCR_REVIEW_DEPTH" = deep ] && [ -n "${OCR_EFFORT:-}" ] && TUNING_ARGS+=(--effort "${OCR_EFFORT}")
[ -n "${OCR_TASK_TIMEOUT:-}" ] && TUNING_ARGS+=(--timeout "${OCR_TASK_TIMEOUT}")
[ -n "${OCR_MAX_TOKENS_BUDGET:-}" ] && TUNING_ARGS+=(--max-tokens-budget "${OCR_MAX_TOKENS_BUDGET}")
[ -n "${OCR_MAX_TOKENS:-}" ] && TUNING_ARGS+=(--max-tokens "${OCR_MAX_TOKENS}")
[ -n "${OCR_MAX_TOOLS:-}" ] && TUNING_ARGS+=(--max-tools "${OCR_MAX_TOOLS}")

do_review() {
  local result=$1 logname=$2
  shift 2
  local stem=''
  if [ -n "${OCR_COLLECTION_DIR:-}" ] &&
      [ "${OCR_MAX_TOKENS_BUDGET:-0}" = 0 ] && [ "${OCR_TASK_TIMEOUT:-0}" = 0 ]; then
    stem=$result
    printf '%s' "$stem" >"$TMPD/review.active" || return 1
  fi
  OCR_CHECKPOINT_OUTPUT="$stem" "${COMMAND[@]}" --interrupt ocr review \
    --from "${OCR_FROM_SHA}" \
    --to "origin/pr-${PR_NUMBER}" \
    --format json \
    --audience agent \
    --output "$TMPD/$result.json" \
    --concurrency "${OCR_CONCURRENCY:-8}" \
    "${EVIDENCE_ARGS[@]}" \
    "${TUNING_ARGS[@]}" \
    "${BACKGROUND_ARGS[@]}" \
    "${RULE_ARGS[@]}" \
    "$@" >"$TMPD/$logname.stdout" 2>"$TMPD/$logname.stderr"
}

recovery_id() {
  node --input-type=module - "$WORKER_DIR/review-coverage.mjs" "$OCR_FROM_SHA" "$HEAD_SHA" "$@" <<'JS'
import fs from 'node:fs';
const [, , modulePath, base, head, mode, parent, child] = process.argv;
const { reviewRecovery } = await import(modulePath);
const read = path => JSON.parse(fs.readFileSync(path, 'utf8'));
const id = reviewRecovery(read(parent), base, head, child ? read(child) : undefined, mode === 'restart');
if (!id) process.exit(1);
console.log(id);
JS
}

finish_checkpoint() {
  local code=$1 file=$2 id
  rm -f "$TMPD/review.active"
  if [ "$code" = 75 ] && [ -f "$TMPD/review.stop" ]; then
    if id=$(recovery_id restart "$TMPD/$file.json") && printf '%s' "$id" >"$TMPD/review.session"; then
      exit 75
    fi
    log "interrupted review did not produce a reusable manifest"
    exit 1
  fi
}

trap - ERR
set +e
if [ -n "${OCR_RESUME_SESSION:-}" ]; then
  parent=/ocr-resume/result.json
  if [ -z "${OCR_COLLECTION_DIR:-}" ] ||
      ! previous=$(recovery_id restart "$parent") || [ "$previous" != "$OCR_RESUME_SESSION" ] ||
      ! mkdir -p "$OCR_HOME/sessions/workspace-repo" ||
      ! ln -s /ocr-resume/session.jsonl "$OCR_HOME/sessions/workspace-repo/$previous.jsonl" ||
      ! node "$WORKER_DIR/review-api.mjs" --check-open; then
    log "incompatible restart checkpoint"
    exit 1
  fi
  do_review result ocr --resume "$previous"
  rc=$?
  finish_checkpoint "$rc" result
  if [ "$rc" != 0 ] || ! recovery_id restart "$parent" "$TMPD/result.json" >/dev/null; then
    log "resume failed or child coverage differs from checkpoint"
    tail -n 10 "$TMPD/ocr.stderr" >&2
    exit 1
  fi
else
  do_review result ocr
  rc=$?
  finish_checkpoint "$rc" result
  if [ "$OCR_REVIEW_DEPTH" = quick ] && [ "$rc" = 1 ] && [ -s "$TMPD/result.json" ]; then
    # Keep the original report on any recovery failure. Never replay all files on fallback.
    if [ "${OCR_MAX_TOKENS_BUDGET:-0}" = 0 ] && [ "${OCR_TASK_TIMEOUT:-0}" = 0 ] &&
        resume=$(recovery_id retry "$TMPD/result.json") && node "$WORKER_DIR/review-api.mjs" --check-open; then
      log "resuming failed quick review items from $resume"
      do_review retry retry --resume "$resume"
      retry_rc=$?
      finish_checkpoint "$retry_rc" retry
      if [ "$retry_rc" = 0 ] && recovery_id retry "$TMPD/result.json" "$TMPD/retry.json" >/dev/null &&
          cp "$TMPD/result.json" "$TMPD/partial.json" && mv "$TMPD/retry.json" "$TMPD/result.json"; then
        rc=0
      fi
    fi
  elif [ "${rc}" -ne 0 ] || [ ! -s "$TMPD/result.json" ]; then
    if [ -n "${OCR_LLM_FALLBACK_MODEL:-}" ] && [ "$rc" != 124 ] && [ "$rc" != 130 ] && [ "$rc" != 137 ] && [ "$rc" != 143 ]; then
      log "primary review failed (rc=${rc}); retrying with ${OCR_LLM_FALLBACK_MODEL}"
      ocr config set llm.model "${OCR_LLM_FALLBACK_MODEL}"
      do_review result ocr
      rc=$?
      finish_checkpoint "$rc" result
    fi
  fi
fi
set -e

tail -n 40 "$TMPD/ocr.stderr" >&2 || true

if ! node -e 'try { const v=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); if(!v || typeof v!=="object" || Array.isArray(v)) process.exit(1); } catch { process.exit(1); }' "$TMPD/result.json"; then
  log "no result JSON produced (ocr rc=${rc})"
  if [ "$rc" = 124 ]; then publish_failure review_deadline_exceeded; fi
  publish_failure review_execution_failed
fi

log "posting review (ocr rc=${rc})"
node "$POSTER" "$TMPD/result.json"
exit "$rc"
