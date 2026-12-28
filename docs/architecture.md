# Architecture

## Delivery → Job

1. **Receive.** `receiver.mjs` accepts `POST /webhook` and reads the raw body
   before parsing.
2. **Authenticate.** Provider is chosen by header (`X-Gitea-Event` ⇒ Gitea, else
   GitHub App). The HMAC-SHA256 signature is compared in constant time
   (`X-Hub-Signature-256`, or the hex `X-Gitea-Signature` for Gitea). Bad
   signatures are 401; accepted deliveries are 202 after durable admission or
   cancellation, before new review work starts.
3. **Authorize.** GitHub: `OWNER`/`MEMBER`/`COLLABORATOR` for `/review`.
   Gitea: collaborator permission `owner`/`admin`/`write`.
4. **Check current PR state.** The provider must confirm the PR is still open
   before the worker can launch. Unknown state refuses launch. Signed
   `pull_request.closed` deliveries recheck current state inside the runner's
   serialized cancellation owner so a
   late delivery does not cancel a reopened PR. Merges use that same event.
5. **Create the Job.** A `batch/v1` Job is named
   `ocr-<repo-label>-<pr>-<digest>` (manual runs get a timestamp suffix).
   The digest covers provider, repository, PR, base, full head SHA, instructions
   and the full-review flag. Only the repository label may be shortened. A
   duplicate delivery hits `409 AlreadyExists`, which is a no-op.
6. **Run.** The Job clones the repo, fetches `refs/pull/<n>/head`, runs
   `ocr review --from <base> --to <head> --format json`, then posts.

In the default backend Kubernetes is the queue. Closing a PR deletes only its
matching bridge Jobs, with exact provider/repository/PR environment checks and
UID/resource-version deletion preconditions. The Helm receiver role therefore
includes `delete` on Jobs, without broader cluster permissions.

The optional Docker backend owns a durable NFS queue. Close cancellation first
persists `cancelReason: pr_closed`; queued work never starts, and active work is
stopped through its verified container labels and ID. The terminal record is
`failed` with reason `pr_closed`. Startup rechecks queued and recovered running
PRs, covering close deliveries missed during downtime. An uncertain provider
lookup refuses startup without terminating existing containers. Persisted
cancellation resumes cleanup after a controller crash and never replays work.

The Docker receiver uses systemd `KillMode=mixed`. On a normal stop only
the receiver gets SIGTERM. Its lock holder must survive until the runner
settles owned workers and releases the lock by closing stdin. Queued jobs
remain durable for restart. The 90-second stop timeout still applies to
the service control group. Docker containers are outside that group.

During an orderly receiver stop, an active managed quick or deep review with unlimited
task and token budgets has up to 22 seconds to flush its native journal. Only a
validated checkpoint exit (75) permits a successor. Startup derives one durable
job name from the original run ID, rechecks the open PR and exact head and
preserves the original deadline. The replacement image receives only the prior
report and journal as read-only inputs and the same analyzer bundle. It must
pass native repository, source, rule, evidence and model compatibility checks.
Only complete coverage of the original partition can reach publication.

An abrupt kill may leave no manifest. An incompatible checkpoint, missing
journal or changed analyzer image fails closed. A receiver crash with a live
worker still reattaches to that same container. Closing a PR never requests a checkpoint.
Cancelling every first review can starve a busy PR. With checkpoints on,
the scheduler persists the running automatic quick baseline role across
reattachment and replaces only its queued successor. The trade-off is that
an obsolete initial comparison may finish. Publication still requires the
current head. The terminal writer derives a private checkpoint only from
complete native coverage, matching evidence, pinned Git tips and effective
review settings. The next worker requires confirmed absence of a public
checkpoint, matching authority, PR, branch, analyzer, policy, base and
merge base, and ancestor history. Unpublished findings and questions
require fresh assessment on the current PR diff. No stale comments transfer.

A push may interrupt an incremental quick worker through the same
flush protocol. A superseded parent remains cancelled and cannot resume
or publish its old head. The trusted runner can mount its journal, policy
and analyzer evidence read-only for the same PR, provider, branch, cache
and worker/analyzer images. The current worker checks ancestry, comparison
base, settings, rules, analyzer configuration, documents and per-path
signals. Impact selection uses the existing conservative import and symbol
heuristics. Native OCR registers the entire current selection first and
credits only matching settled clean fingerprints with matching repository,
runtime and model. No path is excluded by this partial reuse mechanism.
The Docker scheduler persists a 90-second initial quiet period, shortened
to 20 seconds for updates. The pending catch-up behind an active baseline
has no additional delay.
Waiting consumes no worker slot and survives restart. Explicit commands
do not wait for the quiet period. Preparation has no native handoff.
A successor must match the effective review depth stored at launch. Legacy
checkpoints come from quick mode only.

