import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const here = path.dirname(new URL(import.meta.url).pathname);

// A mock GitHub API whose PR already has a sticky summary from `round` reviews.
export const mockGithub = async (stickyBody, {
  issuePages, reviewPages, failInline = false, discoveryStatus = 200, inlineResponses = [],
  authenticatedLogin = 'alice', userStatus = 200,
  requiredToken, launchToken, credentialResponse, onRequest, summaryResponse,
  state,
} = {}) => {
  const received = [];
  let reviewAttempt = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ method: req.method, url: req.url, body });
      onRequest?.(req);
      const json = (code, payload) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      };
      if (state) {
        const u = new URL(req.url, 'http://localhost');
        const page = Number(u.searchParams.get('page') || 1);
        const owned = { user: { login: 'bot[bot]', type: 'Bot' }, performed_via_github_app: { id: 77 } };
        if (req.method === 'GET' && u.pathname === '/repos/o/r/pulls/1') return json(200, {
          state: state.closed ? 'closed' : 'open', head: { sha: state.liveHead || state.head }, base: { sha: state.base }, html_url: 'https://github.com/o/r/pull/1',
        });
        if (req.method === 'GET' && u.pathname === '/repos/o/r/pulls/1/comments') {
          const status = state.discoveryStatus || 200;
          return json(status, status !== 200 ? {} : state.comments.slice((page - 1) * 100, page * 100));
        }
        if (req.method === 'GET' && u.pathname === '/repos/o/r/issues/1/comments') return json(200, state.reports.slice((page - 1) * 100, page * 100));
        if (req.method === 'POST' && u.pathname === '/repos/o/r/pulls/1/reviews') {
          const input = JSON.parse(body), fault = state.createOutcomes?.shift() || state.failCreate;
          state.failCreate = undefined;
          if (fault === 'reject') return json(422, {});
          if (fault !== 'uncommitted') {
            state.reviews.push(input);
            for (const item of input.comments) state.comments.push({ ...item, ...owned,
              id: ++state.nextId, node_id: 'node-' + state.nextId, commit_id: input.commit_id,
              original_commit_id: input.commit_id, original_line: item.line });
          }
          if (fault === 'disconnect') return req.socket.destroy();
          return json(fault ? 500 : 200, fault ? {} : { id: state.reviews.length });
        }
        if (req.method === 'PATCH' && /^\/repos\/o\/r\/pulls\/comments\/\d+$/.test(u.pathname)) {
          const item = state.comments.find(c => c.id === Number(u.pathname.split('/').at(-1)));
          if (!item) return json(404, {});
          item.body = JSON.parse(body).body;
          const fault = state.failPatch; state.failPatch = undefined;
          return json(fault ? 500 : 200, fault ? {} : item);
        }
        if (req.method === 'POST' && u.pathname === '/repos/o/r/issues/1/comments') {
          const item = { id: ++state.nextId, ...owned, body: JSON.parse(body).body };
          state.reports.push(item);
          if (state.failReport) { state.failReport = false; return req.socket.destroy(); }
          return json(201, item);
        }
        if (req.method === 'PATCH' && /^\/repos\/o\/r\/issues\/comments\/\d+$/.test(u.pathname)) {
          const item = state.reports.find(c => c.id === Number(u.pathname.split('/').at(-1)));
          if (!item) return json(404, {});
          item.body = JSON.parse(body).body;
          if (state.failReport) { state.failReport = false; return req.socket.destroy(); }
          return json(200, item);
        }
      }
      if (req.url === '/credentials' && requiredToken) {
        if (req.headers.authorization !== `Bearer ${launchToken}` || JSON.parse(body).job !== 'ocr-long-review') {
          return json(401, {});
        }
        const value = credentialResponse?.() || { status: 200, body: { token: requiredToken } };
        return json(value.status, value.body);
      }
      if (requiredToken && req.url !== '/report' && req.headers.authorization !== `Bearer ${requiredToken}`) {
        return json(401, {});
      }
      if (req.url === '/report') return json(200, {});
      const page = Number(new URL(req.url, 'http://localhost').searchParams.get('page') || 1);
      if (req.method === 'GET' && req.url === '/user') return json(userStatus,
        userStatus === 200 ? { login: authenticatedLogin } : { message: 'private provider exception' });
      if (req.method === 'GET' && req.url.endsWith('/pulls/1/reviews')) return json(200, []);
      if (req.method === 'GET' && req.url.includes('/pulls/1/comments')) {
        return json(discoveryStatus, discoveryStatus === 200 ? reviewPages?.[page - 1] || []
          : { message: 'private provider exception' });
      }
      if (req.method === 'GET' && req.url.includes('/issues/1/comments')) {
        return json(200, issuePages?.[page - 1] || (stickyBody ? [{
          id: 9, body: stickyBody, user: { login: 'bot[bot]', type: 'Bot' },
          performed_via_github_app: { id: 77 },
        }] : []));
      }
      if (req.method === 'POST' && req.url.includes('/pulls/1/reviews')) {
        const status = inlineResponses[reviewAttempt++];
        if (status === 'disconnect') return req.socket.destroy();
        if (status) return json(status, status >= 400 ? { message: 'private provider exception' } : { id: 2 });
        return json(failInline ? 422 : 200, failInline ? { message: 'private provider exception' } : { id: 2 });
      }
      if (req.method === 'PATCH' && req.url.includes('/issues/comments/9')) return json(200, { id: 9 });
      if (req.method === 'POST' && req.url.includes('/issues/1/comments')) return json(200, summaryResponse || { id: 3 });
      if (req.url.includes('/graphql')) return json(200, { data: {} });
      return json(404, { message: 'not found' });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { received, server, url: `http://127.0.0.1:${server.address().port}` };
};

export const postWith = async (url, result, extra = {}) => run(process.execPath, ['post-review.mjs', ...result], {
  cwd: here,
  env: {
    ...process.env,
    GITHUB_API_URL: url,
    GIT_PROVIDER: 'github',
    OCR_GITHUB_APP_ID: '77',
    OCR_BOT_LOGIN: '',
    GITHUB_GRAPHQL_URL: `${url}/graphql`,
    GIT_TOKEN: 't',
    REPO: 'o/r',
    PR_NUMBER: '1',
    HEAD_SHA: 'abc1234',
    OCR_INCREMENTAL: 'true',
    OCR_RESOLVE_OUTDATED: 'false',
    OCR_RECEIVER_URL: '',
    OCR_REVIEWED_HEAD: 'c'.repeat(40),
    OCR_BASE_SHA: 'd'.repeat(40),
    OCR_FROM_REF: 'd'.repeat(40),
    OCR_REVIEW_MODE: 'full',
    OCR_REPORT_STYLE: 'extended',
    ...extra,
  },
});
