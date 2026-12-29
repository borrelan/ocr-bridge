// OpenCodeReview webhook receiver.
//
// GitHub App or Gitea webhook -> HMAC verify -> provider token -> create an
// Kubernetes Job (default) or optional Docker job running `ocr review`.
//
// The provider is detected per delivery: Gitea sets `X-Gitea-Event` (it also
// sends the GitHub-compatible `X-Hub-Signature-256`), everything else is
// treated as a GitHub App webhook.
//
// Node stdlib only. GITHUB_API_URL / GITEA_API_URL are
// overridable so the module can be unit-tested against mock servers.

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { KubernetesRunner, buildKubernetesJob, kubernetesJobName } from './kubernetes-runner.mjs';
import { reviewDepth, ownedGithubComment, parseCheckpoint } from './comment-identity.mjs';
import { lifecycleLeaf } from './review-lifecycle.mjs';
import { discoverHistory } from './github-review-lifecycle.mjs';
import { resolveOutdated } from './review-threads.mjs';
import { providerPullRequestState } from './review-api.mjs';

const DEFAULT_COMMANDS = ['/review', '/ocr', '/open-code-review'];
const DEFAULT_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const validRepository = repo => typeof repo === 'string' && /^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(repo)
  && !repo.split('/').some(part => part === '.' || part === '..');
const repositoryAllowed = (repo, cfg) => validRepository(repo)
  && (!(cfg.allowedOwners.length || cfg.allowedRepos.length)
    || cfg.allowedOwners.includes(repo.split('/')[0].toLowerCase()) || cfg.allowedRepos.includes(repo.toLowerCase()));

let cachedPrivateKey;
let cachedApp;

export const config = () => {
  const setupMode = process.env.OCR_SETUP_MODE === 'true';
  const app = setupMode ? {} : loadApp();
  const runner = process.env.OCR_RUNNER || 'kubernetes';
  if (!['kubernetes', 'docker'].includes(runner)) throw new Error('Unsupported OCR_RUNNER');
  return {
    setupMode,
    runner,
    appId: app.appId,
    botLogin: process.env.OCR_BOT_LOGIN || app.botLogin || '',
    webhookSecret: app.webhookSecret,
    privateKeyPath: process.env.GITHUB_APP_PRIVATE_KEY_PATH || '/secrets/private-key.pem',
    jobImage: process.env.OCR_JOB_IMAGE,
    llmUrl: process.env.OCR_LLM_URL,
    llmModel: process.env.OCR_LLM_MODEL,
    llmTokenPath: process.env.OCR_LLM_TOKEN_PATH || '/etc/ocr-bridge/llm-token',
    root: process.env.OCR_DATA_ROOT,
    docker: process.env.OCR_DOCKER || 'docker',
    namespace: process.env.OCR_NAMESPACE || 'ocr',
    jobServiceAccount: process.env.OCR_JOB_SERVICE_ACCOUNT || 'ocr-job',
    llmSecretName: process.env.OCR_LLM_SECRET_NAME || 'ocr-llm',
    llmSecretKey: process.env.OCR_LLM_SECRET_KEY || 'token',
    k8s: process.env.KUBERNETES_API_URL || 'https://kubernetes.default.svc',
    kubernetesTokenPath: process.env.KUBERNETES_TOKEN_PATH || '/var/run/secrets/kubernetes.io/serviceaccount/token',
    extraBody: process.env.OCR_LLM_EXTRA_BODY || '',
    concurrency: process.env.OCR_CONCURRENCY || '8',
    fallbackModel: process.env.OCR_LLM_FALLBACK_MODEL || '',
    maxNits: process.env.OCR_MAX_NITS || '3',
    incremental: process.env.OCR_INCREMENTAL || 'true',
    receiverUrl: process.env.OCR_RECEIVER_URL || '',
    language: process.env.OCR_LANGUAGE || 'English',
    include: process.env.OCR_INCLUDE || '',
    deadlineSeconds: Number(process.env.OCR_JOB_DEADLINE_SECONDS || 1800),
    checkpoint: process.env.OCR_CHECKPOINT === 'true',
    commands: (process.env.OCR_COMMANDS || DEFAULT_COMMANDS.join(','))
      .split(',').map((s) => s.trim()).filter(Boolean),
    allowedAssociations: (process.env.OCR_ALLOWED_ASSOCIATIONS || DEFAULT_ASSOCIATIONS.join(','))
      .split(',').map((s) => s.trim()).filter(Boolean),
    gh: process.env.GITHUB_API_URL || 'https://api.github.com',
    giteaApiUrl: (process.env.GITEA_API_URL || '').replace(/\/$/, ''),
    giteaToken: process.env.GITEA_TOKEN || '',
    giteaWebhookSecret: process.env.GITEA_WEBHOOK_SECRET || '',
    giteaWebUrl: process.env.GITEA_WEB_URL || '',
    giteaBotLogin: process.env.GITEA_BOT_LOGIN || '',
    allowedOwners: (process.env.OCR_ALLOWED_OWNERS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    allowedRepos: (process.env.OCR_ALLOWED_REPOSITORIES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean),
    providers: (process.env.OCR_PROVIDERS || 'github,gitea')
      .split(',').map((s) => s.trim()).filter(Boolean),
    port: Number(process.env.PORT || 8080),
    host: process.env.OCR_HOST || (runner === 'docker' ? '127.0.0.1' : '0.0.0.0'),
  };
};

const parseHttpUrl = (value) => {
  try {
    const url = new URL(value);
    return { scheme: url.protocol.replace(':', ''), host: url.host };
  } catch {
    return {};
  }
};

// Parse the PR-Agent-style `.secrets.toml` so the existing App secret can be
// copied verbatim into the ocr namespace.
export function parseGithubApp(toml) {
  const appId = (toml.match(/^app_id\s*=\s*"?([0-9]+)"?/m) || [])[1];
  const section = String(toml).split(/^\[/m).find((part) => part.startsWith('github]'));
  const webhookSecret = section
    ? (section.match(/^webhook_secret\s*=\s*"?([^"\n]+)"?/m) || [])[1]
    : undefined;
  return { appId, webhookSecret };
}

const loadApp = () => {
  if (cachedApp) return cachedApp;
  if (process.env.GITHUB_APP_CONFIG_PATH) {
    cachedApp = JSON.parse(fs.readFileSync(process.env.GITHUB_APP_CONFIG_PATH, 'utf8'));
    return cachedApp;
  }
  if (process.env.GITHUB_APP_ID && process.env.GITHUB_WEBHOOK_SECRET) {
    cachedApp = {
      appId: process.env.GITHUB_APP_ID,
      webhookSecret: process.env.GITHUB_WEBHOOK_SECRET,
    };
    return cachedApp;
  }
  try {
    const toml = fs.readFileSync(
      process.env.GITHUB_APP_SECRETS_PATH || '/secrets/.secrets.toml',
      'utf8',
    );
    cachedApp = parseGithubApp(toml);
  } catch {
    cachedApp = {};
  }
  return cachedApp;
};

const log = (...args) => console.error(new Date().toISOString(), ...args);

const b64url = (input) => Buffer.from(input).toString('base64url');

const getPrivateKey = () => {
  if (!cachedPrivateKey) cachedPrivateKey = fs.readFileSync(config().privateKeyPath, 'utf8');
  return cachedPrivateKey;
};

export const resetSecrets = () => {
  cachedPrivateKey = undefined;
  cachedApp = undefined;
};

export function verifySignature(secret, body, header) {
  if (!secret || typeof header !== 'string' || !/^sha256=[a-f0-9]{64}$/i.test(header)) return false;
  const expected = crypto.createHmac('sha256', secret).update(body).digest();
  return crypto.timingSafeEqual(Buffer.from(header.slice(7), 'hex'), expected);
}

// Gitea sends the digest without the `sha256=` prefix in `X-Gitea-Signature*`
// and the prefixed form in `X-Hub-Signature-256`. Accept either.
export function verifyGiteaSignature(secret, body, header) {
  const expected = crypto.createHmac('sha256', secret).update(body).digest('hex');
  const actual = String(header || '').replace(/^sha256=/, '');
  return actual.length === expected.length
    && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

export function parseCommand(body, commands = DEFAULT_COMMANDS) {
  const text = String(body || '').trim();
  const command = [...commands, '@open-code-review'].find(
    c => text === c || (text.startsWith(c) && /\s/.test(text[c.length])),
  );
  if (!command) return null;
  const instruction = text.slice(command.length).trim();
  const full = /^(deep\s+)?--full(?:\s+|$)/.exec(instruction);
  if (!full) return { command, instruction };
  const guidance = instruction.slice(full[0].length);
  return { command, forceFull: true, instruction: full[1] ? ('deep ' + guidance).trim() : guidance };
}

export function slug(value) {
  return String(value).toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

const appJwt = (appId) => {
  const now = Math.floor(Date.now() / 1000);
  const header = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: appId }));
  const signer = crypto.createSign('RSA-SHA256');
  signer.update(`${header}.${payload}`);
  return `${header}.${payload}.${signer.sign(getPrivateKey(), 'base64url')}`;
};

const gh = async (base, path, token, opts = {}) => {
  const res = await fetch(`${base}${path}`, {
    ...opts,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      ...(opts.headers || {}),
    },
  });
  if (!res.ok) {
    throw new Error(`GitHub ${opts.method || 'GET'} ${path} -> ${res.status} ${await res.text()}`);
  }
  return res.status === 204 ? null : res.json();
};

