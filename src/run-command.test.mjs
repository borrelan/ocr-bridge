import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const command = new URL('./run-command.mjs', import.meta.url).pathname;
const run = (args, env = {}) => spawnSync(process.execPath, [command, ...args], {
  env: { ...process.env, OCR_JOB_DEADLINE_AT: '', ...env }, encoding: 'utf8', timeout: 25000,
});

async function waitForStopped(pid, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  do {
    try { process.kill(pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return; throw error; }
    if (process.platform === 'linux') {
      try { if (/\) [ZX] /.test(fs.readFileSync(`/proc/${pid}/stat`, 'utf8'))) return; }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    await new Promise(resolve => setTimeout(resolve, 20));
  } while (Date.now() < deadline);
  assert.fail(`owned descendant ${pid} remained live after ${timeoutMs}ms`);
}

test('command boundary preserves arguments and exit status without a deadline', () => {
  const r = run([process.execPath, '-e', 'process.stdout.write(process.argv[1]);process.exitCode=7', '$(must-not-execute)']);
  assert.equal(r.status, 7); assert.equal(r.stdout, '$(must-not-execute)');
});

test('a budget beyond the timer limit lets a short command finish normally', () => {
  const result = run([process.execPath, '-e', 'process.exitCode = 7'], {
    OCR_JOB_DEADLINE_AT: String(Date.now() + 60000 + 2 ** 31 + 10000),
  });
  assert.equal(result.status, 7, result.stderr);
  assert.doesNotMatch(result.stderr, /TimeoutOverflowWarning|budget exhausted/);
});

test('long budgets re-arm until the original publication reserve begins', () => {
  for (const [elapsed, status] of [[999, 7], [1000, 124]]) {
    const script = `
      import { mock } from 'node:test';
      const limit = 2 ** 31 - 1;
      mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
      process.env.OCR_JOB_DEADLINE_AT = String(Date.now() + limit + 1000 + 60000);
      process.argv.push(process.execPath, '-e', 'process.exitCode = 7');
      await import(process.argv[1]);
      mock.timers.tick(limit);
      mock.timers.tick(${elapsed});
    `;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script, command],
      { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, status, result.stderr);
  }
});

test('expired or invalid budgets never start the command', () => {
  for (const value of [String(Date.now() + 59000), 'not-a-deadline']) {
    const r = run([process.execPath, '-e', 'console.log("must-not-start")'], { OCR_JOB_DEADLINE_AT: value });
    assert.notEqual(r.status, 0); assert.equal(r.stdout, '');
  }
});

test('budget expiry softly interrupts the launcher and preserves its native result', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-deadline-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const native = path.join(root, 'native.mjs');
  fs.writeFileSync(native, 'import fs from "node:fs";process.on("SIGINT",()=>{fs.writeFileSync(process.argv[2],"native-partial");process.exit(1)});setInterval(()=>{},1000);');
  const launcher = path.join(root, 'launcher.mjs');
  fs.writeFileSync(launcher, 'import{spawn}from"node:child_process";const c=spawn(process.execPath,process.argv.slice(2),{stdio:"inherit"});process.on("SIGINT",()=>c.kill("SIGINT"));c.on("close",code=>process.exit(code??1));');
  const output = path.join(root, 'result');
  const r = run(['--interrupt', process.execPath, launcher, native, output], { OCR_JOB_DEADLINE_AT: String(Date.now() + 62000) });
  assert.equal(r.status, 124, r.stderr); assert.equal(fs.readFileSync(output, 'utf8'), 'native-partial');
});

test('a launcher exit cannot leave its owned descendant running', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-descendant-'));
  const pidfile = path.join(root, 'pid');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = 'const{spawn}=require("node:child_process");const fs=require("node:fs");const c=spawn(process.execPath,["-e","setTimeout(()=>{},30000)"],{stdio:"ignore"});fs.writeFileSync(process.argv[1],String(c.pid));c.unref();';
  const r = run([process.execPath, '-e', script, pidfile]);
  assert.equal(r.status, 0, r.stderr);
  const pid = Number(fs.readFileSync(pidfile, 'utf8'));
  assert.ok(Number.isSafeInteger(pid) && pid > 1);
  await waitForStopped(pid);
});

