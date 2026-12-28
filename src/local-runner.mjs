// Durable, single-owner Docker scheduler. root must already exist on NFS.
// The receiver owns job construction, credentials, posting policy and image.
import { reviewDepth } from './comment-identity.mjs';
import { collectForWorker, cleanupCollection } from './source-collection.mjs';
import fs from 'node:fs/promises';
import { constants as fsFlags } from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { execFile as nativeExecFile, spawn as nativeSpawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

/** @typedef {{name:string, repo:string, pr:number, head:string, env:Array<{name:string,value:string}>}} Job */
const ACTIVE = new Set(['queued', 'running', 'ambiguous']);
const CANCEL_REASONS = new Set(['pr_closed', 'pr_superseded']);
const STATUSES = new Set([...ACTIVE, 'succeeded', 'failed']);
const LOG_LIMIT = 8 * 1024 * 1024;
const META_LIMIT = 128 * 1024;
const SECRET = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PRIVATE_KEY|CREDENTIALS?|API_KEY|ACCESS_KEY)(?:$|_)/i;
const FIXED = { HOME: '/tmp/ocr-home', OCR_HOME: '/tmp/ocr-home', OCR_TMPDIR: '/tmp',
  TMPDIR: '/tmp', OCR_WORKDIR: '/workspace/repo', OCR_NO_UPDATE: '1', OCR_JOB_DEADLINE_AT: '', OCR_JOB_NAME: '', OCR_JOB_STARTED_AT: '',
  OCR_RESUME_SESSION: '', OCR_REVISION_HEAD: '', OCR_PRIOR_SESSION: '', OCR_PUBLICATION_SERIALIZED: '', OCR_GIT_CACHE_DIR: '', OCR_COLLECTION_DIR: '', OCR_ANALYSIS_IMAGE: '' };