export async function installationToken(repo, cfg = config(), threads = false) {
  if (!validRepository(repo)) throw new Error('Invalid review repository');
  const jwt = appJwt(cfg.appId);
  const installation = await gh(cfg.gh, `/repos/${repo}/installation`, jwt, { signal: AbortSignal.timeout(10000) });
  if (!Number.isSafeInteger(installation?.id) || installation.id < 1) throw new Error('Invalid installation response');
  if (threads && installation.permissions?.contents !== 'write') throw new Error('GitHub Contents write permission missing');
  const result = await gh(cfg.gh, `/app/installations/${installation.id}/access_tokens`, jwt, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ repositories: [repo.split('/')[1]], permissions: threads
      ? { contents: 'write', pull_requests: 'write', issues: 'read' }
      : { contents: 'read', pull_requests: 'write', issues: 'write' } }), signal: AbortSignal.timeout(10000),
  });
  if (typeof result?.token !== 'string' || !result.token || result.token.length > 16384 || /[\s\x00-\x1f\x7f]/.test(result.token)) {
    throw new Error('Invalid installation credential');
  }
  return result.token;
}

// Provider-neutral REST helper. GitHub uses Bearer + the versioned media type;
// Gitea uses its `token` scheme and plain JSON.
export async function providerFetch(cfg, provider, token, path, opts = {}) {
  const base = provider === 'gitea' ? cfg.giteaApiUrl : cfg.gh;
  const auth = provider === 'gitea'
    ? { Authorization: `token ${token}`, Accept: 'application/json' }
    : {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
    };
  const res = await fetch(`${base}${path}`, {
    ...opts,
    headers: { ...auth, ...(opts.headers || {}) },
  });
  if (!res.ok) {
    throw new Error(`${provider} ${opts.method || 'GET'} ${path} -> ${res.status} ${await res.text()}`);
  }
  return res.status === 204 ? null : res.json();
}

