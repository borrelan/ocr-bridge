// The trusted collector is separate from both the review worker and the
// source-only analyzer sandboxes. Neither receives the Docker socket.
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

async function smallFile(file) {
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 || await fs.realpath(file) !== file)
    throw new Error('unsafe collection input');
  return fs.readFile(file, 'utf8');
}

export async function collectionRange(request, repo, cache, head) {
  const raw = await smallFile(request);
  const objects = path.join(cache, 'repo.git/objects');
  if (!/^[0-9a-f]{40}\n[0-9a-f]{40}\n$/.test(raw) || raw.slice(41) !== head + '\n'
    || await fs.realpath(objects) !== objects || !(await fs.lstat(objects)).isDirectory()
    || await smallFile(path.join(repo, '.git/objects/info/alternates')) !== objects + '\n')
    throw new Error('invalid collection identity');
  return raw.slice(0, 40);
}

function scratchRoot(runId) {
  if (!/^[0-9a-f-]{36}$/.test(runId)) throw new Error('invalid collection run');
  return '/dev/shm/ocr-collect-' + runId;
}

// Only the disposable source exports use host RAM. Docker must see the
// producer's absolute source paths when it binds them into nested analyzers.
export async function collectionScratch(runId, uid, gid) {
  const root = scratchRoot(runId);
  const mem = await fs.statfs('/dev/shm');
  // Two 128 MiB trees plus per-file rounding, directories and tool state.
  if (mem.type !== 0x01021994 || mem.bavail * mem.bsize < 512 * 1024 ** 2 || mem.ffree < 40000)
    throw new Error('insufficient collector tmpfs');
  await fs.mkdir(root, { mode: 0o700 });
  const dir = path.join(root, 'export');
  await fs.mkdir(dir, { mode: 0o700 });
  await fs.chown(dir, uid, gid);
  return dir;
}

async function owned(command, runId) {
  scratchRoot(runId);
  const name = 'ocr-collect-' + runId;
  const text = await command(['ps', '-aq', '--no-trunc', '--filter', 'name=^/' + name + '$', '--filter', 'label=ocr-bridge.collect=' + runId]);
  if (text && !/^[a-f0-9]{64}\n?$/.test(text)) throw new Error('invalid collector identity');
  return text.trim();
}

export async function cleanupCollection(command, runId) {
  const id = await owned(command, runId);
  if (id) {
    if ((await command(['inspect', '--format', '{{.State.Running}}', id])).trim() === 'true')
      await command(['stop', '--time=20', id], { timeoutMs: 30000 });
    await command(['rm', id]);
  }
  const root = scratchRoot(runId);
  let stat;
  try { stat = await fs.lstat(root); } catch (e) { if (e.code === 'ENOENT') return; throw e; }
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o777) !== 0o700)
    throw new Error('unsafe collector scratch');
  await fs.rm(path.join(root, 'export'), { recursive: true, force: true });
  await fs.rmdir(root);
}

export async function collectForWorker({ command, root, record, cache, output, image, analysis, docker, uid, gid, signal, deadline }) {
  const { job, runId } = record;
  const request = path.join(root, 'tmp', job.name, 'collect.request');
  const repo = path.join(root, 'workspaces', job.name, 'repo');
  const bundle = path.join(output, 'evidence.json');
  const name = 'ocr-collect-' + runId;
  try {
    while (!signal.aborted) {
      try { await fs.lstat(request); break; }
      catch (e) { if (e.code !== 'ENOENT') throw e; }
      await delay(500, undefined, { signal });
    }
    if (signal.aborted) return;
    const base = await collectionRange(request, repo, cache, job.head);
    try { await fs.lstat(bundle); return; } catch (e) { if (e.code !== 'ENOENT') throw e; }
    // Reattach to the exact private producer after a receiver restart.
    let id = await owned(command, runId);
    if (!id) {
      const scratch = await collectionScratch(runId, uid, gid);
      const socket = '/var/run/docker.sock';
      const args = ['create', '--pull=never', '--name', name, '--label', 'ocr-bridge.collect=' + runId,
        '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges',
        '--pids-limit=128', '--memory=1g', '--stop-signal=SIGINT', '--user=' + uid + ':' + gid,
        '--group-add=' + (await fs.stat(socket)).gid, '--entrypoint=/usr/local/bin/ocr',
        '--mount', 'type=bind,src=' + repo + ',dst=/workspace/repo,readonly',
        '--mount', 'type=bind,src=' + cache + ',dst=' + cache + ',readonly',
        '--mount', 'type=bind,src=' + docker + ',dst=/usr/local/bin/docker,readonly',
        '--mount', 'type=bind,src=' + socket + ',dst=' + socket,
        '--mount', 'type=bind,src=' + output + ',dst=' + output,
        '--mount', 'type=bind,src=' + scratch + ',dst=' + scratch,
        '--env', 'HOME=' + scratch, '--env', 'TMPDIR=' + scratch, '--env', 'OCR_NO_UPDATE=1',
        image, 'collect', '--repo', '/workspace/repo', '--from', base, '--to', job.head,
        '--analysis-image', analysis, '--output', path.join(output, 'pending.json')];
      id = (await command(args)).trim();
      if (!/^[0-9a-f]{64}$/.test(id) || id !== await owned(command, runId)) throw new Error('collector ownership mismatch');
    }
    const state = (await command(['inspect', '--format', '{{.State.Status}}', id])).trim();
    if (state === 'created') await command(['start', id]);
    const remaining = deadline - Date.now() - 60000;
    if (remaining <= 0 || (await command(['wait', id], { signal, timeoutMs: remaining })).trim() !== '0')
      throw new Error('collection failed');
    await fs.rename(path.join(output, 'pending.json'), bundle);
  } catch {
    if (!signal.aborted) await fs.writeFile(path.join(output, 'failed'), 'collection unavailable');
  } finally {
    // On abort the runner records the terminal cause before mandatory cleanup.
    if (!signal.aborted) await cleanupCollection(command, runId);
  }
}
