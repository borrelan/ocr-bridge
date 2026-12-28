// Operator-only GitHub App manifest flow. Credentials never enter a PR workspace.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseEnv } from 'node:util';

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

const selectors = ['GITHUB_APP_CONFIG_PATH', 'GITHUB_APP_SECRETS_PATH'];
const fail = code => Object.assign(new Error(code), { code });

async function readEnv(envPath) {
  const handle = await fs.open(envPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await handle.stat({ bigint: true });
    if (!stat.isFile() || stat.size > 1024n * 1024n) throw fail('invalid_env');
    const chunks = [];
    for await (const chunk of handle.createReadStream({ autoClose: false, start: 0, end: 1024 * 1024 })) chunks.push(chunk);
    const text = Buffer.concat(chunks).toString('utf8');
    if (Buffer.byteLength(text) > 1024 * 1024) throw fail('invalid_env');
    const after = await handle.stat({ bigint: true });
    if (!sameFile(stat, after)) throw fail('env_changed');
    return { stat, text, values: parseEnv(text) };
  } finally { await handle.close(); }
}

const sameFile = (a, b) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every(key => a[key] === b[key]);
const exists = async file => {
  try { await fs.lstat(file); return true; }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
};

async function registrationInput(envPath, secretDir) {
  const snapshot = await readEnv(envPath);
  if (['GITHUB_APP_ID', 'GITHUB_WEBHOOK_SECRET', 'OCR_BOT_LOGIN'].some(key => snapshot.values[key])) throw fail('configured');
  for (const key of [...selectors, 'GITHUB_APP_PRIVATE_KEY_PATH']) {
    if (snapshot.values[key] && await exists(path.resolve(path.dirname(envPath), snapshot.values[key]))) throw fail('configured');
  }
  for (const file of ['app.json', 'private-key.pem', 'conversion.json']) {
    if (await exists(path.join(secretDir, file))) throw fail('configured');
  }
  // Retire only scalar selector assignments. Validate the parsed remainder so
  // a selector-looking line inside an unrelated multiline value cannot alter it.
  const clean = snapshot.text.replace(/^[ \t]*(?:export[ \t]+)?GITHUB_APP_(?:CONFIG|SECRETS)_PATH[ \t]*=.*(?:\r?\n|$)/gm, '');
  const remaining = parseEnv(clean);
  if (Object.keys(remaining).length !== Object.keys(snapshot.values).filter(key => !selectors.includes(key)).length
    || selectors.some(key => Object.hasOwn(remaining, key)) || Object.entries(snapshot.values)
    .some(([key, value]) => !selectors.includes(key) && remaining[key] !== value)) throw fail('invalid_env');
  await fs.access(path.dirname(envPath), constants.W_OK);
  return { ...snapshot, clean };
}

