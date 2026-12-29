import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveOutdated } from './review-threads.mjs';

const author = { login: 'bot', __typename: 'Bot' };
const thread = (id, number, extra = {}) => ({ id, isResolved: false, isOutdated: false,
  viewerCanResolve: true, viewerCanUnresolve: true, resolvedBy: author,
  comments: { nodes: [{ databaseId: number, author, path: 'src/a.py', line: 3 }], pageInfo: { hasNextPage: false } }, ...extra });
const options = { provider: 'github', token: 'fixture', repo: 'o/r', pr: 1, botLogin: 'bot[bot]',
  expectedHead: 'a'.repeat(40), findings: [], mode: 'true',
  resolvedCommentIds: new Set([1]), reopenedCommentIds: new Set([2, 3, 4]) };

test('lifecycle thread synchronization resolves/reopens only qualified bot-owned targets', async t => {
  const nodes = [thread('close', 1), thread('reopen', 2, { isResolved: true }),
    thread('human-resolved', 3, { isResolved: true, resolvedBy: { login: 'human', __typename: 'User' } }),
    thread('human-discussion', 4, { isResolved: true,
      comments: { nodes: [{ databaseId: 4, author }, { author: { login: 'human', __typename: 'User' } }], pageInfo: { hasNextPage: false } } }),
    thread('unrelated', 99)];
  const mutations = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const { query, variables } = JSON.parse(request.body);
    if (query.startsWith('mutation')) {
      mutations.push(variables.id);
      const field = query.includes('unresolveReviewThread') ? 'unresolveReviewThread' : 'resolveReviewThread';
      return Response.json({ data: { [field]: { thread: { isResolved: field === 'resolveReviewThread' } } } });
    }
    return Response.json({ data: { repository: { pullRequest: { headRefOid: options.expectedHead, reviewThreads: {
      nodes, pageInfo: { hasNextPage: false, endCursor: null },
    } } } } });
  });
  const result = await resolveOutdated(options);
  assert.deepEqual(mutations, ['close', 'reopen']);
  assert.equal(result.resolved, 1); assert.equal(result.reopened, 1); assert.equal(result.skipped, 1);
});

test('disabled/report-only lifecycle mode preserves remote thread state', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const { query } = JSON.parse(request.body); calls.push(query);
    assert.ok(!query.startsWith('mutation'));
    return Response.json({ data: { repository: { pullRequest: { headRefOid: options.expectedHead, reviewThreads: {
      nodes: [thread('close', 1), thread('reopen', 2, { isResolved: true })],
      pageInfo: { hasNextPage: false, endCursor: null },
    } } } } });
  });
  await resolveOutdated({ ...options, mode: 'off' }); assert.equal(calls.length, 0);
  const result = await resolveOutdated({ ...options, mode: 'report' });
  assert.equal(calls.length, 1); assert.equal(result.wouldResolve, 1); assert.equal(result.wouldReopen, 1);
});

test('all thread pages are discovered before mutation and incomplete discovery fails closed', async t => {
  const calls = [];
  let incomplete = true;
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const body = JSON.parse(request.body); calls.push(body);
    if (body.query.startsWith('mutation')) return Response.json({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
    if (!body.query.includes('reviewThreads')) return Response.json({ data: { repository: {
      pullRequest: { headRefOid: options.expectedHead } } } });
    const next = !body.variables.after;
    if (!next && incomplete) return new Response('{}', { status: 503 });
    return Response.json({ data: { repository: { pullRequest: { headRefOid: options.expectedHead, reviewThreads: {
      nodes: next ? [] : [thread('second-page', 1)],
      pageInfo: { hasNextPage: next, endCursor: next ? 'page-2' : null },
    } } } } });
  });
  await assert.rejects(resolveOutdated(options));
  assert.equal(calls.some(x => x.query.startsWith('mutation')), false);
  calls.length = 0; incomplete = false;
  const result = await resolveOutdated(options);
  assert.equal(result.resolved, 1); assert.equal(calls.length, 4);
  assert.ok(!calls[2].query.includes('reviewThreads') && calls[2].query.includes('headRefOid'));
  assert.ok(calls[3].query.startsWith('mutation'));
});

test('a PR push on any discovery page prevents every mutation', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const body = JSON.parse(request.body); calls.push(body);
    assert.ok(!body.query.startsWith('mutation'));
    const next = !body.variables.after;
    return Response.json({ data: { repository: { pullRequest: {
      headRefOid: next ? options.expectedHead : 'b'.repeat(40), reviewThreads: {
        nodes: [thread('close', 1)], pageInfo: { hasNextPage: next, endCursor: next ? 'page-2' : null },
      } } } } });
  });
  await assert.rejects(resolveOutdated(options), { code: 'stale_head' });
  assert.equal(calls.length, 2);
});

