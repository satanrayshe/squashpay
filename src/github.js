// GitHub client. Reads go through the GraphQL API, because it exposes the
// facts GitHub itself keeps about a merge: which issues a pull request closes
// (closingIssuesReferences) and what closed an issue (ClosedEvent.closer).
// Comments are written through REST.
//
// All network access goes through a Transport, so recorded responses can be
// replayed through exactly the same parsing and verifying code.

const API = 'https://api.github.com';

export class GitHubError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'GitHubError';
    this.status = status;
  }
}

/**
 * @typedef {Object} Transport
 * @property {(operation: string, variables: Record<string, any>) => Promise<any>} graphql  resolves with the `data` object
 * @property {(method: string, path: string, body?: any) => Promise<any>} rest
 */

const ISSUE_PARTS = `
fragment IssueParts on Issue {
  number state stateReason
  assignees(first: 20) { nodes { login } }
  closes: timelineItems(last: 50, itemTypes: [CLOSED_EVENT, REOPENED_EVENT]) {
    nodes {
      __typename
      ... on ClosedEvent { createdAt closer { __typename ... on PullRequest { number repository { nameWithOwner } } ... on Commit { oid } } }
      ... on ReopenedEvent { createdAt }
    }
  }
  comments(first: 100) { pageInfo { hasNextPage endCursor } nodes { databaseId author { login __typename } body createdAt url } }
}`;

export const QUERIES = Object.freeze({
  PairFacts: `query PairFacts($owner: String!, $name: String!, $pr: Int!, $issue: Int!) {
  repository(owner: $owner, name: $name) {
    nameWithOwner
    defaultBranchRef { name }
    pullRequest(number: $pr) {
      number title body merged mergedAt baseRefName
      author { login }
      mergeCommit { oid }
      closingIssuesReferences(first: 50) { nodes { number repository { nameWithOwner } } }
      xrefs: timelineItems(first: 100, itemTypes: [CROSS_REFERENCED_EVENT]) {
        nodes { ... on CrossReferencedEvent { source { __typename ... on PullRequest { number title body merged repository { nameWithOwner } } } } }
      }
    }
    issueOrPullRequest(number: $issue) { __typename ... on Issue { ...IssueParts } }
  }
}${ISSUE_PARTS}`,
  Closing: `query Closing($owner: String!, $name: String!, $pr: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $pr) { closingIssuesReferences(first: 50) { nodes { number repository { nameWithOwner } } } }
  }
}`,
  RevertScan: `query RevertScan($owner: String!, $name: String!, $ref: String!, $since: GitTimestamp!) {
  repository(owner: $owner, name: $name) {
    ref(qualifiedName: $ref) { target { ... on Commit { history(first: 100, since: $since) { nodes { oid message } } } } }
  }
}`,
  IssueThread: `query IssueThread($owner: String!, $name: String!, $issue: Int!) {
  repository(owner: $owner, name: $name) {
    issueOrPullRequest(number: $issue) {
      __typename
      ... on Issue {
        ...IssueParts
        xrefs: timelineItems(first: 100, itemTypes: [CROSS_REFERENCED_EVENT]) {
          nodes { ... on CrossReferencedEvent { source { __typename ... on PullRequest { number merged repository { nameWithOwner } } } } }
        }
      }
    }
  }
}${ISSUE_PARTS}`,
  MoreComments: `query MoreComments($owner: String!, $name: String!, $issue: Int!, $after: String!) {
  repository(owner: $owner, name: $name) {
    issue(number: $issue) { comments(first: 100, after: $after) { pageInfo { hasNextPage endCursor } nodes { databaseId author { login __typename } body createdAt url } } }
  }
}`,
});

/**
 * Transport that talks to api.github.com. GraphQL needs a token; any token
 * that can read the repository works (the Actions GITHUB_TOKEN does).
 * @param {{token?: string, fetch?: typeof fetch, api?: string}} [opts]
 * @returns {Transport}
 */
