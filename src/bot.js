// What the bot does for each GitHub event. Every handler returns a list of
// plain records describing what it did, which the Action writes out as a trace.

import { parseClaim, resolveClaim } from './claims.js';
import { mentions } from './keywords.js';
import * as msg from './messages.js';
import { ourOpenBounties, settleBounty } from './settle.js';
import { STATUS } from './verifier.js';

/**
 * @typedef {import('./settle.js').Ctx & {releaser: import('./chain.js').Signer, dashboardUrl?: string, log?: (line: string) => void}} BotCtx
 */

const env = (ctx) => ({ chain: ctx.chain, dashboardUrl: ctx.dashboardUrl });
const short = (a) => `${a.slice(0, 6)}...${a.slice(-6)}`;

/**
 * Route one webhook payload.
 * @param {BotCtx} ctx
 * @param {string} eventName  GITHUB_EVENT_NAME
 * @param {any} payload
 */
export async function handleEvent(ctx, eventName, payload) {
  const repo = payload?.repository?.full_name;
  if (eventName === 'issue_comment' && payload.action === 'created') {
    if (payload.issue.pull_request || payload.comment.user?.type === 'Bot') return [];
    const body = payload.comment.body ?? '';
    if (/^[ \t]*\/claim\b/m.test(body)) return onClaim(ctx, repo, payload.issue.number, payload.comment);
    if (/^[ \t]*\/bounty\b/m.test(body)) return onStatus(ctx, repo, payload.issue.number);
    return [];
  }
  if (eventName === 'issues' && payload.action === 'assigned') return syncClaim(ctx, repo, payload.issue.number, { quietIfNothing: true });
  if ((eventName === 'pull_request_target' || eventName === 'pull_request') && payload.action === 'closed') {
    return payload.pull_request.merged ? onMerge(ctx, repo, payload.pull_request) : [];
  }
  if (eventName === 'schedule' || eventName === 'workflow_dispatch') return sweep(ctx, repo ?? process.env.GITHUB_REPOSITORY);
  return [];
}

/** `/bounty`: show what is locked for the issue and how to earn it. */
export async function onStatus(ctx, repo, issue) {
  const bounties = await ourOpenBounties(ctx, repo, issue);
  const infos = await Promise.all(bounties.map((b) => ctx.chain.tokenInfo(b.token)));
  const thread = await ctx.gh.issueThread(repo, issue);
  const { claim, problem } = resolveClaim(thread.comments, thread.assignees, { openClaims: ctx.openClaims });
  await ctx.gh.comment(repo, issue, msg.status({ bounties, infos, claim, problem, notes: [] }, env(ctx)));
  return [{ kind: 'status', repo, issue, bounties: bounties.map((b) => b.id) }];
}

/** `/claim G...`: validate the address and bind it where the bounty allows. */
export async function onClaim(ctx, repo, issue, comment) {
  const parsed = parseClaim(comment.body);
  if (parsed.kind === 'invalid') {
    await ctx.gh.comment(repo, issue, msg.note(`@${comment.user.login} that claim could not be read: ${parsed.reason}.`, env(ctx), 'claim-invalid'));
    return [{ kind: 'claim-invalid', repo, issue, by: comment.user.login, reason: parsed.reason }];
  }
  return syncClaim(ctx, repo, issue, { by: comment.user.login });
}

/**
 * Bring the on-chain assignment in line with the claim the issue thread shows.
 * Runs after a `/claim` comment, after a maintainer assigns the issue, and in
 * every sweep.
 */
export async function syncClaim(ctx, repo, issue, opts = {}) {
  const bounties = await ourOpenBounties(ctx, repo, issue);
  if (bounties.length === 0) {
    if (opts.by) await ctx.gh.comment(repo, issue, msg.note(`@${opts.by} there is no open bounty on this issue, so there is nothing to claim yet.`, env(ctx), 'claim-nobounty'));
    return [{ kind: 'claim-nobounty', repo, issue }];
  }
  const thread = await ctx.gh.issueThread(repo, issue);
  const { claim, problem } = resolveClaim(thread.comments, thread.assignees, { openClaims: ctx.openClaims });
  const infos = await Promise.all(bounties.map((b) => ctx.chain.tokenInfo(b.token)));
  const records = [];
  const notes = [];

  if (!claim) {
    if (opts.quietIfNothing || opts.quiet) return [];
    if (problem === 'CLAIMS_CLOSED') notes.push(`@${opts.by} your address is noted. A maintainer has to assign you this issue before the claim counts.`);
    else notes.push(`@${opts.by} your address is noted, but this issue is assigned to someone else, so the claim is theirs.`);
    records.push({ kind: 'claim-waiting', repo, issue, by: opts.by, problem });
  } else {
    if (opts.by && opts.by.toLowerCase() !== claim.login.toLowerCase()) {
      notes.push(`@${opts.by} the claim on this issue is held by @${claim.login}.`);
    }
    for (const [i, b] of bounties.entries()) {
      const ready = await ctx.chain.recipientReady(claim.address, b.token);
      if (!ready.ok) notes.push(`Heads up @${claim.login}: ${ready.detail}. Fix that before the merge or bounty ${b.id} cannot be paid.`);
      if (b.assignee === claim.address) {
        records.push({ kind: 'claim-bound', repo, issue, bounty: b.id, login: claim.login, address: claim.address });
      } else if (b.assignee) {
        notes.push(`Bounty ${b.id} is bound on-chain to \`${short(b.assignee)}\`. Only that address can release it (dashboard, "Give up claim").`);
        records.push({ kind: 'claim-conflict', repo, issue, bounty: b.id });
      } else if (b.autoAssign && !ctx.dryRun) {
        const tx = await ctx.chain.assign(ctx.releaser, b.id, claim.address);
        bounties[i] = await ctx.chain.get(b.id);
        notes.push(`Bounty ${b.id} is now bound on-chain to @${claim.login} at \`${short(claim.address)}\` ([transaction](${ctx.chain.txUrl(tx.hash)})). The funder can no longer withdraw it before the deadline.`);
        records.push({ kind: 'claim-assigned', repo, issue, bounty: b.id, login: claim.login, address: claim.address, tx: tx.hash });
      } else {
        const link = ctx.dashboardUrl ? ` ([approve in the dashboard](${ctx.dashboardUrl}#bounty-${b.id}))` : '';
        notes.push(`Bounty ${b.id} waits for its funder \`${short(b.funder)}\` to approve @${claim.login} on-chain${link}. The CI key cannot do this, by design.`);
        records.push({ kind: 'claim-pending', repo, issue, bounty: b.id, login: claim.login, address: claim.address });
      }
    }
  }
  if (!opts.quiet) await ctx.gh.comment(repo, issue, msg.status({ bounties, infos, claim, problem, notes }, env(ctx)));
  return records;
}

