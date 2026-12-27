# Optional local Docker backend

The upstream Kubernetes backend remains the default (`OCR_RUNNER=kubernetes`).
Its Helm chart, Secret references, service accounts, Job limits, deduplication
names, health endpoints and receiver port remain supported. Selecting Docker
adds no requirement to an existing cluster installation. The native OCR CLI
runs in the worker image for either backend; its model protocol is unchanged.

## Configuration and startup

Use an existing Linux Docker host with cgroup resource controls, Node 24 and an
NFSv4 mount with remote locks enabled. Clone the source onto NFS. Copy
`.env.example` to `.env.local`, restrict it to mode `0600`, and replace the generic
values. This ignored file is the canonical owner of all operator settings,
including the App ID, webhook secret, bot login and referenced credential paths.
It uses Node dotenv syntax: never `source`, `eval` or execute it as a shell file.
Set `OCR_RUNNER=docker` explicitly. Exported environment values override
Node's `.env.local` values. `npm start` preserves the original environment-only
startup; `npm run start:local` loads `.env.local` (Node 20.12 or newer).

`OCR_DATA_ROOT` must already exist on a mounted NFS filesystem. There is no local
fallback: missing mounts or unsafe paths stop dispatch. Workspaces, OCR sessions,
temporary files, results, durable queue records and redacted worker logs stay
under that root. Docker layers and the immutable Node runtime use local storage;
Docker overlay storage must not be placed on NFS.

The trusted collector needs host-visible tmpfs at `/dev/shm` with at least
512 MiB and 40,000 free inodes at admission. Its private per-run exports are
bound at the same absolute path for nested analyzers and removed after the
producer stops. The evidence bundle remains on NFS. An unavailable scratch
mount fails collection before model dispatch.

New Docker jobs reuse `OCR_DATA_ROOT/cache/git/<sha256>` for Git objects. The
derived key separates providers, scheme/authorities and repositories. There is
no cache-root option or local-disk fallback. LocalRunner mounts only the selected
worker-owned leaf RW at the same absolute path inside the worker and supplies
reserved `OCR_GIT_CACHE_DIR`; neither a webhook nor launch-time credentials can
override it. The worker image must contain Git and util-linux `flock` (the native
overlay verifies that prerequisite). Direct/Kubernetes workers without the cache
environment keep their existing uncached preparation.

The trusted bootstrap locks that repository, fetches current remote refs, checks
the admitted head and creates an independent shared clone in the existing job
workspace. It pins both base and head, and any borrowed checkpoint commit, under
`refs/heads/ocr-retained/<job>/`. Automatic GC/maintenance and eviction are off.
Keep the cache and pins while its job workspaces remain retained, including
failed/interrupted jobs. Any later operator maintenance must use the persistent
`lock` file in that leaf and preserve all borrower refs. Never unlink that lock
inode, delete a cache to retry a failed review, or remove pins based only on job
completion. Missing/unsafe configured cache or remote-fetch failure stops the
job instead of using stale objects or silently switching preparation paths.

Shared-clone alternates contain the absolute cache path. Host/native readers
need that same retained leaf and their normal qualified filesystem permissions.
A separate trusted export/collector container must receive the exact leaf RO at
the same absolute destination in addition to the retained source RO mount. Its
launcher must validate the expected alternate; do not automatically mount paths
read from an untrusted repository. Native Collect reads Git objects before it
creates analyzer snapshots, so the later analyzer sandboxes need no cache mount.
The deployment's existing collector harness must be updated before collecting
from cached checkouts. Optional local-SSD cache placement and independent
per-repository benchmarks remain later measured choices; source tests do not
establish write savings or review quality.

Configure `OCR_WORKER_UID` and `OCR_WORKER_GID` for the non-root worker identity.
The receiver needs authority to provision its owned job directories for that
identity and access the Docker socket. Run only one receiver per data root.
The default worker limit is one active job (4 GiB RAM, 2 CPUs, 256 processes),
with a bounded queue. These are separate from OCR's internal request concurrency.
The Docker receiver binds loopback unless `OCR_HOST` is explicitly configured.

PR close/merge cancellation uses the existing `pull_request` webhook subscription;
no additional GitHub App event is needed. The receiver checks current provider
state before cancelling, and the Docker queue checks again before launch and
when recovering after downtime. Cancelled jobs retain `failed` / `pr_closed`
records for deduplication and diagnosis. Their owned containers are stopped and
removed; unrelated PRs continue. A failed provider-state lookup blocks dispatch
rather than treating unknown work as open.

```bash
cp .env.example .env.local
chmod 600 .env.local
# Edit .env.local, including the actual NFS root, image and credential paths.
docker build -f Dockerfile.job -t gitreview-ocr:1.14.11-local .
npm run start:local
```

