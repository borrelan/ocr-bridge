import { apiRequest } from './review-api.mjs';

const interval = (comment) => {
  const start = Number(comment.start_line ?? comment.line);
  const end = Number(comment.line ?? comment.start_line);
  return [Math.min(start, end), Math.max(start, end)];
};

export const overlaps = (a, b) => {
  if (a.path !== b.path) return false;
  const [as, ae] = interval(a);
  const [bs, be] = interval(b);
  if (!Number.isFinite(as) || !Number.isFinite(bs) || as <= 0 || bs <= 0) return false;
  return as <= be && bs <= ae;
};

// Resolve this reviewer's own outdated inline threads (GitHub only). A thread
// is eligible when it is unresolved, marked outdated by GitHub (its lines no
// longer exist), authored entirely by the bot (any human reply opts it out), and
// not covered by a finding from the current run. mode: false | report | true.
// REST names an App's comments `<slug>[bot]`; GraphQL's Bot.login omits the
// suffix. Compare without it so the sticky's author matches thread authors.
const sameLogin = (a, b) => {
  const bare = (login) => String(login || '').replace(/\[bot\]$/, '');
  return Boolean(a) && bare(a) === bare(b);
};

export async function resolveOutdated({ provider, token, repo, pr, findings, botLogin, mode,
  resolvedCommentIds, reopenedCommentIds, expectedHead, installationWrite = false, cleanup }) {
  const result = { resolved: 0, wouldResolve: 0, skipped: 0 };
  const lifecycle = resolvedCommentIds instanceof Set || reopenedCommentIds instanceof Set;
  if (lifecycle) Object.assign(result, { reopened: 0, wouldReopen: 0 });
  if (provider !== 'github' || !botLogin || !['true', 'report'].includes(mode)) return result;
  if (lifecycle && (typeof expectedHead !== 'string' || !/^[0-9a-f]{40}$/i.test(expectedHead))) {
    throw Object.assign(new Error('Review thread expected head was invalid.'), { code: 'invalid_expected_head' });
  }

  const gql = async (query, variables) => {
    const bearer = typeof token === 'function' ? await token() : token;
    const res = await fetch(process.env.GITHUB_GRAPHQL_URL || 'https://api.github.com/graphql', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(15000),
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, variables }),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok || json.errors) {
      throw Object.assign(new Error('Review thread API request failed.'), { status: res.status });
    }
    return json.data;
  };

  const [owner, name] = String(repo).split('/');
  const headMatches = data => {
    if (lifecycle && data?.repository?.pullRequest?.headRefOid !== expectedHead) {
      throw Object.assign(new Error('Review thread head changed.'), { code: 'stale_head' });
    }
  };
  const headQuery = `query($owner: String!, $name: String!, $num: Int!) {
    repository(owner: $owner, name: $name) { pullRequest(number: $num) { headRefOid } }
  }`;
  const query = `query($owner: String!, $name: String!, $num: Int!, $after: String) {
       repository(owner: $owner, name: $name) {
         pullRequest(number: $num) {
           headRefOid
           reviewThreads(first: 100, after: $after) {
             pageInfo { hasNextPage endCursor }
             nodes {
               id isResolved isOutdated viewerCanResolve viewerCanUnresolve
               resolvedBy { login __typename }
               comments(first: 20) {
                 nodes { databaseId author { login __typename } path line originalLine startLine originalStartLine }
                 pageInfo { hasNextPage }
               }
             }
           }
         }
       }
     }`;
  const threads = [];
  let cursor = null;
  const cursors = new Set();
  for (let page = 0; page < 1000; page++) {
    const data = await gql(query, { owner, name, num: Number(pr), after: cursor });
    headMatches(data);
    const connection = data?.repository?.pullRequest?.reviewThreads;
    if (!Array.isArray(connection?.nodes)) {
      if (lifecycle) throw new Error('Review thread discovery was incomplete.');
      break;
    }
    threads.push(...connection.nodes);
    if (!lifecycle) break;
    const info = connection.pageInfo;
    if (info?.hasNextPage === false) break;
    if (info?.hasNextPage !== true || typeof info.endCursor !== 'string' || !info.endCursor
        || cursors.has(info.endCursor) || page === 999) throw new Error('Review thread pagination was incomplete.');
    cursor = info.endCursor; cursors.add(cursor);
  }
  const covered = (thread) => (thread.comments?.nodes || []).some((comment) => {
    const path = comment.path;
    const a = Number(comment.startLine ?? comment.line ?? comment.originalStartLine ?? comment.originalLine);
    const b = Number(comment.line ?? comment.originalLine ?? comment.startLine ?? comment.originalStartLine);
    if (!path || !Number.isFinite(a) || !Number.isFinite(b)) return false;
    const probe = { path, line: Math.max(a, b), start_line: Math.min(a, b) };
    return findings.some((finding) => overlaps(probe, finding));
  });

  // Installation tokens can have Contents write while the viewer fields
  // describe no user permission. For the receiver's scoped token only, let
  // GitHub authorize the mutation and require its confirmed state.
  const installation = lifecycle && installationWrite && mode === 'true';
  const removeRoot = async (thread, id, key) => {
    const data = await gql(`query($owner: String!, $name: String!, $num: Int!, $id: ID!) {
      repository(owner: $owner, name: $name) { pullRequest(number: $num) { headRefOid } }
      node(id: $id) { ... on PullRequestReviewThread {
        id isResolved comments(first: 1) {
          nodes { databaseId body author { login __typename } }
          pageInfo { hasNextPage }
        }
      } }
    }`, { owner, name, num: Number(pr), id: thread.id });
    headMatches(data);
    const fresh = data?.node, root = fresh?.comments?.nodes?.[0];
    if (fresh?.id !== thread.id || fresh.isResolved !== true || fresh.comments?.pageInfo?.hasNextPage !== false
        || fresh.comments.nodes?.length !== 1 || root?.databaseId !== id || root.author?.__typename !== 'Bot'
        || !sameLogin(root.author.login, botLogin) || !root.body?.split(/\r?\n/).includes(`<!-- ocr-issue: ${key} -->`)) {
      result.skipped++;
      return;
    }
    await apiRequest(cleanup.api, 'github', token, `/repos/${repo}/pulls/comments/${id}`,
      { method: 'DELETE', redirect: 'error', signal: AbortSignal.timeout(15000) });
    result.removed = (result.removed || 0) + 1;
  };
  for (const thread of threads) {
    const nodeIds = (thread.comments?.nodes || []).map(comment => comment.databaseId);
    const reopen = lifecycle && thread.isResolved && nodeIds.some(id => reopenedCommentIds?.has(id))
      && (installation || thread.viewerCanUnresolve === true) && thread.resolvedBy?.__typename === 'Bot'
      && sameLogin(thread.resolvedBy.login, botLogin);
    const resolve = lifecycle ? thread.isResolved === false && (installation || thread.viewerCanResolve === true)
      && nodeIds.some(id => resolvedCommentIds?.has(id)) : !thread.isResolved && thread.isOutdated;
    const rootId = nodeIds[0];
    const key = installation && nodeIds.length === 1 && resolvedCommentIds?.has(rootId)
      && cleanup?.receipts.get(rootId);
    if (!reopen && !resolve && !(key && thread.isResolved)) continue;
    const authors = (thread.comments?.nodes || []).map((comment) => comment.author);
    const ours = thread.comments?.pageInfo?.hasNextPage === false && authors.length > 0
      && authors.every((author) => author?.__typename === 'Bot' && sameLogin(author.login, botLogin));
    if (!ours || (!lifecycle && covered(thread))) {
      result.skipped += 1;
      continue;
    }
    if (mode === 'report') {
      if (reopen) result.wouldReopen += 1; else result.wouldResolve += 1;
      console.error(`resolve_outdated: would resolve thread ${thread.id}`);
      continue;
    }
    if (key && thread.isResolved) {
      await removeRoot(thread, rootId, key);
      continue;
    }
    // A push invalidates absence evidence. Check outside the per-thread error
    // suppression so stale or unavailable head evidence stops all further writes.
    if (lifecycle) headMatches(await gql(headQuery, { owner, name, num: Number(pr) }));
    try {
      const mutation = reopen ? 'unresolveReviewThread' : 'resolveReviewThread';
      const data = await gql(
        `mutation($id: ID!) { ${mutation}(input: { threadId: $id }) { thread { isResolved } } }`,
        { id: thread.id },
      );
      if (lifecycle && data?.[mutation]?.thread?.isResolved !== !reopen) throw new Error('Thread state was not confirmed.');
      if (reopen) result.reopened += 1; else result.resolved += 1;
      if (key && resolve) await removeRoot(thread, rootId, key);
    } catch (error) {
      if (installation || error.code === 'credential_refresh_failed') throw error;
      console.error('resolve_outdated: thread could not be resolved.');
    }
  }
  if (result.resolved || result.wouldResolve) {
    console.error(
      `resolve_outdated: resolved ${result.resolved}, would resolve ${result.wouldResolve}, `
      + `skipped ${result.skipped}`,
    );
  }
  return result;
}
