// Gathers the facts for one (pull request, issue, bounty) and acts on the
// verdict. This is the only place where a release is proposed.

import { fromUnits } from './chain.js';
import { parseClaim, resolveClaim } from './claims.js';
import { STATUS, decide } from './verifier.js';

/**
 * @typedef {Object} Ctx
 * @property {ReturnType<import('./github.js').makeGitHub>} gh
 * @property {ReturnType<import('./chain.js').makeChain>} chain
 * @property {import('./chain.js').Signer} [signer]       the CI key: pays fees and signs; absent in dry runs
 * @property {import('./chain.js').Authorizer} [as]       set when the releaser is a treasury account the CI key signs for
 * @property {boolean} [openClaims]
 * @property {boolean} [dryRun]       decide but never send a transaction
 * @property {boolean} [trace]        keep the facts behind each decision in the returned records
 * @property {number} [maxWait]       longest veto window (seconds) to wait out inside one run; default 90
 * @property {(ms: number) => Promise<void>} [sleep]
 * @property {() => number|Promise<number>} [now]   unix seconds; defaults to the latest ledger's close time
 */

/** The time to judge deadlines by: the ledger's own clock unless a test overrides it. */
export const clock = async (ctx) => (ctx.now ? ctx.now() : ctx.chain.now());
/** The address bounties must name as releaser for this bot to act on them. */
export const releaserAddress = (ctx) => ctx.as?.address ?? ctx.signer?.publicKey ?? null;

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
  const bountyFacts = bounty && info ? { id: bounty.id, status: bounty.status, deadline: bounty.deadline, created: bounty.created, vetoWindow: bounty.vetoWindow, amount: fromUnits(bounty.amount, info.decimals), symbol: info.symbol } : null;
  const [recipient, registered] = bounty && claim ? await Promise.all([ctx.chain.recipientReady(claim.address, bounty.token), ctx.chain.isRegistered(bounty.id, claim.address)]) : [null, false];
  return {
    repo: g.repo,
    defaultBranch: g.defaultBranch,
    pr: g.pr,
    issue: g.issue,
    claim,
    claimProblem: problem,
    anyClaim: g.comments.some((c) => !c.bot && parseClaim(c.body).kind === 'claim'),
    bounty: bountyFacts,
    registered,
    recipient,
    now: await clock(ctx),
  };
}

/**
 * @typedef {Object} Outcome
 * @property {number} pr
 * @property {number} issue
 * @property {import('./chain.js').Bounty} bounty        as it is after this call
 * @property {import('./verifier.js').Facts} facts
 * @property {import('./verifier.js').Verdict} verdict
 * @property {import('./chain.js').TxResult} [proposeTx] the release proposal, when one was sent
 * @property {import('./chain.js').TxResult} [tx]        the payout, when the veto window was short enough to wait out
 * @property {string} [error]                            the verdict was pay, but a transaction failed
 */

/**
 * Verify one merged pull request against one open bounty. If every check
 * passes, propose the release, and finalize it too when the veto window is
 * short enough to wait for.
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
  if (ctx.dryRun || !ctx.signer || !verdict.pay) return outcome;

  if (!facts.claim) return outcome;
  try {
    outcome.proposeTx = await ctx.chain.propose(ctx.signer, bounty.id, facts.claim.address, prNumber, { as: ctx.as });
    outcome.bounty = await ctx.chain.get(bounty.id);
    if (bounty.vetoWindow <= (ctx.maxWait ?? 90)) outcome.tx = await finalizeWhenDue(ctx, outcome.bounty);
    if (outcome.tx) outcome.bounty = await ctx.chain.get(bounty.id);
  } catch (err) {
    outcome.error = err instanceof Error ? err.message : String(err);
  }
  return outcome;
}

/** Wait for the end of a short veto window, then finalize. Resolves undefined if the release was vetoed meanwhile. */
export async function finalizeWhenDue(ctx, bounty) {
  const wait = ctx.sleep ?? sleep;
  for (let i = 0; i < 120 && (await clock(ctx)) < bounty.payableAt; i += 1) await wait(2000);
  const current = await ctx.chain.get(bounty.id);
  if (current.status !== STATUS.PROPOSED) return undefined;
  return ctx.chain.finalize(ctx.signer, bounty.id);
}

function closePending(facts, verdict) {
  if (!facts.pr.merged || facts.issue.state !== 'open' || !facts.pr.closes.includes(facts.issue.number)) return false;
  const age = facts.now - Math.floor(new Date(facts.pr.mergedAt).getTime() / 1000);
  return age < 120 && verdict.failed.every((id) => id === 'ISSUE_COMPLETED' || id === 'CLOSED_BY_THIS_MERGE');
}

/**
 * Whether a bounty is this bot's to act on: it names the bot's releaser and,
 * when that releaser is a treasury, the treasury also funded it. Anyone can
 * create a bounty that names somebody else's treasury as releaser; the bot
 * neither advertises nor settles those.
 */
export function isOurs(ctx, bounty) {
  const releaser = releaserAddress(ctx);
  if (!releaser) return true;
  return bounty.releaser === releaser && (!ctx.as || bounty.funder === releaser);
}

/** Bounties on `repo#issue` in one of `statuses` that are this bot's to act on. */
export async function ourBounties(ctx, repo, issue, /** @type {number[]} */ statuses = [STATUS.OPEN]) {
  const all = await ctx.chain.forIssue(repo, issue);
  return all.filter((b) => statuses.includes(b.status) && isOurs(ctx, b));
}
