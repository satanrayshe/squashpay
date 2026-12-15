// The payout decision. Pure: it reads a Facts object and touches no network,
// so every rule can be tested and replayed from a recorded trace.

import { mentions } from './keywords.js';

/** Bounty status values, as stored by the contract. */
export const STATUS = Object.freeze({ OPEN: 0, PROPOSED: 1, RELEASED: 2, REFUNDED: 3, CANCELLED: 4 });
export const STATUS_NAMES = Object.freeze(['open', 'release pending', 'released', 'refunded', 'cancelled']);

/**
 * @typedef {Object} PrFacts
 * @property {number} number
 * @property {boolean} merged
 * @property {string|null} mergedAt     ISO time
 * @property {string} base              branch the PR was merged into
 * @property {string} author            GitHub login
 * @property {string|null} mergeSha
 * @property {string} title
 * @property {string} body
 * @property {number[]} closes         issues GitHub lists as closed by this pull request (closingIssuesReferences)
 * @property {string|null} revertedBy   evidence of a later revert, or null
 *
 * @typedef {Object} IssueFacts
 * @property {number} number
 * @property {boolean} isPullRequest
 * @property {'open'|'closed'} state
 * @property {string|null} stateReason  'completed', 'not_planned', 'duplicate', ...
 * @property {string[]} assignees
 * @property {string|null} closedAt     ISO time of the close that still stands
 * @property {{pr?: number, commit?: string}|null} closedBy  what GitHub records as the closer; null for a manual close
 *
 * @typedef {Object} BountyFacts
 * @property {number} id
 * @property {number} status
 * @property {number} deadline          unix seconds
 * @property {number} created           unix seconds
 * @property {string} amount            display units, e.g. "25"
 * @property {string} symbol
 * @property {number} [vetoWindow]       seconds
 *
 * @typedef {Object} Facts
 * @property {string} repo              "owner/name"
 * @property {string} defaultBranch
 * @property {PrFacts} pr
 * @property {IssueFacts} issue
 * @property {import('./claims.js').Claim|null} claim
 * @property {string|null} claimProblem
 * @property {boolean} anyClaim           somebody, whoever it is, posted a valid `/claim` on the issue
 * @property {BountyFacts|null} bounty
 * @property {boolean} registered        the claimed address registered itself on-chain for this bounty
 * @property {{ok: boolean, code?: string, detail?: string}|null} recipient
 * @property {number} now               unix seconds
 *
 * @typedef {Object} Check
 * @property {string} id
 * @property {boolean} ok
 * @property {string} detail
 *
 * @typedef {Object} Verdict
 * @property {boolean} pay
 * @property {string} code      'PAY' or the id of the first failed check
 * @property {Check[]} checks   every check, in order
 * @property {string[]} failed  ids of all failed checks
 */

const secs = (iso) => Math.floor(new Date(iso).getTime() / 1000);

/**
 * Decide whether merging `facts.pr` earns the bounty on `facts.issue`.
 * Every check runs, so a refusal lists everything that is wrong at once.
 * @param {Facts} f
 * @returns {Verdict}
 */
