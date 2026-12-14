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
#           OCR_RESOLVE_OUTDATED, OCR_CHECKPOINT, CHECKPOINT_SHA, CHECKPOINT_BASE_SHA,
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
export OCR_REPORT_STYLE="${OCR_REPORT_STYLE:-native}"
case "$OCR_REPORT_STYLE" in
  native) DEFAULT_ANALYSIS=false ;;
  extended) DEFAULT_ANALYSIS=true ;;
  *) log 'invalid OCR_REPORT_STYLE (use native or extended)'; exit 2 ;;
esac

: "${GIT_TOKEN:?}" "${REPO:?}" "${PR_NUMBER:?}" "${BASE_REF:?}" "${HEAD_SHA:?}"
: "${OCR_LLM_URL:?}" "${OCR_LLM_MODEL:?}" "${OCR_LLM_TOKEN:?}"

node "$(dirname "${BASH_SOURCE[0]}")/review-api.mjs" --check-open

# Scratch paths. The defaults are the Job's; the overrides exist for
# run-review.test.mjs, which runs this script against a local origin.
TMPD="${OCR_TMPDIR:-/tmp}"
POSTER="${OCR_POSTER:-/usr/local/bin/post-review.mjs}"
export OCR_TMPDIR="$TMPD"
COMMAND=(node "$(dirname "${BASH_SOURCE[0]}")/run-command.mjs")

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
git init -q
git remote add origin "${GIT_SCHEME}://${GIT_HOST}/${REPO}.git"

log "provider ${PROVIDER} (${GIT_SCHEME}://${GIT_HOST})"
log "fetching ${REPO} ${BASE_REF} and PR #${PR_NUMBER}"
"${COMMAND[@]}" git fetch -q --no-tags origin "+refs/heads/${BASE_REF}:refs/remotes/origin/${BASE_REF}"
"${COMMAND[@]}" git fetch -q --no-tags origin "+refs/pull/${PR_NUMBER}/head:refs/remotes/origin/pr-${PR_NUMBER}"
"${COMMAND[@]}" git checkout -q "refs/remotes/origin/pr-${PR_NUMBER}"

BASE_SHA="$(git rev-parse "origin/${BASE_REF}")"
REVIEWED_HEAD="$(git rev-parse "refs/remotes/origin/pr-${PR_NUMBER}")"
export OCR_BASE_SHA="$BASE_SHA"
export OCR_REVIEWED_HEAD="$REVIEWED_HEAD"
if [ "$REVIEWED_HEAD" != "$HEAD_SHA" ]; then
  log "PR head changed before this job started; refusing to publish a review for a different commit"
  exit 1
fi

is_off() { case "${1:-}" in false|0|no|FALSE|False) return 0 ;; *) return 1 ;; esac; }

# The patch a PR proposes: base...head (merge-base to head) through
# `git patch-id --stable`, which ignores commit ids, messages, line numbers and
# file order. Empty output for an empty diff.
patch_id() {
  git diff --no-color --no-ext-diff "$1...$2" 2>/dev/null | git patch-id --stable | awk '{print $1}'
}

