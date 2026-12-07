// Operator-only GitHub App manifest flow. Credentials never enter a PR workspace.
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c]);

export function createSetupServer({ manifest, secretDir, githubApi = 'https://api.github.com' }) {
  const state = crypto.randomBytes(32).toString('hex');
  let converting = false;
  return http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress)) {
      res.writeHead(403); res.end(); return;
    }
    const url = new URL(req.url, 'http://127.0.0.1');
    if (req.method !== 'GET') { res.writeHead(405); res.end(); return; }
    if (url.pathname === '/') {
      for (const file of ['app.json', 'private-key.pem', 'conversion.json']) {
        try {
          await fs.access(path.join(secretDir, file));
          res.writeHead(409); res.end('Registration credentials already exist; preserve them before starting another registration.'); return;
        } catch (error) { if (error.code !== 'ENOENT') { res.writeHead(503); res.end('Credential storage is unavailable.'); return; } }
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
      await fs.mkdir(secretDir, { recursive: true, mode: 0o700 });
      for (const file of ['app.json', 'private-key.pem', 'conversion.json']) {
        try { await fs.access(path.join(secretDir, file)); throw new Error('Existing credentials'); }
        catch (error) { if (error.code !== 'ENOENT') throw error; }
      }
      const code = url.searchParams.get('code');
      const response = await fetch(`${githubApi}/app-manifests/${encodeURIComponent(code)}/conversions`, {
        method: 'POST', headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'gitreview-app-setup' },
        signal: AbortSignal.timeout(20_000),
      });
      if (response.status !== 201) throw new Error('GitHub refused registration conversion');
      const app = await response.json();
      // Retain the one-time conversion response before normalization. A partial
      // local write must not lose the only copy of the newly issued credentials.
      await fs.writeFile(path.join(secretDir, 'conversion.json'), JSON.stringify(app) + '\n', { flag: 'wx', mode: 0o600 });
      if (!Number.isSafeInteger(app.id) || !app.pem?.includes('PRIVATE KEY')
        || typeof app.webhook_secret !== 'string' || !app.webhook_secret
        || !/^[a-z0-9-]+$/.test(app.slug || '')) throw new Error('Incomplete registration credentials');
      await fs.writeFile(path.join(secretDir, 'private-key.pem'), app.pem, { flag: 'wx', mode: 0o600 });
      await fs.writeFile(path.join(secretDir, 'app.json'), JSON.stringify({
        appId: String(app.id), webhookSecret: app.webhook_secret, botLogin: `${app.slug}[bot]`,
      }) + '\n', { flag: 'wx', mode: 0o600 });
      await fs.writeFile(path.join(secretDir, 'installation.json'), JSON.stringify({
        appId: app.id, slug: app.slug, installUrl: `https://github.com/apps/${app.slug}/installations/new`,
      }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><title>App registered</title><h1>App registered</h1>
        <p>Credentials were saved in the operator's protected configuration directory.</p>
        <a href="https://github.com/apps/${app.slug}/installations/new">Choose repositories to install GitReview</a>`);
    } catch {
      res.writeHead(502);
      res.end('Registration could not be completed. Preserve any saved credentials; do not replay an uncertain conversion.');
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const manifest = JSON.parse(await fs.readFile(new URL('../deploy/github-app-manifest.example.json', import.meta.url)));
  const publicUrl = new URL(process.env.GITREVIEW_PUBLIC_URL || 'https://gitreview.example.com');
  if (publicUrl.protocol !== 'https:') throw new Error('Public URL must use HTTPS');
  manifest.url = publicUrl.origin;
  manifest.hook_attributes.url = `${publicUrl.origin}/webhook`;
  const secretDir = process.env.GITREVIEW_SECRET_DIR || path.join(os.homedir(), '.config', 'gitreview');
  const server = createSetupServer({ manifest, secretDir });
  server.listen(8788, '127.0.0.1', () => console.log('Open http://127.0.0.1:8788 to register GitReview.'));
}
