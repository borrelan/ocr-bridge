# ocr-bridge

A small, self-hosted bridge that runs
[OpenCodeReview](https://github.com/alibaba/open-code-review) on pull requests
as **ephemeral Kubernetes Jobs**, with optional **local Docker jobs** for hosts
without a cluster. Kubernetes remains the default; existing Helm deployments
keep their Job, service-account and Secret configuration.

This fork is based on [hybridindie/ocr-bridge](https://github.com/hybridindie/ocr-bridge)
at `6f963eb136144263bf5529e685bf7473766c3119`. Docker is an additive backend,
selected explicitly with `OCR_RUNNER=docker`. See [local deployment](docs/local-deployment.md)
and optional [extended review reports](docs/review-report.md). Native reporting
remains the default; select `OCR_REPORT_STYLE=extended` or worker `--extended`
for the richer report. Installation settings and credentials
belong outside version control; only generic examples are published.

The single-worker Docker path maintains [one evolving GitHub review report](docs/review-report.md#evolving-github-reviews), updating existing finding threads and tracking resolved/reopened findings without reposting the entire review on each push.

It is a webhook receiver — not a GitHub Action — so it works with a **GitHub
App** *or* **Gitea**, keeps long reviews off your CI runners, and talks to any
OpenAI-compatible LLM endpoint (vLLM, LiteLLM, MLflow AI Gateway, Ollama Cloud,
…).

```
 provider webhook (HMAC)
        │
        ▼
 ┌──────────────┐   create Job    ┌───────────────┐
 │  receiver    │ ──────────────► │  review Job   │
 │  (1 replica) │                 │  (per PR/SHA) │
 └──────┬───────┘                 └───────┬───────┘
        │ /metrics, /report               │ git fetch + `ocr review`
        ▼                                 ▼
   Prometheus                     provider REST API
                                  (inline + sticky comments)
```

- **Provider-neutral**: GitHub App (installation tokens) or Gitea (access token).
- **One Job per PR head SHA**; duplicate deliveries are 409 no-ops.
- **Policy parity with PR-Agent**: severity prefixes, Important-first, capped
  nits, one finding per root cause, generated-path filtering, base-ref rules,
  PR title and description as `--background` context, fallback model,
  incremental comments, sticky summary.
- **Incremental across pushes**: a fully covered review records a checkpoint,
  and compatible commands and automatic quick reviews target changes and related PR files. Outdated bot threads
  can be resolved automatically (GitHub).
- **Reviews converge**: nits inline on the first review only, no re-review
  of an unchanged rebase, and a severity rubric for Important findings
  ([why](#why-reviews-dont-converge)).
- **Partial runs are explained**: files OCR could not review and its warnings
  are listed in the summary, with the reason.
- **Metrics**: webhooks, jobs, reviews, tokens, findings, duration.

## Quick and deep reviews

With a compatible fork worker, set `OCR_REVIEW_DEPTH=quick` on the receiver
to review grouped changed hunks first. For Docker, set `OCR_JOB_IMAGE` and
`OCR_ANALYSIS_IMAGE` to local immutable `sha256:` image IDs and `OCR_DOCKER` to
the absolute Docker CLI path. The job image must contain a trusted native OCR
binary with source-only collection support. Docker quick mode requires these
settings. Kubernetes still uses separately provisioned evidence.

The Docker runner starts a trusted collector for the selected commit range.
Only that collector receives the Docker socket. Treat the job image as
host-privileged software. Review workers and source analyzers have no socket.
Collection failure stops the review before inference. Quick review separates
unresolved questions and skips the second sweep
and walkthrough. Its independent verifier can request targeted reads.

All command names (`/review`, `/ocr`, `/open-code-review` and `@open-code-review`)
share the same rules. A compatible repeat at the same head skips inference.
Use `/review --full` or `/review deep --full` to force a fresh comparison.
The flag goes before any guidance and does not change the saved policy.
A fresh comparison still uses Git caching and configured source analyzers.

A trusted reviewer can request `/review deep` followed by optional guidance
on the PR. The first deep review covers the full PR. Later requests with matching guidance reuse the deep checkpoint,
using the configured effort and Analysis settings. Docker workers can reuse private quick-review questions
for the same repository, PR, target branch, comparison base and head. Both modes retain the normal publication guards.
Existing installations default to `deep` until explicitly switched.

## Contents

- [Quick start](#quick-start)
- [Local Docker deployment](docs/local-deployment.md)
- [GitHub App setup](docs/github-app.md)
- [Gitea setup](docs/gitea.md)
- [Configuration](#configuration)
- [How it works](docs/architecture.md)
- [Security](docs/security.md)
- [Design write-up](docs/blog/2026-11-13-self-hosting-opencodereview.md)
- [Development](#development)

## Quick start

For the default Kubernetes backend: Kubernetes, Helm 3, an OpenAI-compatible endpoint, and a Git host
webhook.

### 1. Build and publish the images

Published upstream defaults follow the chart version: `ocr-receiver:<chart>` and `ocr-job:<ocr-cli>-bridge<chart>`. This fork's worker pins OCR 1.14.11; build your own images and set both `image.*.repository` and `image.*.tag` rather than assuming the upstream registry contains this fork.

```bash
podman build -t ghcr.io/you/ocr-receiver:0.5.1 -f Dockerfile.receiver .
podman build -t ghcr.io/you/ocr-job:1.14.11-bridge0.5.1 -f Dockerfile.job .
podman push ghcr.io/you/ocr-receiver:0.5.1
podman push ghcr.io/you/ocr-job:1.14.11-bridge0.5.1
```

`ocr-job` pins the CLI (`ARG OCR_VERSION`); bump the tag with it. Add
`--build-arg GIT_SHIM=true` to install the optional `git grep` wrapper
([below](#code_search-and-pcre)).

### 2. Create the secrets

```bash
# Provider secrets (keys are fixed)
kubectl create ns ocr
kubectl -n ocr create secret generic ocr-app \
  --from-literal=app-id=123456 \
  --from-literal=webhook-secret="$GITHUB_WEBHOOK_SECRET" \
  --from-file=private-key.pem=./private-key.pem

kubectl -n ocr create secret generic ocr-gitea \
  --from-literal=token="$GITEA_TOKEN" \
  --from-literal=webhook-secret="$GITEA_WEBHOOK_SECRET"

# LLM gateway token
kubectl -n ocr create secret generic ocr-llm --from-literal=token="$LLM_TOKEN"
```

Omit unused providers and disable them in `values.yaml`.

### 3. Install

```bash
helm install ocr-bridge deploy/helm/ocr-bridge -n ocr \
  --set llm.url=http://vllm.ai.svc.cluster.local/v1 \
  --set llm.model=Qwen3.8-27B \
  --set image.receiver.repository=ghcr.io/you/ocr-receiver \
  --set image.job.repository=ghcr.io/you/ocr-job
```

`LLM_MODEL` is the **bare** endpoint name when you talk to a gateway/LiteLLM —
an `openai/` prefix is stripped by LiteLLM clients and is *not* valid here.

### 4. Expose `/webhook`

Point an Ingress, Tailscale Funnel, or a tunnel at
`ocr-bridge.<ns>.svc.cluster.local:8080`. Then configure the provider:

- GitHub App → [docs/github-app.md](docs/github-app.md)
- Gitea → [docs/gitea.md](docs/gitea.md)

### 5. Prove it

```bash
# unsigned POST must be 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://ocr.example.com/webhook \
  -H 'Content-Type: application/json' -d '{}'

kubectl -n ocr get jobs,pods
kubectl -n ocr logs job/ocr-<repo>-<pr>-<sha> --tail=100
```

A successful run posts inline comments plus one sticky summary beginning with
`<!-- ocr-summary -->`.

## Manual trigger

Comment on the PR:

| Comment | Effect |
|---|---|
| `/review` | review the current head |
| `/ocr`, `/open-code-review` | aliases |
| `@open-code-review` | mention form |
| `/review focus on auth` | add a one-off instruction rule |

Accepted GitHub review commands receive an 👀 reaction after durable admission.
This acknowledges queued or already-running work; it is not a completed review.
The existing job deadline also bounds Git preparation and native OCR execution,
reserving the final minute for graceful result flushing and publication. Expired
or failed work publishes its retained partial/error result when the provider is
reachable, without advancing a completion checkpoint. The outer runtime deadline
remains the final containment boundary.

GitHub gates commands on `OWNER`/`MEMBER`/`COLLABORATOR`
(`policy.allowedAssociations`). Gitea has no `author_association`, so the
receiver checks the collaborator permission API and accepts owner/admin/write.

## Configuration

Set under `policy`, `llm`, `job`, `providers` in `values.yaml`; they map to the
pod's environment.

| Value | Env | Default | Notes |
|---|---|---|---|
| `providers.github.enabled` | — | `true` | GitHub App webhooks |
| `providers.gitea.enabled` | — | `true` | Gitea webhooks |
| `providers.gitea.apiUrl` | `GITEA_API_URL` | — | in-cluster `/api/v1` base |
| `providers.gitea.botLogin` | `GITEA_BOT_LOGIN` | — | scopes incremental dedupe |
| `llm.url` | `OCR_LLM_URL` | — | OpenAI-compatible base URL |
| `llm.model` | `OCR_LLM_MODEL` | — | e.g. `Qwen3.8-27B` |
| `llm.fallbackModel` | `OCR_LLM_FALLBACK_MODEL` | — | retried once on failure |
| `llm.extraBody` | `OCR_LLM_EXTRA_BODY` | — | JSON merged into requests |
| `policy.maxNits` | `OCR_MAX_NITS` | `3` | max low-severity inline |
| `policy.incremental` | `OCR_INCREMENTAL` | `true` | skip posted findings |
| `policy.concurrency` | `OCR_CONCURRENCY` | `4` | file reviews in parallel |
| `policy.include` | `OCR_INCLUDE` | — | globs that bypass the extension allowlist, e.g. `**/*.gd` |
| `policy.exclude` | `OCR_EXCLUDE` | — | globs added to the rule file's `exclude` |
| `policy.effort` | `OCR_EFFORT` | CLI (`medium`) | `--effort`: 1/2/3 review rounds |
| `policy.taskTimeout` | `OCR_TASK_TIMEOUT` | CLI (15, scaled by effort) | `--timeout`, minutes per subtask |
| `policy.maxTokens` | `OCR_MAX_TOKENS` | CLI (200k) | `--max-tokens`, prompt ceiling per subtask; keep it below the model's context |
| `policy.maxTokensBudget` | `OCR_MAX_TOKENS_BUDGET` | — (unlimited) | `--max-tokens-budget`, total tokens per review; a runaway guard |
| — | `OCR_ANALYSIS` | `false` (native), `true` (extended) | include the native peer behavior/impact analysis |
| — | `OCR_ANALYSIS_MAX_TOKENS_BUDGET` | — (unlimited) | `--analysis-max-tokens-budget`, total tokens for analysis only |
| `policy.maxTools` | `OCR_MAX_TOOLS` | CLI | `--max-tools`, tool-call rounds per subtask |
| `policy.checkpoint` | `OCR_CHECKPOINT` | `true` | review `<checkpoint>..<head>` on later pushes ([below](#cross-push-checkpoints)) |
| `policy.resolveOutdated` | `OCR_RESOLVE_OUTDATED` | `report` | `false` \| `report` \| `true`; GitHub only |
| `policy.routeSeverityBelow` | `OCR_ROUTE_SEVERITY_BELOW` | — | findings at or below this severity go to the summary |
| `policy.routeCategories` | `OCR_ROUTE_CATEGORIES` | — | categories that go to the summary, e.g. `style,documentation` |
| `policy.nitsFirstRoundOnly` | `OCR_NITS_FIRST_ROUND_ONLY` | `true` | nit threads on the first review only |
| `policy.skipUnchangedRebase` | `OCR_SKIP_UNCHANGED_REBASE` | `true` | carry the review forward when a rebase left the patch unchanged |
| `policy.severityRubric` | `OCR_SEVERITY_RUBRIC` | `true` | `true`, `false`, or replacement rubric text |
| `policy.demoteUnquotedImportant` | `OCR_DEMOTE_UNQUOTED_IMPORTANT` | `false` | post an Important finding that quotes no code as a nit |
| `policy.commands` | `OCR_COMMANDS` | `/review,/ocr,/open-code-review` | |
| `policy.allowedAssociations` | `OCR_ALLOWED_ASSOCIATIONS` | `OWNER,MEMBER,COLLABORATOR` | GitHub only |
| `job.deadlineSeconds` | `OCR_JOB_DEADLINE_SECONDS` | `3600` | activeDeadlineSeconds |

The tuning values are passed to `ocr review` only when set, so an empty value
keeps the CLI default. Per-repository rules, `include` and `exclude` belong in
`.opencodereview/rule.json` on the base branch; the Job merges them with the
values above.

The review and analysis total budgets are independent and opt-in; an explicit
`0` also means unlimited. Neither changes `OCR_MAX_TOKENS`, the finite per-group
context ceiling, or the job deadline. Extended presentation does not impose a
total token cap or select fewer files. OCR 1.14.11 runs file review and analysis
in parallel; a partial walkthrough is separate from file-review coverage.
Its native `--analysis` mode cannot be combined with `--resume`, so removing a
token cap does not guarantee that a large PR finishes within the job deadline.
Quick reviews can automatically resume failed verifier items once within the
same job when the PR is still current and the retry conditions in
[the review report](docs/review-report.md) hold. Deep analysis is excluded.

The PR title and description reach the model through `--background`, OCR's
channel for requirement context. The receiver joins them (title first) and
trims the result at a line or word boundary to the recommended 2000
characters; the Job clamps it again.

### Cross-push checkpoints

The Docker receiver waits 90 seconds for an initial automatic review and
20 seconds for updates after a successful job or known checkpoint. Commands
run without that delay, including a command that joins a pending review.

With checkpoints enabled, the first running automatic quick review stays
on its pinned commit. Pushes replace a single pending revision, eligible as
soon as the worker finishes. A moved head receives no stale review. The next
worker uses the completed private baseline when no public checkpoint exists,
rechecking changed and related files plus files with unpublished findings
or investigation questions. Incompatible comparisons widen to a full review.
Closing the PR still cancels both jobs.

If a push interrupts an incremental quick review, the bridge gives OCR up
to 22 seconds to save settled work. The next compatible worker collects
fresh evidence and can reuse clean assessments from the superseded head.
Changed or related paths, changed analyzer signals, findings, open questions
and unfinished files receive fresh review. A partial report never advances
the public checkpoint. Missing or incompatible inputs fall back to review.

After a complete review, the published checkpoint also enables range selection.

1. When a complete native manifest proves every selected item completed or was
   reused, with no failed or waived items and no run failure, the poster appends
   `<!-- ocr-checkpoint: <head> base=<base sha> policy=<digest> -->` to the sticky summary.
   Reports count selected, completed, reused, failed, waived and excluded files
   separately. Missing coverage is unknown; `summary.files_reviewed` is not
   completion evidence.
2. On the next `pull_request` event the receiver reads that marker and passes
   `CHECKPOINT_SHA`, `CHECKPOINT_BASE_SHA` and `CHECKPOINT_POLICY_SHA` to the Job. A manual `/review`
   uses the configured depth by default. Explicit `/review deep`
   uses its own `ocr-deep-checkpoint` marker. An intervening quick review
   preserves it. Guidance is compared exactly after trimming the command.
   Changed guidance requires a new assessment.
3. A versioned compatibility contract binds the trusted base rule, analyzer image,
   model, effort, language, scope, PR background and other review settings.
   Compatible rebuilds preserve it. Bump the contract in `checkpointPolicy`
   when a release changes assessment semantics. Only explicitly identified
   predecessors can migrate byte-based checkpoints with matching inputs.
4. The base must match, the requested head must be current and the checkpoint
   must be a strict ancestor. Otherwise the worker reviews the full PR.
5. Automatic quick updates and manual requests compare the push and current PR diffs. Independent
   additions can use the push range. To revisit existing hunks or likely callers
   and dependencies, the worker keeps the full comparison and its analyzer
   evidence and excludes unrelated paths from model selection. Declaration,
   call and import matches are hints. Dynamic dispatch and transitive effects
   may require a manual `/review deep`. Reverted paths use the push range.
   Ambiguous paths or oversized comparisons fall back to a full review.
   A quick checkpoint cannot establish previous deep coverage.

### Resolving outdated threads

With `policy.resolveOutdated: report`, each GitHub run logs which of the bot's
own outdated, unresolved threads (GraphQL `reviewThreads`) it would resolve. A
thread with any human reply, or one whose lines a current finding still
covers, is never touched. Once the reports look right, set it to `"true"`.
For single-worker Docker lifecycle reviews, the receiver checks the published
ledger and current head before syncing bot-only threads. Enable Contents write
on the GitHub App and approve the installation change for this mode. The
receiver requests that permission only for thread synchronization. Checkout,
worker and refresh credentials request Contents read. Resolved OCR roots without
replies are removed after confirmation. Human discussions are preserved.
The sticky report shows current results. Back up the PR-specific snapshots
under the runner's state directory with the rest of its data.
Gitea has no thread-resolution API, so the setting does nothing there.

## Why reviews don't converge

Every push to a PR starts a review, and a model reviewing a diff will nearly
always find something. Left alone, that has three effects:

- **Each fix draws new nits.** Every round may open up to `maxNits` new nit
  threads, often on the commit that fixed the last round's findings, so the
  thread count grows with the number of pushes instead of falling.
- **Rebases are reviewed again.** Rebasing onto a newer base, or retargeting a
  stacked PR onto `main` after its lower PR squash-merged, changes every
  commit id but not the patch. A full re-review re-files the old findings.
- **"Important" has no bar.** The CLI gives its severity levels no meaning,
  and the bridge turns high/critical into `Important —` threads that someone
  has to answer. Without a definition, speculative "this could fail" findings
  land there.

Four settings address them. The first three are on by default.

| Setting | Default | What it does |
|---|---|---|
| `OCR_NITS_FIRST_ROUND_ONLY` | on | The poster counts reviews in the sticky summary (`<!-- ocr-round: N -->`; a summary from before the marker counts as one, the "nothing reviewable" summary as zero). Round 1 posts up to `OCR_MAX_NITS` nits inline. Later rounds post only Important findings inline and list nits in a collapsed *Nits* section of the summary. |
| `OCR_SKIP_UNCHANGED_REBASE` | on | With a checkpoint, the Job compares the exact changed paths, modes and old/new Git object IDs from each merge base for the checkpoint (against its recorded base) and for the new head (against the current base). If they are equal and non-empty and the two head trees are identical, the model is not run: `post-review.mjs --carry-forward` moves the checkpoint to the new head and notes "Rebased, patch unchanged; previous review carried forward". Any doubt (missing or abbreviated checkpoint, unrelated history, unavailable commit, no summary to update) falls back to a normal review. `/report` records the run as `carried`. |
| `OCR_SEVERITY_RUBRIC` | on | Appends a rubric to every rule in the generated rule file, and to a trailing `**` catch-all, because OCR applies only the first matching rule: high/critical only for a defect with a concrete triggering input or state, the wrong result, and a backtick quote of the code path; anything else is medium or low. Any value other than true/false replaces the text. |
| `OCR_DEMOTE_UNQUOTED_IMPORTANT` | **off** | A backstop in the poster: a high/critical finding whose text has no inline code span is posted as a nit. It is a heuristic, and on prose-heavy repositories or documentation reviews a correct Important finding often quotes no code, so turn it on only where findings are about code. |

Skipping unchanged rebases depends on checkpoints (`policy.checkpoint`).

## code_search and PCRE

OCR's `code_search` tool runs `git grep -i -P -n ... -e <text>` when the model
sets `use_perl_regexp`, and models set it for literal text such as
`falls(&self, ground:`, which PCRE rejects ("missing closing parenthesis").
Before CLI 1.14.3 the tool call then returned nothing and the model reviewed
without the search it asked for. 1.14.3 (upstream
[alibaba/open-code-review#1811](https://github.com/alibaba/open-code-review/pull/1811))
returns the regex error to the model so it can retry.

`src/git-shim.sh` is an **optional** stopgap from before that fix. Built with
`--build-arg GIT_SHIM=true`, the Job image installs it as `/usr/local/bin/git`:
a `git grep -P` that fails to compile its pattern is retried once with `-F`,
and every other git command goes straight to `/usr/bin/git`. The default image
does not install it. Once 1.14.3 is confirmed on your reviews, the shim (and
the build argument) can be removed.

## Metrics

`/metrics` (Prometheus):

```
ocr_webhooks_total{provider,event,action}
ocr_jobs_created_total
ocr_jobs_create_errors_total
ocr_commands_ignored_total
ocr_reviews_total{repo,status}
ocr_review_tokens_total{repo}
ocr_review_findings_total{repo}
ocr_review_duration_seconds{repo}
```

The Job posts its result to `/report`, so token/finding/duration metrics come
from the review itself. Set `podMonitor.enabled=true` for the Prometheus
Operator.

## Compatibility

| Component | Tested |
|---|---|
| OpenCodeReview CLI | 1.14.11 (pinned in `Dockerfile.job`) |
| git (Job image) | ≥ 2.41, as OCR requires (`node:*-trixie-slim`; the build checks it) |
| Kubernetes | 1.28+ (`batch/v1` Jobs, `ttlSecondsAfterFinished`) |
| Gitea | 1.22+ / 28.x |
| GitHub | GitHub App, REST 2022-11-28 |
| LLM | any OpenAI-compatible `/chat/completions` |

## Limitations

- Reviews every PR (`opened`, `synchronized`, `reopened`); there is no
  per-repo enable list beyond which webhooks you install.
- No GitHub Checks API integration — findings are review comments only.
- Gitea inline comments are single-line (`new_position`), and incremental dedupe
  compares rendered bodies because Gitea does not expose a PR-wide review
  comment collection.
- One receiver replica is assumed; Jobs are name-deduped, so extra replicas are
  safe but untested.

## Development

Node stdlib only — no runtime dependencies.

```bash
npm test          # node --test src/*.test.mjs
npm start         # run the receiver locally (needs env, see values.yaml)
```

The receiver and poster are unit-tested against mock GitHub, Gitea and
Kubernetes servers, plus a Job-spec contract test. `run-review.test.mjs` runs
the Job script against a local bare origin with stub `ocr` and poster binaries
(unchanged-rebase skip, stacked-PR retarget, incremental range, rubric, the
git wrapper); it needs `git` and `bash`.

## License

MIT. OpenCodeReview itself is Apache-2.0 and is installed at image build time,
not vendored.
