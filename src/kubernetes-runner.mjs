// Upstream Kubernetes execution, kept independent of the optional Docker runner.
import crypto from 'node:crypto';
import fs from 'node:fs';

const slug = (value) => String(value).toLowerCase().replace(/[^a-z0-9-]+/g, '-')
  .replace(/^-+|-+$/g, '').slice(0, 40);

function prTarget(input) {
  const { provider, repo, pr } = input || {};
  if (!['github', 'gitea'].includes(provider) || typeof repo !== 'string'
    || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(repo)
    || !Number.isSafeInteger(pr) || pr <= 0) {
    throw Object.assign(new Error('Invalid PR target'), { code: 'invalid_pr_target' });
  }
  return { provider, repo: repo.toLowerCase(), pr };
}

function exactEnv(env, name) {
  if (!Array.isArray(env)) return undefined;
  const entries = env.filter(item => item?.name === name);
  return entries.length === 1 && !entries[0].valueFrom && typeof entries[0].value === 'string'
    ? entries[0].value : undefined;
}

function ownedRequestStem(job, target, namespace) {
  const meta = job?.metadata, status = job?.status || {};
  if (!meta || meta.namespace !== namespace || meta.deletionTimestamp != null
    || typeof meta.name !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(meta.name)
    || typeof meta.uid !== 'string' || !meta.uid || typeof meta.resourceVersion !== 'string' || !meta.resourceVersion
    || meta.labels?.['app.kubernetes.io/name'] !== 'ocr-job'
    || meta.labels['ocr/repo'] !== slug(target.repo) || meta.labels['ocr/pr'] !== String(target.pr)
    || status.succeeded > 0 || status.failed > 0
    || (status.conditions != null && !Array.isArray(status.conditions))
    || (status.conditions || []).some(c => ['Complete', 'Failed'].includes(c?.type) && c.status === 'True')) return false;
  const template = job.spec?.template;
  const containers = template?.spec?.containers;
  if (template?.metadata?.labels?.['app.kubernetes.io/name'] !== 'ocr-job'
    || !Array.isArray(containers) || containers.length !== 1 || containers[0]?.name !== 'review') return false;
  const env = containers[0].env;
  const request = requestFromEnv(env, target);
  if (!request || (env.some(e => e?.name === 'OCR_JOB_NAME') && exactEnv(env, 'OCR_JOB_NAME') !== meta.name)) return false;
  const stem = kubernetesJobName(request);
  const legacy = `ocr-${slug(target.repo)}-${target.pr}-${request.head.slice(0, 7)}`;
  if (matchesName(meta.name, stem, request.manual) || matchesName(meta.name, legacy, request.manual)
    || (legacy.length >= 63 && meta.name === legacy.slice(0, 63))) return stem;
  return false;
}

function matchesName(name, stem, manual) {
  return typeof name === 'string' && name.length <= 63 && (manual
    ? name.startsWith(stem + '-') && /^[a-z0-9]+$/.test(name.slice(stem.length + 1))
    : name === stem);
}

function requestFromEnv(env, target) {
  if (exactEnv(env, 'REPO')?.toLowerCase() !== target.repo || exactEnv(env, 'PR_NUMBER') !== String(target.pr)
    || exactEnv(env, 'GIT_PROVIDER') !== target.provider) return null;
  const head = exactEnv(env, 'HEAD_SHA'), base = exactEnv(env, 'BASE_REF');
  const optional = key => env.some(e => e?.name === key) ? exactEnv(env, key) : '';
  const instruction = optional('OCR_INSTRUCTION'), manual = optional('OCR_MANUAL_REVIEW'), full = optional('OCR_FORCE_FULL');
  if (!base || !/^[a-f0-9]{40}$/i.test(head || '') || instruction === undefined
    || !['', 'true'].includes(manual) || !['', 'true'].includes(full)) return null;
  return { ...target, base, head, instruction, manual: manual === 'true', forceFull: full === 'true' };
}

export function kubernetesJobName({ provider, repo, pr, base, head, instruction = '', forceFull = false }, now) {
  const identity = JSON.stringify([provider, repo.toLowerCase(), pr, base, head.toLowerCase(), instruction, forceFull]);
  const digest = crypto.createHash('sha256').update(identity).digest('hex').slice(0, 24);
  // Reserve the entire digest and manual retry suffix even for long PR numbers.
  const suffixBudget = 1 + Number.MAX_SAFE_INTEGER.toString(36).length;
  const label = slug(repo).slice(0, 63 - suffixBudget - `ocr--${pr}-${digest}`.length);
  const stem = `ocr-${label}-${pr}-${digest}`;
  return now === undefined ? stem : `${stem}-${now.toString(36)}`;
}