test('a PR push after discovery prevents mutation at the fresh head query', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const body = JSON.parse(request.body); calls.push(body);
    assert.ok(!body.query.startsWith('mutation'));
    return Response.json({ data: { repository: { pullRequest: {
      headRefOid: body.query.includes('reviewThreads') ? options.expectedHead : 'b'.repeat(40),
      reviewThreads: { nodes: [thread('close', 1)], pageInfo: { hasNextPage: false, endCursor: null } },
    } } } });
  });
  await assert.rejects(resolveOutdated(options), { code: 'stale_head' });
  assert.equal(calls.length, 2);
});

test('a PR push between mutations stops all remaining thread changes', async t => {
  const mutations = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const { query, variables } = JSON.parse(request.body);
    if (query.startsWith('mutation')) {
      mutations.push(variables.id);
      return Response.json({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
    }
    return Response.json({ data: { repository: { pullRequest: {
      headRefOid: mutations.length ? 'b'.repeat(40) : options.expectedHead,
      reviewThreads: { nodes: [thread('close', 1), thread('reopen', 2, { isResolved: true }),
        thread('later', 1)], pageInfo: { hasNextPage: false, endCursor: null } },
    } } } });
  });
  await assert.rejects(resolveOutdated(options), { code: 'stale_head' });
  assert.deepEqual(mutations, ['close']);
});

test('missing head evidence fails closed while off mode performs zero requests', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    calls.push(JSON.parse(request.body));
    return Response.json({ data: { repository: { pullRequest: { reviewThreads: {
      nodes: [thread('close', 1)], pageInfo: { hasNextPage: false, endCursor: null },
    } } } } });
  });
  await resolveOutdated({ ...options, mode: 'off', expectedHead: undefined });
  assert.equal(calls.length, 0);
  await assert.rejects(resolveOutdated({ ...options, expectedHead: undefined }), { code: 'invalid_expected_head' });
  assert.equal(calls.length, 0);
  await assert.rejects(resolveOutdated(options), { code: 'stale_head' });
  assert.equal(calls.length, 1);
});

test('legacy outdated synchronization needs no head contract or extra queries', async t => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (_url, request) => {
    const body = JSON.parse(request.body); calls.push(body);
    if (body.query.startsWith('mutation')) return Response.json({ data: { resolveReviewThread: { thread: { isResolved: true } } } });
    return Response.json({ data: { repository: { pullRequest: { reviewThreads: {
      nodes: [thread('legacy-outdated', 1, { isOutdated: true }), thread('legacy-current', 2)],
      pageInfo: { hasNextPage: false, endCursor: null },
    } } } } });
  });
  const result = await resolveOutdated({ ...options, expectedHead: undefined,
    resolvedCommentIds: undefined, reopenedCommentIds: undefined });
  assert.deepEqual(result, { resolved: 1, wouldResolve: 0, skipped: 0 });
  assert.equal(calls.length, 2);
  assert.equal(calls[1].variables.id, 'legacy-outdated');
});

test('cleanup rechecks the head and deletes only the exact resolved bot receipt without replies', async t => {
  const marker = 'd'.repeat(64);
  const root = { databaseId: 1, author, body: '<!-- ocr-issue: ' + marker + ' -->' };
  const deletes = [];
  let current = root, replied = false, head = options.expectedHead;
  t.mock.method(globalThis, 'fetch', async (url, request) => {
    if (request.method === 'DELETE') {
      deletes.push(url);
      return new Response(null, { status: 204 });
    }
    const { query } = JSON.parse(request.body);
    const comments = { nodes: [current], pageInfo: { hasNextPage: replied } };
    const node = thread('old', 1, { isResolved: true, comments });
    return Response.json({ data: { node, repository: { pullRequest: {
      headRefOid: query.includes('node(id:') ? head : options.expectedHead,
      reviewThreads: { nodes: [thread('old', 1, { isResolved: true })], pageInfo: { hasNextPage: false } },
    } } } });
  });
  const run = () => resolveOutdated({ ...options, installationWrite: true,
    cleanup: { api: 'https://example.test', receipts: new Map([[1, marker]]) } });
  replied = true; await run(); replied = false;
  current = { ...root, author: { login: 'human', __typename: 'User' } }; await run();
  current = { ...root, body: 'other' }; await run();
  current = root; head = 'b'.repeat(40);
  await assert.rejects(run(), { code: 'stale_head' });
  assert.deepEqual(deletes, []);
  head = options.expectedHead;
  assert.equal((await run()).removed, 1);
  assert.deepEqual(deletes, ['https://example.test/repos/o/r/pulls/comments/1']);
});
