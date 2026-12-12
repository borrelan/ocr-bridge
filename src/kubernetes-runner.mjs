// Upstream Kubernetes execution, kept independent of the optional Docker runner.
import fs from 'node:fs';

const slug = (value) => String(value).toLowerCase().replace(/[^a-z0-9-]+/g, '-')
  .replace(/^-+|-+$/g, '').slice(0, 40);

export function kubernetesJobName(repo, pr, head, manual = false, now = Date.now()) {
  const stem = `ocr-${slug(repo.replace('/', '-'))}-${pr}-${head.slice(0, 7)}`;
  return (manual ? `${stem}-${now.toString(36)}` : stem).slice(0, 63);
}

export function buildKubernetesJob(job, cfg, credentials = {}) {
  const owned = ['OCR_NO_UPDATE', 'OCR_JOB_DEADLINE_AT', 'OCR_JOB_NAME', 'OCR_JOB_STARTED_AT', 'OCR_PUBLICATION_SERIALIZED'];
  const now = Date.now();
  const env = [...job.env.filter((item) => !['OCR_MANUAL_REVIEW', ...owned].includes(item.name)),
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
  constructor(cfg, resolveEnv) { this.cfg = cfg; this.resolveEnv = resolveEnv; }

  async request(suffix, options = {}) {
    // Re-read the projected token so rotation is respected during long deployments.
    const token = fs.readFileSync(this.cfg.kubernetesTokenPath, 'utf8').trim();
    const response = await fetch(`${this.cfg.k8s}/apis/batch/v1/namespaces/${this.cfg.namespace}/jobs${suffix}`, {
      ...options, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    });
    if (response.status === 404 && !options.method) return null;
    if (response.status === 409 && options.method === 'POST') return { alreadyExists: true };
    if (!response.ok) throw Object.assign(new Error(`Kubernetes request failed (${response.status})`), { status: response.status });
    return response.json();
  }

  async enqueue(job) {
    const manual = job.env.some((item) => item.name === 'OCR_MANUAL_REVIEW');
    const name = kubernetesJobName(job.repo, job.pr, job.head, manual);
    const credentials = await this.resolveEnv(job);
    const result = await this.request('', { method: 'POST',
      body: JSON.stringify(buildKubernetesJob({ ...job, name }, this.cfg, credentials)),
    });
    return { name, created: !result.alreadyExists };
  }

  async inFlight(repo, pr, head) {
    const job = await this.request(`/${kubernetesJobName(repo, pr, head)}`);
    if (!job) return false;
    const status = job.status || {};
    return !(status.succeeded > 0 || status.failed > 0 || (status.conditions || []).some(
      (condition) => ['Complete', 'Failed'].includes(condition.type) && condition.status === 'True',
    ));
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
