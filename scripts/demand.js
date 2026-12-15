#!/usr/bin/env node
// Read-only survey of public data: how many open GitHub issues carry the
// "Stellar Wave" label, which repositories they sit in, and which of those
// repositories are in the Stellar Wave program according to the program's
// public API. Also: on how many days of each month a Wave was running.
//
//   GITHUB_TOKEN=... node scripts/demand.js        writes traces/demand-<date>.json
//   node scripts/demand.js --from traces/demand-<date>.json
//       recompute the comparison from the issue counts already in that file
//       (the GitHub search takes about twelve minutes); the program list is read again
//
// Nothing is written to GitHub or to the Wave API.

import { readFileSync, writeFileSync } from 'node:fs';

const PROGRAM = 'https://wave-api.drips.network/api/wave-programs/fdc01c95-806f-4b6a-998b-a6ed37e0d81b';
const LABEL = 'Stellar Wave';
const from = process.argv.includes('--from') ? JSON.parse(readFileSync(process.argv[process.argv.indexOf('--from') + 1], 'utf8')) : null;
const token = process.env.GITHUB_TOKEN;
if (!token && !from) throw new Error('set GITHUB_TOKEN (any token; public data only)');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function getJson(url, headers = {}) {
  for (let i = 0; ; i += 1) {
    const res = await fetch(url, { headers: { 'user-agent': 'demand-survey/1.0', accept: 'application/json', ...headers } }).catch((e) => ({ ok: false, status: 0, statusText: String(e), headers: new Headers(), json: async () => ({}) }));
    if (res.ok) return res.json();
    const limited = res.status === 403 || res.status === 429;
    if (i >= 5 || !(limited || res.status === 0 || res.status >= 500)) throw new Error(`${url}: ${res.status} ${res.statusText}`);
    await sleep(limited ? 65_000 : 5_000);
  }
}

async function paged(path) {
  const all = [];
  for (let page = 1; ; page += 1) {
    const body = await getJson(`${PROGRAM}/${path}?limit=100&page=${page}`);
    all.push(...body.data);
    if (!body.pagination?.hasNextPage) return { rows: all, total: body.pagination?.total };
    await sleep(300);
  }
}

// --- the program, from its own API -----------------------------------------
const program = await getJson(PROGRAM);
const waves = (await paged('waves')).rows.sort((a, b) => a.waveNumber - b.waveNumber);
const programRepos = await paged('repos');
log(`program: ${programRepos.rows.length} repositories listed (API total ${programRepos.total}), ${waves.length} waves`);
const statusOf = new Map(programRepos.rows.map((r) => [r.repo.gitHubRepoFullName.toLowerCase(), r.status]));