export function httpTransport(opts = {}) {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const api = opts.api ?? API;
  async function call(method, path, body) {
    const res = await doFetch(`${api}${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
        'user-agent': 'squashpay',
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
        ...(body ? { 'content-type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new GitHubError(`GitHub ${method} ${path} answered ${res.status}: ${text.slice(0, 200)}`, res.status);
    }
    return res.status === 204 ? null : res.json();
  }
  return {
    async graphql(operation, variables) {
      if (!opts.token) throw new GitHubError('reading from GitHub needs a token: set GITHUB_TOKEN (any token that can read the repository)', 401);
      const out = await call('POST', '/graphql', { query: QUERIES[operation], variables });
      if (out.errors?.length) throw new GitHubError(`GitHub GraphQL ${operation}: ${out.errors.map((e) => e.message).join('; ')}`, 200);
      return out.data;
    },
    rest: call,
  };
}

/** Wrap a transport so every GraphQL answer is also stored in `store` (for traces and replays). */
export function recordingTransport(inner, store) {
  return {
    async graphql(operation, variables) {
      const data = await inner.graphql(operation, variables);
      store[recordKey(operation, variables)] = data;
      return data;
    },
    rest: inner.rest,
  };
}

/**
 * Serve GraphQL answers from a recording. Comments are not sent anywhere:
 * they are collected in `posted`.
 * @param {Record<string, any>} store
 * @param {{posted?: Array<{number: number, body: string}>}} [opts]
 * @returns {Transport}
 */
export function replayTransport(store, opts = {}) {
  const posted = opts.posted ?? [];
  return {
    async graphql(operation, variables) {
      const key = recordKey(operation, variables);
      if (!(key in store)) throw new GitHubError(`no recorded answer for ${key}`, 404);
      return structuredClone(store[key]);
    },
    async rest(method, path, body) {
      const m = path.match(/\/issues\/(\d+)\/comments/);
      if (method === 'POST' && m) {
        posted.push({ number: Number(m[1]), body: body.body });
        return { id: posted.length };
      }
      if (method === 'GET' && m) return posted.filter((p) => p.number === Number(m[1]));
      throw new GitHubError(`replay has no answer for ${method} ${path}`, 404);
    },
  };
}

export const recordKey = (operation, variables) => `${operation} ${JSON.stringify(variables)}`;

/**
 * @param {{token?: string, transport?: Transport}} [opts]
 */
export function makeGitHub(opts = {}) {
  const transport = opts.transport ?? httpTransport({ token: opts.token });
  const split = (repo) => {
    const [owner, name] = repo.split('/');
    return { owner, name };
  };

  async function allComments(repo, issueNumber, comments) {
    const nodes = [...comments.nodes];
    let page = comments.pageInfo;
    for (let i = 0; i < 5 && page?.hasNextPage; i += 1) {
      const data = await transport.graphql('MoreComments', { ...split(repo), issue: issueNumber, after: page.endCursor });
      const more = data.repository.issue.comments;
      nodes.push(...more.nodes);
      page = more.pageInfo;
    }
    return nodes.map((c) => ({ id: c.databaseId, author: c.author?.login ?? '', bot: c.author?.__typename === 'Bot', body: c.body ?? '', createdAt: c.createdAt, url: c.url }));
  }

  async function issueFacts(repo, node) {
    if (!node) throw new GitHubError(`${repo} has no issue with that number`, 404);
    if (node.__typename !== 'Issue') {
      return { issue: { number: 0, isPullRequest: true, state: 'open', stateReason: null, assignees: [], closedAt: null, closedBy: null }, comments: [] };
    }
    const close = standingClose(node.closes.nodes, repo);
    return {
      issue: {
        number: node.number,
        isPullRequest: false,
        state: node.state.toLowerCase(),
        stateReason: node.stateReason ? node.stateReason.toLowerCase() : null,
        assignees: node.assignees.nodes.map((a) => a.login),
        closedAt: close?.at ?? null,
        closedBy: close?.by ?? null,
      },
      comments: await allComments(repo, node.number, node.comments),
    };
  }

  return {
    transport,

    /**
     * Everything the verifier needs to know from GitHub about one
     * (pull request, issue) pair.
     * @returns {Promise<Pick<import('./verifier.js').Facts, 'repo'|'defaultBranch'|'pr'|'issue'> & {comments: import('./claims.js').Comment[]}>}
     */
    async pairFacts(repo, prNumber, issueNumber) {
      const data = await transport.graphql('PairFacts', { ...split(repo), pr: prNumber, issue: issueNumber });
      const r = data.repository;
      const pr = r?.pullRequest;
      if (!pr) throw new GitHubError(`${repo} has no pull request #${prNumber}`, 404);
      const defaultBranch = r.defaultBranchRef?.name ?? '';
      const { issue, comments } = await issueFacts(repo, r.issueOrPullRequest);
      issue.number = issueNumber;

      let commits = [];
      if (pr.merged && pr.baseRefName === defaultBranch) {
        const scan = await transport.graphql('RevertScan', { ...split(repo), ref: `refs/heads/${defaultBranch}`, since: pr.mergedAt });
        commits = scan.repository.ref?.target?.history?.nodes ?? [];
      }
      const sameRepo = (n) => n.repository.nameWithOwner.toLowerCase() === repo.toLowerCase();
      return {
        repo,
        defaultBranch,
        pr: {
          number: pr.number,
          merged: Boolean(pr.merged),
          mergedAt: pr.mergedAt,
          base: pr.baseRefName,
          author: pr.author?.login ?? '',
          mergeSha: pr.mergeCommit?.oid ?? null,
          title: pr.title ?? '',
          body: pr.body ?? '',
          closes: pr.closingIssuesReferences.nodes.filter(sameRepo).map((n) => n.number),
          revertedBy: findRevert(repo, pr, commits),
        },
        issue,
        comments,
      };
    },

    /** Issues of this repository that GitHub lists as closed by a pull request, whether linked by keyword or by hand. @returns {Promise<number[]>} */
    async closingIssues(repo, prNumber) {
      const data = await transport.graphql('Closing', { ...split(repo), pr: prNumber });
      const nodes = data.repository?.pullRequest?.closingIssuesReferences?.nodes ?? [];
      return nodes.filter((n) => n.repository.nameWithOwner.toLowerCase() === repo.toLowerCase()).map((n) => n.number);
    },

    /** State, assignees, comments and merged referrers of one issue. */
    async issueThread(repo, issueNumber) {
      const data = await transport.graphql('IssueThread', { ...split(repo), issue: issueNumber });
      const node = data.repository?.issueOrPullRequest;
      const { issue, comments } = await issueFacts(repo, node);
      const refs = node?.xrefs?.nodes ?? [];
      return {
        ...issue,
        comments,
        /** Merged pull requests of this repository that reference the issue, oldest first. */
        mergedReferrers: [...new Set(refs.map((e) => e.source).filter((s) => s?.__typename === 'PullRequest' && s.merged && s.repository.nameWithOwner.toLowerCase() === repo.toLowerCase()).map((s) => s.number))],
      };
    },

    comment: (repo, number, body) => transport.rest('POST', `/repos/${repo}/issues/${number}/comments`, { body }),
    comments: (repo, number) => transport.rest('GET', `/repos/${repo}/issues/${number}/comments?per_page=100`),
    /** Merged pull requests that a commit on a branch came from. @returns {Promise<{number: number, title: string, body: string|null, merged_at: string|null}[]>} */
    pullsForCommit: (repo, sha) => transport.rest('GET', `/repos/${repo}/commits/${sha}/pulls?per_page=20`),
  };
}