ensure_commit() {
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
  && [ "$REVIEWED_HEAD" = "$HEAD_SHA" ] && [ "$CHECKPOINT_SHA" != "$REVIEWED_HEAD" ]; then
  if ensure_commit "$CHECKPOINT_SHA" && ensure_commit "$CHECKPOINT_BASE_SHA"; then
    OLD_PATCH="$(patch_id "$CHECKPOINT_BASE_SHA" "$CHECKPOINT_SHA")"
    NEW_PATCH="$(patch_id "$BASE_SHA" "$REVIEWED_HEAD")"
    if [ -n "$NEW_PATCH" ] && [ "$OLD_PATCH" = "$NEW_PATCH" ]; then
      log "rebased, patch unchanged (patch-id ${NEW_PATCH:0:12}); carrying review of ${CHECKPOINT_SHA:0:7} forward"
      if CHECKPOINT_SHA="$CHECKPOINT_SHA" node "$POSTER" --carry-forward; then
        exit 0
      fi
      log "carry-forward failed; reviewing instead"
    else
      log "patch changed since ${CHECKPOINT_SHA:0:7} (patch-id ${OLD_PATCH:0:12} -> ${NEW_PATCH:0:12})"
    fi
  else
    log "checkpoint commits unavailable; cannot compare patches"
  fi
fi

# Cross-push checkpoint: the previous run left the head it fully covered in the
# sticky summary. Review only checkpoint..head when the repo state still proves
# that range is complete: the base has not moved, the webhook head is what we
# fetched, and the checkpoint is an ancestor. Anything else falls back to the
# full merge-base range (fail-closed).
FROM_REF="origin/${BASE_REF}"
if [ -n "${CHECKPOINT_SHA:-}" ] && [ -n "${CHECKPOINT_BASE_SHA:-}" ] \
  && [ "$BASE_SHA" = "${CHECKPOINT_BASE_SHA}" ] && [ "$REVIEWED_HEAD" = "$HEAD_SHA" ]; then
  if ! git cat-file -e "${CHECKPOINT_SHA}^{commit}" 2>/dev/null; then
    "${COMMAND[@]}" git fetch -q --no-tags origin "${CHECKPOINT_SHA}" >/dev/null 2>&1 || true
  fi
  if git cat-file -e "${CHECKPOINT_SHA}^{commit}" 2>/dev/null \
    && git merge-base --is-ancestor "${CHECKPOINT_SHA}" "$REVIEWED_HEAD" 2>/dev/null; then
    FROM_REF="${CHECKPOINT_SHA}"
    log "incremental review from checkpoint ${CHECKPOINT_SHA}"
  else
    log "checkpoint ${CHECKPOINT_SHA} unusable; reviewing the full range"
  fi
fi

export OCR_FROM_REF="$FROM_REF"
export OCR_FROM_SHA="$(git rev-parse "$FROM_REF")"
export OCR_REVIEW_MODE=full
[ "$FROM_REF" = "${CHECKPOINT_SHA:-}" ] && export OCR_REVIEW_MODE=incremental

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
const shared = [rubric, (process.env.OCR_INSTRUCTION || "").trim()].filter(Boolean).join("\n\n");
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
if [ "$PROVIDER" = github ] && [ -n "${OCR_JOB_STARTED_AT:-}" ]; then
  node "$POSTER" --review-context "$TMPD/rule.json" > "$TMPD/review-context.json"
  OCR_REVIEW_POLICY_SHA="$(node -e 'const fs=require("node:fs"); const v=JSON.parse(fs.readFileSync(process.argv[1],"utf8")); if(!/^[a-f0-9]{64}$/.test(v.policySha))process.exit(1); process.stdout.write(v.policySha)' "$TMPD/review-context.json")"
else
  OCR_REVIEW_POLICY_SHA="$(node -e 'const fs=require("node:fs"),c=require("node:crypto"); process.stdout.write(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"))' "$TMPD/rule.json")"
fi
export OCR_REVIEW_POLICY_SHA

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
if [ "${OCR_ANALYSIS:-$DEFAULT_ANALYSIS}" = true ]; then
  TUNING_ARGS+=(--analysis)
  [ -n "${OCR_ANALYSIS_MAX_TOKENS_BUDGET:-}" ] \
    && TUNING_ARGS+=(--analysis-max-tokens-budget "${OCR_ANALYSIS_MAX_TOKENS_BUDGET}")
fi
[ -n "${OCR_EFFORT:-}" ] && TUNING_ARGS+=(--effort "${OCR_EFFORT}")
[ -n "${OCR_TASK_TIMEOUT:-}" ] && TUNING_ARGS+=(--timeout "${OCR_TASK_TIMEOUT}")
[ -n "${OCR_MAX_TOKENS_BUDGET:-}" ] && TUNING_ARGS+=(--max-tokens-budget "${OCR_MAX_TOKENS_BUDGET}")
[ -n "${OCR_MAX_TOKENS:-}" ] && TUNING_ARGS+=(--max-tokens "${OCR_MAX_TOKENS}")
[ -n "${OCR_MAX_TOOLS:-}" ] && TUNING_ARGS+=(--max-tools "${OCR_MAX_TOOLS}")

do_review() {
  "${COMMAND[@]}" --interrupt ocr review \
    --from "${FROM_REF}" \
    --to "origin/pr-${PR_NUMBER}" \
    --format json \
    --audience agent \
    --output "$TMPD/result.json" \
    --concurrency "${OCR_CONCURRENCY:-8}" \
    "${TUNING_ARGS[@]}" \
    "${BACKGROUND_ARGS[@]}" \
    "${RULE_ARGS[@]}" \
    >"$TMPD/ocr.stdout" 2>"$TMPD/ocr.stderr"
}

trap - ERR
set +e
do_review
rc=$?
if [ "${rc}" -ne 0 ] || [ ! -s "$TMPD/result.json" ]; then
  if [ -n "${OCR_LLM_FALLBACK_MODEL:-}" ] && [ "$rc" != 124 ] && [ "$rc" != 130 ] && [ "$rc" != 137 ] && [ "$rc" != 143 ]; then
    log "primary review failed (rc=${rc}); retrying with ${OCR_LLM_FALLBACK_MODEL}"
    ocr config set llm.model "${OCR_LLM_FALLBACK_MODEL}"
    do_review
    rc=$?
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
