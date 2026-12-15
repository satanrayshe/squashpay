// Print the tables used in the README from the committed traces, so every
// number there can be regenerated: node scripts/summarize.js
import { readFileSync, readdirSync } from 'node:fs';
import { repoRoot } from '../src/config.js';

const load = (f) => JSON.parse(readFileSync(`${repoRoot}traces/${f}`, 'utf8'));
const files = readdirSync(`${repoRoot}traces`);

const drillFile = files.filter((f) => /^drill-\d/.test(f)).sort().at(-1);
if (drillFile) {
  const d = load(drillFile);
  console.log(`### Leaked-key drill (traces/${drillFile}, ${d.repeats} repeats)\n`);
  console.log('| Attack with only the CI secret | Key in CI signs payments directly | Treasury + scoped CI key | Refused with |');
  console.log('|---|---|---|---|');
  for (const s of d.summary) console.log(`| ${s.what} | ${s.baseline.succeeded}/${s.baseline.of} succeeded, ${s.baseline.fundsLostXlm} XLM lost | ${s.treasury.succeeded}/${s.treasury.of} succeeded, ${s.treasury.fundsLostXlm} XLM lost | ${s.treasury.errors.map((e) => e.replace(/^.*?: /, '')).join('; ')} |`);
  const lost = (side) => d.summary.reduce((n, s) => n + Number(s[side].fundsLostXlm), 0);
  console.log(`\nTotal lost: baseline ${lost('baseline')} XLM, treasury ${lost('treasury')} XLM.`);
  const res = d.rounds.map((r) => r.residual[0]);
  console.log(`Residual (propose to an address the attacker registered): proposal accepted ${res.filter((r) => r.proposed.outcome === 'succeeds').length}/${res.length}, finalize inside the window refused ${res.filter((r) => r.finalizeInsideWindow.outcome === 'refused').length}/${res.length}, maintainer veto succeeded ${res.filter((r) => r.maintainerVeto.outcome === 'succeeds').length}/${res.length}, lost ${res.reduce((n, r) => n + Number(r.fundsLostXlm), 0)} XLM.\n`);
}

if (files.includes('live-session.json')) {
  const s = load('live-session.json');
  console.log(`### Live session (traces/live-session.json, ${s.started} to ${s.finished})\n`);
  console.log('| Case | Should pay | Verifier | Failed checks | Pay-on-mention baseline | Final state on-chain |');
  console.log('|---|---|---|---|---|---|');
  for (const c of s.cases) console.log(`| [${c.case}](https://github.com/${s.repo}/pull/${c.pr}) | ${c.expected.pay ? 'yes' : 'no'} | ${c.verifier.pays ? 'pays' : 'refuses'}${c.verifier.correct ? '' : ' (WRONG)'} | ${c.verifier.failed.join(', ')} | ${c.baseline.pays ? 'pays' : 'refuses'}${c.baseline.correct ? '' : ' (wrong)'} | ${c.finalStatus} |`);
  console.log(`\nScore: verifier ${s.score.verifierCorrect}/${s.score.cases}, baseline ${s.score.baselineCorrect}/${s.score.cases}; traps paid: verifier ${s.score.trapsPaidByVerifier}/${s.score.traps}, baseline ${s.score.trapsPaidByBaseline}/${s.score.traps}.`);
  const pays = s.cases.filter((c) => c.payout);
  const secs = pays.map((c) => c.payout.secondsFromMergeToPaid).sort((a, b) => a - b);
  const fees = pays.map((c) => Number(c.payout.feeStroops) / 1e7).sort((a, b) => a - b);
  const mid = (a) => a[Math.floor(a.length / 2)];
  console.log(`Paid at merge: ${pays.length} (the other ${s.cases.filter((c) => c.finalStatus === 'released').length - pays.length} released bounties are traps: one was paid to the earlier pull request that really closed it, two were paid by the later sweep once the contributor had registered or added the trustline); merge to paid ${secs[0]}-${secs.at(-1)} s (median ${mid(secs)} s); network fee for propose + finalize ${fees[0]}-${fees.at(-1)} XLM (median ${mid(fees)}).`);
  console.log(`Runs: ${s.runs.length} workflow runs recorded, ${s.runs.filter((r) => r.conclusion !== 'success').length} not successful.\n`);
}

if (files.includes('dry-run.json')) {
  const d = load('dry-run.json');
  console.log(`### Dry run on real merged pull requests (traces/dry-run.json, ${d.ranAt})\n`);
  console.log('| Repository | Merged PRs read | PR-issue pairs | Verifier would pay | Verifier refuses | Baseline pays, verifier refuses |');
  console.log('|---|---|---|---|---|---|');
  for (const r of d.repos) console.log(`| ${r.repo} | ${r.mergedPullRequests} | ${r.pairsChecked} | ${r.verifierWouldPay} | ${r.verifierRefuses} | ${r.paidByBaselineRefusedByVerifier} |`);
  const t = d.total;
  console.log(`| **Total** | ${t.mergedPullRequests} | ${t.pairsChecked} | ${t.verifierWouldPay} | ${t.verifierRefuses} | ${t.paidByBaselineRefusedByVerifier} |`);
  const refused = d.pairs.filter((p) => p.verifier === 'refuse');
  const has = (id) => refused.filter((p) => p.failed.includes(id)).length;
  console.log(`\nRefusals by check (a pair can fail several): no closing reference ${has('CLOSING_REFERENCE')}, not merged into the default branch ${has('DEFAULT_BRANCH')}, issue not closed as completed ${has('ISSUE_COMPLETED')}, closed by something else ${has('CLOSED_BY_THIS_MERGE')}, reverted ${has('NOT_REVERTED')}.`);
  console.log(`Pairs GitHub links as closing with no mention in the text (baseline misses them, verifier pays): ${d.pairs.filter((p) => p.baseline === 'refuse' && p.verifier === 'pay').length}.`);
}