The image installs the pinned official OCR package. It does not require a private
artifact directory or a custom fork of the OCR engine. Runtime self-updates are
disabled. The receiver container image remains the upstream Kubernetes receiver;
the local service runs the Node entrypoint directly with Docker CLI access.

### Optional qualified native worker overlay

`Dockerfile.job.native` adopts an explicitly qualified native OCR executable in
the existing worker image. The operator supplies `BASE_JOB_IMAGE` as the exact
local base image ID or digest and assembles a narrow private build context with
this Dockerfile, `native/opencodereview` (the qualified ELF), the canonical
`src/run-review.sh`, `src/post-review.mjs`, `src/github-review-lifecycle.mjs`,
`src/review-api.mjs`, and an `evidence/` directory, which may be empty. Do not use
the repository's broad runtime tree or copy its default `.dockerignore` into
that context. Keep binaries, evidence bundles, `.env` files and credentials out
of Git. Verify the executable digest/source revision and base image before
building; the overlay checks `--version` with networking disabled. It replaces
the launcher deliberately and inherits the worker entrypoint and runtime policy.
The receiver's existing `OCR_JOB_IMAGE` setting selects the resulting image.

The worker first looks for `<effective-base>..<full-head>.json` under the repository directory, then
`/usr/local/share/ocr-bridge/evidence/<lowercase-owner>/<lowercase-repo>/<full-head>.json`
after verifying the checked-out head. A head-only bundle bound to the full merge base selects full review when an incremental checkpoint was eligible. A regular, non-symlink file is passed as
one `--evidence` argument to both primary and fallback OCR invocations. Missing
evidence preserves ordinary behavior; unsafe file/directory types fail the job.
The operator-only `OCR_EVIDENCE_ROOT` override must be an absolute trusted path;
it is not a webhook or review-instruction option and must not point into the
checkout or a shared untrusted mount. The production default is fixed in the
overlay. No additional host mounts or Docker socket access are required.

Native OCR remains responsible for bundle schema, comparison endpoints, privacy
and identity validation. Supplied malformed or mismatched evidence fails native
validation before inference; fallback receives the same evidence and cannot
silently discard it. Image placement is trusted operator provenance, while the
bundle's analyzer/configuration claims remain producer assertions, not
authenticated execution proof. Run collectors beforehand in isolated analysis
containers or existing CI, never execute project checks in the credential-bearing
model worker. Qualify the built image and one canary through the existing runner
and publisher before wider adoption; source tests do not establish deployment.

## Optional extended reports

Native reporting remains the default (`OCR_REPORT_STYLE=native`). Set
`OCR_REPORT_STYLE=extended` in `.env.local`, or pass `--extended` to the worker
entrypoint, to enable the richer Cubic-inspired report. The same native OCR
engine and findings feed both styles. Extended mode defaults to OCR’s existing
`--analysis` stage for a behavior walkthrough; `OCR_ANALYSIS=false` explicitly
disables that additional model work. Ownership, duplicate protection, delivery
accounting and checkpoint safety remain common to both styles. The bridge flag
is not a new flag added to the upstream OCR binary.

Set `OCR_ANALYSIS_MAX_TOKENS_BUDGET=0` for unlimited total walkthrough tokens.
Set `OCR_MAX_TOKENS_BUDGET=0` for no total file-review token cap and
`OCR_TASK_TIMEOUT=0` to disable OCR's shorter per-subtask time budget. The example
profile uses `OCR_JOB_DEADLINE_SECONDS=86400`: a 24-hour ceiling for preparation,
review and publication together, with the final minute reserved for publishing
partial results if that ceiling is reached. This is a temporary calibration
profile for large branches, to revisit after complete runs. Model context/output
limits and native per-subtask tool-round rules remain separate. Activate
the qualified worker image and restart the receiver after changing `.env.local`.
Already-admitted jobs retain their captured settings; changing the file does not
retroactively rewrite queued work or an already-published review.

For reviews lasting more than an hour, set `OCR_RECEIVER_URL` to the internal
receiver base URL reachable by the worker. GitHub installation tokens expire
after one hour. The publisher obtains a fresh repository-scoped token from the
receiver before publication and renews it on demand during long publication.
The App key stays on the receiver. Its private `/credentials` route authenticates
the original launch token against the same active native job/container; it stops
issuing credentials when that job is terminal. Publish only `/webhook` through
the tunnel, keeping `/credentials`, `/report` and `/metrics` internal. Existing
short-lived integrations without a receiver URL retain their launch-token path.

## GitHub App and publication

To make the HTTP origin reachable before App registration, set
`OCR_SETUP_MODE=true` and start the same receiver. This explicit setup state
does not read App credentials, initialize the worker runner, accept webhooks or
record reports. `GET /` reports `setup_required` and `reviews_enabled: false`;
`GET /healthz` returns 200, while `/readyz` and `/webhook` return 503. This allows
tunnel connectivity to be checked without presenting review readiness.
Install the App credentials, set `OCR_SETUP_MODE=false`, and restart the receiver
to enable the normal authenticated review path. Setup mode is off by default.