/** Current provider authority, shared by close admission and launch/recovery. */
export async function pullRequestState({ provider, repo, pr }, cfg = config(), token, options) {
  if (!['github', 'gitea'].includes(provider) || !repositoryAllowed(repo, cfg)
    || !Number.isSafeInteger(pr) || pr < 1) {
    throw Object.assign(new Error('Invalid pull request identity'), { code: 'invalid_pr_identity' });
  }
  try {
    token ||= provider === 'gitea' ? cfg.giteaToken : await installationToken(repo, cfg);
    return await providerPullRequestState(provider === 'gitea' ? cfg.giteaApiUrl : cfg.gh, provider, token, repo, pr, options);
  } catch (cause) {
    throw Object.assign(new Error('Pull request state unavailable', { cause }), { code: 'pr_state_unavailable' });
  }
}

export async function checkJobOpen(job, cfg = config(), token, options) {
  const providers = job.env.filter(item => item.name === 'GIT_PROVIDER');
  const provider = providers.length === 0 ? 'github' : providers.length === 1 ? providers[0].value : undefined;
  const current = await pullRequestState({ provider, repo: job.repo, pr: job.pr }, cfg, token, options);
  if (current === 'closed' || current?.state === 'closed') {
    throw Object.assign(new Error('Pull request closed'), { code: 'pr_closed' });
  }
  return current;
}

// Gitea has no author_association. Treat the repo owner and anyone with write
// access as trusted, mirroring the GitHub OWNER/MEMBER/COLLABORATOR list.
export async function giteaCanReview(cfg, repo, login) {
  if (!cfg.giteaApiUrl || !cfg.giteaToken || !login) return false;
  try {
    const result = await providerFetch(
      cfg,
      'gitea',
      cfg.giteaToken,
      `/repos/${repo}/collaborators/${encodeURIComponent(login)}/permission`,
    );
    const permission = String(result?.permission || result?.role_name || '').toLowerCase();
    return ['owner', 'admin', 'write', 'maintain'].includes(permission);
  } catch (err) {
    log('gitea permission lookup failed', String(err));
    return false;
  }
}

// OCR recommends at most 2000 characters of background context (it hard-fails
// above 8000 for files and quality degrades past the soft limit), so the PR
// title/body is truncated here rather than in the job.
export const BACKGROUND_LIMIT = 2000;

// buildBackground folds the PR title and description into the single
// `ocr review --background` string: title first (semantic titles like
// `feat(auth): …` summarise the intent), then the body, truncated at a line or
// word boundary so a long description cannot blow past the recommended size.
export function buildBackground({ title, body } = {}, limit = BACKGROUND_LIMIT) {
  const text = [title, body]
    .map((value) => String(value || '').trim())
    .filter(Boolean)
    .join('\n\n');
  if (text.length <= limit) return text;
  const cut = text.slice(0, limit - 1);
  const lineBreak = cut.lastIndexOf('\n');
  const boundary = lineBreak > limit * 0.6 ? lineBreak : cut.lastIndexOf(' ');
  return `${(boundary > 0 ? cut.slice(0, boundary) : cut).trimEnd()}…`;
}

// Resolve routing with the credential at launch too. A queued job can outlive
// its worker configuration. Running containers keep their original environment.
function reviewRuntime(cfg) {
  return {
    OCR_LLM_URL: cfg.llmUrl,
    OCR_LLM_MODEL: cfg.llmModel,
    OCR_USE_ANTHROPIC: process.env.OCR_USE_ANTHROPIC || 'false',
    OCR_LLM_PROTOCOL: process.env.OCR_LLM_PROTOCOL || 'openai',
    OCR_CONCURRENCY: cfg.concurrency,
    ...(cfg.fallbackModel && { OCR_LLM_FALLBACK_MODEL: cfg.fallbackModel }),
    ...(process.env.OCR_REVIEW_DEPTH && { OCR_REVIEW_DEPTH: process.env.OCR_REVIEW_DEPTH }),
  };
}

