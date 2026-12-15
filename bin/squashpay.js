#!/usr/bin/env node
// Command line for maintainers and contributors. `squashpay help` lists it all.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { Address, Asset, Keypair, nativeToScVal } from '@stellar/stellar-sdk';
import { handleEvent, sweep } from '../src/bot.js';
import { TESTNET_USDC, fromUnits, keypairSigner, makeChain, toUnits } from '../src/chain.js';
import { deployment, loadEnv, repoRoot } from '../src/config.js';
import { botContext } from '../src/context.js';
import { gatherFacts } from '../src/settle.js';
import { addCiRule, adminAuthorizer, deployTreasury, listRules, removeRule } from '../src/treasury.js';
import { STATUS, STATUS_NAMES, decide, decideNaive } from '../src/verifier.js';

const HELP = `squashpay <command>

Maintainer (key in SQUASHPAY_ADMIN_SECRET)
  treasury init                         deploy a treasury smart account owned by the admin key
  treasury fund <xlm>                   move XLM from the admin account into the treasury
  treasury allow-ci <G...> [--days 30]  let a CI key call the escrow in the treasury's name
  treasury revoke <ruleId>              remove a rule (the kill switch for a CI key)
  treasury rules                        list the treasury's rules
  fund --repo o/r --issue N --amount A  lock a bounty        [--token xlm|usdc|C...] [--days 30]
                                        [--veto 3600]        veto window in seconds (600 or more, unless --short-veto)
                                        [--releaser G...]    plain CI key instead of the treasury
  veto <id> | cancel <id>               stop a pending release | withdraw an unclaimed bounty

Contributor (key in SQUASHPAY_SECRET)
  register <id>                         register your own address as payee for a bounty

Anyone
  status [--repo o/r]                   bounties on the contract
  finalize <id> | refund <id>           pay a release after its veto window | refund after the deadline
  verify --repo o/r --pr N [--issue N]  show every check for a merged pull request (read-only; needs GITHUB_TOKEN)
  keys new <NAME>                       make a testnet key, fund it from friendbot, store it in .env as <NAME>

Bot (key in SQUASHPAY_CI_SECRET, treasury in SQUASHPAY_TREASURY)
  sweep --repo o/r [--dry-run]          finalize, refund and settle everything that is due
  run-event                             handle the GitHub event of the current Actions run

The treasury address is read from --treasury or SQUASHPAY_TREASURY.`;

loadEnv();
const [command, ...rest] = process.argv.slice(2);
/** @type {Record<string, any>} */
const flags = {};
/** @type {string[]} */
const positional = [];
for (let i = 0; i < rest.length; i += 1) {
  if (rest[i].startsWith('--')) {
    const key = rest[i].slice(2);
    flags[key] = rest[i + 1] && !rest[i + 1].startsWith('--') ? rest[++i] : true;
  } else positional.push(rest[i]);
}

/** @param {string} name @returns {string} */
const need = (name) => process.env[name] ?? fail(`${name} is not set (put it in .env or the environment)`);
/** @param {string} message @returns {never} */
function fail(message) {
  console.error(`squashpay: ${message}`);
  process.exit(1);
}
/** @param {string} name @returns {string} */
const flag = (name) => flags[name] ?? fail(`--${name} is required`);
const chainOf = () => makeChain(deployment().contractId ? deployment() : fail('no contract id: set SQUASHPAY_CONTRACT_ID'));
/** @returns {string} */
const treasuryOf = () => flags.treasury ?? process.env.SQUASHPAY_TREASURY ?? fail('no treasury: pass --treasury C... or set SQUASHPAY_TREASURY');
/** @returns {string} */
const contractOf = (chain) => chain.contractId ?? fail('no contract id');
const done = (label, tx, chain) => console.log(`${label}\n  ${chain.txUrl(tx.hash)}`);
const json = (value) => JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);

/** The maintainer's signer, plus an authorizer when acting for a treasury. */
function admin(chain, { treasury = false } = {}) {
  const secret = need('SQUASHPAY_ADMIN_SECRET');
  const signer = keypairSigner(secret);
  const address = treasury ? treasuryOf() : (flags.treasury ?? process.env.SQUASHPAY_TREASURY);
  return { signer, as: address ? adminAuthorizer(address, secret, chain.networkPassphrase) : undefined };
}

async function tokenId(chain, name = 'xlm') {
  if (/^C[A-Z2-7]{55}$/.test(name)) return name;
  if (name.toLowerCase() === 'xlm') return chain.tokenId(Asset.native());
  if (name.toLowerCase() === 'usdc') return chain.tokenId(TESTNET_USDC);
  return fail(`unknown token ${name}: use xlm, usdc or a C... token contract id`);
}