// --- labelled open issues, from GitHub search --------------------------------
// The search API returns at most 1,000 results per query, so the query is cut
// into windows of creation time, each small enough to be read in full.
const gh = (q, page) => getJson(`https://api.github.com/search/issues?q=${encodeURIComponent(q)}&per_page=100&page=${page}&sort=created&order=asc`, { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' });
const base = `label:"${LABEL}" is:issue is:open`;
const iso = (ms) => new Date(ms).toISOString().slice(0, 19) + 'Z';
const perRepo = new Map();
const seen = new Set();
let requests = 0;
async function search(q, page) {
  requests += 1;
  await sleep(2100); // the search API allows 30 requests a minute
  return gh(q, page);
}
const grandTotal = from ? from.github.totalReportedBySearch : (await search(base, 1)).total_count;
log(`GitHub reports ${grandTotal} open issues labelled "${LABEL}"`);

async function window(from, to) {
  const q = `${base} created:${iso(from)}..${iso(to)}`;
  const first = await search(q, 1);
  if (first.total_count > 1000 && to - from > 1000) {
    const mid = Math.floor((from + to) / 2);
    await window(from, mid);
    await window(mid + 1000, to);
    return;
  }
  let items = first.items;
  for (let page = 1; ; page += 1) {
    for (const it of items) {
      if (seen.has(it.id)) continue;
      seen.add(it.id);
      const repo = it.repository_url.replace('https://api.github.com/repos/', '');
      const row = perRepo.get(repo) ?? { repo, openLabelled: 0, oldest: it.created_at, newest: it.created_at };
      row.openLabelled += 1;
      if (it.created_at < row.oldest) row.oldest = it.created_at;
      if (it.created_at > row.newest) row.newest = it.created_at;
      perRepo.set(repo, row);
    }
    // GitHub sometimes returns a short page in the middle of a result set, so only the count ends the loop.
    if (page * 100 >= Math.min(first.total_count, 1000)) break;
    items = (await search(q, page + 1)).items;
  }
  log(`  ${iso(from).slice(0, 10)}..${iso(to).slice(0, 10)}: ${first.total_count} issues (${seen.size} read so far)`);
}
const startedAt = from ? new Date(from.takenAt) : new Date();
if (from) for (const { program: _, sameNameAsApproved: __, ...r } of from.repositories) perRepo.set(r.repo, r);
else await window(Date.parse('2025-01-01T00:00:00Z'), startedAt.getTime());

// --- compare ----------------------------------------------------------------
// A repository transferred to another owner keeps its name: flag those, and leave them out of the conservative count.
const approvedByName = new Map(programRepos.rows.map((r) => [r.repo.gitHubRepoName.toLowerCase(), r.repo.gitHubRepoFullName]));
const repos = [...perRepo.values()]
  .map((r) => {
    const program = statusOf.get(r.repo.toLowerCase()) ?? 'not listed';
    const twin = program === 'not listed' ? approvedByName.get(r.repo.split('/')[1].toLowerCase()) : undefined;
    return twin ? { ...r, program, sameNameAsApproved: twin } : { ...r, program };
  }).sort((a, b) => b.openLabelled - a.openLabelled);
const group = (pred) => {
  const rows = repos.filter(pred);
  return { repositories: rows.length, openLabelledIssues: rows.reduce((n, r) => n + r.openLabelled, 0), owners: new Set(rows.map((r) => r.repo.split('/')[0].toLowerCase())).size };
};
const statuses = [...new Set(repos.map((r) => r.program))];
const outside = repos.filter((r) => r.program !== 'approved');

// --- days with a Wave running, per month -------------------------------------
const DAY = 86_400_000;
const inWave = (ms) => waves.some((w) => ms + DAY > Date.parse(w.startDate) && ms < Date.parse(w.endDate));
const months = {};
const firstDay = Date.parse(waves[0].startDate.slice(0, 7) + '-01T00:00:00Z');
const lastWaveEnd = Math.max(...waves.map((w) => Date.parse(w.endDate)));
const lastDay = Date.UTC(new Date(lastWaveEnd).getUTCFullYear(), new Date(lastWaveEnd).getUTCMonth() + 1, 1);
for (let d = firstDay; d < lastDay; d += DAY) {
  const key = new Date(d).toISOString().slice(0, 7);
  months[key] ??= { days: 0, daysWithWave: 0 };
  months[key].days += 1;
  if (inWave(d)) months[key].daysWithWave += 1;
}
const totals = Object.values(months).reduce((t, m) => ({ days: t.days + m.days, daysWithWave: t.daysWithWave + m.daysWithWave }), { days: 0, daysWithWave: 0 });

const out = {
  about: 'Open GitHub issues labelled "Stellar Wave", by repository, compared with the repositories listed by the Stellar Wave program\'s public API. Read-only; public data.',
  takenAt: startedAt.toISOString(),
  sources: { github: `search/issues q=${base} (windowed by creation time)`, program: PROGRAM, programRepos: `${PROGRAM}/repos`, waves: `${PROGRAM}/waves` },
  caveats: [
    'A repository is matched to the program by its full name, case-insensitively. A repository renamed or transferred since it was approved shows as "not listed"; those whose bare name equals an approved repository\'s are flagged (sameNameAsApproved) and excluded from outsideProgram.conservative.',
    'The program API returns approved repositories only, so "not listed" includes any that have applied and are waiting.',
    'A label proves that someone with triage rights in the repository applied it, not why. "not listed" covers repositories that never applied as well as any the API does not return.',
    'GitHub search counts move while the survey runs; issuesRead is what was actually read.',
    'A calendar day (UTC) counts as a Wave day if any part of it falls inside a Wave, including upcoming Waves the API already lists.',
  ],
  program: { name: program.name, approvedRepoCount: program.approvedRepoCount, approvedOrgCount: program.approvedOrgCount, issueCount: program.issueCount, waveCount: program.waveCount, reposReturnedByApi: programRepos.rows.length, reposByStatus: Object.fromEntries([...new Set(programRepos.rows.map((r) => r.status))].map((s) => [s, programRepos.rows.filter((r) => r.status === s).length])) },
  github: from ? from.github : { totalReportedBySearch: grandTotal, issuesRead: seen.size, repositories: repos.length, searchRequests: requests },
  byProgramStatus: Object.fromEntries(statuses.map((s) => [s, group((r) => r.program === s)])),
  outsideProgram: {
    ...group((r) => r.program !== 'approved'),
    repositoriesWith5OrMore: outside.filter((r) => r.openLabelled >= 5).length,
    issuesInRepositoriesWith5OrMore: outside.filter((r) => r.openLabelled >= 5).reduce((n, r) => n + r.openLabelled, 0),
    possiblyTransferred: group((r) => Boolean(r.sameNameAsApproved)),
    conservative: group((r) => r.program !== 'approved' && !r.sameNameAsApproved),
  },
  waves: waves.map((w) => ({ number: w.waveNumber, start: w.startDate, end: w.endDate, status: w.status, budgetUSD: w.budgetUSD })),
  waveDays: { months, totals, shareOfDaysWithoutWave: Number((1 - totals.daysWithWave / totals.days).toFixed(3)) },
  repositories: repos,
};
const file = `traces/demand-${startedAt.toISOString().slice(0, 10)}.json`;
writeFileSync(file, JSON.stringify(out, null, 1));
log(`written ${file}`, JSON.stringify({ github: out.github, byProgramStatus: out.byProgramStatus, outsideProgram: out.outsideProgram, waveDays: out.waveDays.totals }));