export function buildReviewJob({
  repo, pr, base, head, token, provider = 'github',
  manual = false, forceFull = false, instruction, prTitle, prBody, checkpoint, cfg = config(), now = Date.now(),
}) {
  if (!validRepository(repo)
    || !Number.isSafeInteger(pr) || pr < 1 || !/^[a-f0-9]{40}$/i.test(String(head))
    || typeof base !== 'string' || !base || base.length > 255 || /[\x00-\x20\x7f]/.test(base)) {
    throw new Error('Invalid review repository, pull request, commit or base ref');
  }
  let name;
  if (cfg.runner === 'docker') {
    const identity = JSON.stringify([provider, repo.toLowerCase(), pr, base, head.toLowerCase(), manual ? instruction || '' : null, ...(forceFull ? ['full'] : [])]);
    const digest = crypto.createHash('sha256').update(identity).digest('hex').slice(0, 24);
    const stem = `ocr-${slug(repo).slice(0, 20)}-${pr}-${digest}`;
    name = (manual ? `${stem}-${now.toString(36)}` : stem).slice(0, 63);
  } else {
    name = kubernetesJobName({ provider, repo, pr, base, head, instruction, forceFull }, manual ? now : undefined);
  }

  const giteaUrl = parseHttpUrl(cfg.giteaApiUrl);
  const git = provider === 'gitea'
    ? { scheme: 'http', host: giteaUrl.host || '', authUser: 'oauth2' }
    : { scheme: 'https', host: 'github.com', authUser: 'x-access-token' };

  const env = [
    { name: 'GIT_PROVIDER', value: provider },
    { name: 'GIT_SCHEME', value: git.scheme },
    { name: 'GIT_HOST', value: git.host },
    { name: 'GIT_AUTH_USER', value: git.authUser },
    { name: 'REPO', value: repo },
    { name: 'PR_NUMBER', value: String(pr) },
    { name: 'BASE_REF', value: base },
    { name: 'HEAD_SHA', value: head },
    ...Object.entries(reviewRuntime(cfg)).map(([name, value]) => ({ name, value })),
    { name: 'OCR_MAX_NITS', value: cfg.maxNits },
    { name: 'OCR_INCREMENTAL', value: cfg.incremental },
    { name: 'OCR_LANGUAGE', value: cfg.language },
  ];
  if (cfg.extraBody) env.push({ name: 'OCR_LLM_EXTRA_BODY', value: cfg.extraBody });
  if (cfg.receiverUrl) env.push({ name: 'OCR_RECEIVER_URL', value: cfg.receiverUrl });
  if (cfg.include) env.push({ name: 'OCR_INCLUDE', value: cfg.include });
  if (provider === 'gitea') {
    env.push({ name: 'GITEA_API_URL', value: cfg.giteaApiUrl });
    if (cfg.giteaWebUrl) env.push({ name: 'GITEA_WEB_URL', value: cfg.giteaWebUrl });
    if (cfg.giteaBotLogin) env.push({ name: 'GITEA_BOT_LOGIN', value: cfg.giteaBotLogin });
  } else if (cfg.gh) env.push({ name: 'GITHUB_API_URL', value: cfg.gh });
  if (process.env.OCR_LLM_TIMEOUT) {
    env.push({ name: 'OCR_LLM_TIMEOUT', value: process.env.OCR_LLM_TIMEOUT });
  }
  // Review tuning knobs: forwarded only when set, so the CLI defaults
  // (effort=medium, 15-minute task budget, unlimited tokens) still apply.
  for (const key of [
    'OCR_EFFORT', 'OCR_TASK_TIMEOUT', 'OCR_MAX_TOKENS_BUDGET', 'OCR_MAX_TOKENS',
    'OCR_MAX_TOOLS', 'OCR_EXCLUDE', 'OCR_ROUTE_SEVERITY_BELOW', 'OCR_ROUTE_CATEGORIES',
    'OCR_RESOLVE_OUTDATED', 'OCR_CHECKPOINT', 'OCR_NITS_FIRST_ROUND_ONLY',
    'OCR_SKIP_UNCHANGED_REBASE', 'OCR_SEVERITY_RUBRIC', 'OCR_DEMOTE_UNQUOTED_IMPORTANT',
    'OCR_ANALYSIS', 'OCR_ANALYSIS_MAX_TOKENS_BUDGET',
    'OCR_REPORT_STYLE', 'OCR_LLM_EXTRA_HEADERS',
  ]) {
    const value = process.env[key];
    if (value) env.push({ name: key, value });
  }
  // Cross-push checkpoint: review <checkpoint>..<head> instead of the whole
  // merge-base range. The job re-verifies ancestry and base stability and falls
  // back to the full range when either changed.
  if (!forceFull && checkpoint?.head && checkpoint?.base) {
    env.push({ name: 'CHECKPOINT_SHA', value: checkpoint.head });
    env.push({ name: 'CHECKPOINT_BASE_SHA', value: checkpoint.base });
    if (checkpoint.policy) env.push({ name: 'CHECKPOINT_POLICY_SHA', value: checkpoint.policy });
  }
  if (cfg.appId) env.push({ name: 'OCR_GITHUB_APP_ID', value: String(cfg.appId) });
  if (cfg.botLogin) env.push({ name: 'OCR_BOT_LOGIN', value: cfg.botLogin });
  if (manual) env.push({ name: 'OCR_MANUAL_REVIEW', value: 'true' });
  if (forceFull) env.push({ name: 'OCR_FORCE_FULL', value: 'true' });
  if (instruction) env.push({ name: 'OCR_INSTRUCTION', value: instruction });
  const background = buildBackground({ title: prTitle, body: prBody });
  if (background) env.push({ name: 'OCR_BACKGROUND', value: background });

  return { name, repo, pr, head, env };
}

// Preserve the upstream exported Kubernetes Job contract; both adapters share
// the same validated review inputs and tuning environment.
export function buildJob(args) {
  const cfg = args.cfg || config();
  const job = buildReviewJob({ ...args, cfg });
  return buildKubernetesJob(job, cfg, args.token ? { GIT_TOKEN: args.token } : {});
}

const metrics = {
  webhooks: new Map(),
  jobsCreated: 0,
  jobErrors: 0,
  ignored: 0,
  reviews: new Map(),
  tokens: new Map(),
  findings: new Map(),
  durationSum: new Map(),
  durationCount: new Map(),
};

export const resetMetrics = () => {
  metrics.webhooks.clear();
  metrics.jobsCreated = 0;
  metrics.jobErrors = 0;
  metrics.ignored = 0;
  metrics.reviews.clear();
  metrics.tokens.clear();
  metrics.findings.clear();
  metrics.durationSum.clear();
  metrics.durationCount.clear();
};

const inc = (map, key, by = 1) => map.set(key, (map.get(key) || 0) + by);

