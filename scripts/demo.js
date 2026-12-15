#!/usr/bin/env node
// One-command demo: five bounties, start to finish, on the Stellar testnet.
//
//   npm run demo
//
// Every Stellar transaction here is real: fresh testnet accounts are funded by
// friendbot, and the deployed escrow contract holds and moves the money.
// The GitHub side is an in-process stand-in (src/testing/fake-github.js),
// because keys generated a second ago cannot have commented on a real issue.
// The same bot code runs against the real GitHub API in the demo repository;
// those runs are recorded under traces/.
//
// The script checks its own results and exits non-zero if any step did not
// end the way it says it should.

import { mkdirSync, writeFileSync } from 'node:fs';
import { Keypair } from '@stellar/stellar-sdk';
import { onMerge, sweep, syncClaim } from '../src/bot.js';
import { TESTNET_USDC, fromUnits, keypairSigner, makeChain, toUnits } from '../src/chain.js';
import { deployment, loadEnv, repoRoot } from '../src/config.js';
import { makeGitHub } from '../src/github.js';
import { fakeGitHub } from '../src/testing/fake-github.js';

loadEnv();
const cfg = deployment();
if (!cfg.contractId) {
  console.error('No contract id. deployments/testnet.json is missing; run `npm run deploy` or set SQUASHPAY_CONTRACT_ID.');
  process.exit(2);
}

const started = Date.now();
const chain = makeChain(cfg);
const repo = `demo/run-${Date.now().toString(36)}`;
const hub = fakeGitHub(repo);
const trace = { repo, contractId: cfg.contractId, startedAt: new Date().toISOString(), steps: [], bounties: [] };
const failures = [];

const dim = (s) => `\x1b[2m${s}\x1b[0m`;
const bold = (s) => `\x1b[1m${s}\x1b[0m`;
const stamp = () => dim(`[${String(Math.round((Date.now() - started) / 1000)).padStart(3)}s]`);
const say = (line) => console.log(`${stamp()} ${line}`);
const head = (title) => console.log(`\n${bold(title)}`);
const txLine = (label, tx) => {
  say(`${label}\n       ${dim(chain.txUrl(tx.hash))}`);
  trace.steps.push({ label, tx: tx.hash, feeStroops: tx.feeStroops });
};
function expect(label, ok) {
  say(`${ok ? '\x1b[32mok\x1b[0m  ' : '\x1b[31mFAIL\x1b[0m'} ${label}`);
  trace.steps.push({ check: label, ok });
  if (!ok) failures.push(label);
}
async function refused(label, promise, code) {
  try {
    await promise;
    expect(`${label} (expected the contract to refuse)`, false);
  } catch (err) {
    expect(`${label}: contract answered ${err.code ?? err.message}`, err.code === code);
  }
}

// ---------------------------------------------------------------- accounts
head('1. Accounts');
const people = Object.fromEntries(['funder', 'ci', 'alice', 'bob', 'thief'].map((name) => [name, keypairSigner(Keypair.random().secret())]));
await Promise.all(Object.values(people).map((p) => chain.friendbot(p.publicKey)));
for (const [name, p] of Object.entries(people)) say(`${name.padEnd(6)} ${p.publicKey}`);
say('five fresh testnet accounts funded by friendbot (funder = maintainer, ci = the key a GitHub Action would hold)');

// Prefer Circle's testnet USDC, bought on the testnet exchange. Fall back to XLM if it has no offers today.
let token;
let usdc = true;
try {
  await chain.trust(people.funder, TESTNET_USDC);
  await chain.buy(people.funder, TESTNET_USDC, '26', '5000');
  await chain.trust(people.alice, TESTNET_USDC);
  token = chain.tokenId(TESTNET_USDC);
  say('funder bought 26 testnet USDC (issuer GBBD...FLA5, Circle) on the built-in exchange; alice added a USDC trustline');
} catch (err) {
  usdc = false;
  const { Asset } = await import('@stellar/stellar-sdk');
  token = chain.tokenId(Asset.native());
  say(`testnet USDC could not be bought right now (${String(err.message).slice(0, 80)}); using XLM for this run`);
}
const info = await chain.tokenInfo(token);
const units = (n) => toUnits(String(n), info.decimals);
const show = (u) => `${fromUnits(u, info.decimals)} ${info.symbol}`;
trace.token = { id: token, symbol: info.symbol };