const commands = {
  help: async () => console.log(HELP),

  async keys() {
    if (positional[0] !== 'new' || !/^[A-Z][A-Z0-9_]*$/.test(positional[1] ?? '')) fail('usage: squashpay keys new <NAME>   (NAME in capitals, e.g. SQUASHPAY_ADMIN_SECRET)');
    const file = `${repoRoot}.env`;
    if (existsSync(file) && new RegExp(`^${positional[1]}=`, 'm').test(readFileSync(file, 'utf8'))) fail(`${positional[1]} is already in .env`);
    const pair = Keypair.random();
    await chainOf().friendbot(pair.publicKey());
    appendFileSync(file, `${positional[1]}=${pair.secret()}\n`);
    console.log(`${positional[1]} stored in .env (never commit that file)\npublic key ${pair.publicKey()}, funded by friendbot`);
  },

  async treasury() {
    const chain = chainOf();
    const sub = positional[0];
    if (sub === 'rules') return console.log(json(await listRules(chain, treasuryOf())));
    if (sub === 'init') {
      const signer = keypairSigner(need('SQUASHPAY_ADMIN_SECRET'));
      const { treasury, hash } = await deployTreasury(chain, signer, signer.publicKey);
      done(`treasury ${treasury}\nadmin    ${signer.publicKey}\nset SQUASHPAY_TREASURY=${treasury}`, { hash }, chain);
      return undefined;
    }
    const { signer, as } = admin(chain, { treasury: true });
    if (!as) return fail('no treasury');
    if (sub === 'fund') {
      const amount = toUnits(positional[1] ?? fail('usage: squashpay treasury fund <xlm>'));
      const args = [new Address(signer.publicKey).toScVal(), new Address(as.address).toScVal(), nativeToScVal(amount, { type: 'i128' })];
      return done(`moved ${positional[1]} XLM into ${as.address}`, await chain.invoke(signer, chain.tokenId(Asset.native()), 'transfer', args), chain);
    }
    if (sub === 'allow-ci') {
      const rule = await addCiRule(chain, signer, as, { escrow: contractOf(chain), ciPublicKey: positional[1] ?? fail('usage: squashpay treasury allow-ci <G...>'), days: Number(flags.days ?? 30) });
      return done(`rule ${rule.ruleId} "ci-release": ${positional[1]} may call the escrow as the treasury until ledger ${rule.validUntil}`, rule, chain);
    }
    if (sub === 'revoke') return done(`rule ${positional[1]} removed`, await removeRule(chain, signer, as, Number(positional[1] ?? fail('usage: squashpay treasury revoke <ruleId>'))), chain);
    return fail('usage: squashpay treasury init | fund | allow-ci | revoke | rules');
  },

  async fund() {
    const chain = chainOf();
    const { signer, as } = admin(chain);
    const token = await tokenId(chain, flags.token);
    const info = await chain.tokenInfo(token);
    const releaser = flags.releaser ?? as?.address ?? fail('pass --releaser G... (the CI key), or set SQUASHPAY_TREASURY to use a treasury');
    const veto = Number(flags.veto ?? 3600);
    // The veto window is the time the maintainer has to stop a release proposed with a stolen CI key.
    if (!(veto >= 600) && !flags['short-veto']) fail('--veto is below 600 seconds: too short for a person to react to a release they did not expect. Pass --short-veto to accept that (demos, tests).');
    const tx = await chain.create(
      signer,
      { releaser, token, amount: toUnits(flag('amount'), info.decimals), repo: flag('repo'), issue: Number(flag('issue')), deadline: (await chain.now()) + Math.round(Number(flags.days ?? 30) * 86400), vetoWindow: veto },
      { as },
    );
    done(`bounty ${tx.value}: ${flags.amount} ${info.symbol} locked for ${flags.repo}#${flags.issue}`, tx, chain);
  },

  async register() {
    const chain = chainOf();
    const id = Number(positional[0] ?? fail('usage: squashpay register <bountyId>'));
    const signer = keypairSigner(need('SQUASHPAY_SECRET'));
    done(`${signer.publicKey} registered for bounty ${id}`, await chain.register(signer, id), chain);
  },

  async veto() {
    const chain = chainOf();
    const { signer, as } = admin(chain);
    done(`release of bounty ${positional[0]} vetoed`, await chain.veto(signer, Number(positional[0]), { as }), chain);
  },

  async cancel() {
    const chain = chainOf();
    const { signer, as } = admin(chain);
    done(`bounty ${positional[0]} cancelled`, await chain.cancel(signer, Number(positional[0]), { as }), chain);
  },

  async finalize() {
    const chain = chainOf();
    const signer = keypairSigner(process.env.SQUASHPAY_SECRET ?? process.env.SQUASHPAY_CI_SECRET ?? need('SQUASHPAY_ADMIN_SECRET'));
    done(`bounty ${positional[0]} paid`, await chain.finalize(signer, Number(positional[0])), chain);
  },

  async refund() {
    const chain = chainOf();
    const signer = keypairSigner(process.env.SQUASHPAY_SECRET ?? process.env.SQUASHPAY_CI_SECRET ?? need('SQUASHPAY_ADMIN_SECRET'));
    done(`bounty ${positional[0]} refunded`, await chain.refund(signer, Number(positional[0])), chain);
  },

  async status() {
    const chain = chainOf();
    const all = (await chain.all()).filter((b) => !flags.repo || b.repo.toLowerCase() === String(flags.repo).toLowerCase());
    console.log(`contract ${chain.contractId}: ${all.length} bount${all.length === 1 ? 'y' : 'ies'}`);
    for (const b of all) {
      const info = await chain.tokenInfo(b.token);
      console.log(`${String(b.id).padStart(4)}  ${`${b.repo}#${b.issue}`.padEnd(34)} ${`${fromUnits(b.amount, info.decimals)} ${info.symbol}`.padEnd(12)} ${STATUS_NAMES[b.status].padEnd(16)} ${b.payee ?? ''}`);
    }
  },

  async verify() {
    const ctx = await botContext(process.env, { dryRun: true });
    const repo = flag('repo');
    const pr = Number(flag('pr'));
    const probe = await ctx.gh.pairFacts(repo, pr, pr);
    const issues = flags.issue ? [Number(flags.issue)] : probe.pr.closes;
    if (issues.length === 0) console.log(`#${pr} closes no issue according to GitHub; pass --issue N to check one anyway`);
    for (const issue of issues) {
      const bounties = await ctx.chain.forIssue(repo, issue);
      const bounty = bounties.find((b) => b.status === STATUS.OPEN) ?? bounties.at(-1) ?? null;
      const facts = await gatherFacts(ctx, repo, pr, issue, bounty);
      const verdict = decide(facts);
      console.log(`\n${repo} #${pr} -> issue #${issue}${bounty ? `, bounty ${bounty.id} (${STATUS_NAMES[bounty.status]})` : ', no bounty'}`);
      for (const c of verdict.checks) console.log(`  ${c.ok ? 'pass' : 'FAIL'}  ${c.id.padEnd(22)} ${c.detail}`);
      console.log(`  verdict: ${verdict.pay ? 'PAY' : `REFUSE (${verdict.failed.join(', ')})`}   naive pay-on-mention bot: ${decideNaive(facts).pay ? 'PAY' : 'refuse'}`);
    }
  },

  async sweep() {
    const ctx = await botContext(process.env, { dryRun: Boolean(flags['dry-run']) });
    console.log(json(await sweep(ctx, flag('repo'))));
  },

  async 'run-event'() {
    const ctx = await botContext(process.env);
    const payload = JSON.parse(readFileSync(need('GITHUB_EVENT_PATH'), 'utf8'));
    payload.repository ??= { full_name: need('GITHUB_REPOSITORY') };
    const records = await handleEvent(ctx, need('GITHUB_EVENT_NAME'), payload);
    console.log(json(records));
    if (process.env.GITHUB_STEP_SUMMARY) {
      const rows = records.map((r) => `| ${r.kind} | ${r.issue ? `#${r.issue}` : ''} | ${r.pr ? `#${r.pr}` : ''} | ${r.bounty ?? ''} | ${r.failed?.join(', ') ?? ''} | ${r.tx ?? r.proposeTx ?? ''} |`);
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Squashpay\n\n| result | issue | pull request | bounty | failed checks | transaction |\n|---|---|---|---|---|---|\n${rows.join('\n') || '| nothing to do | | | | | |'}\n`);
    }
    if (process.env.SQUASHPAY_TRACE_FILE) writeFileSync(process.env.SQUASHPAY_TRACE_FILE, json(records));
    if (records.some((r) => r.kind === 'payout-failed')) process.exitCode = 1;
  },
};

if (!command || !commands[command]) {
  console.log(HELP);
  process.exit(command ? 1 : 0);
}
commands[command]().catch((err) => fail(err?.message ?? String(err)));