/**
 * The close that still stands: the last ClosedEvent with no ReopenedEvent after it.
 * @returns {{at: string, by: {pr: number}|{commit: string}|null}|null}
 */
export function standingClose(events, repo) {
  let close = null;
  for (const e of events) {
    if (e.__typename === 'ReopenedEvent') close = null;
    else if (e.__typename === 'ClosedEvent') {
      const c = e.closer;
      const by = c?.__typename === 'PullRequest' && c.repository.nameWithOwner.toLowerCase() === repo.toLowerCase() ? { pr: c.number } : c?.__typename === 'Commit' ? { commit: c.oid } : null;
      close = { at: e.createdAt, by };
    }
  }
  return close;
}

/**
 * Look for a later revert of a merged pull request. Two independent signals:
 * a default-branch commit that says it reverts the merge commit or the pull
 * request, and a merged pull request made by GitHub's Revert button.
 * @returns {string|null} human-readable evidence
 */
export function findRevert(repo, pr, commits) {
  const number = pr.number;
  const mergeSha = pr.mergeCommit?.oid;
  const refs = new RegExp(`Reverts?\\s+(?:${repo.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})?#${number}(?!\\d)`, 'i');
  for (const c of commits) {
    if (c.oid === mergeSha) continue;
    if (mergeSha && c.message.includes(`This reverts commit ${mergeSha}`)) return `commit ${c.oid.slice(0, 7)} reverts the merge commit`;
    if (refs.test(c.message)) return `commit ${c.oid.slice(0, 7)} reverts #${number}`;
  }
  for (const e of pr.xrefs?.nodes ?? []) {
    const src = e.source;
    if (src?.__typename !== 'PullRequest' || !src.merged || src.repository.nameWithOwner.toLowerCase() !== repo.toLowerCase()) continue;
    if (/^Revert\b/i.test(src.title ?? '') && refs.test(src.body ?? '')) return `pull request #${src.number} reverted it`;
  }
  return null;
}
