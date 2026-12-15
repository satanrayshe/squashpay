#!/usr/bin/env node
// One-command demo on the Stellar testnet. No GitHub token, no wallet, no
// Rust toolchain: every key is made here and funded by friendbot.
//
//   npm run demo             GitHub's answers come from demo/recordings.json
//   npm run demo -- --live   the same pull requests are read from GitHub now (needs GITHUB_TOKEN)
//
// What runs: a maintainer sets up a treasury smart account and gives a CI key
// a rule scoped to the escrow contract; two bounties are locked; the bot's
// own code (src/bot.js, src/verifier.js) handles two real merged pull
// requests; one is paid after its veto window and one is refused; then the CI
// key tries to take money from the treasury and is refused.
//
// Two things are added to the recorded GitHub data, because the real pull
// requests were merged before this demo's bounties existed and their authors
// never claimed anything: a `/claim` comment from the pull request author
// naming a fresh testnet address, and a uniform shift of every timestamp so
// that the merge falls after the bounty was locked. Nothing else is changed.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { Address, Asset, Keypair, Operation, hash, nativeToScVal } from '@stellar/stellar-sdk';
import { onMerge } from '../src/bot.js';
import { fromUnits, keypairSigner, makeChain, toUnits } from '../src/chain.js';
import { deployment, repoRoot } from '../src/config.js';
import { httpTransport, makeGitHub, replayTransport } from '../src/github.js';
import { addCiRule, adminAuthorizer, ciAuthorizer, deployTreasury, keyAuthorizer } from '../src/treasury.js';

const live = process.argv.includes('--live');
const started = Date.now();
const cfg = deployment();
const rec = JSON.parse(readFileSync(`${repoRoot}demo/recordings.json`, 'utf8'));
const VETO_WINDOW = 15;

const bold = (s) => (process.stdout.isTTY ? `\x1b[1m${s}\x1b[0m` : s);
const dim = (s) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s);
let stepNo = 0;
const step = (title) => console.log(`\n${bold(`${++stepNo}. ${title}`)}`);
const line = (label, value) => console.log(`   ${label.padEnd(22)} ${value}`);
const trace = { startedAt: new Date(started).toISOString(), mode: live ? 'live' : 'recorded', steps: [] };
const note = (what, data) => trace.steps.push({ what, ...data });

/** The two additions described at the top of this file, applied to GitHub's answers. */
function demoOverlay(inner, { address, mergeAt }) {
  const originalMergeTime = new Map();
  const shiftAll = (node, delta) => {
    for (const [k, v] of Object.entries(node ?? {})) {
      if (typeof v === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(v)) node[k] = new Date(Date.parse(v) + delta).toISOString().replace('.000Z', 'Z');
      else if (v && typeof v === 'object') shiftAll(v, delta);
    }
  };
  return async (operation, variables) => {
    if (operation === 'RevertScan') return inner.graphql(operation, { ...variables, since: originalMergeTime.get(variables.since) ?? variables.since });
    const data = await inner.graphql(operation, variables);
    if (operation !== 'PairFacts') return data;
    const pr = data.repository.pullRequest;
    const was = pr.mergedAt;
    shiftAll(data, mergeAt * 1000 - Date.parse(was));
    originalMergeTime.set(pr.mergedAt, was);
    const issue = data.repository.issueOrPullRequest;
    if (issue?.__typename === 'Issue') {
      issue.comments.nodes.push({ databaseId: 1, author: { login: pr.author.login, __typename: 'User' }, body: `/claim ${address}`, createdAt: new Date((mergeAt - 3600) * 1000).toISOString().replace('.000Z', 'Z'), url: 'added-by-the-demo' });
    }
    return data;
  };
}

async function person(chain) {
  const pair = Keypair.random();
  await chain.friendbot(pair.publicKey());
  return { secret: pair.secret(), signer: keypairSigner(pair.secret()), address: pair.publicKey() };
}

console.log(bold('Squashpay demo') + dim(`  (Stellar testnet, ${live ? 'pull requests read from GitHub now' : 'GitHub answers from demo/recordings.json'})`));

