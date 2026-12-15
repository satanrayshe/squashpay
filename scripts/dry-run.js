// Read-only dry run of the verifier over real merged pull requests in public
// Stellar-ecosystem repositories. Nothing is written anywhere on GitHub or on
// any chain.
//
// For every merged pull request, every issue it mentions or that GitHub lists
// as closed by it is checked as if a bounty had been locked on that issue the
// day before the merge and claimed by the pull request's author. Those
// assumptions make the on-chain and claim checks pass, so the result isolates
// the six checks that depend on GitHub's own records.
//
//   GITHUB_TOKEN=... node scripts/dry-run.js [--per-repo 200] [--out traces/dry-run.json] [--store file]

import { writeFileSync } from 'node:fs';
import { repoRoot } from '../src/config.js';
import { httpTransport, makeGitHub, recordingTransport } from '../src/github.js';
import { mentions } from '../src/keywords.js';
import { decide, decideNaive } from '../src/verifier.js';

const REPOS = ['stellar/stellar-cli', 'stellar/js-stellar-sdk', 'stellar/rs-soroban-sdk', 'stellar/stellar-rpc', 'OpenZeppelin/stellar-contracts'];
const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const perRepo = Number(opt('per-repo', 200));
const token = process.env.GITHUB_TOKEN;
if (!token) throw new Error('set GITHUB_TOKEN to any token that can read public repositories');

const store = {};
const gh = makeGitHub({ transport: recordingTransport(httpTransport({ token }), store) });
const DAY = 86400;

const LIST = `query($owner: String!, $name: String!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: MERGED, first: 50, after: $after, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { number title body mergedAt closingIssuesReferences(first: 10) { nodes { number repository { nameWithOwner } } } }
    }
  }
}`;

async function merged(repo) {
  const [owner, name] = repo.split('/');
  const out = [];
  let after = null;
  while (out.length < perRepo) {
    const res = await fetch('https://api.github.com/graphql', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'user-agent': 'squashpay', 'content-type': 'application/json' }, body: JSON.stringify({ query: LIST, variables: { owner, name, after } }) });
    const page = (await res.json()).data.repository.pullRequests;
    out.push(...page.nodes);
    if (!page.pageInfo.hasNextPage) break;
    after = page.pageInfo.endCursor;
  }
  return out.slice(0, perRepo);
}

async function pool(items, size, fn) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: size }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i]);
    }
  }));
  return results;
}

const GITHUB_CHECKS = ['PR_MERGED', 'DEFAULT_BRANCH', 'CLOSING_REFERENCE', 'ISSUE_COMPLETED', 'CLOSED_BY_THIS_MERGE', 'NOT_REVERTED'];
const report = { ranAt: new Date().toISOString(), assumptions: 'A bounty locked one day before each merge, claimed and registered by the pull request author, payable in a token the author can receive. Revert detection reads the 100 most recent commits on the default branch since the merge.', repos: [], pairs: [] };

for (const repo of REPOS) {
  const pulls = await merged(repo);
  const jobs = [];
  for (const p of pulls) {
    const text = `${p.title}\n${p.body ?? ''}`;
    const linked = p.closingIssuesReferences.nodes.filter((n) => n.repository.nameWithOwner.toLowerCase() === repo.toLowerCase()).map((n) => n.number);
    for (const issue of [...new Set([...linked, ...mentions(text, repo)])].filter((n) => n !== p.number).slice(0, 5)) jobs.push({ p, issue });
  }
  const rows = (await pool(jobs, 4, async ({ p, issue }) => {
    let g;
    try {
      g = await gh.pairFacts(repo, p.number, issue);
    } catch (err) {
      return { repo, pr: p.number, issue, skipped: String(err.message).slice(0, 120) };
    }
    if (g.issue.isPullRequest) return { repo, pr: p.number, issue, skipped: 'the number mentioned is a pull request, not an issue' };
    const at = Math.floor(new Date(g.pr.mergedAt).getTime() / 1000);
    const facts = {
      repo: g.repo, defaultBranch: g.defaultBranch, pr: g.pr, issue: g.issue,
      claim: { login: g.pr.author, address: 'assumed', commentId: 0, commentUrl: '' }, claimProblem: null, anyClaim: true,
      bounty: { id: 0, status: 0, deadline: at + 30 * DAY, created: at - DAY, vetoWindow: 0, amount: '0', symbol: 'XLM' },
      registered: true, recipient: { ok: true, detail: 'assumed' }, now: at + 60,
    };
    const verdict = decide(facts);
    const failed = verdict.checks.filter((c) => !c.ok && GITHUB_CHECKS.includes(c.id));
    return { repo, pr: p.number, issue, title: p.title, mergedAt: g.pr.mergedAt, author: g.pr.author, verifier: verdict.pay ? 'pay' : 'refuse', failed: failed.map((c) => c.id), reason: failed.map((c) => c.detail).join('; ') || null, baseline: decideNaive(facts).pay ? 'pay' : 'refuse' };
  })).filter(Boolean);
  const judged = rows.filter((r) => !r.skipped);
  const count = (list, pick) => list.reduce((m, r) => ((m[pick(r)] = (m[pick(r)] ?? 0) + 1), m), {});
  report.repos.push({
    repo,
    mergedPullRequests: pulls.length,
    newest: pulls[0]?.mergedAt,
    oldest: pulls.at(-1)?.mergedAt,
    pairsChecked: judged.length,
    notIssues: rows.length - judged.length,
    verifierWouldPay: judged.filter((r) => r.verifier === 'pay').length,
    verifierRefuses: judged.filter((r) => r.verifier === 'refuse').length,
    baselineWouldPay: judged.filter((r) => r.baseline === 'pay').length,
    paidByBaselineRefusedByVerifier: judged.filter((r) => r.baseline === 'pay' && r.verifier === 'refuse').length,
    refusalsByFirstFailedCheck: count(judged.filter((r) => r.verifier === 'refuse'), (r) => r.failed[0]),
  });
  report.pairs.push(...rows);
  console.log(JSON.stringify(report.repos.at(-1)));
}
const sum = (k) => report.repos.reduce((n, r) => n + r[k], 0);
report.total = Object.fromEntries(['mergedPullRequests', 'pairsChecked', 'notIssues', 'verifierWouldPay', 'verifierRefuses', 'baselineWouldPay', 'paidByBaselineRefusedByVerifier'].map((k) => [k, sum(k)]));
writeFileSync(`${repoRoot}${opt('out', 'traces/dry-run.json')}`, `${JSON.stringify(report, null, 1)}\n`);
if (opt('store')) writeFileSync(opt('store'), JSON.stringify(store));
console.log(JSON.stringify(report.total));