Both worker modes check the same provider state again before any OCR command or
checkout. This covers Kubernetes Pending Jobs that start after a close delivery
was missed. Closed PRs exit with code 3; unknown provider state exits with code 1.
Neither path runs inference or posts a failure review. Existing running workers
keep their immutable image until they finish; the worker-start guard applies to
the updated image.

## Job environment

| Variable | Meaning |
|---|---|
| `GIT_TOKEN` | provider token (installation token or Gitea PAT) |
| `GIT_PROVIDER` | `github` \| `gitea` |
| `GIT_SCHEME` / `GIT_HOST` / `GIT_AUTH_USER` | clone URL parts |
| `REPO`, `PR_NUMBER`, `BASE_REF`, `HEAD_SHA` | review target |
| `GITEA_API_URL`, `GITEA_BOT_LOGIN` | Gitea posting |
| `OCR_LLM_*` | endpoint, model, fallback, extra body, timeout |
| `CHECKPOINT_SHA`, `CHECKPOINT_BASE_SHA`, `CHECKPOINT_POLICY_SHA` | last fully reviewed head, base and policy digest, when the summary has one |
| `OCR_CHECKPOINT`, `OCR_RESOLVE_OUTDATED`, `OCR_ROUTE_SEVERITY_BELOW`, `OCR_ROUTE_CATEGORIES` | review policy, forwarded only when set |
| `OCR_NITS_FIRST_ROUND_ONLY`, `OCR_SKIP_UNCHANGED_REBASE`, `OCR_SEVERITY_RUBRIC`, `OCR_DEMOTE_UNQUOTED_IMPORTANT` | convergence, forwarded only when set |
| `OCR_BACKGROUND` | PR title + description, passed as `--background` |
| `OCR_INSTRUCTION` | manual `/review <instruction>` text, added as a rule |
| `OCR_EFFORT`, `OCR_TASK_TIMEOUT`, `OCR_MAX_TOKENS`, `OCR_MAX_TOKENS_BUDGET`, `OCR_MAX_TOOLS`, `OCR_EXCLUDE` | review tuning, forwarded only when set |

`GIT_TOKEN`, `OCR_LLM_TOKEN` and LLM values are env vars inside the Job pod;
Kubernetes Secrets are mounted as env, not files, for the token.

## Review policy

Docker workers reuse a bare Git object cache under
`OCR_DATA_ROOT/cache/git/<sha256>`. The key binds the effective provider,
scheme/authority and repository; credentials and review instructions are not
cache identity. LocalRunner provisions one worker-owned NFS leaf and mounts only
that leaf at its same absolute host/container path. `OCR_GIT_CACHE_DIR` is a
reserved runtime value. Existing containers retain their original mounts during
recovery; Kubernetes and direct workers without this value use the cold path.

The existing worker Git bootstrap holds a per-repository kernel `flock` through
bare initialization, fresh remote fetch, exact-head verification, retained-ref
pinning and shared-clone setup. It releases the lock before review. The checkout
has its own `.git`, refs, HEAD and index. Only objects are borrowed.
Managed quick jobs populate the index without writing a working tree. Source
reads use the pinned Git objects. Deep jobs still materialize the checkout. Both base
and head, plus borrowed checkpoint commits, have stable retained refs. Automatic
GC/maintenance and eviction are disabled. Later maintenance must take that same
lock and preserve every retained borrower's pins. A missing or unsafe cache,
unexpected origin/configuration or failed remote fetch fails the job; cached
objects never authorize a stale head or replace the PR-open/range/policy checks.

This adds no project execution or model file-write tool. The cache writer is the
trusted Git bootstrap, and no sibling cache or Docker socket is mounted. Shared
worktrees would couple administrative paths across `/workspace/repo` mounts;
independent shared clones avoid that coupling. Separate preparation containers
would add a second recovery lifecycle without an additional untrusted writer.

Retained checkout consumers also depend on these objects. A trusted collector
must validate the expected alternate and mount the same single cache leaf
read-only at the same absolute path before native Git export. It must never
derive host mounts from arbitrary repository alternates. Analyzer sandboxes get
the exported source, without a cache mount. Cache storage is not analyzer or
review evidence; measured network/write/latency benefits require separate proof.

Docker managed collection uses the same runner lock, worker deadline and
run identity. The worker requests the effective base and pinned head via an
atomic file in its private temporary directory. LocalRunner checks the exact
checkout alternate before invoking the native collector with fixed arguments.
The collector receives read-only source and cache mounts and a private output
directory. It receives no provider or model credentials. Its Docker access is
host-level authority, so both image IDs are operator-pinned. The nested
analyzers receive only the native source export in networkless sandboxes.

The worker sees the resulting bundle through a read-only mount. Native OCR
validates the range and schema. A failed or stale collection prevents model
dispatch. Recovery uses the original run label and name to find a collector
and waits for its exit before exposing the bundle. Cancellation stops that
collector before releasing the job. Checkpoint identity includes the analysis
image. Queued Docker jobs refresh routing, depth and concurrency with launch
credentials. Running containers retain their original environment.