export function renderMetrics() {
  const lines = [];
  lines.push('# HELP ocr_webhooks_total Webhook deliveries by provider, event and action.');
  lines.push('# TYPE ocr_webhooks_total counter');
  for (const [key, value] of metrics.webhooks) {
    const [provider, event, action] = key.split('|');
    lines.push(`ocr_webhooks_total{provider="${provider}",event="${event}",action="${action}"} ${value}`);
  }
  lines.push('# HELP ocr_jobs_created_total Review Jobs created.');
  lines.push('# TYPE ocr_jobs_created_total counter');
  lines.push(`ocr_jobs_created_total ${metrics.jobsCreated}`);
  lines.push('# HELP ocr_jobs_create_errors_total Review Job creation failures.');
  lines.push('# TYPE ocr_jobs_create_errors_total counter');
  lines.push(`ocr_jobs_create_errors_total ${metrics.jobErrors}`);
  lines.push('# HELP ocr_commands_ignored_total Commands ignored (untrusted/non-command).');
  lines.push('# TYPE ocr_commands_ignored_total counter');
  lines.push(`ocr_commands_ignored_total ${metrics.ignored}`);
  lines.push('# HELP ocr_reviews_total Completed reviews by repo and status.');
  lines.push('# TYPE ocr_reviews_total counter');
  for (const [key, value] of metrics.reviews) {
    const [repo, status] = key.split('|');
    lines.push(`ocr_reviews_total{repo="${repo}",status="${status}"} ${value}`);
  }
  lines.push('# HELP ocr_review_tokens_total Tokens consumed by reviews.');
  lines.push('# TYPE ocr_review_tokens_total counter');
  for (const [repo, value] of metrics.tokens) {
    lines.push(`ocr_review_tokens_total{repo="${repo}"} ${value}`);
  }
  lines.push('# HELP ocr_review_findings_total Findings produced by reviews.');
  lines.push('# TYPE ocr_review_findings_total counter');
  for (const [repo, value] of metrics.findings) {
    lines.push(`ocr_review_findings_total{repo="${repo}"} ${value}`);
  }
  lines.push('# HELP ocr_review_duration_seconds Review wall-clock seconds (summary).');
  lines.push('# TYPE ocr_review_duration_seconds summary');
  for (const [repo, count] of metrics.durationCount) {
    lines.push(`ocr_review_duration_seconds_sum{repo="${repo}"} ${metrics.durationSum.get(repo) || 0}`);
    lines.push(`ocr_review_duration_seconds_count{repo="${repo}"} ${count}`);
  }
  return `${lines.join('\n')}\n`;
}

const recordReview = ({ repo, status, tokens, elapsed, findings }) => {
  inc(metrics.reviews, `${repo}|${status || 'unknown'}`);
  if (Number.isFinite(Number(tokens))) inc(metrics.tokens, repo, Number(tokens));
  if (Number.isFinite(Number(findings))) inc(metrics.findings, repo, Number(findings));
  const seconds = Number(elapsed);
  if (Number.isFinite(seconds) && seconds > 0) {
    inc(metrics.durationSum, repo, seconds);
    inc(metrics.durationCount, repo, 1);
  }
};

export { CHECKPOINT_RE, parseCheckpoint } from './comment-identity.mjs';

// Previous checkpoint for a PR, if the bot has posted one. Fail-closed: any
// error means the job falls back to the full merge-base range.
export async function lastCheckpoint(cfg, provider, token, repo, pr, depth = 'quick', absent = null) {
  try {
    let checkpoint = null;
    for (let page = 1; page <= 1000; page += 1) {
      const comments = await providerFetch(
        cfg, provider, token, `/repos/${repo}/issues/${pr}/comments?per_page=100&page=${page}`,
      );
      if (!Array.isArray(comments)) throw new Error('Invalid comments response');
      for (const comment of comments) {
        const owned = provider === 'gitea'
          ? Boolean(cfg.giteaBotLogin) && comment.user?.login === cfg.giteaBotLogin
          : ownedGithubComment(comment, { OCR_GITHUB_APP_ID: cfg.appId, OCR_BOT_LOGIN: cfg.botLogin });
        if (owned && String(comment.body || '').split(/\r?\n/).includes('<!-- ocr-summary -->')) {
          // Never let pagination order decide which report authorizes reuse.
          if (checkpoint) return null;
          checkpoint = parseCheckpoint(comment.body, depth);
          // Before depth-specific markers, a single policy-bound slot served both.
          // Never fall back across a malformed or ambiguous deep marker.
          if (!checkpoint && depth === 'deep' && !comment.body.includes('<!-- ocr-deep-checkpoint:'))
            checkpoint = parseCheckpoint(comment.body);
          if (!checkpoint) return null;
        }
      }
      if (comments.length < 100) return checkpoint ?? absent;
    }
    throw new Error('Checkpoint pagination limit reached');
  } catch (err) {
    log('checkpoint lookup failed', err.status || err.name || 'error');
    return null;
  }
}

async function createJob(args, runner) {
  const job = buildReviewJob({ ...args, cfg: config() });
  try {
    const result = await runner.enqueue(job);
    if (result.created) metrics.jobsCreated += 1;
    return result;
  } catch (err) {
    if (err.code === 'pr_superseded' || err.code === 'pr_closed') {
      metrics.ignored += 1;
      return { created: false, name: job.name, cancelled: true };
    }
    metrics.jobErrors += 1;
    throw err;
  }
}

