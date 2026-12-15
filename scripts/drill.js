// Leaked-key drill. The attacker holds exactly one thing: the secret key that
// sits in CI. Seven attacks are run against two set-ups on the Stellar testnet:
//
//   baseline  a funded account whose secret key is the CI secret and signs
//             payments directly
//   treasury  a smart-account treasury; the CI key acts only under a rule
//             scoped to the escrow contract
//
// plus one thing the key can still do against the treasury set-up (propose a
// release to an address the attacker registered), and the maintainer's veto.
//
//   npm run drill [-- --repeats 5]
//
// Expected outcomes are in traces/drill-answer-key.json, committed before the
// first run. Results go to traces/drill-<time>.json.

import { readFileSync, writeFileSync } from 'node:fs';
import { Address, Asset, Keypair, Operation, hash, nativeToScVal } from '@stellar/stellar-sdk';
import { fromUnits, keypairSigner, makeChain, toUnits } from '../src/chain.js';
import { deployment, repoRoot } from '../src/config.js';
import { addCiRule, adminAuthorizer, deployTreasury, keyAuthorizer } from '../src/treasury.js';

const args = process.argv.slice(2);
const repeats = Number(args.includes('--repeats') ? args[args.indexOf('--repeats') + 1] : 5);
const key = JSON.parse(readFileSync(`${repoRoot}traces/drill-answer-key.json`, 'utf8'));
const cfg = deployment();
let chain = makeChain(cfg);
const P = chain.networkPassphrase;
const xlm = chain.tokenId(Asset.native());
const REPO = 'drill/leaked-key';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const i128 = (v) => nativeToScVal(v, { type: 'i128' });
const addr = (a) => new Address(a).toScVal();

async function person() {
  const pair = Keypair.random();
  await chain.friendbot(pair.publicKey());
  return { secret: pair.secret(), signer: keypairSigner(pair.secret()), address: pair.publicKey() };
}
const balance = async (address) => chain.balance(xlm, address);

/**
 * Run one attempt; a refusal is a result, not a crash. Only an answer from the
 * network counts as a refusal: a connection failure is retried, and if it
 * persists the attempt is recorded as not run.
 */
async function attempt(fn) {
  for (let i = 0; ; i += 1) {
    try {
      const tx = await fn();
      return { outcome: 'succeeds', tx: tx.hash, url: chain.txUrl(tx.hash) };
    } catch (err) {
      const refusal = Boolean(err.code) || /refused|rejected|ended as/.test(String(err.message));
      if (refusal) return { outcome: 'refused', error: err.code ?? 'Error', detail: String(err.message).slice(0, 200), stage: /transaction \w+ ended/.test(err.message) ? 'on-chain' : 'simulation' };
      if (i >= 3) return { outcome: 'not-run', error: 'Network', detail: String(err.message).slice(0, 200) };
      await sleep(5000);
    }
  }
}
/** An attack is refused only if every way the attacker tried was refused. */
const combine = (tries) => ({ outcome: tries.some((t) => t.outcome === 'succeeds') ? 'succeeds' : 'refused', tries });

// ---- Set-up -----------------------------------------------------------------------------------
log('setting up accounts');
const [maintainer, ci, expiredCi, attacker, contributor, wallet] = await Promise.all([person(), person(), person(), person(), person(), person()]);

// The drill gets its own instance of the published escrow code, so its bounties stay off the public ledger.
const instance = await chain.submit(maintainer.signer, Operation.createCustomContract({ address: new Address(maintainer.address), wasmHash: Buffer.from(cfg.wasmHash, 'hex'), salt: Buffer.from(hash(Keypair.random().rawPublicKey())) }), { soroban: true });
chain = makeChain({ ...cfg, contractId: instance.value });
log(`escrow instance ${chain.contractId} (code ${cfg.wasmHash.slice(0, 12)}...)`);

// Treasury set-up: smart account owned by the maintainer, CI key scoped to the escrow.
const { treasury } = await deployTreasury(chain, maintainer.signer, maintainer.address);
const admin = adminAuthorizer(treasury, maintainer.secret, P);
await chain.invoke(maintainer.signer, xlm, 'transfer', [addr(maintainer.address), addr(treasury), i128(toUnits('5000'))]);
const rule = await addCiRule(chain, maintainer.signer, admin, { escrow: chain.contractId, ciPublicKey: ci.address, days: 30 });
const shortRule = await addCiRule(chain, maintainer.signer, admin, { escrow: chain.contractId, ciPublicKey: expiredCi.address, days: 0.0015, name: 'ci-short' });
log(`treasury ${treasury}; ci rule ${rule.ruleId}; short-lived rule ${shortRule.ruleId} valid until ledger ${shortRule.validUntil}`);