const plain = v => v !== null && typeof v === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const validJobName = name => typeof name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9-]{0,62}$/.test(name);
const validRef = v => typeof v === 'string' && v.length > 0 && v.length <= 1024
  && !/^[/-]|[/.]$|\.\.|@\{|\/\/|[\x00-\x20\x7f~^:?*\[\\]/.test(v)
  && !v.split('/').some(p => p.startsWith('.') || p.endsWith('.lock')) && v !== '@';
const fault = (code, message = code) => Object.assign(new Error(message), { code });

function validateJob(input) {
  if (!plain(input) || !validJobName(input.name)
    || typeof input.repo !== 'string' || input.repo.length > 200
    || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(input.repo)
    || !Number.isSafeInteger(input.pr) || input.pr < 1
    || typeof input.head !== 'string' || !/^[a-fA-F0-9]{40}$/.test(input.head)
    || !Array.isArray(input.env) || input.env.length > 128) throw fault('invalid_job', 'invalid job identity or env');
  const seen = new Set();
  const env = input.env.map(item => {
    if (!plain(item) || typeof item.name !== 'string' || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(item.name)
      || typeof item.value !== 'string' || item.value.includes('\0') || item.value.length > 16384
      || seen.has(item.name)) throw fault('invalid_env', 'invalid job environment');
    if (SECRET.test(item.name)) throw fault('secret_metadata', 'secret environment must be resolved at launch');
    if (Object.hasOwn(FIXED, item.name) || item.name === 'OCR_POSTER') throw fault('reserved_env', 'reserved runtime environment');
    if (item.name === 'BASE_REF' && !validRef(item.value)) throw fault('invalid_ref', 'invalid base ref');
    const identity = { REPO: input.repo, PR_NUMBER: String(input.pr), HEAD_SHA: input.head };
    if (Object.hasOwn(identity, item.name) && item.value !== identity[item.name]) throw fault('invalid_identity', 'environment identity mismatch');
    if (item.name.endsWith('_URL')) {
      let url;
      try { url = new URL(item.value); } catch { throw fault('invalid_url', 'invalid URL'); }
      if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password
        || [...url.searchParams.keys()].some(k => SECRET.test(k))) throw fault('secret_url', 'invalid or secret URL');
    }
    seen.add(item.name);
    return { name: item.name, value: item.value };
  });
  const job = { name: input.name, repo: input.repo, pr: input.pr, head: input.head.toLowerCase(), env };
  if (Buffer.byteLength(JSON.stringify(job)) > 65536) throw fault('invalid_env', 'invalid environment size');
  return job;
}

const jobProvider = job => job.env.find(item => item.name === 'GIT_PROVIDER')?.value ?? 'github';
const samePR = (a, b) => jobProvider(a) === jobProvider(b) && a.repo.toLowerCase() === b.repo.toLowerCase() && a.pr === b.pr;
const sameHead = (a, b) => samePR(a, b) && a.head.toLowerCase() === b.head.toLowerCase();
const manualJob = job => job.env.some(item => item.name === 'OCR_MANUAL_REVIEW' && item.value === 'true');
const instruction = job => job.env.find(item => item.name === 'OCR_INSTRUCTION')?.value || '';
const forceFull = job => job.env.some(e => e.name === 'OCR_FORCE_FULL' && e.value === 'true');
const sameRequest = (a, b) => sameHead(a, b) && instruction(a) === instruction(b) && forceFull(a) === forceFull(b);

function repositoryCacheKey(job, dynamic) {
  const env = { ...Object.fromEntries(job.env.map(item => [item.name, item.value])), ...dynamic };
  const provider = env.GIT_PROVIDER === 'gitea' ? 'gitea' : 'github';
  const scheme = env.GIT_SCHEME || (provider === 'gitea' ? 'http' : 'https');
  const host = env.GIT_HOST || (provider === 'github' ? 'github.com' : '');
  let authority;
  try { authority = new URL(`${scheme}://${host}`); } catch { throw fault('invalid_cache_identity'); }
  if (!['http', 'https'].includes(scheme) || !host || authority.username || authority.password
    || authority.pathname !== '/' || authority.search || authority.hash) throw fault('invalid_cache_identity');
  return createHash('sha256').update(JSON.stringify([1, provider, authority.origin, job.repo.toLowerCase()])).digest('hex');
}

export class LocalRunner {
  /**
   * resolveEnv is called once immediately before create. Its plain string map
   * must contain GIT_TOKEN and OCR_LLM_TOKEN; extra launch-time values (e.g.
   * checkpoints) are allowed. Its output is never persisted by this module.
   * execFile/spawn follow node:child_process callback/process conventions.
   * @param {{root:string, image:string, analysisImage?:string, docker?:string, maxRunning?:number,
   * maxQueued?:number, debounceMs?:number, deadlineSeconds?:number, resolveEnv:(job:Job)=>Promise<Record<string,string>>,
   * requireNfs?:boolean, uid?:number, gid?:number, verifyHead?:boolean, checkJob?:(job:Job)=>Promise<void|{state:string,head:string}>,
   * onSuccess?:(job:Job,startedAt:number)=>Promise<void>, execFile?:typeof nativeExecFile, spawn?:typeof nativeSpawn}} options
   */
  constructor({ root, image, analysisImage = '', docker = 'docker', maxRunning = 1, maxQueued = 20,
    deadlineSeconds = 3600, resolveEnv, checkJob = async () => {}, verifyHead = false, requireNfs = true, uid = 1000, gid = 1000,
    debounceMs = 0, onSuccess, execFile = nativeExecFile, spawn = nativeSpawn }) {
    if (typeof root !== 'string' || !path.isAbsolute(root) || /[,\x00-\x1f]/.test(root)
      || typeof image !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,255}$/.test(image)
      || typeof docker !== 'string' || !docker || docker.includes('\0')
      || !Number.isSafeInteger(maxRunning) || maxRunning < 1 || maxRunning > 32
      || !Number.isSafeInteger(debounceMs) || debounceMs < 0 || debounceMs > 3600000
      || !Number.isSafeInteger(maxQueued) || maxQueued < 1 || maxQueued > 10000
      || !Number.isFinite(deadlineSeconds) || deadlineSeconds <= 0 || deadlineSeconds > 604800
      || ![uid, gid].every(v => Number.isSafeInteger(v) && v > 0)
      || typeof checkJob !== 'function' || typeof verifyHead !== 'boolean' || typeof resolveEnv !== 'function' || typeof requireNfs !== 'boolean'
      || (onSuccess !== undefined && typeof onSuccess !== 'function') || typeof execFile !== 'function' || typeof spawn !== 'function') throw fault('invalid_config', 'invalid runner configuration');
    if (analysisImage && (![analysisImage, image].every(value => /^sha256:[a-f0-9]{64}$/.test(value))
      || !path.isAbsolute(docker) || /[,\r\n]/.test(docker))) throw fault('invalid_collection_config');
    Object.assign(this, { root: path.resolve(root), image, analysisImage, docker, maxRunning, maxQueued,
      deadlineSeconds, resolveEnv, checkJob, verifyHead, debounceMs, onSuccess, requireNfs, uid, gid, execFile, spawn });
    this.records = new Map(); this.workers = new Map(); this.serial = Promise.resolve();
    this.closing = false; this.ready = false;
  }

  /** @returns {Promise<void>} */
  async init() {
    if (!this.initialization) this.initialization = this._init();
    return this.initialization;
  }

  async _init() {
    if (this.closing) throw fault('closed', 'runner closed');
    this.realRoot = await fs.realpath(this.root);
    if (/[,\x00-\x1f]/.test(this.realRoot)) throw fault('invalid_root');
    await this._storage();
    await this._directory('state');
    this.lockPath = path.join(this.realRoot, 'state/runner.lock');
    await this._acquireLock();
    try {
      for (const dir of ['state/jobs', 'workspaces', 'tmp', 'results', 'cache']) await this._directory(dir);
      const dir = await fs.opendir(path.join(this.realRoot, 'state/jobs'));
      for await (const entry of dir) {
        if (!entry.name.endsWith('.json')) continue; // interrupted atomic temp writes are never queue entries
        const file = path.join(this.realRoot, 'state/jobs', entry.name);
        const stat = await fs.lstat(file);
        if (!stat.isFile() || stat.size > META_LIMIT) throw fault('invalid_state', 'invalid durable job file');
        const record = JSON.parse(await fs.readFile(file, 'utf8'));
        const job = validateJob(record.job);
        if (entry.name !== job.name + '.json' || record.version !== 1 || !STATUSES.has(record.status)
          || (record.cancelReason !== undefined && !CANCEL_REASONS.has(record.cancelReason))
          || !Number.isFinite(Date.parse(record.createdAt))
          || (record.status === 'running' && (!Number.isFinite(Date.parse(record.startedAt)) || typeof record.runId !== 'string'))
          || (record.runId && record.containerName !== 'ocrjob-' + job.name)) throw fault('invalid_state', 'invalid durable job record');
        this.records.set(job.name, { ...record, job });
      }
      if ([...this.records.values()].filter(r => r.status === 'running').length > this.maxRunning)
        throw fault('recovery_limit', 'recovered running jobs exceed maxRunning; reconcile before startup');
      // A deterministic successor also covers a crash between saving the exit
      // and admitting the replacement. Never reconstruct work from a directory.
      for (const parent of this.records.values()) {
        if (parent.reason !== 'checkpointed' || parent.status !== 'failed' || parent.exitCode !== 75
          || parent.cancelReason || !parent.checkpoint || !/^[a-f0-9-]{36}$/.test(parent.runId)) continue;
        const name = 'ocr-resume-' + parent.runId;
        if (this.records.has(name) || [...this.records.values()].some(other =>
          other !== parent && sameRequest(parent.job, other.job) &&
          (ACTIVE.has(other.status) || other.createdAt > parent.createdAt))) continue;
        const record = { version: 1, status: 'queued', createdAt: parent.createdAt,
          job: { ...parent.job, name }, resumeOf: parent.job.name, deadlineAt: parent.deadlineAt };
        await this._save(record);
        this.records.set(name, record);
      }
      const checked = new Map();
      for (const record of this.records.values()) {
        if (!['queued', 'running'].includes(record.status) || record.cancelReason) continue;
        const key = JSON.stringify([jobProvider(record.job), record.job.repo.toLowerCase(), record.job.pr, this.verifyHead ? record.job.head : null]);
        if (!checked.has(key)) {
          try { await this._checkJob(record.job); checked.set(key, null); }
          catch (error) {
            if (!CANCEL_REASONS.has(error.code)) throw fault('job_preflight_failed');
            checked.set(key, error.code);
          }
        }
        if (checked.get(key) === 'pr_superseded' && record.status === 'running' && manualJob(record.job)) continue;
        if (checked.get(key)) {
          await this._exclusive(async () => {
            await this._save({ ...record, cancelReason: checked.get(key) });
            record.cancelReason = checked.get(key);
          });
        }
      }
      await this._exclusive(async () => {
        for (const record of this.records.values()) {
          if (record.status === 'queued' && record.cancelReason && !record.runId)
            await this._finishUnderLock(record, 'failed', record.cancelReason);
        }
      });
      this.rootLabel = createHash('sha256').update(this.realRoot).digest('hex');
      this.ready = true;
      this._schedule();
    } catch (e) {
      this.fatal = e;
      await this._releaseLock();
      throw e;
    }
  }

  async _acquireLock() {
    // Fixed shell literal, no interpolation. Kernel ownership outlives a PID
    // record but ends on pipe EOF after receiver death. The persistent file is
    // harmless and is NEVER unlinked (that would create a second lock inode).
    const child = this.spawn('flock', ['-n', this.lockPath, 'sh', '-c', 'printf acquired; cat >/dev/null'],
      { stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: true });
    this.lockChild = child;
    let acquired = false;
    this.lockExit = new Promise(resolve => {
      child.once('error', () => resolve());
      child.once('close', () => {
        this.lockHeld = false;
        if (acquired && !this.releasingLock) {
          this.fatal = fault('owner_lock_lost');
          for (const worker of this.workers.values()) worker.controller.abort();
        }
        resolve();
      });
    });
    child.stdin.on('error', () => {});
    child.stderr.resume();
    await new Promise((resolve, reject) => {
      let marker = '';
      const timer = setTimeout(() => {
        child.stdin.end(); reject(fault('lock_timeout', 'owner lock acquisition timed out'));
      }, 5000);
      this.lockExit.then(() => {
        clearTimeout(timer);
        if (!acquired) reject(fault('locked', 'runner owner lock unavailable or held by another controller'));
      });
      child.stdout.on('data', buf => {
        marker += buf.toString();
        if (marker === 'acquired') {
          acquired = true; this.lockHeld = true; clearTimeout(timer); resolve();
        } else if (marker.length > 8) {
          clearTimeout(timer); child.stdin.end(); reject(fault('invalid_lock_marker'));
        }
      });
    });
  }

  async _releaseLock() {
    if (!this.lockChild) return;
    this.releasingLock = true;
    this.lockChild.stdin.end();
    await this.lockExit;
    this.lockChild = null;
  }

  _exclusive(fn) {
    const result = this.serial.then(fn);
    this.serial = result.catch(() => {});
    return result;
  }

  async _checkJob(job) {
    const current = await this.checkJob(structuredClone(job));
    if (!this.verifyHead) return;
    if (current?.state === 'closed') throw fault('pr_closed');
    if (current?.state !== 'open' || typeof current.head !== 'string' || !/^[a-f0-9]{40}$/i.test(current.head)) throw fault('job_preflight_failed');
    if (current.head.toLowerCase() !== job.head) throw fault('pr_superseded');
  }

  /** @param {Job} input @returns {Promise<{created:boolean,name:string}>} */
  async enqueue(input) {
    let job = validateJob(input);
    return this._exclusive(async () => {
      this._available(); await this._storage();
      if (this.verifyHead) await this._checkJob(job);
      const originalName = job.name;
      const visited = new Set();
      let selected = false;
      // Every occupied generation belongs to a retained record. One extra
      // candidate accounts for an original name already ending in its suffix.
      for (let generation = 0; generation <= this.records.size + 1; generation++) {
        const suffix = generation ? '-g' + generation : '';
        const name = generation ? originalName.slice(0, 63 - suffix.length) + suffix : originalName;
        if (visited.has(name)) continue;
        visited.add(name);
        const existing = this.records.get(name);
        if (!existing) { job = { ...job, name }; selected = true; break; }
        if (!sameRequest(existing.job, job)) throw fault('name_collision', 'job name collision');
        if (existing.cancelReason !== 'pr_superseded') return { created: false, name: existing.job.name };
        if (!this.verifyHead) throw fault('job_preflight_failed', 'current head verification required');
      }
      if (!selected) throw fault('job_generation_limit');
      const inflight = [...this.records.values()].find(r => ACTIVE.has(r.status) && !r.cancelReason && sameRequest(r.job, job));
      if (inflight) return { created: false, name: inflight.job.name };
      const superseded = this.verifyHead && !manualJob(job) ? [...this.records.values()].filter(r =>
        ['queued', 'running'].includes(r.status) && !r.cancelReason && !manualJob(r.job) && samePR(r.job, job) && r.job.head !== job.head) : [];
      if ([...this.records.values()].filter(r => r.status === 'queued' && !superseded.includes(r)).length >= this.maxQueued)
        throw fault('queue_full', 'job queue is full');
      const record = { version: 1, job, status: 'queued', createdAt: new Date().toISOString() };
      if (this.debounceMs && !manualJob(job)) record.notBefore = Date.now() + this.debounceMs;
      await this._save(record);
      this.records.set(job.name, record);
      for (const previous of superseded) {
        await this._save({ ...previous, cancelReason: 'pr_superseded' });
        previous.cancelReason = 'pr_superseded';
        const worker = this.workers.get(previous.job.name);
        if (previous.status === 'queued' && !previous.runId && !worker) await this._finishUnderLock(previous, 'failed', 'pr_superseded');
        else if (worker && previous.status === 'running' && previous.reviewDepth === 'quick'
            && await this._requestCheckpoint(previous)) {
          // Never wait for an exiting worker while holding the admission lock.
          const timer = setTimeout(() => worker.controller.abort(), 22000);
          worker.done.then(() => clearTimeout(timer), () => clearTimeout(timer));
        } else worker?.controller.abort();
      }
      this._schedule();
      return { created: true, name: job.name };
    });
  }

  /** Persist PR closure before revoking credentials or acting on owned containers.
   * cancelled counts new durable intents; ambiguous ownership never claims a stop.
   * @param {{provider:'github'|'gitea',repo:string,pr:number}} input
   * @param {()=>Promise<boolean>} confirm trusted current-provider authority, checked under serialization
   * @returns {Promise<{cancelled:number}>}
   */
  async cancelPR(input, confirm = async () => true) {
    if (typeof confirm !== 'function') throw fault('invalid_confirmation');
    if (!plain(input) || !['github', 'gitea'].includes(input.provider)
      || typeof input.repo !== 'string' || input.repo.length > 200
      || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(input.repo)
      || !Number.isSafeInteger(input.pr) || input.pr < 1) throw fault('invalid_pr');
    const { cancelled, workers } = await this._exclusive(async () => {
      this._available();
      if (!(await confirm())) return { cancelled: 0, workers: [] };
      const targets = [...this.records.values()].filter(record =>
        jobProvider(record.job) === input.provider && record.job.repo.toLowerCase() === input.repo.toLowerCase()
        && record.job.pr === input.pr && (['queued', 'running'].includes(record.status)
          || (record.cancelReason === 'pr_closed' && record.status === 'failed' && record.cleanupPending)));
      let cancelled = 0;
      for (const record of targets) {
        if (!record.cancelReason) {
          await this._save({ ...record, cancelReason: 'pr_closed' });
          record.cancelReason = 'pr_closed'; cancelled++;
        }
        const worker = this.workers.get(record.job.name);
        if (record.status === 'queued' && !record.runId && !worker)
          await this._finishUnderLock(record, 'failed', 'pr_closed');
        else worker?.controller.abort();
      }
      this._schedule();
      return { cancelled, workers: targets.map(record => this.workers.get(record.job.name)?.done).filter(Boolean) };
    });
    // Workers finish through the same serial state owner; never await them under its lock.
    await Promise.all(workers);
    if (this.fatal) throw fault('runner_halted');
    return { cancelled };
  }

  /** @param {string} repo @param {number} pr @param {string} head @returns {Promise<boolean>} */
  async inFlight(repo, pr, head, request) {
    return this._exclusive(async () => {
      this._available(); await this._storage();
      const env = request ? [{ name: 'GIT_PROVIDER', value: request.provider },
        ...(request.forceFull ? [{ name: 'OCR_FORCE_FULL', value: 'true' }] : []),
        ...(request.manual ? [{ name: 'OCR_MANUAL_REVIEW', value: 'true' }] : []), { name: 'OCR_INSTRUCTION', value: request.instruction || '' }] : [];
      const identity = validateJob({ name: 'query', repo, pr, head, env });
      const match = [...this.records.values()].find(r => ACTIVE.has(r.status) && !r.cancelReason
        && (request ? sameRequest(r.job, identity) : sameHead(r.job, identity)));
      // An explicit request joins the pending automatic review immediately.
      if (request?.manual && match?.status === 'queued' && match.notBefore > Date.now()) {
        await this._save({ ...match, notBefore: 0 });
        match.notBefore = 0;
        this._schedule();
      }
      return Boolean(match);
    });
  }

  /** @param {string} name @returns {Promise<null|{repo:string,provider:string,launchToken:string}>} */
  async credentialBinding(name) {
    if (!validJobName(name)) return null;
    return this._exclusive(async () => {
      this._available();
      const record = this.records.get(name);
      if (!record || record.cancelReason || record.status !== 'running' || this.workers.get(name)?.controller.signal.aborted) return null;
      let container;
      try { container = await this._inspect(record); }
      catch (error) {
        if (['container_ownership_mismatch', 'invalid_inspect'].includes(error.code)) return null;
        throw error;
      }
      if (!container?.state.Running || record.cancelReason || record.status !== 'running' || this.closing || this.fatal
        || this.workers.get(name)?.controller.signal.aborted) return null;
      const value = key => {
        const entries = container.env.filter(item => item.startsWith(key + '='));
        return entries.length === 1 ? entries[0].slice(key.length + 1) : undefined;
      };
      const repo = value('REPO'), provider = value('GIT_PROVIDER'), launchToken = value('GIT_TOKEN');
      const identity = container.env.filter(item => item.startsWith('OCR_JOB_NAME='));
      const rawDeadline = value('OCR_JOB_DEADLINE_AT'), deadline = Number(rawDeadline);
      if (repo !== record.job.repo || !['github', 'gitea'].includes(provider)
        || !launchToken || launchToken.length > 16384 || /[\s\x00-\x1f\x7f]/.test(launchToken)
        || (identity.length && (identity.length !== 1 || value('OCR_JOB_NAME') !== name))
        || !/^\d+$/.test(rawDeadline || '') || !Number.isSafeInteger(deadline) || deadline <= Date.now()) return null;
      return { repo, provider, launchToken };
    });
  }

  _available() {
    if (!this.ready || this.closing || this.fatal) throw fault('unavailable', 'runner is not accepting work');
  }

  _schedule() {
    if (!this.ready || this.closing || this.fatal) return;
    clearTimeout(this.wakeup);
    let earliest = Infinity;
    const records = [...this.records.values()].sort((a, b) =>
      Number(b.status === 'running' || b.cleanupPending) - Number(a.status === 'running' || a.cleanupPending)
      || a.createdAt.localeCompare(b.createdAt));
    for (const record of records) {
      if (this.workers.size >= this.maxRunning && !record.cancelReason) continue;
      if (this.workers.has(record.job.name) || (!['queued', 'running'].includes(record.status) && !record.cleanupPending)) continue;
      if (record.status === 'queued' && !record.cancelReason && record.notBefore > Date.now()) {
        earliest = Math.min(earliest, record.notBefore);
        continue;
      }
      const controller = new AbortController();
      const worker = { controller };
      this.workers.set(record.job.name, worker);
      worker.done = this._execute(record, controller.signal).catch(e => { this.fatal = e; }).finally(() => {
        this.workers.delete(record.job.name); this._schedule();
      });
    }
    if (Number.isFinite(earliest)) this.wakeup = setTimeout(() => this._schedule(), Math.max(0, earliest - Date.now()));
  }

  async _storage(targets = []) {
    if (await fs.realpath(this.root) !== this.realRoot) throw fault('storage_changed', 'NFS root changed');
    for (const target of [this.realRoot, ...targets]) {
      if (await fs.realpath(target) !== target) throw fault('storage_changed', 'managed storage must not be a symlink');
      if (!this.requireNfs) continue;
      const type = await new Promise((resolve, reject) => {
        this.execFile('findmnt', ['--noheadings', '--output', 'FSTYPE,OPTIONS', '--target', target],
          { encoding: 'utf8', timeout: 5000, maxBuffer: 4096 }, (err, out) => {
            if (err) reject(fault('nfs_missing', 'NFS mount cannot be verified')); else resolve(out.trim());
          });
      });
      const [filesystem, options = ''] = type.split(/\s+/, 2);
      if (!['nfs', 'nfs4'].includes(filesystem) || !options
        || options.split(',').some(v => ['nolock', 'local_lock=all', 'local_lock=flock'].includes(v)))
        throw fault('nfs_missing', 'NFS with remote locking required; refusing local fallback');
    }
  }

  async _directory(relative, worker = false) {
    const target = path.join(this.realRoot, relative);
    await this._storage();
    // Verify the parent before creating below a possible nested mount.
    await this._storage([path.dirname(target)]);
    try { await fs.mkdir(target, { mode: 0o700 }); }
    catch (e) { if (e.code !== 'EEXIST') throw e; }
    await this._storage([target]);
    // Operate on this exact directory inode, never follow a link or recurse
    // through existing experiments, and never change the shared data root.
    const handle = await fs.open(target, fsFlags.O_RDONLY | fsFlags.O_DIRECTORY | fsFlags.O_NOFOLLOW);
    try {
      let stat = await handle.stat();
      if (!stat.isDirectory()) throw fault('invalid_directory');
      if (worker) {
        if (stat.uid !== this.uid || stat.gid !== this.gid) await handle.chown(this.uid, this.gid);
        await handle.chmod(0o700);
        stat = await handle.stat();
        if (stat.uid !== this.uid || stat.gid !== this.gid || (stat.mode & 0o777) !== 0o700)
          throw fault('worker_directory_unusable');
      } else if (relative === 'workspaces' || relative === 'tmp') {
        // Only these runner-owned parents need worker traversal. Listings,
        // state, results and unrelated shared root permissions stay private.
        if (stat.uid !== process.getuid()) throw fault('invalid_directory_owner');
        await handle.chmod(0o711);
      }
    } finally { await handle.close(); }
    await this._storage([target]);
    return target;
  }

  async _atomic(file, value) {
    const tmp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + randomUUID() + '.tmp');
    const handle = await fs.open(tmp, 'wx', 0o600);
    try { await handle.writeFile(value); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(tmp, file);
    const dir = await fs.open(path.dirname(file), 'r');
    try { await dir.sync(); } finally { await dir.close(); }
  }

  async _save(record) {
    if (!this.lockHeld) throw fault('owner_lock_lost');
    await this._storage([path.join(this.realRoot, 'state/jobs')]);
    const text = JSON.stringify(record) + '\n';
    if (Buffer.byteLength(text) > META_LIMIT) throw fault('invalid_state');
    await this._atomic(path.join(this.realRoot, 'state/jobs', record.job.name + '.json'), text);
  }

  // Credentials stay on stdin, never in argv, files or subprocess errors.
  async _command(args, { input, timeoutMs = 15000, signal, output, maxBuffer = META_LIMIT } = {}) {
    if (!this.lockHeld) throw fault('owner_lock_lost');
    if (signal?.aborted) throw fault('cancelled');
    // Node's stdio "pipe" is a socket: Docker cannot reopen it as /dev/stdin.
    // The fixed pipeline supplies a real OS pipe. "$@" preserves every argument
    // literally; neither job data nor credentials become shell source.
    const pipeInput = input !== undefined;
    let child;
    try { child = this.spawn(pipeInput ? '/bin/sh' : this.docker,
      pipeInput ? ['-c', '/bin/cat | exec "$@"', 'ocr-docker-stdin', this.docker, ...args] : args,
      { stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: pipeInput }); }
    catch { throw fault('docker_spawn'); }
    let failure, closed = false;
    const stop = code => {
      failure ||= fault(code);
      if (closed) return;
      if (pipeInput && child.pid) {
        try { process.kill(-child.pid, 'SIGKILL'); } catch (error) { if (error.code !== 'ESRCH') child.kill('SIGKILL'); }
      } else if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    };
    const abort = () => stop('cancelled');
    signal?.addEventListener('abort', abort, { once: true });
    const timer = setTimeout(() => stop('timed_out'), Math.max(1, timeoutMs));
    const chunks = { stdout: [], stderr: [] };
    let size = 0;
    const consume = async (stream, source) => {
      try {
        for await (const buf of stream) {
          if (output) await output(buf, source);
          else {
            size += buf.length;
            if (size > maxBuffer) { stop('output_limit'); break; }
            chunks[source].push(buf);
          }
        }
      } catch { stop('output_io'); }
    };
    const reads = [consume(child.stdout, 'stdout'), consume(child.stderr, 'stderr')];
    const completion = new Promise(resolve => {
      child.once('error', () => { failure ||= fault('docker_spawn'); });
      child.once('close', (code, sig) => { closed = true; resolve({ code, sig }); });
    });
    child.stdin.on('error', () => {}); // EPIPE is qualified by child exit below.
    child.stdin.end(input);
    const exit = await completion;
    clearTimeout(timer); signal?.removeEventListener('abort', abort);
    await Promise.all(reads);
    if (failure) throw failure;
    const stdout = Buffer.concat(chunks.stdout).toString('utf8');
    const stderr = Buffer.concat(chunks.stderr).toString('utf8');
    if (exit.code !== 0) throw fault(/No such (?:object|container)/i.test(stderr) ? 'container_missing' : 'docker_exit');
    return stdout;
  }

  async _inspect(record) {
    let text;
    try {
      text = await this._command(['inspect', '--format', '{{json .State}}\n{{json .Config.Labels}}\n{{json .Id}}\n{{json .Config.Env}}', record.containerName]);
    } catch (e) { if (e.code === 'container_missing') return null; throw e; }
    let state, labels, id, env;
    try { [state, labels, id, env] = text.trim().split('\n').map(JSON.parse); } catch { throw fault('invalid_inspect'); }
    if (!plain(state) || typeof state.Running !== 'boolean' || !Number.isInteger(state.ExitCode)
      || !Array.isArray(env) || !env.every(v => typeof v === 'string') || typeof id !== 'string' || !/^[a-f0-9]{64}$/.test(id)) throw fault('invalid_inspect');
    if (labels?.['ocr-bridge.root'] !== this.rootLabel || labels?.['ocr-bridge.job'] !== record.job.name
      || labels?.['ocr-bridge.run'] !== record.runId || (record.containerId && record.containerId !== id)) throw fault('container_ownership_mismatch');
    return { state, id, env };
  }

  async _terminate(record) {
    let container = await this._inspect(record);
    if (!container) throw fault('container_missing');
    if (container.state.Running) {
      await this._command(['stop', '--time', '2', container.id], { timeoutMs: 5000 }).catch(() => {});
      container = await this._inspect(record);
      if (!container) throw fault('container_missing');
      if (container.state.Running) {
        await this._command(['kill', container.id], { timeoutMs: 5000 });
        container = await this._inspect(record);
      }
    }
    if (!container || container.state.Running) throw fault('termination_uncertain');
    return container;
  }

  async _logger(record, secrets, recovered) {
    const dir = await this._directory('results/' + record.job.name);
    const file = path.join(dir, 'review.log');
    const handle = await fs.open(file, fsFlags.O_WRONLY | fsFlags.O_APPEND | fsFlags.O_CREAT | fsFlags.O_NOFOLLOW, 0o600);
    let bytes = (await handle.stat()).size;
    const patterns = [...new Set(secrets.filter(Boolean).flatMap(s => [s, encodeURIComponent(s)]))].sort((a,b) => b.length - a.length);
    const hold = Math.max(1, ...patterns.map(p => p.length));
    const streams = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    let pending = '';
    let writes = Promise.resolve();
    const write = text => {
      const result = writes.then(async () => {
        const buf = Buffer.from(text);
        const allowed = Math.max(0, LOG_LIMIT - bytes);
        if (buf.length > allowed) record.logTruncated = true;
        if (allowed) { const slice = buf.subarray(0, allowed); await handle.writeFile(slice); bytes += slice.length; }
      });
      writes = result.catch(() => {}); return result;
    };
    if (recovered) {
      try { await write('[previous output unknown: Docker log driver is none]\n'); }
      catch (e) { await handle.close(); throw e; }
    }
    const flush = async final => {
      let text = pending;
      for (const pattern of patterns) text = text.replaceAll(pattern, '[REDACTED]');
      const cut = final ? text.length : Math.max(0, text.length - hold);
      pending = text.slice(cut);
      await write(text.slice(0, cut));
    };
    return {
      output: async (buf, source) => { pending += streams[source].write(buf); await flush(false); },
      close: async () => {
        try {
          for (const decoder of Object.values(streams)) pending += decoder.end();
          await flush(true);
          await handle.sync();
        } finally { await handle.close(); }
      },
    };
  }

  async _finish(record, status, reason, container) {
    await this._exclusive(() => this._finishUnderLock(record, status, reason, container));
    if (record.status === 'succeeded' && this.maxRunning === 1 && this.onSuccess) {
      // Keep the serialized worker slot, but release the admission lock. A
      // provider failure cannot change Docker's already persisted outcome.
      try { await this.onSuccess(structuredClone(record.job), Date.parse(record.startedAt)); }
      catch { console.error('Thread synchronization unavailable for', record.job.name); }
    }
  }

  // The same terminal writer, for callers already inside the serial owner.
  async _finishUnderLock(record, status, reason, container) {
    if (record.cancelReason && reason !== 'container_ownership_mismatch' && (container || !record.runId)) {
      status = 'failed'; reason = record.cancelReason;
    }
    Object.assign(record, { status, reason, finishedAt: new Date().toISOString(), cleanupPending: Boolean(container || record.collecting) });
    if (container) record.exitCode = container.state.ExitCode;
    // Persist terminal outcome before deleting Docker's last exit evidence.
    await this._save(record);
    if (record.collecting) await cleanupCollection(this._command.bind(this), record.runId);
    if (container) {
      const current = await this._inspect(record);
      if (current?.state.Running) throw fault('termination_uncertain');
      if (current) await this._command(['rm', current.id]);
    }
    if (record.cleanupPending) {
      record.cleanupPending = false;
      await this._save(record);
    }
  }

  async _collect(record, container, signal) {
    const env = Object.fromEntries(container.env.map(entry => {
      const i = entry.indexOf('=');
      return [entry.slice(0, i), entry.slice(i + 1)];
    }));
    const cache = path.join(this.realRoot, 'cache/git', repositoryCacheKey(record.job, env));
    if (!this.analysisImage || this.analysisImage !== env.OCR_ANALYSIS_IMAGE || env.OCR_GIT_CACHE_DIR !== cache
      || !/^[0-9a-f-]{36}$/.test(record.runId)) throw fault('collection_identity');
    const output = await this._directory('results/' + record.job.name + '/collection', true);
    await collectForWorker({ command: this._command.bind(this), root: this.realRoot, record, cache, output,
      image: this.image, analysis: this.analysisImage, docker: this.docker, uid: this.uid, gid: this.gid,
      signal, deadline: Number(env.OCR_JOB_DEADLINE_AT) });
  }

  async _questionFile(job, cacheKey) {
    if (reviewDepth(job, 'quick') !== 'deep') return;
    const branch = j => j.env.find(e => e.name === 'BASE_REF')?.value;
    const prior = [...this.records.values()].filter(r => r.status === 'succeeded' && !r.cleanupPending
      && sameHead(r.job, job) && branch(r.job) === branch(job)
      && (r.cacheKey ?? repositoryCacheKey(r.job, {})) === cacheKey
      && (r.reviewDepth ?? reviewDepth(r.job, 'quick')) === 'quick')
      .sort((a,b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt))[0];
    if (!prior) return;
    const file = path.join(this.realRoot, 'tmp', prior.job.name, 'review-questions.json');
    let stat;
    try { stat = await fs.lstat(file); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > LOG_LIMIT
        || await fs.realpath(file) !== file) throw fault('invalid_question_file');
    return file;
  }

  async _checkpointFiles(parent) {
    const tmp = path.join(this.realRoot, 'tmp', parent.job.name);
    const file = async (name, max = Infinity) => {
      const stat = await fs.lstat(name);
      if (!stat.isFile() || stat.nlink !== 1 || !stat.size || stat.size > max || await fs.realpath(name) !== name)
        throw fault('invalid_resume_file');
      return name;
    };
    const id = await fs.readFile(await file(path.join(tmp, 'review.session'), 36), 'utf8');
    if (!/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)) throw fault('invalid_resume_id');
    const result = await file(path.join(tmp, parent.checkpoint + '.json'));
    const journal = await file(path.join(tmp, 'ocr-home/.opencodereview/sessions/workspace-repo', id + '.jsonl'));
    const bundle = await file(path.join(this.realRoot, 'results', parent.job.name, 'collection/evidence.json'), 8 * 1024 * 1024);
    return {id,result,journal,bundle};
  }

  async _priorRevision(record, env, cacheKey) {
    const job = record.job;
    if (!this.verifyHead || !this.analysisImage || record.resumeOf || manualJob(job)
        || env.OCR_REVIEW_DEPTH !== 'quick' || forceFull(job)) return;
    const branch = j => j.env.find(e => e.name === 'BASE_REF')?.value;
    const prior = [...this.records.values()].filter(r => samePR(r.job, job) && !manualJob(r.job)
      && r.job.head !== job.head && branch(r.job) === branch(job) && r.cacheKey === cacheKey
      && r.status === 'failed' && r.reason === 'pr_superseded' && r.exitCode === 75 && !r.cleanupPending
      && r.image === this.image && r.analysisImage === this.analysisImage && r.reviewDepth === 'quick'
      && ['result','retry'].includes(r.checkpoint)).sort((a,b) => b.createdAt.localeCompare(a.createdAt))[0];
    if (!prior) return;
    try {
      const {id,journal,bundle} = await this._checkpointFiles(prior);
      const policy = path.join(this.realRoot,'tmp',prior.job.name,'revision.policy');
      const stat = await fs.lstat(policy);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size !== 64 || await fs.realpath(policy) !== policy) return;
      return {id,journal,bundle,policy,head:prior.job.head};
    } catch {
      console.warn('Unavailable superseded checkpoint', prior.job.name);
    }
  }

  async _resumeInputs(record, env, cacheKey) {
    const parent = this.records.get(record.resumeOf);
    if (!parent || !Number.isSafeInteger(parent.deadlineAt) || parent.deadlineAt !== record.deadlineAt
      || parent.deadlineAt <= Date.now() + 60000 || parent.reason !== 'checkpointed' || parent.status !== 'failed' || parent.cleanupPending
      || parent.cancelReason || parent.exitCode !== 75 || record.job.name !== 'ocr-resume-' + parent.runId
      || !sameRequest(parent.job, record.job) || JSON.stringify(parent.job.env) !== JSON.stringify(record.job.env)
      || !this.verifyHead || !this.analysisImage || !['quick','deep'].includes(env.OCR_REVIEW_DEPTH)
      || (parent.reviewDepth ?? 'quick') !== reviewDepth(record.job, env.OCR_REVIEW_DEPTH)
      || ['OCR_MAX_TOKENS_BUDGET','OCR_TASK_TIMEOUT'].some(k => (env[k] ?? parent.job.env.find(e => e.name === k)?.value ?? '0') !== '0')
      || parent.analysisImage !== this.analysisImage || parent.cacheKey !== cacheKey
      || !['result','retry'].includes(parent.checkpoint)) throw fault('invalid_resume_parent');
    const {id,result,journal,bundle} = await this._checkpointFiles(parent);
    const output = await this._directory('results/' + record.job.name + '/collection', true);
    await fs.copyFile(bundle, path.join(output, 'evidence.json'), fsFlags.COPYFILE_EXCL);
    await fs.chown(path.join(output, 'evidence.json'), this.uid, this.gid);
    return { id, result, journal };
  }

  async _execute(record, signal) {
    let container;
    let logger;
    const recovering = record.status !== 'queued';
    try {
      await this._storage([path.join(this.realRoot, 'state/jobs')]);
      if (record.status === 'queued' && !record.cancelReason) {
        try { await this._checkJob(record.job); }
        catch (error) {
          if (!CANCEL_REASONS.has(error.code)) throw fault('job_preflight_failed');
          await this._exclusive(async () => {
            await this._save({ ...record, cancelReason: error.code }); record.cancelReason = error.code;
          });
        }
      }
      await this.serial;
      if (record.cleanupPending && !['queued', 'running'].includes(record.status)) {
        container = await this._inspect(record);
        if (container?.state.Running) throw fault('termination_uncertain');
        await this._finish(record, record.status, record.reason, container); return;
      }
      if (record.cancelReason) {
        if (!record.runId) { await this._finish(record, 'failed', record.cancelReason); return; }
        container = await this._terminate(record);
        await this._finish(record, 'failed', record.cancelReason, container); return;
      }
      if (recovering) {
        container = await this._inspect(record);
        if (!container) { await this._finish(record, 'ambiguous', 'container_missing'); return; }
      } else {
        await this._directory('workspaces/' + record.job.name, true);
        await this._directory('tmp/' + record.job.name, true);
        await this._directory('results/' + record.job.name);
        let timer, abortCredentials;
        const dynamic = await Promise.race([Promise.resolve().then(() => this.resolveEnv(structuredClone(record.job))),
          new Promise((_, reject) => { timer = setTimeout(() => reject(fault('credentials_timeout')), 15000); }),
          new Promise((_, reject) => {
            abortCredentials = () => reject(fault('cancelled'));
            if (signal.aborted) abortCredentials(); else signal.addEventListener('abort', abortCredentials, { once: true });
          })]).finally(() => { clearTimeout(timer); signal.removeEventListener('abort', abortCredentials); });
        if (!plain(dynamic) || !dynamic.GIT_TOKEN || !dynamic.OCR_LLM_TOKEN || Object.keys(dynamic).length > 128
          || Buffer.byteLength(JSON.stringify(dynamic)) > 65536
          || Object.entries(dynamic).some(([k,v]) => !/^[A-Z_][A-Z0-9_]{0,127}$/.test(k)
            || typeof v !== 'string' || v.length > 16384 || /[\r\n\0]/.test(v)
            || Object.hasOwn(FIXED, k) || ['REPO', 'PR_NUMBER', 'HEAD_SHA', 'OCR_POSTER'].includes(k))) throw fault('invalid_credentials');
        const cacheKey = repositoryCacheKey(record.job, dynamic);
        const prior = await this._priorRevision(record, dynamic, cacheKey);
        const questions = await this._questionFile(record.job, cacheKey);
        const resume = record.resumeOf ? await this._resumeInputs(record, dynamic, cacheKey) : null;
        await this._directory('cache/git');
        const cache = await this._directory('cache/git/' + cacheKey, true);
        const launch = await this._exclusive(async () => {
          if (record.cancelReason || signal.aborted || this.closing) return false;
          if (this.verifyHead) {
            try { await this._checkJob(record.job); }
            catch (error) {
              if (!CANCEL_REASONS.has(error.code)) throw error;
              await this._save({ ...record, cancelReason: error.code }); record.cancelReason = error.code;
              return false;
            }
          }
          await this._storage([path.join(this.realRoot, 'workspaces', record.job.name), path.join(this.realRoot, 'tmp', record.job.name)]);
          record.cacheKey = cacheKey;
          if (this.analysisImage) {
            record.collecting = true;
            record.analysisImage = this.analysisImage;
            record.image = this.image;
            record.reviewDepth = reviewDepth(record.job, dynamic.OCR_REVIEW_DEPTH);
          }
          Object.assign(record, { status: 'running', runId: randomUUID(), containerName: 'ocrjob-' + record.job.name, startedAt: new Date().toISOString() });
          record.deadlineAt = Math.min(record.deadlineAt ?? Infinity, Date.parse(record.startedAt) + this.deadlineSeconds * 1000);
          await this._save(record); return true;
        });
        if (!launch) {
          if (record.cancelReason) await this._finish(record, 'failed', record.cancelReason);
          return;
        }
        const publicEnv = Object.fromEntries(record.job.env.map(e => [e.name, e.value]));
        for (const key of Object.keys(dynamic)) delete publicEnv[key];
        Object.assign(publicEnv, FIXED, { REPO: record.job.repo, PR_NUMBER: String(record.job.pr), HEAD_SHA: record.job.head,
          OCR_RESUME_SESSION: resume?.id || '', OCR_PRIOR_SESSION: prior?.id || '', OCR_REVISION_HEAD: prior?.head || '',
          OCR_JOB_NAME: record.job.name,
          OCR_JOB_STARTED_AT: String(Date.parse(record.startedAt)),
          OCR_GIT_CACHE_DIR: cache,
          OCR_COLLECTION_DIR: this.analysisImage ? '/ocr-evidence' : '',
          OCR_ANALYSIS_IMAGE: this.analysisImage,
          OCR_PUBLICATION_SERIALIZED: this.maxRunning === 1 ? '1' : '0',
          OCR_JOB_DEADLINE_AT: String(record.deadlineAt) });
        const args = ['create', '--name', record.containerName, '--log-driver=none', '--network=host', '--read-only',
          '--cap-drop=ALL', '--security-opt=no-new-privileges', '--pids-limit=256', '--memory=4g', '--cpus=2', `--user=${this.uid}:${this.gid}`,
          '--label', 'ocr-bridge.root=' + this.rootLabel, '--label', 'ocr-bridge.job=' + record.job.name, '--label', 'ocr-bridge.run=' + record.runId,
          '--mount', `type=bind,source=${path.join(this.realRoot, 'workspaces', record.job.name)},target=/workspace`,
          '--mount', `type=bind,source=${path.join(this.realRoot, 'tmp', record.job.name)},target=/tmp`, '--env-file', '/dev/stdin'];
        args.push('--mount', `type=bind,source=${cache},target=${cache}`);
        for (const [key, value] of Object.entries(publicEnv)) args.push('--env', key + '=' + value);
        if (this.analysisImage) {
          const output = await this._directory('results/' + record.job.name + '/collection', true);
          args.push('--mount', 'type=bind,source=' + output + ',target=/ocr-evidence,readonly');
        }
        if (resume) args.push('--mount', 'type=bind,source=' + resume.result + ',target=/ocr-resume/result.json,readonly',
          '--mount', 'type=bind,source=' + resume.journal + ',target=/ocr-resume/session.jsonl,readonly');
        if (prior) args.push('--mount','type=bind,source='+prior.journal+',target=/ocr-prior/session.jsonl,readonly',
          '--mount','type=bind,source='+prior.bundle+',target=/ocr-prior/evidence.json,readonly',
          '--mount','type=bind,source='+prior.policy+',target=/ocr-prior/policy,readonly');
        if (questions) args.push('--mount', 'type=bind,source=' + questions + ',target=/ocr-private/review-questions.json,readonly');
        args.push(this.image);
        await this.serial;
        if (record.cancelReason) { await this._finish(record, 'failed', record.cancelReason); return; }
        await this._command(args, { input: Object.entries(dynamic).map(([k,v]) => k + '=' + v).join('\n') + '\n' });
        container = await this._inspect(record);
        if (!container) throw fault('container_missing');
        await this._exclusive(async () => { record.containerId = container.id; await this._save(record); });
      }
      // Recover original credentials from Docker's private Env, never by
      // minting new tokens. This also redacts launch-time checkpoint extras.
      const publicKeys = new Set([...record.job.env.map(e => e.name), ...Object.keys(FIXED), 'REPO', 'PR_NUMBER', 'HEAD_SHA']);
      const secrets = container.env.filter(e => SECRET.test(e.slice(0, e.indexOf('='))) || !publicKeys.has(e.slice(0, e.indexOf('='))))
        .map(e => e.slice(e.indexOf('=') + 1));
      logger = await this._logger(record, secrets, recovering);
      if (recovering) record.previousOutputUnknown = true;
      let reason;
      if (!recovering || container.state.Running) {
        const remaining = (record.deadlineAt ?? Date.parse(record.startedAt) + this.deadlineSeconds * 1000) - Date.now();
        try {
          if (remaining <= 0) throw fault('timed_out');
          const args = recovering ? ['attach', '--no-stdin', '--sig-proxy=false', container.id] : ['start', '--attach', container.id];
          const started = await this._exclusive(() => {
            if (record.cancelReason) throw fault('cancelled');
            return { done: this._command(args, { timeoutMs: remaining, signal, output: logger.output }) };
          });
          if (container.env.includes('OCR_COLLECTION_DIR=/ocr-evidence')) {
            const controller = new AbortController();
            const collection = this._collect(record, container, controller.signal);
            try { await Promise.race([started.done, collection]); await started.done; }
            finally { controller.abort(); await collection; }
          } else await started.done;
        } catch (e) {
          if (['cancelled', 'timed_out'].includes(e.code)) reason = e.code;
          else record.outputUnknown = true;
        }
        container = await this._inspect(record);
        if (!container) throw fault('container_missing');
        if (container.state.Running || reason) {
          container = await this._terminate(record);
          reason ||= 'attachment_lost';
        }
      }
      await logger.close(); logger = null;
      if (container.state.Status !== 'exited') {
        await this._finish(record, 'ambiguous', 'launch_uncertain', container);
      } else {
        await this._finish(record, reason === 'attachment_lost' ? 'ambiguous' : !reason && container.state.ExitCode === 0 ? 'succeeded' : 'failed',
          reason || (record.checkpoint && container.state.ExitCode === 75 ? 'checkpointed'
            : container.state.ExitCode === 0 ? 'exit_zero' : 'nonzero_exit'), container);
      }
    } catch (e) {
      if (logger) await logger.close().catch(() => {});
      if (record.cleanupPending) throw e;
      // Unknown exceptions may contain provider secrets. Persist finite codes
      // only. Failure to inspect/stop/save halts scheduling until recovery.
      if (record.status === 'queued' && signal.aborted && !record.cancelReason) return;
      if (record.status === 'queued') {
        await this._finish(record, 'failed', 'launch_preflight_failed');
      } else if (e.code === 'container_ownership_mismatch') {
        await this._finish(record, 'ambiguous', 'container_ownership_mismatch');
      } else {
        const current = await this._inspect(record);
        const stopped = current?.state.Running ? await this._terminate(record) : current;
        await this._finish(record, 'ambiguous', e.code === 'container_missing' ? 'container_missing' : 'runner_error', stopped);
      }
    }
  }

  // Caller owns the serial lock. A missing marker means preparation or publication.
  async _requestCheckpoint(record) {
    if (!record.collecting || record.status !== 'running' || !this.verifyHead) return false;
    const tmp = path.join(this.realRoot, 'tmp', record.job.name);
    const active = path.join(tmp, 'review.active');
    try {
      const stat = await fs.lstat(active);
      if (!stat.isFile() || stat.size > 6 || await fs.realpath(active) !== active) return false;
      const stem = await fs.readFile(active, 'utf8');
      if (!['result','retry'].includes(stem)) return false;
      await this._save({ ...record, checkpoint: stem });
      record.checkpoint = stem;
      await this._atomic(path.join(tmp, 'review.stop'), stem);
      return true;
    } catch (error) {
      if (error.code !== 'ENOENT') this.fatal = error;
      return false;
    }
  }

  /** Cancel active attachments, settle exact owned workers, then release flock. @returns {Promise<void>} */
  async close() {
    if (!this.shutdown) this.shutdown = this._close();
    return this.shutdown;
  }

  async _close() {
    this.closing = true;
    clearTimeout(this.wakeup);
    await this.serial;
    if (this.initialization) await this.initialization.catch(() => {});
    await Promise.all([...this.workers].map(async ([name, worker]) => {
      const record = this.records.get(name);
      if (await this._exclusive(() => !record.cancelReason && this._requestCheckpoint(record))) {
        let timer;
        try { await Promise.race([worker.done, new Promise(resolve => { timer = setTimeout(resolve, 22000); })]); }
        finally { clearTimeout(timer); }
      }
      worker.controller.abort();
    }));
    await Promise.all([...this.workers.values()].map(w => w.done));
    await this._releaseLock();
    this.ready = false;
    if (this.fatal) throw fault('runner_halted', 'runner halted; durable state requires recovery');
  }
}
