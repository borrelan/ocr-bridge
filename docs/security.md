# Security

## Webhook authenticity

- The raw body is verified before JSON parsing, with constant-time comparison.
- GitHub: `X-Hub-Signature-256: sha256=<hex>`.
- Gitea: `X-Hub-Signature-256` or the unprefixed hex `X-Gitea-Signature`.
- An unset/empty secret is a fatal startup error for an enabled provider.
- Deliveries are answered `202` after durable Docker enqueue or Kubernetes Job
  acceptance. Admission failures return `503`; deterministic identities suppress
  duplicate deliveries. An uncertain publication is not blindly replayed.

## Credentials

For the optional Docker backend, the receiver reads protected credential files
at dispatch. Durable queue metadata excludes Git and inference tokens. Docker's
private container environment contains the execution credentials: access to the
daemon or socket is root-equivalent and must remain restricted. Container stdout
is bounded and redacted before being retained on the configured NFS storage.

| Credential | Scope | Notes |
|---|---|---|
| GitHub App private key | App-level | mints short-lived installation tokens; never sent to the Job |
| Gitea token | repository read/write | **use a dedicated token, not admin**; it can clone and comment |
| LLM token | gateway | mounted into the Job only |

- The chart **never renders secrets** from values; it references
  `existingSecret` names. `secrets.yaml` is not part of this repo.
- The receiver pod runs non-root, with a read-only root filesystem and all
  capabilities dropped.
- The Job service account has `automountServiceAccountToken: false` and no RBAC;
  review pods cannot touch the Kubernetes API.
- Gitea's API is reached in-cluster over plain HTTP; keep it on a trusted
  network or put TLS in front. `webUrl` is only used for links.

## Command authorization

Local Docker deployments require `OCR_ALLOWED_OWNERS` or
`OCR_ALLOWED_REPOSITORIES`. These environment settings optionally restrict the
Kubernetes backend too; leaving both unset preserves upstream admission behavior.
Checkpoints are accepted only from the configured App or Gitea bot, including
across paginated comments; a marker from an arbitrary commenter is not authority.

- GitHub: `OWNER`/`MEMBER`/`COLLABORATOR` only (`policy.allowedAssociations`).
- Gitea: the collaborator permission endpoint must return owner/admin/write.
- Comments from bots (`type: Bot` or `[bot]` logins) are ignored.

## Untrusted input

- PR titles, bodies, diffs and comments are attacker-controlled and are fed to
  the LLM as review material. The model's output is posted as Markdown; it is
  not executed.
- The Job checks out PR code to *read* it. `ocr review` parses files; the bridge
  does not run repository scripts or tests.
- The PR title and description are passed as `--background` context, not as a
  rule, and are clamped to 2000 characters. The manual-instruction rule is
  additive (`merge_system_rule: true`) and cannot remove the built-in rules;
  base-ref rules prevent a PR from weakening policy.

- The Job image sets `OCR_NO_UPDATE=1`; the CLI must not install packages at
  runtime.

## Endpoint exposure

- Expose only `POST /webhook` publicly.
- Keep `/metrics` internal (PodMonitor) and `/report` internal. **`/report` is
  unauthenticated** — it only updates in-memory metrics, but do not expose it to
  the internet.
- A public webhook URL is required for GitHub/Gitea; a tunnel (e.g. Tailscale
  Funnel) is fine, but terminate TLS at the edge and keep the cluster endpoint
  private.

## Reporting

If you find a vulnerability, open a private security advisory rather than a
public issue.
