// Markdown for the comments the bot leaves on issues and pull requests.

import { fromUnits } from './chain.js';

export const BRAND = 'Squashpay';
const MARK = 'squashpay';

export const marker = (...parts) => `<!-- ${MARK}:${parts.join(':')} -->`;
const short = (a) => `${a.slice(0, 6)}...${a.slice(-6)}`;
const when = (unix) => new Date(unix * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

/** What each failed check means for the person reading the refusal. */
const ADVICE = {
  PR_MERGED: 'Nothing is paid until the pull request is merged.',
  DEFAULT_BRANCH: 'Bounties pay for work that lands on the default branch.',
  CLOSING_KEYWORD: 'Use a closing keyword such as `Closes #N` in the pull request description. A mention does not count.',
  ISSUE_COMPLETED: 'The issue has to be closed as completed.',
  CLOSED_BY_THIS_MERGE: 'The issue must be closed by this merge, not before it or by something else.',
  NOT_REVERTED: 'The change was reverted, so the bounty stays locked for the next fix.',
  BOUNTY_OPEN: 'There is no open bounty to pay from.',
  BEFORE_DEADLINE: 'The bounty ran past its deadline and returns to the funder.',
  MERGED_AFTER_FUNDING: 'Work merged before the bounty existed is not covered by it.',
  CLAIMED: 'The contributor needs to comment `/claim G...` on the issue with their Stellar address.',
  AUTHOR_IS_CLAIMANT: 'Only the contributor who holds the claim can be paid for it.',
  ASSIGNED_ON_CHAIN: 'The funder has not yet approved the claim on-chain.',
  ADDRESS_MATCHES: 'The escrow is bound to a different address than the claim. The assignee can release it from the dashboard.',
  RECIPIENT_READY: 'The payout address cannot receive this token yet.',
};

/**
 * @param {import('./settle.js').Outcome} o
 * @param {{chain: any, dashboardUrl?: string}} env
 */
export function receipt(o, env) {
  const { facts, bounty, tx } = o;
  const b = facts.bounty;
  const fee = fromUnits(tx.feeStroops, 7);
  return [
    `### Bounty paid: ${b.amount} ${b.symbol} to @${facts.claim.login}`,
    '',
    '| | |',
    '|---|---|',
    `| Transaction | [\`${tx.hash.slice(0, 12)}...\`](${env.chain.txUrl(tx.hash)}) |`,
    `| Recipient | [\`${short(bounty.assignee)}\`](${env.chain.accountUrl(bounty.assignee)}) |`,
    `| For | #${o.issue}, closed by this pull request |`,
    `| Escrow | bounty ${b.id} on [\`${short(env.chain.contractId)}\`](${env.chain.contractUrl()}) |`,
    `| Network fee | ${fee} XLM |`,
    '',
    `<details><summary>${o.verdict.checks.length} checks passed before the money moved</summary>`,
    '',
    ...o.verdict.checks.map((c) => `- \`${c.id}\` ${c.detail}`),
    '',
    '</details>',
    '',
    `${footer(env)}`,
    marker('paid', b.id),
  ].join('\n');
}

/** @param {import('./settle.js').Outcome} o */
export function refusal(o, env) {
  const b = o.facts.bounty;
  const failed = o.verdict.checks.filter((c) => !c.ok);
  const lines = [
    `### Bounty not paid for this merge`,
    '',
    `Bounty ${b.id} (${b.amount} ${b.symbol}) on #${o.issue} stays locked. ${failed.length} of ${o.verdict.checks.length} checks did not pass:`,
    '',
    ...failed.map((c) => `- \`${c.id}\` ${c.detail}. ${ADVICE[c.id] ?? ''}`),
    '',
  ];
  if (o.error) lines.push(`The payout transaction failed: ${o.error}`, '');
  lines.push(footer(env), marker('refused', b.id, o.pr, o.verdict.code));
  return lines.join('\n');
}

/** Payout approved by the verifier, but the transaction itself failed. */
export function payoutFailed(o, env) {
  const b = o.facts.bounty;
  return [
    `### Bounty payout did not go through`,
    '',
    `Every check passed for bounty ${b.id} (${b.amount} ${b.symbol}), but the network refused the transaction: ${o.error}`,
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
  const lines = [`### Bounty locked for this issue`, '', '| Bounty | Amount | Deadline | Pays | Funder |', '|---|---|---|---|---|'];
  s.bounties.forEach((b, i) => {
    const info = s.infos[i];
    lines.push(
      `| ${b.id} | **${fromUnits(b.amount, info.decimals)} ${info.symbol}** | ${when(b.deadline)} | ${b.assignee ? `\`${short(b.assignee)}\`` : 'nobody yet'} | [\`${short(b.funder)}\`](${env.chain.accountUrl(b.funder)}) |`,
    );
  });
  lines.push(
    '',
    `The money is already in the [escrow contract](${env.chain.contractUrl()}); anyone can check it there.`,
    '',
    s.claim
      ? `Claim: @${s.claim.login} with \`${short(s.claim.address)}\`.`
      : s.problem === 'CLAIMS_CLOSED'
        ? 'To work on it, ask a maintainer to assign you the issue, then comment `/claim G...` with your Stellar address.'
        : 'To be paid for it, comment `/claim G...` with your Stellar address, then open a pull request whose description says `Closes #' + s.bounties[0].issue + '`.',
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
    `Bounty ${bounty.id} (${fromUnits(bounty.amount, info.decimals)} ${info.symbol}) passed its deadline of ${when(bounty.deadline)} unclaimed and went back to its funder \`${short(bounty.funder)}\`.`,
    '',
    `Transaction: [\`${tx.hash.slice(0, 12)}...\`](${env.chain.txUrl(tx.hash)})`,
    '',
    footer(env),
    marker('refunded', bounty.id),
  ].join('\n');
}

export function note(text, env, ...markerParts) {
  return [text, '', footer(env), marker(...markerParts)].join('\n');
}

function footer(env) {
  return env.dashboardUrl ? `<sub>${BRAND} · [ledger](${env.dashboardUrl})</sub>` : `<sub>${BRAND}</sub>`;
}
