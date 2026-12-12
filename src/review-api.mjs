// Shared authenticated publication transport. Discovery is always complete or fails.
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
