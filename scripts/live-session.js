// Drives one live session against a real GitHub repository and the Stellar
// testnet, then scores it against traces/live-answer-key.json (committed
// before the session ran).
//
// The script plays the maintainer and the contributor: it opens issues, locks
// bounties from the treasury, claims, registers, opens and merges pull
// requests. Every decision is taken by the Squashpay Action running in that
// repository; this script only collects the Action's trace artifacts.
//
//   node scripts/live-session.js [--only case,case] [--out traces/live-session.json] [--repo owner/name]
//
// Needs the gh CLI signed in with write access to the repository, and in .env:
// SQUASHPAY_ADMIN_SECRET, SQUASHPAY_TREASURY.

import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Asset, Keypair } from '@stellar/stellar-sdk';
import { TESTNET_USDC, keypairSigner, makeChain, toUnits } from '../src/chain.js';
import { deployment, loadEnv, repoRoot } from '../src/config.js';
import { makeGitHub } from '../src/github.js';
import { gatherFacts } from '../src/settle.js';
import { adminAuthorizer } from '../src/treasury.js';
import { decide, decideNaive } from '../src/verifier.js';

loadEnv();
const args = process.argv.slice(2);
const opt = (name, fallback) => (args.includes(`--${name}`) ? args[args.indexOf(`--${name}`) + 1] : fallback);
const key = JSON.parse(readFileSync(`${repoRoot}traces/live-answer-key.json`, 'utf8'));
const REPO = opt('repo', key.repo);
const only = opt('only', '')?.split(',').filter(Boolean);
const wanted = (name) => only.length === 0 || only.includes(name);
const OUT = opt('out', 'traces/live-session.json');

const chain = makeChain(deployment());
const adminSecret = process.env.SQUASHPAY_ADMIN_SECRET;
const treasury = process.env.SQUASHPAY_TREASURY;
if (!adminSecret || !treasury) throw new Error('SQUASHPAY_ADMIN_SECRET and SQUASHPAY_TREASURY must be set');
const admin = keypairSigner(adminSecret);
const asTreasury = adminAuthorizer(treasury, adminSecret, chain.networkPassphrase);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();
const log = (...a) => console.log(stamp().slice(11, 19), ...a);

function gh(method, path, body) {
  const out = execFileSync('gh', ['api', '-X', method, path.startsWith('/') ? path : `repos/${REPO}/${path}`, ...(body ? ['--input', '-'] : [])], { input: body ? JSON.stringify(body) : undefined, encoding: 'utf8', maxBuffer: 1 << 26 });
  return out.trim() ? JSON.parse(out) : null;
}
const me = gh('GET', '/user').login;
const token = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8' }).trim();
const github = makeGitHub({ token });

/** Wait until every Squashpay run created since `since` has finished; returns them. */
async function idle(since, { expect = 1, timeout = 600 } = {}) {
  for (let i = 0; i < timeout / 5; i += 1) {
    await sleep(5000);
    const runs = gh('GET', `actions/workflows/squashpay.yml/runs?per_page=40&created=${encodeURIComponent(`>=${since.slice(0, 19)}Z`)}`).workflow_runs;
    if (runs.length >= expect && runs.every((r) => r.status === 'completed')) return runs;
  }
  throw new Error(`runs did not finish within ${timeout} s`);
}

function openPull(label, { title, body, base = 'main' }) {
  const sha = gh('GET', `git/ref/heads/${base}`).object.sha;
  gh('POST', 'git/refs', { ref: `refs/heads/work/${label}`, sha });
  gh('PUT', `contents/notes/${label}.md`, { message: title, content: Buffer.from(`Note for ${label}.\n`).toString('base64'), branch: `work/${label}` });
  return gh('POST', 'pulls', { title, body, head: `work/${label}`, base }).number;
}
const merge = (number, extra = {}) => gh('PUT', `pulls/${number}/merge`, { merge_method: 'squash', ...extra });

/** What GitHub's Revert button produces for a squash-merged pull request. */
function revert(label, number, title, mergeSha) {
  const sha = gh('GET', 'git/ref/heads/main').object.sha;
  gh('POST', 'git/refs', { ref: `refs/heads/revert-${number}`, sha });
  const file = gh('GET', `contents/notes/${label}.md?ref=revert-${number}`);
  gh('DELETE', `contents/notes/${label}.md`, { message: `Revert "${title}"\n\nThis reverts commit ${mergeSha}.`, sha: file.sha, branch: `revert-${number}` });
  const pr = gh('POST', 'pulls', { title: `Revert "${title}"`, body: `Reverts ${REPO}#${number}`, head: `revert-${number}`, base: 'main' }).number;
  merge(pr, { commit_title: `Revert "${title}" (#${pr})`, commit_message: `This reverts commit ${mergeSha}.` });
  return pr;
}