// ---- 1 ----------------------------------------------------------------------------------------
step('Keys: a maintainer, a CI key and a contributor, funded by friendbot');
const base = makeChain({ ...cfg, contractId: undefined });
const [maintainer, ci, contributor] = await Promise.all([person(base), person(base), person(base)]);
line('maintainer', maintainer.address);
line('CI key', ci.address);
line('contributor', contributor.address);

// ---- 2 ----------------------------------------------------------------------------------------
step('Escrow: a fresh instance of the published contract code, so this run has its own ledger');
let contractId = cfg.contractId;
try {
  const made = await base.submit(maintainer.signer, Operation.createCustomContract({ address: new Address(maintainer.address), wasmHash: Buffer.from(cfg.wasmHash, 'hex'), salt: Buffer.from(hash(Keypair.random().rawPublicKey())) }), { soroban: true });
  contractId = made.value;
  line('escrow contract', `https://stellar.expert/explorer/testnet/contract/${contractId}`);
  line('code hash', cfg.wasmHash);
} catch (err) {
  line('note', `could not create a fresh instance (${err.message}); using the shared deployment ${contractId}`);
}
const chain = makeChain({ ...cfg, contractId });
const xlm = chain.tokenId(Asset.native());
note('escrow', { contractId, wasmHash: cfg.wasmHash });

// ---- 3 ----------------------------------------------------------------------------------------
step('Treasury: a smart account the maintainer owns; the CI key gets one rule, scoped to the escrow');
const { treasury, hash: treasuryTx } = await deployTreasury(chain, maintainer.signer, maintainer.address);
const admin = adminAuthorizer(treasury, maintainer.secret, chain.networkPassphrase);
await chain.invoke(maintainer.signer, xlm, 'transfer', [new Address(maintainer.address).toScVal(), new Address(treasury).toScVal(), nativeToScVal(toUnits('500'), { type: 'i128' })]);
const rule = await addCiRule(chain, maintainer.signer, admin, { escrow: contractId, ciPublicKey: ci.address, days: 30 });
line('treasury', chain.accountUrl(treasury));
line('holds', `${fromUnits(await chain.balance(xlm, treasury))} XLM`);
line('rule 0 (maintainer)', 'may do anything');
line(`rule ${rule.ruleId} (CI key)`, `may call the escrow only, until ledger ${rule.validUntil}`);
line('rule added in', chain.txUrl(rule.hash));
note('treasury', { treasury, deployTx: treasuryTx, ruleId: rule.ruleId, ruleTx: rule.hash });

// ---- 4 ----------------------------------------------------------------------------------------
step('Bounties: the maintainer locks 10 XLM on each of two real issues');
const now = await chain.now();
const bounties = {};
for (const name of ['pay', 'refuse']) {
  const c = rec.cases[name];
  const tx = await chain.create(maintainer.signer, { releaser: treasury, token: xlm, amount: toUnits('10'), repo: c.repo, issue: c.issue, deadline: now + 7 * 86400, vetoWindow: VETO_WINDOW }, { as: admin });
  bounties[name] = tx.value;
  line(`bounty ${tx.value}`, `${c.repo}#${c.issue}  ${dim(chain.txUrl(tx.hash))}`);
  note('bounty locked', { bounty: tx.value, repo: c.repo, issue: c.issue, tx: tx.hash });
}

// ---- 5 ----------------------------------------------------------------------------------------
step('Claim: the contributor registers their own address on-chain for both bounties');
for (const id of Object.values(bounties)) {
  const tx = await chain.register(contributor.signer, id);
  line(`bounty ${id}`, dim(chain.txUrl(tx.hash)));
}
console.log(dim('   (added by the demo: a /claim comment from each pull request author naming this address)'));

