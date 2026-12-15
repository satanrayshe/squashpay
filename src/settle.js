// Gathers the facts for one (pull request, issue, bounty) and acts on the
// verdict. This is the only place where a payout is sent.

import { fromUnits } from './chain.js';
import { resolveClaim } from './claims.js';
import { closingRefs } from './keywords.js';
import { STATUS, decide } from './verifier.js';

/**
 * @typedef {Object} Ctx
 * @property {ReturnType<import('./github.js').makeGitHub>} gh
 * @property {ReturnType<import('./chain.js').makeChain>} chain
 * @property {import('./chain.js').Signer} [releaser]   absent in dry runs
 * @property {boolean} [openClaims]
 * @property {boolean} [dryRun]     decide but never send a transaction
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => number|Promise<number>} [now]   unix seconds; defaults to the latest ledger's close time
 */

/** The time to judge deadlines by: the ledger's own clock unless a test overrides it. */
export const clock = async (ctx) => (ctx.now ? ctx.now() : ctx.chain.now());

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * @param {Ctx} ctx
 * @param {import('./chain.js').Bounty|null} bounty
 * @returns {Promise<import('./verifier.js').Facts>}
 */
export async function gatherFacts(ctx, repo, prNumber, issueNumber, bounty) {
  const g = await ctx.gh.pairFacts(repo, prNumber, issueNumber);
  const { claim, problem } = resolveClaim(g.comments, g.issue.assignees, { openClaims: ctx.openClaims });
  const info = bounty ? await ctx.chain.tokenInfo(bounty.token) : null;
  const target = bounty?.assignee ?? claim?.address ?? null;
  const recipient = bounty && target ? await ctx.chain.recipientReady(target, bounty.token) : null;
  return {
    repo: g.repo,
    defaultBranch: g.defaultBranch,
    pr: g.pr,
    issue: g.issue,
    claim,
    claimProblem: problem,
    bounty: bounty
      ? {
          id: bounty.id,
          status: bounty.status,
          deadline: bounty.deadline,
          created: bounty.created,
          assignee: bounty.assignee,
          amount: fromUnits(bounty.amount, info.decimals),
          symbol: info.symbol,
        }
      : null,
    recipient,
    now: await clock(ctx),
  };
}

/**
 * @typedef {Object} Outcome
 * @property {number} pr
 * @property {number} issue
 * @property {import('./chain.js').Bounty} bounty
 * @property {import('./verifier.js').Facts} facts
 * @property {import('./verifier.js').Verdict} verdict
 * @property {import('./chain.js').TxResult} [tx]        the payout, when one was sent
 * @property {import('./chain.js').TxResult} [assignTx]  auto-assign, when one was needed
 * @property {string} [error]                            payout was approved but the transaction failed
 */

/**
 * Verify one merged pull request against one bounty and pay if every check
 * passes.
 * @param {Ctx} ctx
 * @param {import('./chain.js').Bounty} bounty
 * @returns {Promise<Outcome>}
 */
export async function settleBounty(ctx, repo, prNumber, bounty) {
  const wait = ctx.sleep ?? sleep;
  let facts = await gatherFacts(ctx, repo, prNumber, bounty.issue, bounty);
  let verdict = decide(facts);

  // GitHub closes the linked issue a moment after the merge event fires.
  for (let i = 0; i < 6 && closePending(facts, verdict); i += 1) {
    await wait(5000);
    facts = await gatherFacts(ctx, repo, prNumber, bounty.issue, bounty);
    verdict = decide(facts);
  }

  /** @type {Outcome} */
  const outcome = { pr: prNumber, issue: bounty.issue, bounty, facts, verdict };
  if (ctx.dryRun || !ctx.releaser) return outcome;

  // An auto-assign bounty lets the releaser bind the claimed address itself.
  const onlyAssignmentMissing = verdict.failed.length > 0 && verdict.failed.every((id) => id === 'ASSIGNED_ON_CHAIN' || id === 'ADDRESS_MATCHES');
  if (onlyAssignmentMissing && bounty.autoAssign && !bounty.assignee && facts.claim) {
    outcome.assignTx = await ctx.chain.assign(ctx.releaser, bounty.id, facts.claim.address);
    outcome.bounty = await ctx.chain.get(bounty.id);
    outcome.facts = await gatherFacts(ctx, repo, prNumber, bounty.issue, outcome.bounty);
    outcome.verdict = decide(outcome.facts);
  }

  if (outcome.verdict.pay) {
    try {
      outcome.tx = await ctx.chain.release(ctx.releaser, bounty.id, prNumber);
    } catch (err) {
      outcome.error = err?.message ?? String(err);
    }
  }
  return outcome;
}

function closePending(facts, verdict) {
  if (!facts.pr.merged || facts.issue.state !== 'open') return false;
  if (!closingRefs(`${facts.pr.title}\n${facts.pr.body}`, facts.repo).includes(facts.issue.number)) return false;
  const age = facts.now - Math.floor(new Date(facts.pr.mergedAt).getTime() / 1000);
  return age < 120 && verdict.failed.every((id) => id === 'ISSUE_COMPLETED' || id === 'CLOSED_BY_THIS_MERGE');
}

/** Open bounties on `repo#issue` that this releaser key controls. */
export async function ourOpenBounties(ctx, repo, issue) {
  const all = await ctx.chain.forIssue(repo, issue);
  return all.filter((b) => b.status === STATUS.OPEN && (!ctx.releaser || b.releaser === ctx.releaser.publicKey));
}