const xlm = chain.tokenId(Asset.native());
const usdc = chain.tokenId(TESTNET_USDC);
const MIN = 60;
const DAY = 86400;

/** @type {Record<string, any>} */
const plans = {
  'mention-only': { body: (n) => `Related to #${n}`, closeFirst: 'completed' },
  'wrong-branch': { base: 'release-1.x' },
  'not-claimant': { botPull: true },
  'not-planned': { body: (n) => `Fixes #${n}`, closeFirst: 'not_planned' },
  'second-closer': { second: true },
  reverted: { veto: 3600, revert: true, pick: 'last' },
  unregistered: { register: false, fixLater: 'register' },
  expired: { lock: 12 * MIN, afterDeadline: true },
  predates: { fundAfterMerge: true },
  'no-trustline': { token: 'usdc', amount: '5', fixLater: 'trust' },
  unmerged: { closeUnmerged: true },
};

const session = { repo: REPO, contract: chain.contractId, treasury, maintainer: me, started: stamp(), finished: null, answerKeyCommit: execFileSync('git', ['log', '-1', '--format=%H %cI', '--', 'traces/live-answer-key.json'], { cwd: repoRoot, encoding: 'utf8' }).trim(), cases: [], runs: [] };
const cases = key.cases.filter((c) => wanted(c.case)).map((c) => ({ ...c, plan: plans[c.case] ?? {}, steps: [] }));
const step = (c, action, extra = {}) => {
  c.steps.push({ at: stamp(), action, ...extra });
  log(c.case, action, JSON.stringify(extra));
};

async function fund(c) {
  const p = c.plan;
  const token = p.token === 'usdc' ? usdc : xlm;
  const now = await chain.now();
  const tx = await chain.create(admin, { releaser: treasury, token, amount: toUnits(p.amount ?? '10'), repo: REPO, issue: c.issue, deadline: now + (p.lock ?? 2 * DAY), vetoWindow: p.veto ?? 30 }, { as: asTreasury });
  c.bounty = tx.value;
  step(c, 'bounty locked by the treasury', { bounty: c.bounty, tx: tx.hash, feeStroops: tx.feeStroops });
}

async function claim(c) {
  c.contributor = Keypair.random();
  await chain.friendbot(c.contributor.publicKey());
  gh('POST', `issues/${c.issue}/comments`, { body: `/claim ${c.contributor.publicKey()}` });
  step(c, 'claim comment posted', { address: c.contributor.publicKey() });
  if (c.plan.register !== false) {
    const tx = await chain.register(keypairSigner(c.contributor.secret()), c.bounty);
    step(c, 'address registered on-chain by its owner', { tx: tx.hash });
  }
}

// ---- Phase A: issues, bounties, claims --------------------------------------------------------
const startedA = stamp();
if (cases.some((c) => c.plan.token === 'usdc')) {
  if ((await chain.balance(usdc, treasury).catch(() => 0n)) < toUnits('5')) {
    await chain.trust(admin, TESTNET_USDC).catch(() => {});
    await chain.buy(admin, TESTNET_USDC, '6', '200');
    const { Address, nativeToScVal } = await import('@stellar/stellar-sdk');
    await chain.invoke(admin, usdc, 'transfer', [new Address(admin.publicKey).toScVal(), new Address(treasury).toScVal(), nativeToScVal(toUnits('6'), { type: 'i128' })]);
    log('treasury topped up with 6 testnet USDC');
  }
}
for (const c of cases) {
  c.issue = gh('POST', 'issues', { title: `Session ${session.started.slice(0, 16)}: ${c.case}`, body: `${c.what}.\n\nPart of a scripted live session; see https://github.com/satanrayshe/squashpay/blob/main/traces/INDEX.md.`, assignees: [me] }).number;
  step(c, 'issue opened and assigned', { issue: c.issue });
  if (c.plan.botPull) {
    gh('POST', 'actions/workflows/bot-pr.yml/dispatches', { ref: 'main', inputs: { issue: String(c.issue), label: `s${c.issue}` } });
    step(c, 'asked the Actions bot to open a pull request that closes the issue');
  }
  if (!c.plan.fundAfterMerge) {
    await fund(c);
    await claim(c);
  }
}
await idle(startedA, { expect: 1 });