// ---- 6, 7 -------------------------------------------------------------------------------------
const posted = [];
const inner = live ? httpTransport({ token: process.env.GITHUB_TOKEN }) : replayTransport(rec.store);
const transport = { graphql: demoOverlay(inner, { address: contributor.address, mergeAt: (await chain.now()) - 2 }), rest: replayTransport({}, { posted }).rest };
const ctx = { gh: makeGitHub({ transport }), chain, signer: ci.signer, as: ciAuthorizer(treasury, ci.secret, rule.ruleId, chain.networkPassphrase), openClaims: true, maxWait: 60, trace: true };
const results = {};
for (const [name, title] of [['pay', 'Merge 1: a pull request that closes its issue'], ['refuse', 'Merge 2: a pull request that only mentions its issue']]) {
  const c = rec.cases[name];
  step(`${title}  (${c.repo}#${c.pr}, by @${c.author})`);
  console.log(dim(`   "${c.title}"  ${c.url}`));
  console.log(dim(`   really merged ${c.mergedAt}; the demo shifts every timestamp so the merge follows the bounty`));
  const before = await chain.balance(xlm, contributor.address);
  const [record] = await onMerge(ctx, c.repo, { number: c.pr, title: c.title, body: c.body, closes: live ? undefined : [] });
  results[name] = record;
  const verdict = record.facts ? (await import('../src/verifier.js')).decide(record.facts) : null;
  for (const check of verdict?.checks ?? []) console.log(`   ${check.ok ? 'pass' : bold('FAIL')}  ${check.id.padEnd(22)} ${dim(check.detail)}`);
  if (record.kind === 'paid') {
    line('proposed by CI key', chain.txUrl(record.proposeTx));
    line('veto window', `${VETO_WINDOW} s, nobody vetoed`);
    line('paid', chain.txUrl(record.tx));
    line('contributor received', `${fromUnits((await chain.balance(xlm, contributor.address)) - before)} XLM`);
  } else {
    line('result', `${record.kind}: ${record.failed?.join(', ') ?? record.error}`);
    line('bounty', `${bounties[name]} stays locked`);
  }
  note(`merge ${name}`, { ...record, facts: undefined });
}

// ---- 8 ----------------------------------------------------------------------------------------
step('Leaked key: whoever holds the CI key tries to move 100 XLM out of the treasury');
const treasuryBefore = await chain.balance(xlm, treasury);
let drain;
try {
  const tx = await chain.invoke(ci.signer, xlm, 'transfer', [new Address(treasury).toScVal(), new Address(ci.address).toScVal(), nativeToScVal(toUnits('100'), { type: 'i128' })], { as: keyAuthorizer(treasury, ci.secret, rule.ruleId, chain.networkPassphrase) });
  drain = { refused: false, tx: tx.hash };
} catch (err) {
  drain = { refused: true, error: err.message };
}
line('result', drain.refused ? `refused by the treasury account: ${drain.error}` : `NOT refused: ${drain.tx}`);
line('treasury balance', `${fromUnits(treasuryBefore)} XLM before, ${fromUnits(await chain.balance(xlm, treasury))} XLM after`);
note('leaked key', drain);

// ---- Summary ----------------------------------------------------------------------------------
const ok = results.pay?.kind === 'paid' && results.refuse?.kind === 'refused' && drain.refused;
trace.finishedAt = new Date().toISOString();
trace.seconds = Math.round((Date.now() - started) / 1000);
trace.ok = ok;
trace.comments = posted;
mkdirSync(`${repoRoot}.demo`, { recursive: true });
writeFileSync(`${repoRoot}.demo/demo-run.json`, `${JSON.stringify(trace, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1)}\n`);
console.log(`\n${bold(ok ? 'Done: one bounty paid, one refused, the treasury untouched.' : 'The demo did not end as expected; see above.')}  ${dim(`${trace.seconds} s`)}`);
console.log(dim(`   The comments the bot would post on GitHub, and every transaction, are in .demo/demo-run.json`));
console.log(dim(`   Ledger for this run: ${cfg.dashboardUrl ?? 'https://satanrayshe.github.io/squashpay/'}?contract=${contractId}`));
process.exitCode = ok ? 0 : 1;