function serialize(values) {
  return Object.entries(values).map(([key, value]) => {
    if (typeof value !== 'string' || /['\r\n\0]/.test(value)) throw fail('unrepresentable_credential');
    return `${key}='${value}'\n`;
  }).join('');
}

async function writeExclusive(file, text, owner) {
  const handle = await fs.open(file, 'wx', 0o600);
  try {
    if (owner) {
      const current = await handle.stat({ bigint: true });
      if (current.uid !== owner.uid || current.gid !== owner.gid) await handle.chown(Number(owner.uid), Number(owner.gid));
      const preserved = await handle.stat({ bigint: true });
      if (preserved.uid !== owner.uid || preserved.gid !== owner.gid) throw fail('env_owner_changed');
    }
    await handle.writeFile(text); await handle.sync();
  }
  finally { await handle.close(); }
}

async function saveEnv(envPath, snapshot, credentials) {
  const text = snapshot.clean + (snapshot.clean.endsWith('\n') ? '' : '\n') + serialize(credentials);
  const parsed = parseEnv(text);
  if (Object.entries(credentials).some(([key, value]) => parsed[key] !== value)) throw fail('unrepresentable_credential');
  const temp = path.join(path.dirname(envPath), `.env.registration-${crypto.randomBytes(16).toString('hex')}.tmp`);
  try {
    await writeExclusive(temp, text, snapshot.stat);
    const current = await readEnv(envPath);
    if (!sameFile(snapshot.stat, current.stat) || current.text !== snapshot.text) throw fail('env_changed');
    await fs.rename(temp, envPath);
    const dir = await fs.open(path.dirname(envPath), 'r');
    try { await dir.sync(); } finally { await dir.close(); }
    const saved = await readEnv(envPath);
    if (saved.text !== text || (saved.stat.mode & 0o777n) !== 0o600n
      || saved.stat.uid !== snapshot.stat.uid || saved.stat.gid !== snapshot.stat.gid) throw fail('env_changed');
  } finally { await fs.unlink(temp).catch(error => { if (error.code !== 'ENOENT') throw error; }); }
}

export function createSetupServer({ manifest, secretDir, envPath, githubApi = 'https://api.github.com' }) {
  if (!path.isAbsolute(envPath || '') || !path.isAbsolute(secretDir || '')) throw fail('invalid_setup_configuration');
  const state = crypto.randomBytes(32).toString('hex');
  let converting = false;
  return http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const port = req.socket.localPort;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)
      || req.headersDistinct.host?.length !== 1
      || ![`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(req.headers.host)) {
      res.writeHead(403); res.end(); return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    if (url.pathname === '/') {
      try { await registrationInput(envPath, secretDir); }
      catch (error) {
        res.writeHead(error.code === 'configured' ? 409 : 503);
        res.end(error.code === 'configured' ? 'Registration credentials already exist; preserve them before starting another registration.' : 'Operator configuration is unavailable.');
        return;
      }
      const selected = { ...manifest, redirect_url: `http://127.0.0.1:${res.socket.localPort}/callback` };
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><title>Register GitReview</title><h1>Register GitReview</h1>
        <p>Review the permissions and repository access on GitHub before confirming.</p>
        <form method="post" action="https://github.com/settings/apps/new?state=${state}">
        <input type="hidden" name="manifest" value="${escapeHtml(JSON.stringify(selected))}">
        <button type="submit">Review GitHub App registration</button></form>`);
      return;
    }
    if (url.pathname !== '/callback') { res.writeHead(404); res.end(); return; }
    if (url.searchParams.get('state') !== state || !/^[a-zA-Z0-9_-]{10,200}$/.test(url.searchParams.get('code') || '')) {
      res.writeHead(403); res.end('Invalid registration callback.'); return;
    }
    if (converting) { res.writeHead(409); res.end('This callback has already been used.'); return; }
    converting = true;
    try {
      const snapshot = await registrationInput(envPath, secretDir);
      await fs.mkdir(secretDir, { recursive: true, mode: 0o700 });
      if (!(await fs.lstat(secretDir)).isDirectory()) throw fail('invalid_credential_directory');
      const code = url.searchParams.get('code');
      const response = await fetch(`${githubApi}/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: 'POST', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'gitreview-app-setup' },
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status !== 201) throw new Error('GitHub refused registration conversion');
      // Retain the one-time conversion response before normalization. A partial
      // local write must not lose the only copy of the newly issued credentials.
      const raw = await response.text();
      await writeExclusive(path.join(secretDir, 'conversion.json'), raw);
      const app = JSON.parse(raw);
      if (!Number.isSafeInteger(app.id) || app.id <= 0 || typeof app.pem !== 'string' || !app.pem.includes('PRIVATE KEY')
        || typeof app.webhook_secret !== 'string' || !app.webhook_secret
        || !/^[a-z0-9-]+$/.test(app.slug || '')) throw new Error('Incomplete registration credentials');
      const credentials = {
        GITHUB_APP_ID: String(app.id), GITHUB_WEBHOOK_SECRET: app.webhook_secret,
        OCR_BOT_LOGIN: `${app.slug}[bot]`, GITHUB_APP_PRIVATE_KEY_PATH: path.join(secretDir, 'private-key.pem'),
      };
      serialize(credentials); // Reject unsafe representation before writing PEM.
      await writeExclusive(credentials.GITHUB_APP_PRIVATE_KEY_PATH, app.pem);
      await saveEnv(envPath, snapshot, credentials);
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><title>App registered</title><h1>App registered</h1>
        <p>Registration settings were saved in .env.local with a referenced private key.</p>
        <a href="https://github.com/apps/${app.slug}/installations/new">Choose repositories to install GitReview</a>`);
    } catch (error) {
      res.writeHead(error.code === 'configured' ? 409 : 502);
      res.end(error.code === 'configured' ? 'Registration credentials already exist; preserve them before starting another registration.'
        : 'Registration could not be completed. Preserve any saved credentials; do not replay an uncertain conversion.');
    }
  });
}

async function main() {
  const envPath = fileURLToPath(new URL('../.env.local', import.meta.url));
  const { values } = await readEnv(envPath);
  const manifest = JSON.parse(await fs.readFile(new URL('../deploy/github-app-manifest.example.json', import.meta.url)));
  const publicUrl = new URL(values.GITREVIEW_PUBLIC_URL || 'https://gitreview.example.com');
  if (publicUrl.protocol !== 'https:') throw new Error('Public URL must use HTTPS');
  manifest.url = publicUrl.origin;
  manifest.hook_attributes.url = `${publicUrl.origin}/webhook`;
  const secretDir = values.GITREVIEW_SECRET_DIR || (values.GITHUB_APP_PRIVATE_KEY_PATH
    ? path.dirname(path.resolve(path.dirname(envPath), values.GITHUB_APP_PRIVATE_KEY_PATH)) : path.join(os.homedir(), '.config', 'gitreview'));
  const server = createSetupServer({ manifest, secretDir: path.resolve(path.dirname(envPath), secretDir), envPath });
  server.listen(8788, '127.0.0.1', () => console.log('Open http://127.0.0.1:8788 to register GitReview.'));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main().catch(() => {
  console.error('App setup could not start; check operator configuration.'); process.exitCode = 1;
});