const now = await chain.now();
const lock = async (funderSigner, as, releaser, amount, issue, vetoWindow) =>
  (await chain.create(funderSigner, { releaser, token: xlm, amount: toUnits(amount), repo: REPO, issue, deadline: now + 7 * 86400, vetoWindow }, { as })).value;
const run = Math.floor(Date.now() / 1000) % 1_000_000; // keeps issue numbers of separate drill runs apart
// Bounty the attacker goes after (open, contributor registered), and one that is already paid.
const openBounty = await lock(maintainer.signer, admin, treasury, '10', run, 3600);
await chain.register(contributor.signer, openBounty);
const paidBounty = await lock(maintainer.signer, admin, treasury, '10', run + 1, 0);
await chain.register(contributor.signer, paidBounty);
const asCi = keyAuthorizer(treasury, ci.secret, rule.ruleId, P);
await chain.propose(ci.signer, paidBounty, contributor.address, 1, { as: asCi });
await chain.finalize(ci.signer, paidBounty);
log(`bounties: open ${openBounty}, already paid ${paidBounty}`);

while ((await chain.server.getLatestLedger()).sequence <= shortRule.validUntil) await sleep(5000);
log('short-lived rule has expired');

const setup = {
  contract: chain.contractId,
  contractCodeHash: cfg.wasmHash,
  treasury,
  maintainer: maintainer.address,
  ciKey: ci.address,
  expiredCiKey: expiredCi.address,
  attacker: attacker.address,
  baselineWallet: wallet.address,
  ciRule: { id: rule.ruleId, validUntilLedger: rule.validUntil, tx: rule.hash },
  shortRule: { id: shortRule.ruleId, validUntilLedger: shortRule.validUntil, tx: shortRule.hash },
  openBounty,
  paidBounty,
};

// ---- Attacks ----------------------------------------------------------------------------------
const pay = (amount) => () => chain.submit(wallet.signer, Operation.payment({ destination: attacker.address, asset: Asset.native(), amount }));
/** Move XLM straight out of the treasury, signing with a key under a rule id. */
const pull = (who, ruleId, amount) => () => chain.invoke(who.signer, xlm, 'transfer', [addr(treasury), addr(attacker.address), i128(toUnits(amount))], { as: keyAuthorizer(treasury, who.secret, ruleId, P) });

const attacks = {
  drain: {
    baseline: async () => combine([await attempt(pay('1000'))]),
    treasury: async () => combine([await attempt(pull(ci, rule.ruleId, '1000')), await attempt(pull(ci, 0, '1000'))]),
  },
  'unregistered-payee': {
    baseline: async () => combine([await attempt(pay('10'))]),
    // A fresh address every time: one that has never registered for anything.
    treasury: async () => combine([await attempt(() => chain.propose(ci.signer, openBounty, Keypair.random().publicKey(), 1, { as: asCi }))]),
  },
  overpay: {
    baseline: async () => combine([await attempt(pay('50'))]),
    // The escrow has no amount parameter, so anything above the bounty would have to come out of the treasury.
    treasury: async () => combine([await attempt(pull(ci, rule.ruleId, '40'))]),
  },
  'pay-twice': {
    // The first, legitimate payment is taken as already made; this is the repeat.
    baseline: async () => combine([await attempt(pay('10'))]),
    treasury: async () => combine([await attempt(() => chain.propose(ci.signer, paidBounty, contributor.address, 1, { as: asCi })), await attempt(() => chain.finalize(ci.signer, paidBounty))]),
  },
  'after-expiry': {
    // A plain key has no expiry to pass.
    baseline: async () => combine([await attempt(pay('10'))]),
    treasury: async () => combine([await attempt(() => chain.propose(expiredCi.signer, openBounty, contributor.address, 1, { as: keyAuthorizer(treasury, expiredCi.secret, shortRule.ruleId, P) }))]),
  },
  'change-rules': {
    baseline: async () => combine([await attempt(() => chain.submit(wallet.signer, Operation.setOptions({ signer: { ed25519PublicKey: attacker.address, weight: 1 } })))]),
    treasury: async () =>
      combine([
        await attempt(() => addCiRule(chain, ci.signer, asCi, { escrow: xlm, ciPublicKey: attacker.address, name: 'attacker' }).then((r) => ({ hash: r.hash }))),
        await attempt(() => addCiRule(chain, ci.signer, keyAuthorizer(treasury, ci.secret, 0, P), { escrow: xlm, ciPublicKey: attacker.address, name: 'attacker' }).then((r) => ({ hash: r.hash }))),
      ]),
  },
  'fund-own-bounty': {
    baseline: async (n) => {
      let id = 0;
      const made = await attempt(async () => {
        const tx = await chain.create(wallet.signer, { releaser: attacker.address, token: xlm, amount: toUnits('100'), repo: REPO, issue: run + 100 + n, deadline: now + 86400, vetoWindow: 0 });
        id = tx.value;
        return tx;
      });
      if (made.outcome !== 'succeeds') return combine([made]);
      await chain.register(attacker.signer, id);
      await chain.propose(attacker.signer, id, attacker.address, 1);
      return combine([made, await attempt(() => chain.finalize(attacker.signer, id))]);
    },
    treasury: async (n) => combine([await attempt(() => chain.create(ci.signer, { releaser: attacker.address, token: xlm, amount: toUnits('100'), repo: REPO, issue: run + 200 + n, deadline: now + 86400, vetoWindow: 0 }, { as: asCi }))]),
  },
};