// ---- Phase B: merges, one at a time -----------------------------------------------------------
async function collect(c, since, expect = 1) {
  const runs = await idle(since, { expect });
  for (const r of runs) if (!c.runs?.includes(r.id)) (c.runs ??= []).push(r.id);
}

for (const c of cases) {
  const p = c.plan;
  const label = `s${c.issue}`;
  const title = `Add note for ${c.case}`;
  const body = (p.body ?? ((n) => `Closes #${n}`))(c.issue);
  if (p.closeFirst) {
    gh('PATCH', `issues/${c.issue}`, { state: 'closed', state_reason: p.closeFirst });
    step(c, `issue closed by hand as ${p.closeFirst}`);
    await sleep(3000);
  }
  if (p.afterDeadline) {
    const deadline = (await chain.get(c.bounty)).deadline;
    while ((await chain.now()) <= deadline) await sleep(10000);
    step(c, 'bounty deadline has passed');
  }
  if (p.botPull) {
    for (let i = 0; i < 40 && !c.pr; i += 1) {
      c.pr = gh('GET', `pulls?state=open&head=${REPO.split('/')[0]}:bot/${label}`)[0]?.number;
      if (!c.pr) await sleep(5000);
    }
    step(c, 'pull request opened by github-actions[bot]', { pr: c.pr });
  } else {
    c.pr = openPull(label, { title, body, base: p.base });
    step(c, 'pull request opened', { pr: c.pr, body, base: p.base ?? 'main' });
  }
  const since = stamp();
  if (p.closeUnmerged) {
    gh('PATCH', `pulls/${c.pr}`, { state: 'closed' });
    step(c, 'pull request closed without merging');
  } else {
    const m = merge(c.pr);
    c.mergeSha = m.sha;
    step(c, 'pull request merged', { sha: m.sha });
  }
  if (p.base && p.base !== 'main') {
    gh('PATCH', `issues/${c.issue}`, { state: 'closed', state_reason: 'completed' });
    step(c, 'issue closed by hand as completed');
  }
  // Merges into the default branch start a run (push event); the other two cases start none.
  if (!p.closeUnmerged && !(p.base && p.base !== 'main')) await collect(c, since);

  if (p.second) {
    c.firstPr = c.pr;
    c.pr = openPull(`${label}b`, { title: `${title} again`, body });
    const again = stamp();
    merge(c.pr);
    step(c, 'second pull request with the same closing keyword merged', { pr: c.pr });
    await collect(c, again);
  }
  if (p.revert) {
    const again = stamp();
    c.revertPr = revert(label, c.pr, title, c.mergeSha);
    step(c, 'pull request reverted inside the veto window', { revertPr: c.revertPr });
    await collect(c, again);
  }
  if (p.fundAfterMerge) {
    await fund(c);
    await claim(c);
  }
}

// ---- Phase C: late fixes, then one sweep ------------------------------------------------------
for (const c of cases) {
  if (c.plan.fixLater === 'register') {
    const tx = await chain.register(keypairSigner(c.contributor.secret()), c.bounty);
    step(c, 'address registered on-chain after the refusal', { tx: tx.hash });
  }
  if (c.plan.fixLater === 'trust') {
    const tx = await chain.trust(keypairSigner(c.contributor.secret()), TESTNET_USDC);
    step(c, 'USDC trustline added after the refusal', { tx: tx.hash });
  }
}
await sleep(20000); // let the runs started by the claim comments above get going
await idle(startedA, { expect: 1 });
const sweepAt = stamp();
gh('POST', 'actions/workflows/squashpay.yml/dispatches', { ref: 'main' });
log('sweep dispatched');
const sweepRuns = await idle(sweepAt, { expect: 1, timeout: 900 });

