// What the bot does for each GitHub event. Every handler returns a list of
// plain records describing what it did, which the Action writes out as a trace.

import { parseClaim, resolveClaim } from './claims.js';
import { mentions } from './keywords.js';
import * as msg from './messages.js';
import { clock, finalizeWhenDue, gatherFacts, isOurs, ourBounties, releaserAddress, settleBounty } from './settle.js';
import { STATUS, decide, decideNaive } from './verifier.js';

/**
 * @typedef {import('./settle.js').Ctx & {signer: import('./chain.js').Signer, dashboardUrl?: string}} BotCtx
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
  const repo = payload?.repository?.full_name ?? process.env.GITHUB_REPOSITORY;
  if (eventName === 'schedule' || eventName === 'workflow_dispatch') return sweep(ctx, repo);
  const records = await route(ctx, eventName, payload, repo);
  // Scheduled workflows can run late or not at all, so every other event also settles what is due:
  // releases whose veto window has passed and bounties past their deadline.
  if (repo && ctx.signer && !ctx.dryRun) records.push(...(await sweep(ctx, repo, { dueOnly: true })));
  return records;
}

async function route(ctx, eventName, payload, repo) {
  if (eventName === 'issue_comment' && payload.action === 'created') {
    if (payload.issue.pull_request || payload.comment.user?.type === 'Bot') return [];
    const body = payload.comment.body ?? '';
    if (/^[ \t]*\/claim\b/m.test(body)) return onClaim(ctx, repo, payload.issue.number, payload.comment);
    if (/^[ \t]*\/bounty\b/m.test(body)) return syncClaim(ctx, repo, payload.issue.number, { always: true });
    return [];
  }
  if (eventName === 'issues' && payload.action === 'assigned') return syncClaim(ctx, repo, payload.issue.number);
  if ((eventName === 'pull_request_target' || eventName === 'pull_request') && payload.action === 'closed') {
    return payload.pull_request.merged ? onMerge(ctx, repo, payload.pull_request) : [];
  }
  if (eventName === 'push') return onPush(ctx, repo, payload);
  return [];
}

/** `/claim G...`: check the address and say what is still missing. */
export async function onClaim(ctx, repo, issue, comment) {
  const parsed = parseClaim(comment.body);
  if (parsed.kind === 'invalid') {
    await ctx.gh.comment(repo, issue, msg.note(`@${comment.user.login} that claim could not be read: ${parsed.reason}.`, env(ctx), 'claim-invalid'));
    return [{ kind: 'claim-invalid', repo, issue, by: comment.user.login, reason: parsed.reason }];
  }
  return syncClaim(ctx, repo, issue, { by: comment.user.login, always: true });
}

/**
 * Report where the claim on an issue stands: who holds it, and whether their
 * address is registered on-chain and able to receive the token. The bot never
 * registers anyone; only the address owner can.
 * @param {{by?: string, always?: boolean}} [opts]  always: comment even when there is nothing new to say
 */
export async function syncClaim(ctx, repo, issue, opts = {}) {
  const bounties = await ourBounties(ctx, repo, issue);
  if (bounties.length === 0) {
    if (opts.always) await ctx.gh.comment(repo, issue, msg.status({ bounties, infos: [], claim: null, problem: null, notes: [] }, env(ctx)));
    return [{ kind: 'no-bounty', repo, issue }];
  }
  const thread = await ctx.gh.issueThread(repo, issue);
  const { claim, problem } = resolveClaim(thread.comments, thread.assignees, { openClaims: ctx.openClaims });
  const infos = await Promise.all(bounties.map((b) => ctx.chain.tokenInfo(b.token)));
  const records = [];
  const notes = [];

  if (!claim) {
    if (!opts.by && !opts.always) return [];
    if (opts.by) {
      notes.push(
        problem === 'CLAIMS_CLOSED'
          ? `@${opts.by} your address is noted. A maintainer has to assign you this issue before the claim counts.`
          : `@${opts.by} your address is noted, but this issue is assigned to someone else, so the claim is theirs.`,
      );
    }
    records.push({ kind: 'claim-waiting', repo, issue, by: opts.by, problem });
  } else {
    if (opts.by && opts.by.toLowerCase() !== claim.login.toLowerCase()) notes.push(`@${opts.by} the claim on this issue is held by @${claim.login}.`);
    for (const b of bounties) {
      const [registered, ready] = await Promise.all([ctx.chain.isRegistered(b.id, claim.address), ctx.chain.recipientReady(claim.address, b.token)]);
      if (!ready.ok) notes.push(`Heads up @${claim.login}: ${ready.detail}. Fix that before the merge or bounty ${b.id} cannot be paid.`);
      if (registered) {
        notes.push(`Bounty ${b.id}: \`${short(claim.address)}\` is registered on-chain. The funder can no longer withdraw this bounty before its deadline.`);
      } else {
        const link = ctx.dashboardUrl ? ` Do it from the [ledger](${ctx.dashboardUrl}#bounty-${b.id}) with your wallet, or run \`npx github:satanrayshe/squashpay register ${b.id}\`.` : ` Run \`npx github:satanrayshe/squashpay register ${b.id}\`.`;
        notes.push(`Bounty ${b.id}: one step left for @${claim.login}. Register \`${short(claim.address)}\` with the escrow from that address, which proves you control it.${link}`);
      }
      records.push({ kind: registered ? 'claim-registered' : 'claim-unregistered', repo, issue, bounty: b.id, login: claim.login, address: claim.address });
    }
  }
  await ctx.gh.comment(repo, issue, msg.status({ bounties, infos, claim, problem, notes }, env(ctx)));
  return records;
}

