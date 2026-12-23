// Shared authenticated publication transport. Discovery is always complete or fails.
import { pathToFileURL } from 'node:url';
export const apiRequest = async (api, provider, token, path, opts = {}) => {
  const bearer = typeof token === 'function' ? await token() : token;
  const auth = provider === 'gitea'
    ? { Authorization: `token ${bearer}`, Accept: 'application/json' }
    : { Authorization: `Bearer ${bearer}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28' };
  let res;
  try {
    res = await fetch(`${api}${path}`, { ...opts, headers: { ...auth, ...(opts.headers || {}) } });
  } catch {
    throw new Error('Review API request failed.');
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw Object.assign(new Error(`Review API returned HTTP ${res.status}.`), { status: res.status });
  }
  try { return res.status === 204 ? null : await res.json(); }
  catch { throw new Error('Review API response was invalid.'); }
};

// Provider authority is parsed once for receiver admission and worker startup.
export async function providerPullRequestState(api, provider, token, repo, pr, { includeHead = false } = {}) {
  if (!['github', 'gitea'].includes(provider) || typeof repo !== 'string'
    || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]*\/[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(repo)
    || !Number.isSafeInteger(pr) || pr < 1 || typeof token !== 'string' || !token) {
    throw new Error('Invalid pull request identity.');
  }
  const pull = await apiRequest(api, provider, token, `/repos/${repo}/pulls/${pr}`,
    { signal: AbortSignal.timeout(10000), redirect: 'error' });
  if (!pull || !['open', 'closed'].includes(pull.state)) throw new Error('Unknown pull request state.');
  const state = pull.state === 'closed' || pull.merged === true || Boolean(pull.merged_at) ? 'closed' : 'open';
  if (!includeHead) return state;
  if (state === 'closed') return { state, head: null };
  if (typeof pull.head?.sha !== 'string' || !/^[a-f0-9]{40}$/i.test(pull.head.sha)) throw new Error('Unknown pull request head.');
  return { state, head: pull.head.sha.toLowerCase() };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.length !== 3 || process.argv[2] !== '--check-open') process.exitCode = 2;
  else {
    try {
      const provider = process.env.GIT_PROVIDER || 'github';
      const api = provider === 'gitea' ? process.env.GITEA_API_URL : process.env.GITHUB_API_URL || 'https://api.github.com';
      if (!/^[1-9]\d*$/.test(process.env.PR_NUMBER || '')) throw new Error('Invalid PR number.');
      if (await providerPullRequestState(api, provider, process.env.GIT_TOKEN, process.env.REPO, Number(process.env.PR_NUMBER)) === 'closed') {
        console.error('[ocr-job] pull request closed; review not started');
        process.exitCode = 3;
      }
    } catch {
      console.error('[ocr-job] pull request state unavailable; review not started');
      process.exitCode = 1;
    }
  }
}

// Never follow external pagination URLs with the installation token.
export const githubComments = async (api, token, path) => {
  const comments = [];
  for (let page = 1; page <= 1000; page += 1) {
    const batch = await apiRequest(api, 'github', token, `${path}?per_page=100&page=${page}`);
    if (!Array.isArray(batch)) throw new Error('Invalid GitHub comments response');
    comments.push(...batch);
    if (batch.length < 100) return comments;
  }
  throw new Error('GitHub comment pagination limit exceeded');
};
