// Read-and-comment client for the GitHub REST API. Uses global fetch, so it
// needs no dependency. A token is optional for reads of public repositories.


const API = 'https://api.github.com';

export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

/**
 * @param {{token?: string, fetch?: typeof fetch, api?: string}} [opts]
 */
export function makeGitHub(opts = {}) {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const api = opts.api ?? API;
  let calls = 0;

  async function request(method, path, body) {
    calls += 1;
    const res = await doFetch(path.startsWith('http') ? path : `${api}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'merge-bounty-verifier',
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      const limited = res.status === 403 && res.headers.get('x-ratelimit-remaining') === '0';
      throw new GitHubError(
        limited ? 'GitHub rate limit reached; set GITHUB_TOKEN to raise it' : `GitHub ${method} ${path} answered ${res.status}: ${text.slice(0, 200)}`,
        res.status,
      );
    }
    return res.status === 204 ? null : res.json();
  }

  const get = (path) => request('GET', path);

  /** Follow `page=` until a short page; capped so a huge thread cannot run away. */
  async function paged(path, maxPages = 5) {
    const out = [];
    for (let page = 1; page <= maxPages; page += 1) {
      const items = await get(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
      out.push(...items);
      if (items.length < 100) break;
    }
    return out;
  }

  /**
   * Everything the verifier needs to know from GitHub about one
   * (pull request, issue) pair. Six requests.
   * @returns {Promise<Pick<import('./verifier.js').Facts, 'repo'|'defaultBranch'|'pr'|'issue'> & {comments: import('./claims.js').Comment[]}>}
   */
  async function pairFacts(repo, prNumber, issueNumber) {
    const [pr, issue, issueTimeline, prTimeline] = await Promise.all([
      get(`/repos/${repo}/pulls/${prNumber}`),
      get(`/repos/${repo}/issues/${issueNumber}`),
      paged(`/repos/${repo}/issues/${issueNumber}/timeline`),
      paged(`/repos/${repo}/issues/${prNumber}/timeline`, 2),
    ]);
    const defaultBranch = pr.base.repo.default_branch;
    let commits = [];
    if (pr.merged && pr.base.ref === defaultBranch) {
      commits = await get(`/repos/${repo}/commits?sha=${encodeURIComponent(defaultBranch)}&since=${pr.merged_at}&per_page=100`);
    }
    return {
      repo,
      defaultBranch,
      pr: {
        number: pr.number,
        merged: Boolean(pr.merged),
        mergedAt: pr.merged_at,
        base: pr.base.ref,
        author: pr.user?.login ?? '',
        mergeSha: pr.merge_commit_sha,
        title: pr.title ?? '',
        body: pr.body ?? '',
        revertedBy: findRevert(repo, pr, prTimeline, commits),
      },
      issue: {
        number: issue.number,
        isPullRequest: Boolean(issue.pull_request),
        state: issue.state,
        stateReason: issue.state_reason ?? null,
        assignees: (issue.assignees ?? []).map((a) => a.login),
        closedAt: standingClose(issueTimeline),
      },
      comments: commentsOf(issueTimeline),
    };
  }

  return {
    get,
    paged,
    pairFacts,
    /** Number of HTTP requests made so far. */
    get calls() {
      return calls;
    },

    /** Assignees and comments of one issue, for claim handling. */
    async issueThread(repo, issueNumber) {
      const [issue, timeline] = await Promise.all([get(`/repos/${repo}/issues/${issueNumber}`), paged(`/repos/${repo}/issues/${issueNumber}/timeline`)]);
      return {
        state: issue.state,
        isPullRequest: Boolean(issue.pull_request),
        assignees: (issue.assignees ?? []).map((a) => a.login),
        comments: commentsOf(timeline),
        /** Merged pull requests that reference the issue, oldest first. */
        mergedReferrers: timeline
          .filter((e) => e.event === 'cross-referenced' && e.source?.issue?.pull_request?.merged_at && sameRepo(e.source.issue, repo))
          .map((e) => e.source.issue.number),
      };
    },

    comment: (repo, number, body) => request('POST', `/repos/${repo}/issues/${number}/comments`, { body }),
    comments: (repo, number) => paged(`/repos/${repo}/issues/${number}/comments`),
  };
}

function sameRepo(sourceIssue, repo) {
  const url = sourceIssue.repository_url ?? sourceIssue.html_url ?? '';
  return url.toLowerCase().includes(`/${repo.toLowerCase()}`);
}

/** Time of the last `closed` event that no later `reopened` undid. */
export function standingClose(timeline) {
  let closedAt = null;
  for (const e of timeline) {
    if (e.event === 'closed') closedAt = e.created_at;
    else if (e.event === 'reopened') closedAt = null;
  }
  return closedAt;
}

/** @returns {import('./claims.js').Comment[]} */
export function commentsOf(timeline) {
  return timeline
    .filter((e) => e.event === 'commented')
    .map((e) => ({ id: e.id, author: e.user?.login ?? e.actor?.login ?? '', body: e.body ?? '', createdAt: e.created_at, url: e.html_url }));
}

/**
 * Look for a later revert of a merged pull request. Two independent signals:
 * a default-branch commit that says it reverts the merge commit or the pull
 * request, and a merged pull request that GitHub's Revert button produced.
 * @returns {string|null} human-readable evidence
 */
export function findRevert(repo, pr, prTimeline, commits) {
  const number = pr.number;
  const refs = new RegExp(`Reverts?\\s+(?:${escapeRe(repo)})?#${number}(?!\\d)`, 'i');
  for (const c of commits) {
    const message = c.commit?.message ?? '';
    if (c.sha === pr.merge_commit_sha) continue;
    if (pr.merge_commit_sha && message.includes(`This reverts commit ${pr.merge_commit_sha}`)) return `commit ${c.sha.slice(0, 7)} reverts the merge commit`;
    if (refs.test(message)) return `commit ${c.sha.slice(0, 7)} reverts #${number}`;
  }
  for (const e of prTimeline) {
    const src = e.event === 'cross-referenced' ? e.source?.issue : null;
    if (!src?.pull_request?.merged_at || !sameRepo(src, repo)) continue;
    if (/^Revert\b/i.test(src.title ?? '') && refs.test(src.body ?? '')) return `pull request #${src.number} reverted it`;
  }
  return null;
}

function escapeRe(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

