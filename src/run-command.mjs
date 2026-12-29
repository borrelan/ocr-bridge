// One command in the existing review job; the runner remains its lifecycle owner.
// Reserve time for native result flushing and the existing GitHub/Gitea publisher.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const interrupt = args[0] === '--interrupt';
if (interrupt) args.shift();
const rawDeadline = process.env.OCR_JOB_DEADLINE_AT;
const deadline = rawDeadline ? Number(rawDeadline) : undefined;
if (!args.length || (deadline !== undefined && (!Number.isSafeInteger(deadline) || deadline <= 0))) {
  console.error('[ocr-job] invalid command or job deadline');
  process.exitCode = 2;
} else if (deadline !== undefined && deadline - Date.now() <= 60000) {
  console.error('[ocr-job] execution budget exhausted; publication time reserved');
  process.exitCode = 124;
} else {
  const child = spawn(args[0], args.slice(1), { stdio: ['ignore', 'inherit', 'inherit'], detached: true });
  let expired = false, requested, hardTimer;
  const killGroup = () => {
    if (!child.pid) return;
    try { process.kill(-child.pid, 'SIGKILL'); }
    catch (error) { if (error.code !== 'ESRCH') process.exitCode = 1; }
  };
  const stop = signal => {
    if (requested) return;
    requested = signal;
    // Signal only the CLI launcher: it forwards once to the native child.
    // Signalling both would force-exit OCR before its partial report is flushed.
    child.kill(interrupt ? 'SIGINT' : 'SIGTERM');
    hardTimer = setTimeout(killGroup, 15000);
  };
  // Only the native review process owns this marker. A service stop
  // asks it to flush the manifest before Docker's attachment is cancelled.
  let poll, checkpoint = false;
  const tmp = process.env.OCR_TMPDIR;
  const stem = process.env.OCR_CHECKPOINT_OUTPUT;
  if (interrupt && tmp && ['result','retry'].includes(stem)) {
    poll = setInterval(() => {
      if (!requested && fs.existsSync(path.join(tmp, 'review.stop'))) {
        checkpoint = true;
        stop('SIGINT');
      }
    }, 250);
  }
  let budgetTimer;
  const checkBudget = () => {
    if (requested) return;
    const remaining = deadline - Date.now() - 60000;
    if (remaining > 0) {
      budgetTimer = setTimeout(checkBudget, Math.min(remaining, 2 ** 31 - 1));
      return;
    }
    expired = true;
    console.error('[ocr-job] execution budget exhausted; flushing native results');
    stop('SIGINT');
  };
  if (deadline !== undefined) checkBudget();
  const onTerm = () => stop('SIGTERM'), onInt = () => stop('SIGINT');
  process.on('SIGTERM', onTerm); process.on('SIGINT', onInt);
  child.once('error', () => { console.error('[ocr-job] command could not start'); process.exitCode = 1; });
  child.once('close', code => {
    clearInterval(poll); clearTimeout(budgetTimer); clearTimeout(hardTimer);
    process.removeListener('SIGTERM', onTerm); process.removeListener('SIGINT', onInt);
    killGroup();
    process.exitCode ||= checkpoint ? 75 : expired ? 124 : requested ? (requested === 'SIGINT' ? 130 : 143) : code ?? 1;
  });
}