/** A pull request was merged: settle every bounty on the issues it mentions. */
export async function onMerge(ctx, repo, pull) {
  const issues = mentions(`${pull.title}\n${pull.body ?? ''}`, repo).filter((n) => n !== pull.number).slice(0, 10);
  const records = [];
  for (const issue of issues) {
    for (const bounty of await ourOpenBounties(ctx, repo, issue)) {
      records.push(await settleAndReport(ctx, repo, pull.number, bounty));
    }
  }
  return records;
}

async function settleAndReport(ctx, repo, pr, bounty, existingComments) {
  const outcome = await settleBounty(ctx, repo, pr, bounty);
  const record = {
    kind: outcome.tx ? 'paid' : outcome.error ? 'payout-failed' : 'refused',
    repo,
    pr,
    issue: bounty.issue,
    bounty: bounty.id,
    code: outcome.verdict.code,
    failed: outcome.verdict.failed,
    tx: outcome.tx?.hash,
    feeStroops: outcome.tx?.feeStroops,
    to: outcome.tx ? outcome.bounty.assignee : undefined,
  };
  if (ctx.dryRun) return record;
  const body = outcome.tx ? msg.receipt(outcome, env(ctx)) : outcome.verdict.pay ? msg.payoutFailed(outcome, env(ctx)) : msg.refusal(outcome, env(ctx));
  const mark = body.slice(body.lastIndexOf('<!--'));
  const seen = existingComments ?? (await ctx.gh.comments(repo, pr));
  if (!seen.some((c) => (c.body ?? '').includes(mark))) await ctx.gh.comment(repo, pr, body);
  return record;
}

/**
 * Go through every open bounty this key controls in `repo`: refund the expired
 * ones, bind new claims, and pay merges that an event missed.
 */
export async function sweep(ctx, repo) {
  const now = ctx.now ? ctx.now() : Math.floor(Date.now() / 1000);
  const mine = (await ctx.chain.all()).filter(
    (b) => b.status === STATUS.OPEN && b.repo.toLowerCase() === repo.toLowerCase() && b.releaser === ctx.releaser.publicKey,
  );
  const records = [];
  for (const bounty of mine) {
    if (now > bounty.deadline) {
      if (ctx.dryRun) {
        records.push({ kind: 'would-refund', repo, issue: bounty.issue, bounty: bounty.id });
        continue;
      }
      const tx = await ctx.chain.refund(ctx.releaser, bounty.id);
      const info = await ctx.chain.tokenInfo(bounty.token);
      await ctx.gh.comment(repo, bounty.issue, msg.refunded(bounty, info, tx, env(ctx)));
      records.push({ kind: 'refunded', repo, issue: bounty.issue, bounty: bounty.id, tx: tx.hash, feeStroops: tx.feeStroops });
      continue;
    }
    const thread = await ctx.gh.issueThread(repo, bounty.issue);
    if (!bounty.assignee && bounty.autoAssign) {
      records.push(...(await syncClaim(ctx, repo, bounty.issue, { quiet: true })));
    }
    if (thread.state !== 'closed') {
      records.push({ kind: 'waiting', repo, issue: bounty.issue, bounty: bounty.id });
      continue;
    }
    let current = await ctx.chain.get(bounty.id);
    const candidates = [...new Set(thread.mergedReferrers)];
    if (candidates.length === 0) records.push({ kind: 'waiting', repo, issue: bounty.issue, bounty: bounty.id, note: 'issue closed without a merged pull request' });
    for (const pr of candidates) {
      if (current.status !== STATUS.OPEN) break;
      const seen = ctx.dryRun ? [] : await ctx.gh.comments(repo, pr);
      records.push(await settleAndReport(ctx, repo, pr, current, seen));
      current = await ctx.chain.get(bounty.id);
    }
  }
  return records;
}