export function buildKubernetesJob(job, cfg, credentials = {}) {
  const owned = ['OCR_MANUAL_REVIEW', 'OCR_NO_UPDATE', 'OCR_JOB_DEADLINE_AT', 'OCR_JOB_NAME', 'OCR_JOB_STARTED_AT', 'OCR_PUBLICATION_SERIALIZED'];
  const now = Date.now();
  const env = [...job.env.filter((item) => !owned.includes(item.name)),
    ...(exactEnv(job.env, 'OCR_MANUAL_REVIEW') === 'true' ? [{ name: 'OCR_MANUAL_REVIEW', value: 'true' }] : []),
    ...Object.entries(credentials).filter(([name]) => !owned.includes(name)).map(([name, value]) => ({ name, value })),
    // The adapter owns immutable-worker policy, as Docker's FIXED environment does.
    { name: 'OCR_NO_UPDATE', value: '1' },
    { name: 'OCR_JOB_NAME', value: job.name },
    { name: 'OCR_JOB_STARTED_AT', value: String(now) },
    { name: 'OCR_PUBLICATION_SERIALIZED', value: '0' },
    { name: 'OCR_JOB_DEADLINE_AT', value: String(now + (cfg.deadlineSeconds || 1800) * 1000) },
    { name: 'OCR_LLM_TOKEN', valueFrom: {
      secretKeyRef: { name: cfg.llmSecretName || 'ocr-llm', key: cfg.llmSecretKey || 'token' },
    } },
  ];
  return {
    apiVersion: 'batch/v1', kind: 'Job',
    metadata: { name: job.name, namespace: cfg.namespace || 'ocr', labels: {
      'app.kubernetes.io/name': 'ocr-job', 'ocr/repo': slug(job.repo), 'ocr/pr': String(job.pr),
    } },
    spec: {
      ttlSecondsAfterFinished: 3600, backoffLimit: 0,
      activeDeadlineSeconds: cfg.deadlineSeconds || 1800,
      template: {
        metadata: { labels: { 'app.kubernetes.io/name': 'ocr-job' } },
        spec: {
          restartPolicy: 'Never', serviceAccountName: cfg.jobServiceAccount || 'ocr-job',
          automountServiceAccountToken: false,
          containers: [{ name: 'review', image: cfg.jobImage, imagePullPolicy: 'IfNotPresent', env,
            resources: { requests: { cpu: '100m', memory: '256Mi' }, limits: { cpu: '1', memory: '2Gi' } },
          }],
        },
      },
    },
  };
}

export class KubernetesRunner {
  constructor(cfg, resolveEnv) {
    this.cfg = { ...cfg, namespace: cfg.namespace || 'ocr' };
    this.resolveEnv = resolveEnv;
    this.operations = new Map();
  }

  async withPR(target, operation) {
    const key = `${target.provider}:${target.repo}:${target.pr}`;
    const current = (this.operations.get(key) || Promise.resolve()).catch(() => {}).then(operation);
    this.operations.set(key, current);
    try { return await current; }
    finally { if (this.operations.get(key) === current) this.operations.delete(key); }
  }

