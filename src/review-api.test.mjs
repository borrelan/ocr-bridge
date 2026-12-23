import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { providerPullRequestState } from './review-api.mjs';
import { checkJobOpen } from './receiver.mjs';

test('provider state preserves close API and qualifies the current open head for both providers', async t => {
  let body = { state: 'open', head: { sha: 'A'.repeat(40) } };
  const server = http.createServer((req, res) => { res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(body)); });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise(r => server.close(r)));
  const api = `http://127.0.0.1:${server.address().port}`;
  for (const provider of ['github', 'gitea']) {
    assert.equal(await providerPullRequestState(api, provider, 'fixture-token', 'owner/repo', 7), 'open');
    assert.deepEqual(await providerPullRequestState(api, provider, 'fixture-token', 'owner/repo', 7, { includeHead: true }),
      { state: 'open', head: 'a'.repeat(40) });
    const cfg = { allowedOwners: [], allowedRepos: [], gh: api, giteaApiUrl: api };
    const task = { repo: 'owner/repo', pr: 7, head: 'a'.repeat(40), env: [{ name: 'GIT_PROVIDER', value: provider }] };
    assert.deepEqual(await checkJobOpen(task, cfg, 'fixture-token', { includeHead: true }), { state: 'open', head: task.head });
    for (const invalid of [undefined, '', 'abc', 42]) {
      body = { state: 'open', head: { sha: invalid } };
      await assert.rejects(providerPullRequestState(api, provider, 'fixture-token', 'owner/repo', 7, { includeHead: true }));
    }
    body = { state: 'closed' };
    assert.equal(await providerPullRequestState(api, provider, 'fixture-token', 'owner/repo', 7), 'closed');
    await assert.rejects(checkJobOpen(task, cfg, 'fixture-token', { includeHead: true }), { code: 'pr_closed' });
    body = { state: 'open', head: { sha: 'A'.repeat(40) } };
  }
});
