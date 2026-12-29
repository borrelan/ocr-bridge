# Pull request review report contract

`src/post-review.mjs` is the report entrypoint and formatter; its shared lifecycle,
coverage, API and thread modules own their respective boundaries. It consumes
the existing OCR JSON result; it does not call an LLM, execute the reviewed
repository's tests/builds, approve PRs, edit the PR description, or apply fixes.
The optional extended GitHub presentation takes inspiration from [Cubic's documented summaries
and incremental feedback](https://docs.cubic.dev/ai-review/key-features).
Presentation parity does not establish review-engine accuracy.

## Report style

Native reporting is the default. `OCR_REPORT_STYLE=extended` opts into the
enriched report; the only admitted styles are `native` and `extended`.

```sh
node src/post-review.mjs [--extended|--native] [--carry-forward|result.json]
```

A leading style flag overrides the environment for that invocation. With no
flag, historical result-file and carry-forward invocations keep working. Invalid
styles, unknown flags and extra arguments abort before any API requests. Native
keeps the original header, one primary message or reviewed-count line, Important/
Nit prefixes and basic coverage with file outcome counts, warnings, full unplaced/deferred findings and
checkpoint protections. It has no identity block, walkthrough, severity table,
detailed accounting or evidence overview. Extended retains all enriched output,
including Critical/High/Medium/Low GitHub prefixes. Both styles share one
publication pipeline and the same ownership, escaping, fingerprints, uncertainty
and checkpoint rules. Native carry-forward adds only the original rebase note
and checkpoint; extended carry-forward also refreshes identity lines.

The poster never calls an LLM. Native formatting needs no analysis payload.
The parent runner owns enabling engine `--analysis` for extended mode unless
`OCR_ANALYSIS=false`; a poster-only flag can display only analysis already
present in the result.

In OCR 1.14.11, analysis and file review run in parallel. The runner forwards
`OCR_MAX_TOKENS_BUDGET` (review) and `OCR_ANALYSIS_MAX_TOKENS_BUDGET` (analysis)
only when configured; both native defaults are unlimited, as is explicit `0`.
The bridge adds no default total cap. These are separate from the finite
`OCR_MAX_TOKENS` per-group context ceiling and the existing job deadline.
An analysis token-budget stop does not establish that file review stopped on a
budget. Native review cancellation, timeouts and failed items remain visible.
Quick reviews with partial verifier failures can resume once in the same job.
The worker rechecks the open PR and uses the same session, range, rules, evidence
and job deadline. Positive task timeouts or review token budgets disable this
retry. The original partial report survives unless the complete child reuses
every successful item and completes exactly the failed items. Both reports
remain available to operators. Deep analysis never uses this recovery path.

Low-severity performance observations stay in the summary. Open questions stay
out of both public report formats. The native result retains the raw list.
Complete quick jobs save distinct file/message pairs in private job scratch
(`tmp/<job>/review-questions.json`, mode 0600). For an explicit `/review deep`
Docker mounts only that file read-only from the matching successful job.
The worker checks provider, repository, PR, target branch, base and head
before adding untrusted leads to each file's existing policy. Missing or
stale context leaves the full investigation independent. Kubernetes jobs
have no shared scratch across revisions.

## Inputs and identity

The runner supplies these existing/environment metadata fields:

| Variable | Meaning |
| --- | --- |
| `OCR_REVIEWED_HEAD` | Actual fetched/reviewed commit; preferred for inline API `commit_id` |
| `HEAD_SHA` | Requested webhook commit; displayed separately, never substituted as evidence of the actual review |
| `OCR_BASE_SHA` | Actual base commit |
| `OCR_FROM_REF` | Effective starting ref used by OCR |
| `OCR_FROM_SHA` | Resolved starting commit; required to admit behavior analysis |
| `OCR_REVIEW_MODE` | `full`, `incremental` (push delta), `scoped` (full PR diff on selected paths), or `carried` |
| `OCR_GITHUB_APP_ID` | Public positive numeric App ID used to establish comment ownership |
| `OCR_BOT_LOGIN` | Exact REST bot login, including `[bot]`, for responses lacking App metadata |
| `GITEA_BOT_LOGIN` | Exact Gitea account login; resolved through authenticated `/user` when unset |

Missing report identity/range metadata is displayed as `unknown`. Behavior
analysis requires full resolved commit identities, not a ref name or requested
webhook head. The legacy
inline transport may use `HEAD_SHA` when no actual reviewed head was supplied.
The runner remains responsible for review range correctness and stale-worker
fencing. The poster reports both identities if the requested and reviewed heads
differ; it does not claim that they match.

GitHub publication requires an App ID or configured bot login. A discovered
comment is owned only when `user.type` is `Bot` and:

- its `performed_via_github_app.id` matches `OCR_GITHUB_APP_ID`; or
- that metadata is absent and `user.login` exactly matches `OCR_BOT_LOGIN`.

A mismatched App ID cannot be overridden by a matching login. The poster imports
`appId` and `ownedGithubComment` from `src/comment-identity.mjs`, the shared
ownership boundary used by receiver checkpoint admission. Merely being a
Bot, or copying a report marker, grants no ownership. Configure the login as
well as the ID when the API omits App metadata. Gitea retains its existing
provider authentication, comment discovery, body deduplication, legacy inline
prefixes and severity routing; GitHub App requirements do not apply to it.
Gitea sticky discovery and mutation both require the exact `GITEA_BOT_LOGIN`
author and a standalone summary marker. Human, foreign and missing-author
markers confer no mutation authority, including in carry-forward mode. When
unset, authenticated `GET /user` must supply an ASCII account login of 1–255
characters, starting with a letter/digit and containing only letters, digits,
underscores, periods or hyphens. Invalid identity or endpoint failure aborts with
a finite error before comment discovery or publication. Explicit configured
login remains supported and avoids that lookup. This does not
change the existing Gitea review-comments adapter or its position mapping.

## Report state and coverage

The extended summary includes actual/requested commit identities, range/mode,
status, file count, a severity count table and delivery accounting. Its data comes from
OCR JSON and actual poster outcomes, not inferred codebase validation.

- **Failed:** JSON `status: failed`, manifest `terminal_state: failed`, or a
  manifest `run_failure`; public text is the finite failure notice.
- **Partial:** JSON/manifest partial status, nonempty `manifest.coverage.failed`,
  or waived selected items that were not reviewed.
- **Skipped:** JSON `status: skipped` or the existing “no items were selected” message.
- **Complete:** JSON `status: complete` or `success`, manifest schema
  `ocr.run-manifest/v1`, `terminal_state: complete`, and a nonempty selected set
  partitioned exactly into completed/reused items, with no failed/waived items,
  run failure, or failed/partial/skipped signal.
- **Unknown:** missing/malformed coverage or an unrecognized success state.

Complete means complete for the selected items. It does not mean every changed
file, dependency, code path, test or build was validated. Excluded finding counts
are not excluded-file counts; a skip does not invent an exclusion inventory.
Both styles report separate selected, completed, reused, failed, waived and
excluded file counts from their manifest arrays. Missing, unsupported or malformed
arrays are reported as `unknown`. Native `summary.files_reviewed` is the
dispatchable selected count, even on failure; it is never used as the completed
count. For example, 948 selected with 9 completed and 939 failed means 9 reviewed,
not 948. Reused coverage is identified separately from work completed in this run.
Completion admission validates item IDs and source fingerprints, matching selected/terminal identities,
disjoint terminal partitions, exhaustive selection coverage and excluded-set
separation. An empty failed array alone cannot advance a checkpoint.
A native `review_filter_unavailable` warning makes the report partial unless it
already failed. The bridge keeps affected candidates in the operator result and
withholds them from inline comments and the public summary. It matches the exact
native group key, including commas in filenames. If any affected group cannot
be identified, it withholds all candidates. No checkpoint advances or threads
resolve from this report.

Coverage failures and producer warnings are shown separately. Diagnostic lists
show ten entries plus the remaining count. Full finding fallback evidence is
not truncated.

The parent runner may publish a terminal failure using:

```json
{
  "status": "failed",
  "message": "Review could not complete",
  "comments": [],
  "warnings": [{
    "code": "review_execution_failed",
    "message": "Review execution failed; retained logs are available to the operator."
  }],
  "manifest": { "coverage": { "failed": [] } }
}
```

This replaces the owned sticky summary, retains the prior model-round count,
omits a checkpoint, and performs no thread resolution. The known failure code
uses the fixed public message, even if its message field contains an exception.
Other JSON warning/reason strings must already be safe producer diagnostics;
private provider exceptions and retained NFS logs are not report inputs.

## Finding and accounting rules

Extended GitHub inline findings retain Critical/High/Medium/Low and category, the complete
explanation, optional quoted code and optional suggestion. Every finding states
that its evidence is model analysis and execution is not demonstrated. There is
no calibrated confidence score or merge-safety claim.

The extended behavior walkthrough admits only the public Markdown `analysis` field with
`analysis_meta.schema_version: ocr.review-analysis/v2`. Its comparison `old`
must equal `OCR_FROM_SHA`; comparison `head` must equal every supplied actual
review identity (`OCR_REVIEWED_HEAD`, context `head`, JSON `head_sha` or JSON
`context.head`). These identities must be full 40-character commit SHAs. A
requested `HEAD_SHA` alone cannot qualify the analysis. Missing, mismatched,
failed or unsupported analysis produces a finite unavailable explanation.

Analysis execution is labeled Complete or Partial independently of core
coverage. Native `completed` requires `submission_accepted: true`. Legacy
`complete` remains supported. A model-declared partial report is labeled
separately. A partial analysis stopped by `token_budget` explicitly says so.
`declared_completion` cannot override `execution_status`. Analysis is escaped
through the same control-marker-safe Markdown boundary as findings, limited to
20,000 source characters, and explicitly marked when truncated. `analysis_raw`,
repository/artifact paths, observations, sessions and other analysis metadata
are never projected into the report. A walkthrough is model analysis, not
evidence of executed tests.

Only Low is subject to the GitHub nits limit/first-round policy. Configured
severity/category routing still moves findings into the summary. The existing
unquoted-high/critical demotion policy remains opt-in and displays its original
severity when applied. Invalid anchors and API-rejected inline comments retain
their complete evidence/suggestion in the sticky summary and are counted as
unplaced. A publication problem is visible independently of review coverage.

For every invocation of `main`:

```text
raw input findings = excluded + duplicate input findings + admitted
admitted = posted inline + already reported + summary-only + unplaced
```

Within a run, exact path/category/code/explanation identities collapse to the
highest severity. Different explanations at the same snippet survive. Across
legacy reports without bound lifecycle context, suppression requires the same path, overlapping anchors, and a matching
SHA-256 fingerprint of that identity plus severity. Escalation remains visible.
Without matching fingerprints, only identical nonempty rendered bodies can
match. Historical Important/Nit bodies without fingerprints may match their
exact safe native rendering at an overlapping anchor, even after a style switch.
New native/extended GitHub comments carry the same severity-sensitive fingerprint.
Location alone never matches; this is conservative exact deduplication,
not semantic root-cause recognition. Moved/rephrased findings may be repeated.

## Evolving GitHub reviews

The serialized Docker worker maintains one cumulative report and stable finding
identities. Existing finding comments are updated with `PATCH`; only genuinely
new findings enter new inline review batches. Those batches have an empty review
body: the full report stays in its original sticky comment. GitHub cannot add new
threads to a submitted review or move an existing comment's anchor. A moved finding
therefore keeps its thread and gains a link to its latest reviewed source location.

The sticky summary shows current results. Successful serialized Docker reviews
show the remaining count, scope and reviewed commit. Unplaced findings and
outstanding findings without threads remain visible. Internal history records
new, open, updated, resolved, reopened and not-rechecked findings. Resolution means a finding was absent from a complete full review that
covered its file under the same base and review policy. It does not claim execution
of a fix. Scoped runs require the full merge-base comparison for each reassessed path. Partial, delta-only, failed, waived, excluded or unassessed work cannot
clear historical findings merely by omitting them. A recurrence reuses the original
logical identity and creates a fresh anchor if cleanup removed the thread. Replaying the same run does not count another recurrence.

Line and severity changes preserve identity. For changed explanations, native
review receives the relevant historical IDs in file-specific rules. It can return
`[OCR-ID:<id>]` at the start of a finding's content; the publisher removes this
internal reference and validates it against owned history and file scope. Unknown,
conflicting or cross-file references do not reassign historical issues. Unreferenced
same-code ambiguity is retained for inspection, never guessed to be a fixed issue.
Distinct defects at the same snippet remain distinct.

Historical context is composed through native `ocr delegate rule --format json`.
The wrapper preserves its resolved rules, original ordered fallback rules and
include/exclude settings. It adds only the relevant file's prior findings. A policy
hash is captured before adding history, so each new history snapshot does not
pretend that the substantive review policy changed.

The serialized GitHub worker mounts only its repository and PR's findings
directory under the runner's durable state root. Each publication writes and
syncs a content-addressed snapshot before linking it from the owned sticky
with an `ocr-lifecycle:v2` digest. Preserve this directory across upgrades
and backups. Missing, damaged or mismatched snapshots block publication.
The first update migrates an existing embedded v1 ledger. Upgrade the
receiver and worker together before writing v2. Inline `ocr-issue` markers are delivery receipts. Publication intent is
saved before creating comments; uncertain creates are recovered by inspecting
owned receipts, not blindly replayed. Corrupt or foreign-scope history is refused
rather than silently reset. Complete discovery, current-head checks and the
runtime-owned generation stamp prevent older runs from replacing newer results.
Physical GitHub comment limits are checked before writes; oversized reports fail
explicitly with the native result retained, rather than dropping findings.

Lifecycle publication requires the runner's `OCR_PUBLICATION_SERIALIZED=1`
capability. The single-worker Docker runner supplies it; it is not a user setting.
Parallel Docker execution and upstream Kubernetes Jobs do not claim this capability
and retain legacy reporting. They cannot overwrite an existing lifecycle ledger.
GitHub provides no documented compare-and-swap update for issue comments, so
conditional HTTP headers are not presented as a concurrency lock.

Finding history and GitHub's conversation state are separate. With
`OCR_RESOLVE_OUTDATED=off`, remote conversation resolution remains untouched.
Explicit `report` only previews eligible actions. Explicit `true` may synchronize
qualified bot-owned threads. After confirmed publication the receiver removes
resolved single-comment roots only after checking the current PR head, thread,
bot author, exact receipt and absence of replies again. It preserves discussion
and never automatically reopens a human resolution. A reopened logical finding remains visible in the report even
when automatic conversation changes are disabled. Single-worker Docker checks
the published generation, head and depth checkpoint before requesting a
repository-scoped installation token with Contents write in the receiver.
The optional per-finding `assessmentKey` binds the base and policy of the last
observation across intervening reviews. Older entries with unknown provenance
stay open until reassessed. Upgrade workers together before writing this field
because older strict readers reject it.

## Persistence and ownership boundaries

The existing `ocr-summary`, `ocr-round`, `ocr-checkpoint` and `ocr-carried`
markers remain. Publisher-owned `ocr-finding` fingerprints are new. Model prose,
paths, categories and metadata cannot emit HTML/control markers. Suggestions
containing control comments are shown as escaped evidence rather than offered
as commit-ready replacements. No formatter-generated metadata is trusted merely
because it appears in a human/other-App comment.

GitHub issue/review comments are read in pages of 100, up to 1,000 pages; an
incomplete sticky lookup aborts publication. Failed dedupe discovery blocks
inline publication, retains its findings as unplaced in the summary, adds a
finite warning and causes a nonzero exit. Gitea nested comment discovery also
fails closed rather than treating an incomplete collection as empty. Owned
summary discovery is repeated before writing. The existing runner must serialize/fence publication per PR;
GitHub comment creation is not an atomic compare-and-create operation. Parent
integration must apply equivalent ownership/pagination to receiver checkpoint
discovery, and forward identity/range variables into the worker.

Only complete selected core coverage with every eligible inline finding confirmed
posted or owned-existing can produce a new checkpoint. Intentionally routed or
deferred nits remain explicitly counted as summary-only; this does not claim
that they were posted inline. Failed, partial, skipped and unknown reviews omit
it so the next review falls back to the full range. Inline placement, discovery
or publication failure prevents advancement, even if some findings were posted,
and exits nonzero after writing the summary. An existing checkpoint from the
currently owned summary is retained on publication failure when core coverage
is complete; it is never replaced by the attempted head. Terminal core failures
still clear it.

Network failures, invalid success responses and HTTP errors other than explicit
400/422 rejection have uncertain publication outcomes. Such a batch is never
replayed individually, remaining inline submission stops, and the summary warns
that unconfirmed findings may already exist. Only a multi-finding batch rejected
with HTTP 400/422 is split into individual submissions; a single submission is
never blindly retried. Confirmed prior successes remain counted. API errors
carry finite status messages and a numeric `status` property without response
bodies, URLs or provider exception text. Operational publication warnings and
CLI failures do not project raw exceptions.

A rebase with identical Git change records can carry a non-lifecycle report
forward when the owned checkpoint still matches the prior head, base and
worker policy. Missing policy digests require review. Reports with lifecycle state instead require the guarded review path; a
legacy carry-forward cannot bypass its current-head and generation fences.
Inline fallback delivery does not change model coverage. Same-run recovery
preserves the round and nits routing, and unresolved delivery uncertainty blocks
checkpoint advancement even when a finding is no longer selected inline.

Outdated-thread cleanup remains opt-in/report-only according to existing
configuration. It only considers the verified bot's own threads. Every observed
author must be that Bot, replies must be complete (`hasNextPage: false`), and a
current finding must not cover the thread. Human replies, missing reply metadata
or further reply pages prevent resolution. Outdated status is not presented as
executed proof of a fix. Legacy thread enumeration retains its first-page behavior. Lifecycle synchronization
requires complete paginated discovery and checks the assessed head before each
mutation; a subsequent PR push stops synchronization.

## Validation and compatibility review

Focused proof uses only loopback mock GitHub/Gitea APIs:

```sh
node --test src/post-review.test.mjs
```

The cases cover severity/routing, same-anchor distinct defects and escalation,
admission/accounting, full fallback evidence, complete/partial/skipped/failed/
unknown coverage, safe failure output, control-marker injection, owned summary
updates, later-page discovery/deduplication, foreign Bots, login fallback,
checkpoint/carry continuity and protected human/incomplete replies. Additional
regressions cover qualified analysis, mismatched range withholding, partial
analysis with complete core coverage, truncation/control markers, discovery 503,
accepted-but-500/disconnected publication, 400/422 splitting, partial confirmed
delivery and preservation of an owned prior checkpoint.
Large-review regressions cover 948 selected with zero or nine completed,
unknown legacy coverage, reused items, missing/duplicate/overlapping or mismatched
terminal items, excluded-set overlap, waived items and contradictory run failure.
Shell regressions prove absent/zero/explicit budget mapping in both styles,
independent context ceilings and an unchanged full input range.
Publisher, lifecycle and thread regression modules reuse the shared loopback API
harness. Four sequential publisher invocations prove one report, stable threads,
new-only batches and resolved/reopened history. Recovery cases cover ambiguous
creates, late receipts, stale generations, malformed history and retained checkpoints.
Style regressions prove native defaults, exactly one primary reviewed/skip/failure
notice, no extended overview in native mode, CLI precedence, invalid-style zero
requests, legacy carry-forward, cross-style exact deduplication, authenticated
Gitea identity resolution and retained native publication failure protections.

Direct author self-review: ownership remains in the canonical poster; OCR JSON
and existing markers are retained; the report/runner metadata boundary changes
coherently. Compatibility is preserved for Gitea transport, routing, body
deduplication and prefixes; failure handling coherently changes to fail closed.
The owner chain is runner JSON/resolved identities → canonical poster projection
→ shared ownership admission → review POST → owned sticky summary. The summary
is the sole persisted checkpoint writer. No parallel formatter, runtime store or
controller was introduced. Publication uses bounded batches and stops at
uncertain outcomes; there is no new retry owner. A summary write itself can also
have an uncertain remote outcome: the process fails nonzero and does not retry
the write. The single-worker Docker runner supplies the publication fence; parallel runners
cannot overwrite lifecycle reports. GitHub comment writes are not transactional.
Parent receiver/runner wiring, concurrency fencing, independent review and the
real GitHub App path remain integration proof owned by the parent. Mock passing
counts are not deployment or independent product acceptance.