Mirrors PR-Agent so both can be compared:

- **Rules from the base ref.** `.opencodereview/rule.json` is read from the
  *base*, never the PR head, so a PR cannot weaken the rules. A manual
  `/review <instruction>` adds one `**` rule (`merge_system_rule: true`),
  preserving the built-in rules. `OCR_EXCLUDE` globs are merged into the rule
  file's `exclude`.
- **Context.** The PR title and description go through `--background`, not a
  rule, clamped to OCR's recommended 2000 characters.
- **Severity.** `critical`/`high` → `Important —`, `medium`/`low` →
  `Nit —`; Important first; at most `OCR_MAX_NITS` nits inline.
- **Dedupe.** One finding per `path + category + existing code`.
- **Include overrides.** Some extensions are not in OCR's allowlist
  (`.gd`, `.md`, `.tscn`, `.tres`). `OCR_INCLUDE` globs are merged into the
  rule file's `include`, which bypasses the `unsupported_ext` gate.
- **Skip generated.** `node_modules`, `vendor`, lockfiles, `*.min.js`,
  generated code, and similar paths are dropped.
- **Fallback.** One retry with `OCR_LLM_FALLBACK_MODEL` if the primary run fails
  or produces no result.
- **Incremental.** Inline findings already posted by the bot are skipped.
  GitHub compares line intervals; Gitea compares the rendered body per path.
- **Checkpoints.** A fully covered run records
  `<!-- ocr-checkpoint: <head> base=<sha> policy=<digest> -->` in the summary; the next push
  requires compatible policy, identical base and strict ancestry. Automatic quick
  and manual reviews use the push delta or scope the full PR diff to changed and related
  files. Only fully assessed paths can resolve prior findings. The sticky stores independent quick
  and deep markers. Reuse requires matching guidance and depth.
  A leading `--full` (also after `deep`) is a separate request identity.
  It bypasses range reuse without becoming a model instruction. An applicable full-only
  evidence bundle requires the full range. An incomplete review keeps the
  previous owned checkpoint without advancing it.
- **Docker supersession.** Verify the current provider head before admission
  and launch. Save a new automatic request before cancelling automatic work
  on prior heads. Manual requests retain their own instruction and are
  checked for stale heads at launch and recovery.
- **Routing.** `OCR_ROUTE_SEVERITY_BELOW` / `OCR_ROUTE_CATEGORIES` move
  findings into the summary instead of opening threads; findings with no
  severity or category are never routed.
- **Convergence.** Nits are posted inline on a PR's first review only
  (`OCR_NITS_FIRST_ROUND_ONLY`); a rebase with identical head trees, changed paths, modes and old/new object IDs
  carries the previous review forward (`OCR_SKIP_UNCHANGED_REBASE`); a
  severity rubric defines Important (`OCR_SEVERITY_RUBRIC`); optionally, an
  Important finding that quotes no code is posted as a nit
  (`OCR_DEMOTE_UNQUOTED_IMPORTANT`). See the README.
- **Outdated threads (GitHub).** `OCR_RESOLVE_OUTDATED=true` resolves the
  bot's own eligible threads. Single-worker Docker uses the published ledger
  after success and a separate receiver credential. The worker saves private
  snapshots before publishing their digest. This keeps finding text out of
  public metadata while preserving recovery across failed writes. The receiver
  checks the current head and unresolved discussion before removing a resolved
  bot root with no replies. `report` previews only.
- **Summary.** One sticky comment with `<!-- ocr-summary -->`, updated in place;
  findings that cannot be anchored inline are listed there, and so are the
  files a partial run did not review (`manifest.coverage.failed`, with the
  classification and reason) and the reviewer's `warnings[]`. Cached tokens are
  shown when the provider reports them.

## Metrics

The receiver exposes `/metrics`. The Job reports back to `/report` with status,
tokens, elapsed and finding count, so counters describe completed reviews rather
than just deliveries.

## Design notes

- **Why a Job, not the receiver?** Reviews are long (minutes) and CPU/network
  heavy. Jobs are isolated, capped by `activeDeadlineSeconds`, and disappear
  (`ttlSecondsAfterFinished`).
- **Why no GitHub Checks API?** Review comments are the common denominator
  between GitHub and Gitea; Checks would be GitHub-only.
- **No self-update in the Job.** The CLI launcher runs `npm i -g` in the
  background when it sees a newer release, which unlinks `/usr/local/bin/ocr`
  mid-review. The Job image sets `OCR_NO_UPDATE=1` (and the receiver passes it
  too) so the pinned version is the version that runs.
- **Why one image per concern?** The receiver never installs the CLI; the Job
  image never holds provider webhook secrets beyond its own token.