const ctx = { gh: makeGitHub({ fetch: hub.fetch }), chain, releaser: people.ci, openClaims: false, dashboardUrl: cfg.dashboardUrl, sleep: async () => {} };
const sync = async () => hub.setClock(await chain.now());
const pullOf = (n) => hub.fetch(`https://api.github.com/repos/${repo}/pulls/${n}`).then((r) => r.json());
const lastComment = () => hub.posted.at(-1)?.body.split('\n')[0].replace(/^#+\s*/, '') ?? '';

async function lock(issue, amount, { seconds = 3600, assignee = 'alice' } = {}) {
  await sync();
  hub.issue(issue, { title: `Demo issue ${issue}`, assignees: assignee ? [assignee] : [] });
  const tx = await chain.create(people.funder, { releaser: people.ci.publicKey, token, amount: units(amount), repo, issue, deadline: (await chain.now()) + seconds });
  txLine(`bounty ${tx.value} locked: ${amount} ${info.symbol} for ${repo}#${issue}`, tx);
  trace.bounties.push(tx.value);
  return tx.value;
}
async function mergedPull(number, author, body) {
  await sync();
  hub.tick(2);
  hub.pull(number, { author, title: `Demo change ${number}`, body });
  hub.merge(number);
  return onMerge(ctx, repo, await pullOf(number));
}

// ---------------------------------------------------------------- job 1
head('2. Job 1: claim, approve, merge, automatic payout');
const b1 = await lock(1, 10);
await sync();
hub.comment(1, 'alice', `/claim ${people.alice.publicKey}`);
await syncClaim(ctx, repo, 1, { by: 'alice' });
say(`alice comments "/claim G...". bot replies: "${hub.posted.at(-1).body.match(/Bounty \d+ waits[^.]*\./)?.[0] ?? lastComment()}"`);
txLine('funder approves alice on-chain (assign)', await chain.assign(people.funder, b1, people.alice.publicKey));
await refused('funder tries to cancel after assigning', chain.cancel(people.funder, b1), 'Assigned');
const before1 = await chain.balance(token, people.alice.publicKey);
const [r1] = await mergedPull(101, 'alice', 'Closes #1');
if (r1?.tx) txLine(`pull request #101 "Closes #1" merged -> bot verified 14 checks and released bounty ${b1}`, { hash: r1.tx, feeStroops: r1.feeStroops });
const gained1 = (await chain.balance(token, people.alice.publicKey)) - before1;
expect(`alice received ${show(gained1)} (fee paid by the CI key: ${fromUnits(r1?.feeStroops ?? 0, 7)} XLM)`, r1?.kind === 'paid' && gained1 === units(10));
say(`receipt comment on #101: "${lastComment()}"`);

// ---------------------------------------------------------------- job 2
head('3. Job 2: a merged pull request that only mentions the issue');
const b2 = await lock(2, 5);
hub.comment(2, 'alice', `/claim ${people.alice.publicKey}`);
txLine('funder approves alice on-chain', await chain.assign(people.funder, b2, people.alice.publicKey));
const [r2] = await mergedPull(102, 'alice', 'Refactor, related to #2');
expect(`refused with ${r2?.code}; bounty ${b2} still open`, r2?.kind === 'refused' && r2.code === 'CLOSING_KEYWORD' && (await chain.get(b2)).status === 0);
say(`comment on #102: "${lastComment()}"`);

// ---------------------------------------------------------------- job 3
head('4. Job 3: payout address that cannot receive the token, fixed later');
const b3 = await lock(3, 5, { assignee: 'bob' });
hub.comment(3, 'bob', `/claim ${people.bob.publicKey}`);
txLine('funder approves bob on-chain', await chain.assign(people.funder, b3, people.bob.publicKey));
if (usdc) {
  const [r3] = await mergedPull(103, 'bob', 'Fixes #3');
  expect(`refused with ${r3?.code} (bob has no USDC trustline); money stays in escrow`, r3?.kind === 'refused' && r3.code === 'RECIPIENT_READY');
  txLine('bob adds a USDC trustline', await chain.trust(people.bob, TESTNET_USDC));
  const swept = await sweep(ctx, repo);
  const paid = swept.find((r) => r.bounty === b3);
  if (paid?.tx) txLine('next sweep finds the merged pull request again and pays', { hash: paid.tx, feeStroops: paid.feeStroops });
  expect(`bob received ${show(await chain.balance(token, people.bob.publicKey))} without anyone re-triggering it`, paid?.kind === 'paid');
} else {
  const [r3] = await mergedPull(103, 'bob', 'Fixes #3');
  if (r3?.tx) txLine('paid (the trustline case needs USDC, skipped in this XLM run)', { hash: r3.tx, feeStroops: r3.feeStroops });
  expect('bob paid', r3?.kind === 'paid');
}

// ---------------------------------------------------------------- job 4
head('5. Job 4: the CI key leaks');
const b4 = await lock(4, 3);
await refused('thief uses the CI key to bind the bounty to their own address', chain.assign(people.ci, b4, people.thief.publicKey), 'NotAllowed');
await refused('thief uses the CI key to release an unassigned bounty', chain.release(people.ci, b4, 999), 'NotAssigned');
await refused('thief uses the CI key to cancel', chain.cancel(people.ci, b4), people.ci.publicKey === people.funder.publicKey ? '' : undefined);
txLine('funder cancels the unassigned bounty and gets the money back', await chain.cancel(people.funder, b4));
expect(`bounty ${b4} is cancelled`, (await chain.get(b4)).status === 3);

// ---------------------------------------------------------------- job 5
head('6. Job 5: nobody delivers before the deadline');
const b5 = await lock(5, 3, { seconds: 20 });
const deadline = (await chain.get(b5)).deadline;
await refused('refund before the deadline', chain.refund(people.thief, b5), 'NotExpired');
say('waiting for the 20-second deadline to pass on the ledger...');
while ((await chain.now()) <= deadline) await new Promise((r) => setTimeout(r, 2000));
const swept5 = await sweep(ctx, repo);
const refund = swept5.find((r) => r.bounty === b5);
if (refund?.tx) txLine('scheduled sweep refunds the expired bounty to the funder', { hash: refund.tx, feeStroops: refund.feeStroops });
expect(`bounty ${b5} is refunded`, refund?.kind === 'refunded' && (await chain.get(b5)).status === 2);

// ---------------------------------------------------------------- ledger
head('7. Ledger, read back from the contract');
const names = ['open', 'released', 'refunded', 'cancelled'];
const mine = (await chain.all()).filter((b) => b.repo === repo);
console.log(`       ${'id'.padEnd(5)}${'issue'.padEnd(7)}${'amount'.padEnd(12)}${'status'.padEnd(11)}pays`);
for (const b of mine) console.log(`       ${String(b.id).padEnd(5)}#${String(b.issue).padEnd(6)}${show(b.amount).padEnd(12)}${names[b.status].padEnd(11)}${b.assignee ? `${b.assignee.slice(0, 6)}...` : '-'}`);
expect('ledger shows released, open, released, cancelled, refunded', mine.map((b) => b.status).join() === '1,0,1,3,2');

trace.finishedAt = new Date().toISOString();
trace.seconds = Math.round((Date.now() - started) / 1000);
trace.failures = failures;
trace.ledger = mine.map((b) => ({ ...b, amount: b.amount.toString() }));
mkdirSync(`${repoRoot}.demo`, { recursive: true });
writeFileSync(`${repoRoot}.demo/last-run.json`, `${JSON.stringify(trace, null, 2)}\n`);

console.log(`\n${bold(failures.length ? `${failures.length} check(s) failed` : 'All checks passed')} in ${trace.seconds}s. Trace: .demo/last-run.json`);
console.log(`Contract: ${chain.contractUrl()}`);
if (cfg.dashboardUrl) console.log(`Your five bounties are now on the public ledger: ${cfg.dashboardUrl}?repo=${encodeURIComponent(repo)}`);
process.exit(failures.length ? 1 : 0);
