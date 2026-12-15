// An in-memory repository that answers the same GraphQL operations and REST
// calls as GitHub, in GitHub's response shapes, for unit tests.
//
// It applies GitHub's linking rule: a pull request with a closing keyword that
// is merged into the default branch closes the issue and is recorded as its
// closer. Runs against the real API are recorded under traces/.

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
  const item = (n) => items.get(Number(n)) ?? null;
  const repoRef = { nameWithOwner: repo };

  const closes = (pr) => [...new Set([...closingRefs(`${pr.title}\n${pr.body}`, repo), ...(pr.linked ?? [])])];
  const api = {
    repo,
    posted,
    /** Move the fake clock forward and return it. */
    tick(seconds = 1) {
      clock += seconds;
      return clock;
    },
    issue(number, { assignees = [] } = {}) {
      items.set(number, { number, kind: 'issue', state: 'OPEN', stateReason: null, assignees, events: [], comments: [], xrefs: [] });
      return api;
    },
    comment(number, author, body, type = 'User') {
      const c = { databaseId: nextId++, author: { login: author, __typename: type }, body, createdAt: iso(), url: `https://github.com/${repo}/issues/${number}#issuecomment-${nextId}` };
      item(number).comments.push(c);
      return { id: c.databaseId, body, user: { login: author, type } };
    },
    close(number, reason = 'COMPLETED', closer = null) {
      const it = item(number);
      it.state = 'CLOSED';
      it.stateReason = reason;
      it.events.push({ __typename: 'ClosedEvent', createdAt: iso(), closer });
      return api;
    },
    reopen(number) {
      const it = item(number);
      it.state = 'OPEN';
      it.stateReason = 'REOPENED';
      it.events.push({ __typename: 'ReopenedEvent', createdAt: iso() });
      return api;
    },
    /** `linked`: issues attached in the sidebar, which GitHub closes on merge without any keyword in the text. */
    pull(number, { author, title = `PR ${number}`, body = '', base = defaultBranch, linked = [] }) {
      const pr = { number, kind: 'pull', title, body, author, base, merged: false, mergedAt: null, mergeSha: null, comments: [], xrefs: [], linked };
      items.set(number, pr);
      for (const n of mentions(`${title}\n${body}`, repo)) if (item(n) && n !== number) item(n).xrefs.push(pr);
      return api;
    },
    merge(number) {
      const pr = item(number);
      pr.merged = true;
      pr.mergedAt = iso();
      pr.mergeSha = sha();
      commits.push({ oid: pr.mergeSha, at: clock, branch: pr.base, message: `${pr.title} (#${number})\n\n${pr.body}` });
      if (pr.base === defaultBranch) {
        clock += 1;
        for (const n of closes(pr)) {
          const target = item(n);
          if (target?.kind === 'issue' && target.state === 'OPEN') api.close(n, 'COMPLETED', { __typename: 'PullRequest', number, repository: repoRef });
        }
      }
      return api.payload(number);
    },
    /** What GitHub's Revert button does: a new merged pull request that undoes `number`. */
    revert(number, revertNumber) {
      const pr = item(number);
      api.pull(revertNumber, { author: 'maintainer', title: `Revert "${pr.title}"`, body: `Reverts ${repo}#${number}` });
      api.merge(revertNumber);
      commits.at(-1).message = `Revert "${pr.title}" (#${revertNumber})\n\nThis reverts commit ${pr.mergeSha}.`;
      return api;
    },
    /** The `pull_request` object of a webhook payload. */
    payload(number) {
      const pr = item(number);
      return { number, title: pr.title, body: pr.body, merged: pr.merged, merge_commit_sha: pr.mergeSha, base: pr.base, user: { login: pr.author } };
    },

    /** @type {import('../github.js').Transport} */
    transport: {
      async graphql(operation, v) {
        if (operation === 'PairFacts') {
          const pr = item(v.pr);
          return {
            repository: {
              nameWithOwner: repo,
              defaultBranchRef: { name: defaultBranch },
              pullRequest:
                pr?.kind === 'pull'
                  ? {
                      number: pr.number,
                      title: pr.title,
                      body: pr.body,
                      merged: pr.merged,
                      mergedAt: pr.mergedAt,
                      baseRefName: pr.base,
                      author: { login: pr.author },
                      mergeCommit: pr.mergeSha ? { oid: pr.mergeSha } : null,
                      // GitHub links closing keywords only for pull requests that target the default branch.
                      closingIssuesReferences: { nodes: pr.base === defaultBranch ? closes(pr).filter((n) => item(n)?.kind === 'issue').map((n) => ({ number: n, repository: repoRef })) : [] },
                      xrefs: { nodes: pr.xrefs.map(source) },
                    }
                  : null,
              issueOrPullRequest: issueNode(item(v.issue)),
            },
          };
        }
        if (operation === 'Closing') {
          const pr = item(v.pr);
          const linked = pr?.kind === 'pull' && pr.base === defaultBranch ? closes(pr) : [];
          return { repository: { pullRequest: pr?.kind === 'pull' ? { closingIssuesReferences: { nodes: linked.filter((n) => item(n)?.kind === 'issue').map((n) => ({ number: n, repository: repoRef })) } } : null } };
        }
        if (operation === 'IssueThread') {
          const it = item(v.issue);
          const node = issueNode(it);
          if (node?.__typename === 'Issue') node.xrefs = { nodes: it.xrefs.map(source) };
          return { repository: { issueOrPullRequest: node } };
        }
        if (operation === 'RevertScan') {
          const from = Math.floor(new Date(v.since).getTime() / 1000);
          const nodes = commits.filter((c) => `refs/heads/${c.branch}` === v.ref && c.at >= from).reverse().map(({ oid, message }) => ({ oid, message }));
          return { repository: { ref: { target: { history: { nodes } } } } };
        }
        throw new Error(`fake GitHub has no operation ${operation}`);
      },
      async rest(method, path, body) {
        const c = path.match(/\/commits\/([0-9a-f]+)\/pulls/);
        if (c) return [...items.values()].filter((p) => p.kind === 'pull' && p.mergeSha === c[1]).map((p) => ({ number: p.number, title: p.title, body: p.body, merged_at: p.mergedAt }));
        const m = path.match(/\/issues\/(\d+)\/comments/);
        if (!m) throw new Error(`fake GitHub has no route ${method} ${path}`);
        const it = item(m[1]);
        if (method === 'POST') {
          posted.push({ number: it.number, body: body.body });
          return api.comment(it.number, 'github-actions[bot]', body.body, 'Bot');
        }
        return it.comments.map((c) => ({ id: c.databaseId, body: c.body, user: { login: c.author.login } }));
      },
    },
  };

  const source = (pr) => ({ source: { __typename: 'PullRequest', number: pr.number, title: pr.title, body: pr.body, merged: pr.merged, repository: repoRef } });

  function issueNode(it) {
    if (!it) return null;
    if (it.kind === 'pull') return { __typename: 'PullRequest' };
    return {
      __typename: 'Issue',
      number: it.number,
      state: it.state,
      stateReason: it.stateReason,
      assignees: { nodes: it.assignees.map((login) => ({ login })) },
      closes: { nodes: structuredClone(it.events) },
      comments: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: structuredClone(it.comments) },
    };
  }

  return api;
}