export function decide(f) {
  /** @type {Check[]} */
  const checks = [];
  const add = (id, ok, detail) => checks.push({ id, ok: Boolean(ok), detail });
  const { pr, issue, bounty, claim } = f;
  const n = issue.number;

  add('PR_MERGED', pr.merged && pr.mergedAt, pr.merged ? `merged ${pr.mergedAt}` : 'the pull request is not merged');

  add(
    'DEFAULT_BRANCH',
    pr.base === f.defaultBranch,
    pr.base === f.defaultBranch ? `merged into ${pr.base}` : `merged into ${pr.base}, not the default branch ${f.defaultBranch}`,
  );

  const closes = pr.closes.includes(n);
  add('CLOSING_REFERENCE', closes, closes ? `GitHub lists #${n} as closed by this pull request` : `GitHub does not list #${n} as closed by this pull request (a mention is not a closing keyword)`);

  const completed = !issue.isPullRequest && issue.state === 'closed' && issue.stateReason === 'completed';
  add(
    'ISSUE_COMPLETED',
    completed,
    issue.isPullRequest
      ? `#${n} is a pull request, not an issue`
      : issue.state !== 'closed'
        ? `issue #${n} is still open`
        : completed
          ? `issue #${n} is closed as completed`
          : `issue #${n} was closed as ${issue.stateReason ?? 'unknown'}`,
  );

  const by = issue.closedBy;
  const byMerge = by != null && (by.pr === pr.number || (Boolean(by.commit) && by.commit === pr.mergeSha));
  // A maintainer who closes the issue by hand after merging a pull request that GitHub
  // links as closing it has signed the work off; real repositories do this often.
  const byHandAfter = issue.state === 'closed' && !by && pr.merged && pr.closes.includes(issue.number) && Date.parse(issue.closedAt ?? '') >= Date.parse(pr.mergedAt ?? '');
  add(
    'CLOSED_BY_THIS_MERGE',
    byMerge || byHandAfter,
    byMerge
      ? 'GitHub records this pull request as what closed the issue'
      : byHandAfter
        ? 'closed by hand after this merge, with this pull request linked as closing it'
        : issue.state !== 'closed'
        ? 'the issue is not closed'
        : by?.pr
          ? `the issue was closed by pull request #${by.pr}, not this one`
          : by?.commit
            ? `the issue was closed by commit ${by.commit.slice(0, 7)}, not this merge`
            : 'the issue was closed by hand before this merge, or without this pull request linked as closing it',
  );

  add('NOT_REVERTED', !pr.revertedBy, pr.revertedBy ? `reverted: ${pr.revertedBy}` : 'no revert found on the default branch');

  const open = bounty?.status === STATUS.OPEN;
  add(
    'BOUNTY_OPEN',
    open,
    !bounty ? `no bounty is locked for #${n}` : open ? `bounty ${bounty.id} holds ${bounty.amount} ${bounty.symbol}` : `bounty ${bounty.id} is already ${STATUS_NAMES[bounty.status] ?? bounty.status}`,
  );

  const inTime = bounty != null && f.now <= bounty.deadline;
  add(
    'BEFORE_DEADLINE',
    inTime,
    !bounty ? 'no bounty' : inTime ? `deadline ${iso(bounty.deadline)}` : `the bounty expired ${iso(bounty.deadline)}; it refunds to the funder`,
  );

  const afterFunding = bounty != null && pr.mergedAt != null && secs(pr.mergedAt) >= bounty.created;
  add(
    'MERGED_AFTER_FUNDING',
    afterFunding,
    !bounty || !pr.mergedAt ? 'no bounty or merge time' : afterFunding ? 'the bounty was locked before the merge' : `the merge predates the bounty (locked ${iso(bounty.created)})`,
  );

  add(
    'CLAIMED',
    Boolean(claim),
    claim
      ? `@${claim.login} claimed with ${short(claim.address)}`
      : f.claimProblem === 'CLAIMS_CLOSED'
        ? 'nobody is assigned to the issue, and open claims are off'
        : 'no accepted `/claim` comment with a Stellar address',
  );

  const sameAuthor = claim != null && claim.login.toLowerCase() === pr.author.toLowerCase();
  add(
    'AUTHOR_IS_CLAIMANT',
    sameAuthor,
    !claim ? 'no claim to compare' : sameAuthor ? `the author @${pr.author} holds the claim` : `the author is @${pr.author}, but the claim belongs to @${claim.login}`,
  );

  add(
    'REGISTERED_ON_CHAIN',
    Boolean(claim) && f.registered,
    !claim ? 'no claimed address to look up' : f.registered ? `${short(claim.address)} registered itself for this bounty` : `${short(claim.address)} has not registered on-chain for this bounty`,
  );

  add('RECIPIENT_READY', Boolean(f.recipient?.ok), f.recipient ? (f.recipient.detail ?? (f.recipient.ok ? 'the address can receive the token' : f.recipient.code)) : 'no recipient to check');

  const failed = checks.filter((c) => !c.ok).map((c) => c.id);
  return { pay: failed.length === 0, code: failed[0] ?? 'PAY', checks, failed };
}

/**
 * The baseline: when a merged pull request mentions the issue and the bounty
 * is open, pay whatever address was claimed on the issue. This is what a
 * hand-rolled webhook or a "pay on merge" script does.
 * @param {Facts} f
 * @returns {{pay: boolean, code: string}}
 */
export function decideNaive(f) {
  if (!f.pr.merged) return { pay: false, code: 'PR_MERGED' };
  if (!mentions(`${f.pr.title}\n${f.pr.body}`, f.repo).includes(f.issue.number)) return { pay: false, code: 'NO_MENTION' };
  if (f.bounty?.status !== STATUS.OPEN) return { pay: false, code: 'BOUNTY_OPEN' };
  if (!f.anyClaim) return { pay: false, code: 'NO_ADDRESS' };
  return { pay: true, code: 'PAY' };
}

function iso(unix) {
  return new Date(unix * 1000).toISOString().replace('.000Z', 'Z');
}

function short(address) {
  return address ? `${address.slice(0, 4)}...${address.slice(-4)}` : '';
}

