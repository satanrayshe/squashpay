// Markdown for the comments the bot leaves on issues and pull requests.

import { fromUnits } from './chain.js';

export const BRAND = 'Squashpay';
const MARK = 'squashpay';

export const marker = (...parts) => `<!-- ${MARK}:${parts.join(':')} -->`;
const short = (a) => `${a.slice(0, 6)}...${a.slice(-6)}`;
const when = (unix) => `${new Date(unix * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const txLink = (env, tx) => `[\`${tx.hash.slice(0, 12)}...\`](${env.chain.txUrl(tx.hash)})`;

/** What each failed check means for the person reading the refusal. */
const ADVICE = {
  PAYEE_IS_CLAIMANT: 'This bot did not make that proposal. Check who holds the CI key and replace it (`treasury revoke`, then `treasury allow-ci` with a new key).',
  PR_MERGED: 'Nothing is paid until the pull request is merged.',
  DEFAULT_BRANCH: 'Bounties pay for work that lands on the default branch.',
  CLOSING_REFERENCE: 'Put a closing keyword such as `Closes #N` in the pull request description before it merges.',
  ISSUE_COMPLETED: 'The issue has to be closed as completed.',
  CLOSED_BY_THIS_MERGE: 'Only the merge that closed the issue earns its bounty.',
  NOT_REVERTED: 'The change was reverted, so the bounty stays locked for the next fix.',
  BOUNTY_OPEN: 'There is no open bounty to pay from.',
  BEFORE_DEADLINE: 'The bounty ran past its deadline and returns to the funder.',
  MERGED_AFTER_FUNDING: 'Work merged before the bounty existed is not covered by it.',
  CLAIMED: 'The contributor needs to comment `/claim G...` on the issue with their Stellar address.',
  AUTHOR_IS_CLAIMANT: 'Only the contributor who holds the claim can be paid for it.',
  REGISTERED_ON_CHAIN: 'The contributor has to register that address with the escrow from their own wallet, which proves they control it. The next sweep pays once that is done.',
  RECIPIENT_READY: 'Once the address can receive the token, the next sweep pays.',
};

const checksBlock = (verdict) => [`<details><summary>${verdict.checks.length} checks passed</summary>`, '', ...verdict.checks.map((c) => `- \`${c.id}\` ${c.detail}`), '', '</details>'];

/**
 * Release proposed; the veto window is running.
 * @param {import('./settle.js').Outcome} o
 * @param {{chain: any, dashboardUrl?: string}} env
 */
export function proposed(o, env) {
  const b = o.facts.bounty;
  const claim = o.facts.claim;
  if (!b || !claim) throw new Error('a proposal needs a bounty and a claim');
  return [
    `### Bounty release proposed: ${b.amount} ${b.symbol} to @${claim.login}`,
    '',
    `This merge passed all ${o.verdict.checks.length} checks, so the release of bounty ${b.id} is proposed on-chain (${txLink(env, o.proposeTx)}).`,
    '',
    `**It pays out after ${when(o.bounty.payableAt)}** unless the funder vetoes it before then. After that time anyone can finalize it, including @${claim.login}${env.dashboardUrl ? ` from the [ledger](${env.dashboardUrl}#bounty-${b.id})` : ''}; the next scheduled sweep does it automatically.`,
    '',
    ...checksBlock(o.verdict),
    '',
    footer(env),
    marker('proposed', b.id, o.pr),
  ].join('\n');
}

/**
 * The money has moved.
 * @param {{bounty: import('./chain.js').Bounty, info: any, tx: import('./chain.js').TxResult, login?: string, verdict?: any, issue: number}} p
 */
export function receipt(p, env) {
  const amount = `${fromUnits(p.bounty.amount, p.info.decimals)} ${p.info.symbol}`;
  return [
    `### Bounty paid: ${amount}${p.login ? ` to @${p.login}` : ''}`,
    '',
    '| | |',
    '|---|---|',
    `| Transaction | ${txLink(env, p.tx)} |`,
    `| Recipient | [\`${short(p.bounty.payee)}\`](${env.chain.accountUrl(p.bounty.payee)}) |`,
    `| For | #${p.issue}, closed by this pull request |`,
    `| Escrow | bounty ${p.bounty.id} on [\`${short(env.chain.contractId)}\`](${env.chain.contractUrl()}) |`,
    `| Network fee | ${fromUnits(p.tx.feeStroops, 7)} XLM, paid by the bot |`,
    '',
    ...(p.verdict ? [...checksBlock(p.verdict), ''] : []),
    footer(env),
    marker('paid', p.bounty.id),
  ].join('\n');
}

/** @param {import('./settle.js').Outcome} o */
export function refusal(o, env) {
  const b = o.facts.bounty;
  if (!b) throw new Error('a refusal needs a bounty');
  const failed = o.verdict.checks.filter((c) => !c.ok);
  return [
    `### Bounty not paid for this merge`,
    '',
    `Bounty ${b.id} (${b.amount} ${b.symbol}) on #${o.issue} stays locked. ${failed.length} of ${o.verdict.checks.length} checks did not pass:`,
    '',
    ...failed.map((c) => `- \`${c.id}\` ${c.detail}. ${ADVICE[c.id] ?? ''}`),
    '',
    footer(env),
    marker('refused', b.id, o.pr, o.verdict.code),
  ].join('\n');
}

/**
 * A pending release that no longer passes the checks (for example the merge
 * was reverted inside the veto window).
 * @param {{bounty: import('./chain.js').Bounty, verdict: any, tx: import('./chain.js').TxResult|null, issue: number}} p
 */
export function withdrawn(p, env) {
  const failed = p.verdict.checks.filter((c) => !c.ok);
  return [
    p.tx ? '### Bounty release withdrawn' : '### Bounty release should be vetoed',
    '',
    `The release of bounty ${p.bounty.id} was proposed for this pull request, but it no longer passes:`,
    '',
    ...failed.map((c) => `- \`${c.id}\` ${c.detail}. ${ADVICE[c.id] ?? ''}`),
    '',
    p.tx ? `The proposal was vetoed before its window ended (${txLink(env, p.tx)}). The bounty is open again for #${p.issue}.` : `The funder can veto it until ${when(p.bounty.payableAt)}: \`npx github:satanrayshe/squashpay veto ${p.bounty.id}\`.`,
    '',
    footer(env),
    marker('withdrawn', p.bounty.id, p.bounty.pr),
  ].join('\n');
}

/** Every check passed, but a transaction failed. */
export function payoutFailed(o, env) {
  const b = o.facts.bounty;
  return [
    `### Bounty payout did not go through`,
    '',
    `Every check passed for bounty ${b.id} (${b.amount} ${b.symbol}), but the network refused a transaction: ${o.error}`,
    '',
    'The money is still in escrow. The next scheduled sweep tries again.',
    '',
    footer(env),
    marker('failed', b.id, o.pr),
  ].join('\n');
}

/**
 * @param {{bounties: import('./chain.js').Bounty[], infos: any[], claim: any, problem: string|null, notes: string[]}} s
 */
export function status(s, env) {
  if (s.bounties.length === 0) return [`No open bounty is locked for this issue.`, '', footer(env), marker('status')].join('\n');
  const lines = [`### Bounty locked for this issue`, '', '| Bounty | Amount | Deadline | Veto window | Funder |', '|---|---|---|---|---|'];
  s.bounties.forEach((b, i) => {
    const info = s.infos[i];
    lines.push(`| ${b.id} | **${fromUnits(b.amount, info.decimals)} ${info.symbol}** | ${when(b.deadline)} | ${span(b.vetoWindow)} | [\`${short(b.funder)}\`](${env.chain.accountUrl(b.funder)}) |`);
  });
  lines.push(
    '',
    `The money is already in the [escrow contract](${env.chain.contractUrl()}); anyone can check it there.`,
    '',
    s.claim
      ? `Claim: @${s.claim.login} with \`${short(s.claim.address)}\`.`
      : s.problem === 'CLAIMS_CLOSED'
        ? 'To work on it, ask a maintainer to assign you the issue, then comment `/claim G...` with your Stellar address.'
        : `To be paid for it, comment \`/claim G...\` with your Stellar address, then open a pull request whose description says \`Closes #${s.bounties[0].issue}\`.`,
    ...s.notes.map((n) => `\n${n}`),
    '',
    footer(env),
    marker('status'),
  );
  return lines.join('\n');
}

export function refunded(bounty, info, tx, env) {
  return [
    `### Bounty refunded`,
    '',
    `Bounty ${bounty.id} (${fromUnits(bounty.amount, info.decimals)} ${info.symbol}) passed its deadline of ${when(bounty.deadline)} unpaid and went back to its funder \`${short(bounty.funder)}\`.`,
    '',
    `Transaction: ${txLink(env, tx)}`,
    '',
    footer(env),
    marker('refunded', bounty.id),
  ].join('\n');
}

export function note(text, env, ...markerParts) {
  return [text, '', footer(env), marker(...markerParts)].join('\n');
}

function span(seconds) {
  if (seconds === 0) return 'none';
  if (seconds < 120) return `${seconds} s`;
  if (seconds < 7200) return `${Math.round(seconds / 60)} min`;
  return `${Math.round(seconds / 3600)} h`;
}

function footer(env) {
  return env.dashboardUrl ? `<sub>${BRAND} · [ledger](${env.dashboardUrl})</sub>` : `<sub>${BRAND}</sub>`;
}