async function handle(provider, event, payload, runner) {
  const cfg = config();
  const repo = payload.repository?.full_name;
  if (!repo) return;
  if (!repositoryAllowed(repo, cfg)) {
    metrics.ignored += 1; return;
  }
  const isGitea = provider === 'gitea';

  // Gitea delivers push-to-PR as its own `pull_request_sync` event whose action
  // is `synchronized`; GitHub folds it into `pull_request`/`synchronize`.
  const pullEvent = event === 'pull_request' || event === 'pull_request_sync';
  if (pullEvent) {
    const pr = payload.number ?? payload.pull_request?.number;
    if (!Number.isSafeInteger(pr) || pr < 1) return;
    if (payload.action === 'closed') {
      // Delayed close deliveries must not cancel a subsequently reopened PR.
      const identity = { provider, repo, pr };
      const result = await runner.cancelPR(identity, async () => await pullRequestState(identity, cfg) === 'closed');
      log('closed pull request reviews cancelled', provider, repo, pr, result.cancelled);
      return;
    }
    const actions = isGitea
      ? ['opened', 'synchronized', 'reopened']
      : ['opened', 'synchronize', 'reopened', 'ready_for_review'];
    if (!actions.includes(payload.action)) return;
    if (payload.pull_request?.draft) return;
    // Resolve credentials and the latest completed checkpoint only when the job starts.
    await createJob({
      provider,
      repo,
      pr,
      base: payload.pull_request?.base?.ref,
      head: payload.pull_request?.head?.sha,
      prTitle: payload.pull_request?.title,
      prBody: payload.pull_request?.body,
    }, runner);
    return;
  }

  if (event === 'issue_comment') {
    if (payload.action !== 'created') return;
    const isPr = isGitea
      ? (payload.is_pull === true
        || Boolean(payload.pull_request)
        || Boolean(payload.issue?.pull_request))
      : Boolean(payload.issue?.pull_request);
    if (!isPr) return;
    const login = payload.comment?.user?.login || '';
    if (payload.comment?.user?.type === 'Bot' || /\[bot\]$/i.test(login)) return;
    if (isGitea) {
      if (!(await giteaCanReview(cfg, repo, login))) {
        metrics.ignored += 1;
        log('ignoring command from untrusted gitea user', login);
        return;
      }
    } else if (cfg.allowedAssociations.length > 0
      && !cfg.allowedAssociations.includes(payload.comment?.author_association || '')) {
      metrics.ignored += 1;
      log('ignoring command from untrusted association', payload.comment?.author_association);
      return;
    }
    const parsed = parseCommand(payload.comment?.body, cfg.commands);
    if (!parsed) return;
    const number = payload.issue?.number ?? payload.pull_request?.number;
    if (!number) return;
    const token = isGitea ? cfg.giteaToken : await installationToken(repo, cfg);
    const pr = await providerFetch(cfg, provider, token, `/repos/${repo}/pulls/${number}`);
    const acknowledge = async () => {
      if (isGitea || !Number.isSafeInteger(payload.comment?.id)) return;
      try {
        await providerFetch(cfg, provider, token, `/repos/${repo}/issues/comments/${payload.comment.id}/reactions`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'eyes' }),
          signal: AbortSignal.timeout(3000),
        });
      } catch (error) { log('review acknowledgment failed', error.code || error.name || 'error'); }
    };
    if (await runner.inFlight(repo, number, pr.head.sha, { provider, base: pr.base.ref, manual: true, forceFull: parsed.forceFull, instruction: parsed.instruction || '' })) {
      metrics.ignored += 1;
      log('review already running for', repo, `#${number}`, pr.head.sha.slice(0, 7));
      await acknowledge();
      return;
    }
    const result = await createJob({
      provider,
      repo,
      pr: number,
      base: pr.base.ref,
      head: pr.head.sha,
      manual: true,
      forceFull: parsed.forceFull,
      instruction: parsed.instruction || undefined,
      prTitle: pr.title,
      prBody: pr.body,
    }, runner);
    if (!result.cancelled) await acknowledge();
  }
}

// The original launch token is a capability for this active native job only,
// even after its GitHub API lifetime expires. Never accept caller-supplied repo identity.
function credentialRequest(req, res, runner, setupMode) {
  const reply = (status, value) => {
    if (res.writableEnded || res.destroyed) return;
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(value));
  };
  const refuse = status => reply(status, { error: status === 401 ? 'unauthorized' : 'credentials_unavailable' });
  const authorization = req.headers.authorization;
  const bearer = typeof authorization === 'string' && /^Bearer ([!-~]+)$/i.exec(authorization);
  const length = req.headers['content-length'];
  if (setupMode) { req.resume(); refuse(503); return; }
  if (!bearer || req.headersDistinct.authorization?.length !== 1
    || !/^application\/json(?:\s*;.*)?$/i.test(req.headers['content-type'] || '')
    || (length !== undefined && (!/^\d+$/.test(length) || Number(length) > 1024))) {
    req.resume(); refuse(401); return;
  }
  const chunks = []; let size = 0;
  req.on('error', () => refuse(401));
  req.on('data', chunk => {
    if (res.writableEnded) return;
    size += chunk.length;
    if (size > 1024) { chunks.length = 0; refuse(401); return; }
    chunks.push(chunk);
  });
  req.on('end', async () => {
    if (res.writableEnded || req.aborted) return;
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { refuse(401); return; }
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length !== 1
      || typeof body.job !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/.test(body.job)) {
      refuse(401); return;
    }
    try {
      const cfg = config();
      if (cfg.setupMode || typeof runner?.credentialBinding !== 'function') { refuse(503); return; }
      if (!cfg.providers.includes('github')) { refuse(401); return; }
      const binding = await runner.credentialBinding(body.job);
      if (!binding || binding.provider !== 'github' || !repositoryAllowed(binding.repo, cfg)
        || typeof binding.launchToken !== 'string' || !binding.launchToken) { refuse(401); return; }
      const { repo, provider, launchToken } = binding;
      // Fixed-size hashes avoid leaking the capability length through comparison.
      const digest = token => crypto.createHash('sha256').update(token).digest();
      if (!crypto.timingSafeEqual(digest(bearer[1]), digest(launchToken))) { refuse(401); return; }
      if (res.destroyed) return;
      const token = await installationToken(repo, cfg);
      const current = await runner.credentialBinding(body.job);
      if (!current || current.repo !== repo || current.provider !== provider
        || typeof current.launchToken !== 'string'
        || !crypto.timingSafeEqual(digest(current.launchToken), digest(launchToken))) { refuse(401); return; }
      reply(200, { token });
    } catch { refuse(503); }
  });
}

