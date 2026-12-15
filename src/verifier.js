// The payout decision. Pure: it reads a Facts object and touches no network,
// so every rule can be tested and replayed from a recorded trace.

import { closingRefs, mentions } from './keywords.js';

/** How long after a merge GitHub may take to close the linked issue. */
export const CLOSE_WINDOW_SECONDS = 300;
/** Bounty status values, as stored by the contract. */
export const STATUS = Object.freeze({ OPEN: 0, RELEASED: 1, REFUNDED: 2, CANCELLED: 3 });
export const STATUS_NAMES = Object.freeze(['open', 'released', 'refunded', 'cancelled']);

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
 * @property {string|null} revertedBy   evidence of a later revert, or null
 *
 * @typedef {Object} IssueFacts
 * @property {number} number
 * @property {boolean} isPullRequest
 * @property {'open'|'closed'} state
 * @property {string|null} stateReason  'completed', 'not_planned', 'duplicate', ...
 * @property {string[]} assignees
 * @property {string|null} closedAt     ISO time of the close that still stands
 *
 * @typedef {Object} BountyFacts
 * @property {number} id
 * @property {number} status
 * @property {number} deadline          unix seconds
 * @property {number} created           unix seconds
 * @property {string|null} assignee     Stellar address assigned on-chain
 * @property {string} amount            display units, e.g. "25"
 * @property {string} symbol
 *
 * @typedef {Object} Facts
 * @property {string} repo              "owner/name"
 * @property {string} defaultBranch
 * @property {PrFacts} pr
 * @property {IssueFacts} issue
 * @property {import('./claims.js').Claim|null} claim
 * @property {string|null} claimProblem
 * @property {BountyFacts|null} bounty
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

  const closes = closingRefs(`${pr.title}\n${pr.body}`, f.repo).includes(n);
  add('CLOSING_KEYWORD', closes, closes ? `the description closes #${n}` : `the description mentions #${n} at most; it has no closing keyword for it`);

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

  let byMerge = false;
  let byMergeDetail = 'no close time to compare';
  if (pr.mergedAt && issue.closedAt) {
    const gap = secs(issue.closedAt) - secs(pr.mergedAt);
    byMerge = gap >= -5 && gap <= CLOSE_WINDOW_SECONDS;
    byMergeDetail = byMerge
      ? `the issue closed ${Math.max(gap, 0)}s after this merge`
      : gap < 0
        ? `the issue was already closed ${describe(-gap)} before this merge`
        : `the issue closed ${describe(gap)} after this merge, so something else closed it`;
  }
  add('CLOSED_BY_THIS_MERGE', byMerge, byMergeDetail);

  add('NOT_REVERTED', !pr.revertedBy, pr.revertedBy ? `reverted: ${pr.revertedBy}` : 'no revert found on the default branch');

  const open = bounty?.status === STATUS.OPEN;
  add(
    'BOUNTY_OPEN',
    open,
    !bounty ? `no bounty is locked for #${n}` : open ? `bounty ${bounty.id} holds ${bounty.amount} ${bounty.symbol}` : `bounty ${bounty.id} is already ${STATUS_NAMES[bounty.status] ?? bounty.status}`,
  );

  const inTime = Boolean(bounty) && f.now <= bounty.deadline;
  add(
    'BEFORE_DEADLINE',
    inTime,
    !bounty ? 'no bounty' : inTime ? `deadline ${iso(bounty.deadline)}` : `the bounty expired ${iso(bounty.deadline)}; it refunds to the funder`,
  );

  const afterFunding = Boolean(bounty) && Boolean(pr.mergedAt) && secs(pr.mergedAt) >= bounty.created;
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

  const sameAuthor = Boolean(claim) && claim.login.toLowerCase() === pr.author.toLowerCase();
  add(
    'AUTHOR_IS_CLAIMANT',
    sameAuthor,
    !claim ? 'no claim to compare' : sameAuthor ? `the author @${pr.author} holds the claim` : `the author is @${pr.author}, but the claim belongs to @${claim.login}`,
  );

  const assigned = Boolean(bounty?.assignee);
  add('ASSIGNED_ON_CHAIN', assigned, assigned ? `escrow is bound to ${short(bounty.assignee)}` : 'the escrow has no assignee yet');

  const sameAddress = assigned && Boolean(claim) && bounty.assignee === claim.address;
  add(
    'ADDRESS_MATCHES',
    sameAddress,
    !assigned || !claim ? 'nothing to compare' : sameAddress ? 'the on-chain assignee is the claimed address' : `the escrow pays ${short(bounty.assignee)}, the claim says ${short(claim.address)}`,
  );

  add('RECIPIENT_READY', Boolean(f.recipient?.ok), f.recipient ? (f.recipient.detail ?? (f.recipient.ok ? 'the address can receive the token' : f.recipient.code)) : 'no recipient to check');

  const failed = checks.filter((c) => !c.ok).map((c) => c.id);
  return { pay: failed.length === 0, code: failed[0] ?? 'PAY', checks, failed };
}

/**
 * The baseline: pay whenever a merged pull request mentions the issue and an
 * open bounty exists. This is what a hand-rolled webhook or a "pay on merge"
 * script does.
 * @param {Facts} f
 * @returns {{pay: boolean, code: string}}
 */
export function decideNaive(f) {
  if (!f.pr.merged) return { pay: false, code: 'PR_MERGED' };
  if (!mentions(`${f.pr.title}\n${f.pr.body}`, f.repo).includes(f.issue.number)) return { pay: false, code: 'NO_MENTION' };
  if (f.bounty?.status !== STATUS.OPEN) return { pay: false, code: 'BOUNTY_OPEN' };
  return { pay: true, code: 'PAY' };
}

function iso(unix) {
  return new Date(unix * 1000).toISOString().replace('.000Z', 'Z');
}

function short(address) {
  return address ? `${address.slice(0, 4)}...${address.slice(-4)}` : '';
}

function describe(seconds) {
  if (seconds < 120) return `${seconds}s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`;
  if (seconds < 172800) return `${Math.round(seconds / 3600)} h`;
  return `${Math.round(seconds / 86400)} days`;
}