For a tunnel connector on another machine, set `OCR_HOST` to the receiver's LAN
address and use `http://<receiver-lan-address>:<PORT>` as its origin. Only publish
the webhook path; root, health, readiness, report and metrics endpoints remain
internal. A connector does not need to run on every worker host.

Set `GITREVIEW_PUBLIC_URL` and run `npm run app:setup`. The operator visits the
helper's loopback URL, confirms the manifest at GitHub, and installs the App on
selected repositories. Registration atomically updates `GITHUB_APP_ID`,
`GITHUB_WEBHOOK_SECRET`, `OCR_BOT_LOGIN` and `GITHUB_APP_PRIVATE_KEY_PATH` in the
repository's `.env.local` at mode `0600`, preserving runtime and allowlist values.
The helper writes `private-key.pem` beside the configured key path (or in
`GITREVIEW_SECRET_DIR` when set in `.env.local`) and retains the protected
one-time `conversion.json` response there only for recovery. Both credential
files use mode `0600`; neither is a second settings owner. No new `app.json` or
`installation.json` is written. Existing credentials block re-registration.
Changes to `.env.local` detected immediately before atomic replacement abort
the update. This snapshot check is not a compare-and-swap guarantee against
uncooperative editors. Preserve recovery files after an uncertain conversion
rather than replaying it. Empty or nonexistent
legacy `GITHUB_APP_CONFIG_PATH` and `GITHUB_APP_SECRETS_PATH` selectors are retired
on success; a selector referencing an existing file blocks conversion.

For manual App registration, put `GITHUB_APP_ID`, `GITHUB_WEBHOOK_SECRET`,
`OCR_BOT_LOGIN` (the App slug followed by `[bot]`) and
`GITHUB_APP_PRIVATE_KEY_PATH` in the same `.env.local`. Store the PEM at that
referenced path with mode `0600`. Use single-quoted credential values without
embedded apostrophes, NULs or newlines; dollar expressions, backticks, hashes and
backslashes remain literal data. Never shell-source this file. The receiver's
legacy JSON compatibility remains available for existing deployments, but new
local registration uses `.env.local` directly. `OCR_ALLOWED_OWNERS` or
`OCR_ALLOWED_REPOSITORIES` must admit the intended installations before startup.

Keep inference credentials in the protected file named by `OCR_LLM_TOKEN_PATH`.
Never commit credential values or credential files. Provider-specific non-secret
headers can be set with `OCR_LLM_EXTRA_HEADERS` using the native CLI’s
`key=value` format; unset means the bridge adds no custom header. `.env.local`, `.local/`, runtime
artifacts, result corpora and install profiles are ignored. `.env.example` and
`deploy/github-app-manifest.example.json` contain placeholders only. Before any
public push, run `npm run check:publication`; the same check runs in CI and
inspects both staged bytes and source candidates. A private deployment profile
may retain non-secret environment settings and the exact source commit.

Expose only `POST /webhook` through your TLS reverse proxy or tunnel. Keep
`/metrics`, `/report` and the App setup helper private. No Kubernetes installation
is involved in the Docker path. App confirmation, installation and tunnel
credentials are operator-owned steps; source tests do not establish a live review.

## Host preparation and recovery

`scripts/prepare-host.sh --plan` validates an existing native Docker bundle and
Node executable specified in `.env.local`. `--apply` copies that Node executable
into the configured install prefix, installs the supplied service templates and
activates the existing Docker runtime. It leaves the receiver disabled. It does
not install packages or build images, and refuses unrelated existing daemon
configuration. It is an optional helper, not a prerequisite when Docker and Node
are already managed on the host.

The local runner records queued and running work atomically. A receiver restart
reattaches its labelled container rather than replaying the review. Missing
containers or unverifiable outcomes are retained as ambiguous and require
inspection of that same job; they are not automatic retries. Expired/cancelled
jobs stop only the runner's labelled container. Never delete queue state to
replay a publication whose outcome is unknown.

## Adaptation map

| Upstream capability | Treatment |
|---|---|
| Kubernetes Jobs, Helm, Secret references, native receiver image | Retained as the default backend |
| Webhook HMAC, GitHub App and Gitea authorization | Shared; bounded request admission added |
| Review input, base rules, native OCR CLI and Git checkout | Shared between both worker paths |
| Local execution | Added Docker adapter with NFS state, bounds and restart recovery |
| Incremental checkpoint | Retained with author/App ownership checks |
| Findings and sticky report | Extended with owned publication and native behavior analysis |
| Installation-specific addresses, models and secrets | Environment/private files; excluded from public source |

Kubernetes compatibility tests use mock API endpoints. Actual cluster rollout,
local container lifecycle proof and a live installed-App review are distinct
qualification steps; consult the deployment's retained evidence for their status.
