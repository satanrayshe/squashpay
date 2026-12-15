// An in-process stand-in for the GitHub REST API.
//
// It answers the handful of endpoints src/github.js calls, in GitHub's own
// response shapes, and applies GitHub's linking rule: merging a pull request
// into the default branch closes the issues its description closes. The unit
// tests and `npm run demo` use it so they need no token and write to no real
// repository. Runs against the real API are recorded under traces/.

import { closingRefs, mentions } from '../keywords.js';

/**
 * @param {string} repo  "owner/name"
 * @param {{defaultBranch?: string, start?: number}} [opts]  start: unix seconds of the fake clock
 */
export function fakeGitHub(repo, opts = {}) {
  const defaultBranch = opts.defaultBranch ?? 'main';
  let clock = opts.start ?? Math.floor(Date.now() / 1000);
  let nextId = 1000;
  let nextSha = 1;
  /** @type {Map<number, any>} */
  const items = new Map(); // issues and pull requests share one number space
  const commits = [];
  const posted = [];

  const iso = (t = clock) => new Date(t * 1000).toISOString().replace('.000Z', 'Z');
  const sha = () => (nextSha++).toString(16).padStart(40, '0');
  const item = (n) => {
    const it = items.get(Number(n));
    if (!it) throw Object.assign(new Error('Not Found'), { status: 404 });
    return it;
  };
  const event = (it, e) => it.timeline.push({ id: nextId++, created_at: iso(), ...e });

  const api = {
    repo,
    posted,
    /** Move the fake clock forward. */
    tick(seconds = 1) {
      clock += seconds;
      return clock;
    },
    setClock(unix) {
      clock = unix;
    },
    issue(number, { author = 'maintainer', title = `Issue ${number}`, assignees = [] } = {}) {
      items.set(number, { number, kind: 'issue', title, body: '', user: author, state: 'open', state_reason: null, assignees, timeline: [], created_at: iso() });
      return api;
    },
    assign(number, login) {
      item(number).assignees.push(login);
      return api;
    },
    comment(number, author, body, type = 'User') {
      const it = item(number);
      const c = { id: nextId++, event: 'commented', user: { login: author, type }, body, created_at: iso(), updated_at: iso(), html_url: `https://github.com/${repo}/issues/${number}#issuecomment-${nextId}` };
      it.timeline.push(c);
      return c;
    },
    close(number, reason = 'completed') {
      const it = item(number);
      it.state = 'closed';
      it.state_reason = reason;
      event(it, { event: 'closed' });
      return api;
    },
    reopen(number) {
      const it = item(number);
      it.state = 'open';
      it.state_reason = 'reopened';
      event(it, { event: 'reopened' });
      return api;
    },
    pull(number, { author, title = `PR ${number}`, body = '', base = defaultBranch }) {
      const pr = { number, kind: 'pull', title, body, user: author, base, state: 'open', merged: false, merged_at: null, merge_commit_sha: null, timeline: [], assignees: [], created_at: iso() };
      items.set(number, pr);
      for (const n of mentions(`${title}\n${body}`, repo)) {
        if (items.has(n) && n !== number) event(items.get(n), { event: 'cross-referenced', source: { type: 'issue', issue: sourceOf(pr) } });
      }
      return api;
    },
    merge(number) {
      const pr = item(number);
      pr.state = 'closed';
      pr.merged = true;
      pr.merged_at = iso();
      pr.merge_commit_sha = sha();
      commits.push({ sha: pr.merge_commit_sha, at: clock, branch: pr.base, message: `${pr.title} (#${number})\n\n${pr.body}` });
      if (pr.base === defaultBranch) {
        clock += 1;
        for (const n of closingRefs(`${pr.title}\n${pr.body}`, repo)) {
          const target = items.get(n);
          if (target?.kind === 'issue' && target.state === 'open') api.close(n, 'completed');
        }
      }
      return pr;
    },
    /** What GitHub's Revert button does: a new merged pull request that undoes `number`. */
    revert(number, revertNumber) {
      const pr = item(number);
      api.pull(revertNumber, { author: 'maintainer', title: `Revert "${pr.title}"`, body: `Reverts ${repo}#${number}` });
      const merged = api.merge(revertNumber);
      commits.at(-1).message = `Revert "${pr.title}" (#${revertNumber})\n\nThis reverts commit ${pr.merge_commit_sha}.`;
      return merged;
    },
    /** Use as the `fetch` option of makeGitHub. */
    fetch: async (url, init = {}) => {
      try {
        return json(route(new URL(url), init));
      } catch (err) {
        if (err.status) return json({ message: err.message }, err.status);
        throw err;
      }
    },
  };

  function sourceOf(pr) {
    // The timeline embeds a live view of the referring pull request.
    return {
      get number() { return pr.number; },
      get title() { return pr.title; },
      get body() { return pr.body; },
      get user() { return { login: pr.user }; },
      get pull_request() { return { merged_at: pr.merged_at }; },
      repository_url: `https://api.github.com/repos/${repo}`,
    };
  }

  function route(url, init) {
    const path = url.pathname;
    const method = init.method ?? 'GET';
    const prefix = `/repos/${repo}`;
    if (!path.startsWith(prefix)) throw Object.assign(new Error('Not Found'), { status: 404 });
    const rest = path.slice(prefix.length);
    let m;
    if ((m = rest.match(/^\/pulls\/(\d+)$/)) && method === 'GET') {
      const pr = item(m[1]);
      if (pr.kind !== 'pull') throw Object.assign(new Error('Not Found'), { status: 404 });
      return { number: pr.number, title: pr.title, body: pr.body, state: pr.state, merged: pr.merged, merged_at: pr.merged_at, merge_commit_sha: pr.merge_commit_sha, user: { login: pr.user }, base: { ref: pr.base, repo: { default_branch: defaultBranch } } };
    }
    if ((m = rest.match(/^\/issues\/(\d+)$/)) && method === 'GET') {
      const it = item(m[1]);
      return { number: it.number, title: it.title, body: it.body, state: it.state, state_reason: it.state_reason, assignees: it.assignees.map((login) => ({ login })), user: { login: it.user }, ...(it.kind === 'pull' ? { pull_request: { merged_at: it.merged_at } } : {}) };
    }
    if ((m = rest.match(/^\/issues\/(\d+)\/timeline$/)) && method === 'GET') return page(url, JSON.parse(JSON.stringify(item(m[1]).timeline)));
    if ((m = rest.match(/^\/issues\/(\d+)\/comments$/))) {
      const it = item(m[1]);
      if (method === 'GET') return page(url, it.timeline.filter((e) => e.event === 'commented'));
      const body = JSON.parse(init.body).body;
      const c = api.comment(it.number, 'github-actions[bot]', body, 'Bot');
      posted.push({ number: it.number, body });
      return c;
    }
    if (rest === '/commits' && method === 'GET') {
      const since = url.searchParams.get('since');
      const branch = url.searchParams.get('sha') ?? defaultBranch;
      const from = since ? Math.floor(new Date(since).getTime() / 1000) : 0;
      return commits.filter((c) => c.branch === branch && c.at >= from).reverse().map((c) => ({ sha: c.sha, commit: { message: c.message } }));
    }
    throw Object.assign(new Error('Not Found'), { status: 404 });
  }

  function page(url, list) {
    const per = Number(url.searchParams.get('per_page') ?? 30);
    const n = Number(url.searchParams.get('page') ?? 1);
    return list.slice((n - 1) * per, n * per);
  }

  return api;
}

function json(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}