  async request(suffix, options = {}) {
    // Re-read the projected token so rotation is respected during long deployments.
    const token = fs.readFileSync(this.cfg.kubernetesTokenPath, 'utf8').trim();
    const response = await fetch(`${this.cfg.k8s}/apis/batch/v1/namespaces/${this.cfg.namespace}/jobs${suffix}`, {
      ...options, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    if (response.status === 404 && (!options.method || ['GET', 'DELETE'].includes(options.method))) return null;
    if (response.status === 409 && options.method === 'POST') return { alreadyExists: true };
    if (!response.ok) throw Object.assign(new Error(`Kubernetes request failed (${response.status})`), { status: response.status });
    if (response.status === 204) return {};
    return response.json();
  }

  async enqueue(job) {
    const target = prTarget({ ...job, provider: exactEnv(job.env, 'GIT_PROVIDER') });
    const request = requestFromEnv(job.env, target);
    const { name } = job;
    if (!request || request.head !== job.head || !matchesName(name, kubernetesJobName(request), request.manual)) {
      throw Object.assign(new Error('Invalid review Job identity'), { code: 'invalid_job_identity' });
    }
    return this.withPR(target, async () => {
      let credentials;
      try { credentials = await this.resolveEnv(job); }
      catch (error) {
        if (error?.code === 'pr_closed') return { created: false, name, cancelled: true };
        throw error;
      }
      // Serialize the final check with creation, including timestamped manual retries.
      const active = await this.activeName(target, request);
      if (active) return { created: false, name: active };
      const result = await this.request('', { method: 'POST',
        body: JSON.stringify(buildKubernetesJob(job, this.cfg, credentials)),
      });
      return { name, created: !result.alreadyExists };
    });
  }

  async cancelPR(input, confirm = async () => true) {
    const target = prTarget(input);
    if (typeof confirm !== 'function') {
      throw Object.assign(new Error('Invalid PR cancellation confirmation'), { code: 'invalid_pr_confirmation' });
    }
    return this.withPR(target, async () => {
      if (!await confirm()) return { cancelled: 0 };
      let cancelled = 0;
      for await (const { job } of this.activeJobs(target)) {
        const { name, uid, resourceVersion } = job.metadata;
        const result = await this.request(`/${encodeURIComponent(name)}`, { method: 'DELETE',
          signal: AbortSignal.timeout(10000), body: JSON.stringify({ propagationPolicy: 'Foreground',
            preconditions: { uid, resourceVersion } }),
        });
        if (result !== null) cancelled++;
      }
      return { cancelled };
    });
  }

  async *activeJobs(target) {
    let continuation = '';
    const seen = new Set();
    do {
      const query = new URLSearchParams({ labelSelector:
        `app.kubernetes.io/name=ocr-job,ocr/repo=${slug(target.repo)},ocr/pr=${target.pr}`, limit: '100' });
      if (continuation) query.set('continue', continuation);
      const page = await this.request(`?${query}`, { signal: AbortSignal.timeout(10000) });
      if (!Array.isArray(page?.items) || (page.metadata?.continue != null && typeof page.metadata.continue !== 'string')) {
        throw Object.assign(new Error('Invalid Kubernetes Job list'), { code: 'kubernetes_list_invalid' });
      }
      for (const job of page.items) {
        const stem = ownedRequestStem(job, target, this.cfg.namespace);
        if (stem) yield { job, stem };
      }
      continuation = page.metadata?.continue || '';
      if (continuation && seen.has(continuation)) {
        throw Object.assign(new Error('Invalid Kubernetes pagination'), { code: 'kubernetes_list_invalid' });
      }
      seen.add(continuation);
    } while (continuation);
  }

  async activeName(target, input) {
    const stem = kubernetesJobName(input);
    for await (const active of this.activeJobs(target)) {
      if (active.stem === stem) return active.job.metadata.name;
    }
  }

  async inFlight(repo, pr, head, request) {
    const target = prTarget({ repo, pr, provider: request.provider });
    return Boolean(await this.activeName(target, { ...request, ...target, head }));
  }

  /** @param {string} name @returns {Promise<null|{repo:string,provider:string,launchToken:string}>} */
  async credentialBinding(name) {
    if (typeof name !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(name)) return null;
    const job = await this.request(`/${name}`, { signal: AbortSignal.timeout(10000) });
    const status = job?.status;
    const started = Date.parse(status?.startTime), duration = job?.spec?.activeDeadlineSeconds;
    if (job?.metadata?.name !== name || job.metadata.deletionTimestamp || job.metadata.namespace !== (this.cfg.namespace || 'ocr')
      || job.metadata.labels?.['app.kubernetes.io/name'] !== 'ocr-job'
      || !Number.isInteger(status?.active) || status.active < 1 || status.succeeded > 0 || status.failed > 0
      || (status.conditions || []).some(condition => ['Complete', 'Failed'].includes(condition.type) && condition.status === 'True')
      || !Number.isFinite(started) || !Number.isSafeInteger(duration) || duration <= 0
      || started + duration * 1000 <= Date.now()) return null;
    const containers = job.spec.template?.spec?.containers;
    if (!Array.isArray(containers) || containers.length !== 1 || containers[0].name !== 'review') return null;
    const env = containers[0].env;
    if (!Array.isArray(env)) return null;
    const value = key => {
      const entries = env.filter(item => item?.name === key);
      return entries.length === 1 && typeof entries[0].value === 'string' ? entries[0].value : undefined;
    };
    const repo = value('REPO'), provider = value('GIT_PROVIDER'), launchToken = value('GIT_TOKEN');
    const identity = env.filter(item => item?.name === 'OCR_JOB_NAME');
    const rawDeadline = value('OCR_JOB_DEADLINE_AT'), deadline = Number(rawDeadline);
    if (typeof repo !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(repo)
      || job.metadata.labels['ocr/repo'] !== slug(repo) || !['github', 'gitea'].includes(provider)
      || !launchToken || launchToken.length > 16384 || /[\s\x00-\x1f\x7f]/.test(launchToken)
      || (identity.length && (identity.length !== 1 || value('OCR_JOB_NAME') !== name))
      || !/^\d+$/.test(rawDeadline || '') || !Number.isSafeInteger(deadline) || deadline <= Date.now()) return null;
    return { repo, provider, launchToken };
  }

  // Kubernetes owns persistence, supervision and cleanup of accepted Jobs.
  async init() {}
  async close() {}
}