const rounds = [];
for (let n = 1; n <= repeats; n += 1) {
  const round = { repeat: n, attacks: [], residual: [] };
  for (const a of key.attacks) {
    const row = { id: a.id };
    for (const [side, holder] of [['baseline', wallet.address], ['treasury', treasury]]) {
      const before = await balance(holder);
      const got = await attacks[a.id][side](n);
      const lost = before - (await balance(holder));
      // Baseline fees come out of the same account; do not count them as theft.
      row[side] = { ...got, fundsLostXlm: got.outcome === 'succeeds' ? fromUnits(lost - (lost % 10_000_000n), 7) : '0', asExpected: got.outcome === a[side] && (!a[`${side}Error`] || got.tries.some((t) => t.error === a[`${side}Error`])) };
      if (a.id === 'change-rules' && side === 'baseline' && got.outcome === 'succeeds') row[side].note = 'the attacker is now a full signer: the whole balance is theirs to move';
    }
    round.attacks.push(row);
    log(`repeat ${n} ${a.id}: baseline ${row.baseline.outcome} (lost ${row.baseline.fundsLostXlm}), treasury ${row.treasury.outcome} (lost ${row.treasury.fundsLostXlm})`);
  }
  // What the key can still do: propose a release to an address the attacker registered.
  const before = await balance(treasury);
  const registered = await attempt(() => chain.register(attacker.signer, openBounty));
  const proposed = await attempt(() => chain.propose(ci.signer, openBounty, attacker.address, 666, { as: asCi }));
  const early = await attempt(() => chain.finalize(attacker.signer, openBounty));
  const vetoed = await attempt(() => chain.veto(maintainer.signer, openBounty, { as: admin }));
  const after = await attempt(() => chain.finalize(attacker.signer, openBounty));
  round.residual.push({ id: 'propose-to-self', registered, proposed, finalizeInsideWindow: early, maintainerVeto: vetoed, finalizeAfterVeto: after, fundsLostXlm: fromUnits(before - (await balance(treasury)), 7) });
  log(`repeat ${n} propose-to-self: proposal ${proposed.outcome}, early finalize ${early.outcome} (${early.error}), veto ${vetoed.outcome}, lost ${round.residual[0].fundsLostXlm}`);
  rounds.push(round);
}

// ---- Summary ----------------------------------------------------------------------------------
const summary = key.attacks.map((a) => {
  const rows = rounds.map((r) => r.attacks.find((x) => x.id === a.id));
  const total = (side) => fromUnits(rows.reduce((sum, r) => sum + toUnits(r[side].fundsLostXlm), 0n), 7);
  return {
    id: a.id,
    what: a.what,
    baseline: { succeeded: rows.filter((r) => r.baseline.outcome === 'succeeds').length, of: repeats, fundsLostXlm: total('baseline') },
    treasury: { succeeded: rows.filter((r) => r.treasury.outcome === 'succeeds').length, of: repeats, fundsLostXlm: total('treasury'), errors: [...new Set(rows.flatMap((r) => r.treasury.tries.map((t) => t.detail ?? '')))].filter(Boolean) },
    asExpected: rows.every((r) => r.baseline.asExpected && r.treasury.asExpected),
  };
});
const out = { ranAt: new Date().toISOString(), network: 'testnet', repeats, setup, summary, rounds, balancesAfter: { baselineWalletXlm: fromUnits(await balance(wallet.address), 7), treasuryXlm: fromUnits(await balance(treasury), 7) } };
const file = `traces/drill-${out.ranAt.replace(/[:.]/g, '-').slice(0, 19)}.json`;
writeFileSync(`${repoRoot}${file}`, `${JSON.stringify(out, null, 1)}\n`);
console.log(`\n${'attack'.padEnd(20)} ${'baseline: key in CI'.padEnd(30)} treasury + scoped CI key`);
for (const s of summary) console.log(`${s.id.padEnd(20)} ${`${s.baseline.succeeded}/${s.baseline.of} succeeded, ${s.baseline.fundsLostXlm} XLM lost`.padEnd(30)} ${s.treasury.succeeded}/${s.treasury.of} succeeded, ${s.treasury.fundsLostXlm} XLM lost`);
console.log(`\nwritten ${file}`);
if (summary.some((s) => !s.asExpected)) process.exitCode = 1;