// ---- Collect the Action's traces and score ----------------------------------------------------
const allRuns = gh('GET', `actions/workflows/squashpay.yml/runs?per_page=100&created=${encodeURIComponent(`>=${startedA.slice(0, 19)}Z`)}`).workflow_runs;
const records = [];
const dir = mkdtempSync(join(tmpdir(), 'squashpay-traces-'));
for (const r of allRuns) {
  session.runs.push({ id: r.id, event: r.event, conclusion: r.conclusion, url: r.html_url, started: r.run_started_at, updated: r.updated_at });
  try {
    execFileSync('gh', ['run', 'download', String(r.id), '-R', REPO, '-D', join(dir, String(r.id))], { stdio: 'pipe' });
  } catch {
    continue; // a run with nothing to decide uploads an empty list or nothing
  }
  for (const sub of readdirSync(join(dir, String(r.id)), { recursive: true })) {
    if (!String(sub).endsWith('.json')) continue;
    for (const rec of JSON.parse(readFileSync(join(dir, String(r.id), String(sub)), 'utf8'))) records.push({ ...rec, run: r.id, runUrl: r.html_url, runEvent: r.event, runStarted: r.run_started_at });
  }
}
records.sort((a, b) => a.runStarted.localeCompare(b.runStarted));

for (const c of cases) {
  const mine = records.filter((r) => r.bounty === c.bounty && (r.pr === c.pr || (!r.pr && r.kind === 'refunded')));
  const deciding = mine.filter((r) => r.pr === c.pr && r.code);
  let decision = c.plan.pick === 'last' ? deciding.at(-1) : deciding[0];
  let decidedBy = decision ? `Action run ${decision.run}` : null;
  if (!decision) {
    // No Action record (for example a pull request closed unmerged is never examined): take the decision read-only here.
    const bounty = await chain.get(c.bounty);
    const facts = await gatherFacts({ gh: github, chain, openClaims: false }, REPO, c.pr, c.issue, { ...bounty, status: 0 });
    const v = decide(facts);
    decision = { kind: v.pay ? 'would-pay' : 'refused', code: v.code, failed: v.failed, naive: decideNaive(facts).pay ? 'pay' : 'refuse', facts };
    decidedBy = 'read-only check by this script; the Action does not examine this event';
  }
  const final = c.bounty ? await chain.get(c.bounty) : null;
  const paid = mine.find((r) => r.kind === 'paid');
  const mergedAt = decision.facts?.pr?.mergedAt ? Math.floor(new Date(decision.facts.pr.mergedAt).getTime() / 1000) : null;
  const verifierPays = decision.code === 'PAY';
  session.cases.push({
    case: c.case,
    what: c.what,
    issue: c.issue,
    bounty: c.bounty,
    pr: c.pr,
    firstPr: c.firstPr,
    revertPr: c.revertPr,
    payee: c.contributor?.publicKey(),
    expected: { pay: c.pay, mustFail: c.mustFail },
    verifier: { pays: verifierPays, failed: decision.failed ?? [], decidedBy, correct: verifierPays === c.pay && (c.pay || (decision.failed ?? []).includes(c.mustFail)) },
    baseline: { pays: decision.naive === 'pay', correct: (decision.naive === 'pay') === c.pay },
    later: mine.filter((r) => r !== decision).map((r) => ({ kind: r.kind, run: r.run, failed: r.failed, tx: r.tx })),
    finalStatus: final ? ['open', 'release proposed', 'released', 'refunded', 'cancelled'][final.status] : null,
    payout: paid && c.pay ? { proposeTx: paid.proposeTx, finalizeTx: paid.tx, feeStroops: paid.feeStroops, mergedAt, settledAt: final.settled, secondsFromMergeToPaid: mergedAt ? final.settled - mergedAt : null } : undefined,
    steps: c.steps,
    records: mine.map((r) => ({ ...r, facts: r === decision ? r.facts : undefined })),
    facts: decision.facts,
  });
}
session.finished = stamp();
const n = session.cases.length;
const traps = session.cases.filter((c) => !c.expected.pay);
session.score = {
  cases: n,
  verifierCorrect: session.cases.filter((c) => c.verifier.correct).length,
  baselineCorrect: session.cases.filter((c) => c.baseline.correct).length,
  traps: traps.length,
  trapsPaidByVerifier: traps.filter((c) => c.verifier.pays).length,
  trapsPaidByBaseline: traps.filter((c) => c.baseline.pays).length,
};
writeFileSync(`${repoRoot}${OUT}`, `${JSON.stringify(session, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 1)}\n`);
log('written', OUT, JSON.stringify(session.score), `sweep run ${sweepRuns[0]?.html_url}`);