/**
 * Commits landed on a branch. On the default branch, every merged pull request
 * they came from is settled. This is the recommended trigger: it runs in the
 * repository's own context for fork and branch pull requests alike, and never
 * on a pull-request event.
 */
export async function onPush(ctx, repo, payload) {
  if (payload.ref !== `refs/heads/${payload.repository?.default_branch}`) return [];
  const pulls = new Map();
  for (const commit of (payload.commits ?? []).slice(-20)) {
    for (const p of await ctx.gh.pullsForCommit(repo, commit.id)) if (p.merged_at) pulls.set(p.number, p);
  }
  const records = [];
  for (const p of pulls.values()) records.push(...(await onMerge(ctx, repo, p)));
  return records;
}

/**
 * A pull request was merged: settle every open bounty on the issues it
 * mentions or that GitHub lists as closed by it (a link made in the sidebar
 * leaves no mention in the text).
 */
export async function onMerge(ctx, repo, pull) {
  const linked = pull.closes ?? (await ctx.gh.closingIssues(repo, pull.number));
  const issues = [...new Set([...linked, ...mentions(`${pull.title}\n${pull.body ?? ''}`, repo)])].filter((n) => n !== pull.number).slice(0, 10);
  const records = [];
  for (const issue of issues) {
    const all = await ourBounties(ctx, repo, issue, [STATUS.OPEN, STATUS.PROPOSED, STATUS.RELEASED]);
    for (const bounty of all) {
      if (bounty.status === STATUS.OPEN) records.push(await settleAndReport(ctx, repo, pull.number, bounty));
      // A bounty already promised or paid to another pull request: record the decision, say nothing.
      else if (bounty.pr !== pull.number) records.push(await settleAndReport({ ...ctx, dryRun: true }, repo, pull.number, bounty));
    }
  }
  return records;
}

async function settleAndReport(ctx, repo, pr, bounty, existingComments) {
  const outcome = await settleBounty(ctx, repo, pr, bounty);
  const record = {
    kind: outcome.tx ? 'paid' : outcome.error ? 'payout-failed' : outcome.proposeTx ? 'proposed' : outcome.verdict.pay ? 'would-pay' : 'refused',
    repo,
    pr,
    issue: bounty.issue,
    bounty: bounty.id,
    code: outcome.verdict.code,
    failed: outcome.verdict.failed,
    proposeTx: outcome.proposeTx?.hash,
    tx: outcome.tx?.hash,
    feeStroops: outcome.tx || outcome.proposeTx ? String(BigInt(outcome.proposeTx?.feeStroops ?? 0) + BigInt(outcome.tx?.feeStroops ?? 0)) : undefined,
    payableAt: outcome.proposeTx ? outcome.bounty.payableAt : undefined,
    to: outcome.proposeTx ? outcome.bounty.payee : undefined,
    error: outcome.error,
    naive: decideNaive(outcome.facts).pay ? 'pay' : 'refuse',
    facts: ctx.trace ? outcome.facts : undefined,
  };
  if (ctx.dryRun) return record;
  const seen = existingComments ?? (await ctx.gh.comments(repo, pr));
  const post = async (body) => {
    const mark = body.slice(body.lastIndexOf('<!--'));
    if (!seen.some((c) => (c.body ?? '').includes(mark))) await ctx.gh.comment(repo, pr, body);
  };
  if (outcome.tx) {
    const info = await ctx.chain.tokenInfo(bounty.token);
    await post(msg.receipt({ bounty: outcome.bounty, info, tx: outcome.tx, login: outcome.facts.claim?.login, verdict: outcome.verdict, issue: bounty.issue }, env(ctx)));
  } else if (outcome.proposeTx && !outcome.error) await post(msg.proposed(outcome, env(ctx)));
  else if (outcome.error) await post(msg.payoutFailed(outcome, env(ctx)));
  else await post(msg.refusal(outcome, env(ctx)));
  return record;
}

