import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, config } from './receiver.mjs';

test('setup listener responds before App registration and refuses review/report work', async (t) => {
  let enqueues = 0;
  const server = createServer({ setupMode: true, runner: { enqueue: () => { enqueues += 1; } } });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const root = await fetch(base);
  assert.equal(root.status, 200);
  assert.deepEqual(await root.json(), { status: 'setup_required', reviews_enabled: false });
  assert.equal((await fetch(`${base}/healthz`)).status, 200);
  assert.equal((await fetch(`${base}/readyz`)).status, 503);
  for (const path of ['/webhook', '/report']) {
    const response = await fetch(base + path, { method: 'POST', body: '{}' });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).status, 'setup_required');
  }
  assert.equal(enqueues, 0);
});

test('explicit setup mode resolves the real binding without opening missing App credentials', () => {
  const keys = ['OCR_SETUP_MODE', 'GITHUB_APP_CONFIG_PATH', 'OCR_HOST', 'PORT'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  try {
    Object.assign(process.env, { OCR_SETUP_MODE: 'true', GITHUB_APP_CONFIG_PATH: '/not-present/app.json',
      OCR_HOST: '127.0.0.1', PORT: '8085' });
    const cfg = config();
    assert.equal(cfg.setupMode, true);
    assert.equal(cfg.host, '127.0.0.1');
    assert.equal(cfg.port, 8085);
    process.env.OCR_SETUP_MODE = 'false';
    assert.throws(config, { code: 'ENOENT' }, 'normal operation still requires the configured App file');
  } finally {
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  }
});