export function createServer({ runner, setupMode = false } = {}) {
  if (!setupMode && !runner) runner = new KubernetesRunner(config(), resolveJobEnv);
  return http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/credentials') {
      credentialRequest(req, res, runner, setupMode); return;
    }
    if (req.method === 'GET' && req.url === '/healthz') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
      return;
    }
    if (req.method === 'GET' && (req.url === '/' || req.url === '/readyz')) {
      const ready = !setupMode && !runner.fatal && !runner.closing && runner.ready !== false;
      res.writeHead(req.url === '/readyz' && !ready ? 503 : 200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: setupMode ? 'setup_required' : ready ? 'ready' : 'unavailable', reviews_enabled: ready }));
      return;
    }
    if (setupMode) {
      const known = req.url === '/webhook' || req.url === '/report' || req.url === '/metrics';
      res.writeHead(known ? 503 : 404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ status: known ? 'setup_required' : 'not_found', reviews_enabled: false }));
      return;
    }
    if (req.method === 'GET' && req.url === '/metrics') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' });
      res.end(renderMetrics());
      return;
    }
    if (req.method === 'POST' && req.url === '/report') {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > 1024 * 1024) { res.writeHead(413); res.end(); req.destroy(); }
        else chunks.push(chunk);
      });
      req.on('end', () => {
        try {
          recordReview(JSON.parse(Buffer.concat(chunks).toString('utf8')));
          res.writeHead(204);
          res.end();
        } catch (err) {
          log('bad report', String(err));
          res.writeHead(400);
          res.end();
        }
      });
      return;
    }
    if (req.method !== 'POST' || req.url !== '/webhook') {
      res.writeHead(404);
      res.end();
      return;
    }

    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024) { res.writeHead(413); res.end('payload too large'); req.destroy(); }
      else chunks.push(chunk);
    });
    req.on('end', async () => {
      if (res.writableEnded) return;
      try {
        const body = Buffer.concat(chunks);
        const cfg = config();
        const giteaEvent = req.headers['x-gitea-event'];
        const provider = giteaEvent ? 'gitea' : 'github';
        if (!cfg.providers.includes(provider)) { res.writeHead(404); res.end('provider disabled'); return; }
        const secret = provider === 'gitea' ? cfg.giteaWebhookSecret : cfg.webhookSecret;
        const valid = provider === 'gitea'
          ? (verifySignature(secret, body, req.headers['x-hub-signature-256'])
            || verifyGiteaSignature(secret, body, req.headers['x-gitea-signature']))
          : verifySignature(secret, body, req.headers['x-hub-signature-256']);
        if (!valid) { res.writeHead(401); res.end('bad signature'); return; }
        let payload;
        try { payload = JSON.parse(body.toString('utf8')); }
        catch { res.writeHead(400); res.end('invalid JSON'); return; }
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          res.writeHead(400); res.end('invalid payload'); return;
        }
        const event = String(giteaEvent || req.headers['x-github-event'] || 'unknown');
        inc(metrics.webhooks, `${provider}|${event}|${payload.action || '-'}`);
        await handle(provider, event, payload, runner);
        // Acknowledge only after durable enqueue; GitHub can safely redeliver on failure.
        res.writeHead(202); res.end('accepted');
      } catch (err) {
        log('webhook admission failed', err.code || err.name || 'error');
        if (!res.headersSent) res.writeHead(503);
        res.end('review queue unavailable');
      }
    });
  });
}

async function resolveJobEnv(job) {
  const cfg = config();
  const provider = job.env.find((item) => item.name === 'GIT_PROVIDER')?.value;
  const token = provider === 'gitea' ? cfg.giteaToken : await installationToken(job.repo, cfg);
  await checkJobOpen(job, cfg, token);
  const env = { GIT_TOKEN: token };
  if (provider === 'gitea' && !cfg.giteaBotLogin) {
    const account = await providerFetch(cfg, provider, token, '/user');
    if (typeof account?.login !== 'string' || !/^[a-zA-Z0-9_.-]{1,255}$/.test(account.login)) {
      throw new Error('Unable to resolve authenticated Gitea identity');
    }
    cfg.giteaBotLogin = account.login;
    env.GITEA_BOT_LOGIN = account.login;
  }
  if (cfg.runner === 'docker') {
    const llmToken = fs.readFileSync(cfg.llmTokenPath, 'utf8').trim();
    if (!llmToken) throw new Error('Empty inference credential');
    Object.assign(env, reviewRuntime(cfg), {
      OCR_LLM_TOKEN: llmToken,
      OCR_LLM_TIMEOUT: process.env.OCR_LLM_TIMEOUT || '',
      OCR_LLM_EXTRA_BODY: cfg.extraBody || '',
      OCR_LLM_FALLBACK_MODEL: cfg.fallbackModel || '',
      OCR_REVIEW_DEPTH: process.env.OCR_REVIEW_DEPTH || 'deep',
      // Installation write access never enters Git checkout or the model worker.
      OCR_RESOLVE_OUTDATED: process.env.OCR_RESOLVE_OUTDATED === 'true' ? 'off' : process.env.OCR_RESOLVE_OUTDATED || 'off',
    });
  }
  const depth = reviewDepth(job, process.env.OCR_REVIEW_DEPTH);
  if (cfg.checkpoint && !job.env.some(e => e.name === 'OCR_FORCE_FULL' && e.value === 'true')) {
    // A private baseline can fill a confirmed gap, never a discovery failure.
    const absent = Symbol('no published checkpoint');
    const checkpoint = await lastCheckpoint(cfg, provider, token, job.repo, job.pr, depth, absent);
    if (checkpoint === absent) {
      if (cfg.runner === 'docker') env.OCR_NO_PUBLIC_CHECKPOINT = '1';
    } else if (checkpoint) {
      env.CHECKPOINT_SHA = checkpoint.head;
      env.CHECKPOINT_BASE_SHA = checkpoint.base;
      if (checkpoint.policy) env.CHECKPOINT_POLICY_SHA = checkpoint.policy;
    }
  }
  return env;
}