/**
 * Go through every bounty this bot's releaser controls in `repo`: finalize
 * releases whose veto window has passed, refund the expired, and settle merges
 * that an event missed or that were refused for something since fixed.
 * `dueOnly` does the first two and skips the search for missed merges.
 */
export async function sweep(ctx, repo, opts = {}) {
  const now = await clock(ctx);
  const releaser = releaserAddress(ctx);
  const mine = (await ctx.chain.all()).filter((b) => (b.status === STATUS.OPEN || b.status === STATUS.PROPOSED) && b.repo.toLowerCase() === repo.toLowerCase() && isOurs(ctx, b));
  const records = [];
  for (const bounty of mine) {
    const base = { repo, issue: bounty.issue, bounty: bounty.id };
    if (bounty.status === STATUS.PROPOSED) {
      // Look again before the money moves: a revert inside the veto window changes the answer.
      const facts = await gatherFacts(ctx, repo, bounty.pr, bounty.issue, { ...bounty, status: STATUS.OPEN });
      let verdict = decide(facts);
      // The proposal on-chain must be the one this bot would make: same pull request facts, same payee.
      // Anything else was proposed by someone else holding the key, and is withdrawn.
      if (verdict.pay && bounty.payee !== facts.claim?.address) {
        const check = { id: 'PAYEE_IS_CLAIMANT', ok: false, detail: `the release was proposed to ${bounty.payee}, which is not the address claimed on the issue` };
        verdict = { pay: false, code: check.id, checks: [...verdict.checks, check], failed: [check.id] };
      }
      const record = { ...base, pr: bounty.pr, code: verdict.code, failed: verdict.failed, naive: decideNaive(facts).pay ? 'pay' : 'refuse', facts: ctx.trace ? facts : undefined };
      if (!verdict.pay) {
        const canVeto = bounty.funder === releaser;
        if (ctx.dryRun) records.push({ kind: 'would-withdraw', ...record });
        else {
          const tx = canVeto ? await ctx.chain.veto(ctx.signer, bounty.id, { as: ctx.as }) : null;
          const seen = await ctx.gh.comments(repo, bounty.pr);
          const body = msg.withdrawn({ bounty, verdict, tx, issue: bounty.issue }, env(ctx));
          if (!seen.some((c) => (c.body ?? '').includes(body.slice(body.lastIndexOf('<!--'))))) await ctx.gh.comment(repo, bounty.pr, body);
          records.push({ kind: canVeto ? 'withdrawn' : 'veto-advised', ...record, tx: tx?.hash });
        }
      } else if (now < bounty.payableAt) {
        if (!opts.dueOnly) records.push({ kind: 'veto-window', ...record, payableAt: bounty.payableAt });
      } else if (ctx.dryRun) {
        records.push({ kind: 'would-finalize', ...record });
      } else {
        const tx = await finalizeWhenDue(ctx, bounty);
        if (!tx) continue;
        const info = await ctx.chain.tokenInfo(bounty.token);
        await ctx.gh.comment(repo, bounty.pr, msg.receipt({ bounty: await ctx.chain.get(bounty.id), info, tx, login: facts.claim?.login, issue: bounty.issue }, env(ctx)));
        records.push({ kind: 'paid', ...record, tx: tx.hash, feeStroops: tx.feeStroops, to: bounty.payee });
      }
      continue;
    }
    if (now > bounty.deadline) {
      if (ctx.dryRun) {
        records.push({ kind: 'would-refund', ...base });
        continue;
      }
      const tx = await ctx.chain.refund(ctx.signer, bounty.id);
      const info = await ctx.chain.tokenInfo(bounty.token);
      await ctx.gh.comment(repo, bounty.issue, msg.refunded(bounty, info, tx, env(ctx)));
      records.push({ kind: 'refunded', ...base, tx: tx.hash, feeStroops: tx.feeStroops });
      continue;
    }
    if (opts.dueOnly) continue;
    const thread = await ctx.gh.issueThread(repo, bounty.issue);
    if (thread.state !== 'closed' || thread.mergedReferrers.length === 0) {
      records.push({ kind: 'waiting', ...base });
      continue;
    }
    let current = bounty;
    for (const pr of thread.mergedReferrers) {
      if (current.status !== STATUS.OPEN) break;
      const seen = ctx.dryRun ? [] : await ctx.gh.comments(repo, pr);
      // A release proposed for this pull request before and no longer pending was vetoed: leave it alone.
      if (seen.some((c) => (c.body ?? '').includes(msg.marker('proposed', bounty.id, pr)))) {
        records.push({ kind: 'vetoed-earlier', ...base, pr });
        continue;
      }
      records.push(await settleAndReport(ctx, repo, pr, current, seen));
      current = await ctx.chain.get(bounty.id);
    }
  }
  return records;
}