for (const [first, status] of [['SIGTERM', 143], ['SIGINT', 130], ['checkpoint', 75]]) {
  test(`first ${first} remains authoritative when the budget expires during flush`, t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-first-stop-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const child = `
      const fs = require('node:fs');
      process.once('SIGINT', () => {
        fs.writeFileSync(process.env.OCR_TMPDIR + '/review.stop', 'result');
        const remaining = Number(process.env.OCR_JOB_DEADLINE_AT) - 60000 - Date.now();
        setTimeout(() => { process.stdout.write('flushed-after-budget'); process.exit(0); }, Math.max(0, remaining) + 150);
      });
      ${first === 'checkpoint' ? "fs.writeFileSync(process.env.OCR_TMPDIR + '/review.stop', 'result');" : `process.kill(process.ppid, '${first}');`}
      setInterval(() => {}, 100);
    `;
    const result = run(['--interrupt', process.execPath, '-e', child], {
      OCR_JOB_DEADLINE_AT: String(Date.now() + 61000), OCR_TMPDIR: dir, OCR_CHECKPOINT_OUTPUT: 'result',
    });
    assert.equal(result.status, status, result.stderr);
    assert.equal(result.stdout, 'flushed-after-budget');
    assert.doesNotMatch(result.stderr, /budget exhausted/);
  });
}

test('budget expiry remains authoritative when TERM arrives during its flush', () => {
  const child = `
    process.once('SIGINT', () => {
      process.kill(process.ppid, 'SIGTERM');
      setTimeout(() => { process.stdout.write('flushed'); process.exit(0); }, 80);
    });
    setInterval(() => {}, 100);
  `;
  const result = run(['--interrupt', process.execPath, '-e', child], { OCR_JOB_DEADLINE_AT: String(Date.now() + 61000) });
  assert.equal(result.status, 124, result.stderr);
  assert.equal(result.stdout, 'flushed');
  assert.match(result.stderr, /budget exhausted/);
});

test('an unresponsive command is forcibly stopped within the publication reserve', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-unresponsive-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pidfile = path.join(root, 'pid');
  const source = 'require("node:fs").writeFileSync(process.argv[1],String(process.pid));process.on("SIGINT",()=>{});setInterval(()=>{},1000);';
  const r = run(['--interrupt', process.execPath, '-e', source, pidfile], { OCR_JOB_DEADLINE_AT: String(Date.now() + 61000) });
  assert.equal(r.status, 124, r.stderr);
  const pid = Number(fs.readFileSync(pidfile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('managed interruption waits for native flush and leaves ordinary commands alone', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocr-checkpoint-'));
  t.after(() => fs.rmSync(dir, {recursive:true,force:true}));
  const env = { OCR_TMPDIR:dir, OCR_CHECKPOINT_OUTPUT:'result' };
  const child = `
    const fs = require('node:fs');
    process.once('SIGINT', () => { process.stdout.write('flushed'); process.exit(1); });
    fs.writeFileSync(process.env.OCR_TMPDIR + '/review.stop', 'result');
    setInterval(() => {}, 500);
  `;
  const stopped = run(['--interrupt', process.execPath, '-e', child], env);
  assert.equal(stopped.status,75,stopped.stderr);
  assert.equal(stopped.stdout,'flushed');
  assert.equal(run([process.execPath,'-e','setTimeout(()=>process.exit(7),500)'],env).status,7);
});

test('repeated termination signals cannot interrupt the native flush', () => {
  const child = `
    process.on('SIGINT', () => {
      process.kill(process.ppid, 'SIGTERM');
      setTimeout(() => { process.stdout.write('flushed'); process.exit(0); }, 80);
    });
    process.kill(process.ppid, 'SIGTERM');
    setTimeout(() => process.exit(2), 1500);
  `;
  const result = run(['--interrupt', process.execPath, '-e', child]);
  assert.equal(result.status, 143, result.stderr);
  assert.equal(result.stdout, 'flushed');
});