// Only the trusted receiver can mint this token. Re-read the App-owned
// ledger, never accept thread IDs, repository or verdicts from a callback.
export async function syncPublishedThreads(job, startedAt, cfg = config()) {
  if (process.env.OCR_RESOLVE_OUTDATED !== 'true' || !repositoryAllowed(job.repo, cfg)
      || job.env.find(e => e.name === 'GIT_PROVIDER')?.value !== 'github') return;
  const {repo, pr, head} = job;
  const read = await installationToken(repo, cfg);
  const { ledger, sticky } = await discoverHistory(cfg.gh, read, repo, pr,
    { OCR_GITHUB_APP_ID: String(cfg.appId), OCR_BOT_LOGIN: cfg.botLogin,
      OCR_LIFECYCLE_DIR: cfg.root && cfg.root + '/' + lifecycleLeaf(repo, pr) });
  if (ledger?.phase !== 'published' || ledger.run.head !== head || ledger.run.startedAt !== startedAt) return;
  const depth = reviewDepth(job, process.env.OCR_REVIEW_DEPTH);
  const marker = parseCheckpoint(sticky.body, depth);
  if (!marker?.policy || marker.head !== head || marker.base !== ledger.run.base) return;
  const receipts = new Map(), reopenedCommentIds = new Set();
  for (const item of ledger.items) {
    if (!item.comment) continue;
    if (item.state === 'resolved') receipts.set(item.comment.id, item.id);
    else if (item.reopened > 0) reopenedCommentIds.add(item.comment.id);
  }
  if (!receipts.size && !reopenedCommentIds.size) return;
  const token = await installationToken(repo, cfg, true);
  const result = await resolveOutdated({ provider: 'github', token, repo, pr, expectedHead: head,
    botLogin: sticky.user.login, mode: 'true', installationWrite: true, findings: [],
    resolvedCommentIds: new Set(receipts.keys()), reopenedCommentIds,
    cleanup: sticky.body.includes('<!-- ocr-lifecycle:v2 ') ? { api: cfg.gh, receipts } : undefined });
  log('GitHub thread synchronization', repo, pr, result);
  return result;
}

export async function createRunner(cfg = config()) {
  if (cfg.runner === 'kubernetes') return new KubernetesRunner(cfg, resolveJobEnv);
  if (process.env.OCR_REVIEW_DEPTH === 'quick' && !process.env.OCR_ANALYSIS_IMAGE)
    throw new Error('Docker quick reviews require OCR_ANALYSIS_IMAGE');
  const { LocalRunner } = await import('./local-runner.mjs');
  return new LocalRunner({
    root: cfg.root, image: cfg.jobImage, docker: cfg.docker, analysisImage: process.env.OCR_ANALYSIS_IMAGE,
    deadlineSeconds: cfg.deadlineSeconds,
    uid: Number(process.env.OCR_WORKER_UID || 1000), gid: Number(process.env.OCR_WORKER_GID || 1000),
    resolveEnv: resolveJobEnv, onSuccess: syncPublishedThreads, debounceMs: 90000,
    verifyHead: true,
    checkJob: job => checkJobOpen(job, config(), undefined, { includeHead: true }),
  });
}

export async function main() {
  const cfg = config();
  let runner;
  if (!cfg.setupMode) {
    const required = {
      OCR_JOB_IMAGE: cfg.jobImage,
      OCR_LLM_URL: cfg.llmUrl,
      OCR_LLM_MODEL: cfg.llmModel,
    };
    if (cfg.runner === 'docker') required.OCR_DATA_ROOT = cfg.root;
    if (cfg.providers.includes('github')) {
      required.GITHUB_APP_ID = cfg.appId;
      required.GITHUB_WEBHOOK_SECRET = cfg.webhookSecret;
    }
    if (cfg.providers.includes('gitea')) {
      required.GITEA_API_URL = cfg.giteaApiUrl;
      required.GITEA_TOKEN = cfg.giteaToken;
      required.GITEA_WEBHOOK_SECRET = cfg.giteaWebhookSecret;
    }
    if (cfg.runner === 'docker' && !cfg.allowedOwners.length && !cfg.allowedRepos.length) {
      throw new Error('Set OCR_ALLOWED_OWNERS or OCR_ALLOWED_REPOSITORIES before accepting webhooks');
    }
    for (const [key, value] of Object.entries(required)) {
      if (!value) {
        console.error(`fatal: missing ${key}`);
        process.exit(1);
      }
    }
    // Never persist GitHub installation tokens or the inference key in queued metadata.
    runner = await createRunner(cfg);
    await runner.init();
  }
  const server = createServer({ runner, setupMode: cfg.setupMode });
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(cfg.port, cfg.host, () => { server.removeListener('error', reject); resolve(); });
    });
  } catch (error) {
    await runner?.close();
    throw error;
  }
  log(`listening on ${cfg.host}:${cfg.port}`, cfg.setupMode ? 'setup required; reviews disabled' : 'reviews enabled');
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, async () => {
    server.close();
    await runner?.close();
  });
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) main().catch((err) => { console.error('fatal:', err.code || err.name || 'startup failed'); process.exitCode = 1; });
