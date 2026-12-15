import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decide, decideNaive } from '../src/verifier.js';

const ADDR = 'GA7QYNF7SOWQ3GLR2BGMZEHXAVIRZA4KVWLTJJFC7MGXUA74P7UJVSGZ';
const T = 1_800_000_000;
const at = (s) => new Date((T + s) * 1000).toISOString();

/** A set of facts on which every check passes; tests then break one thing. */
function good(overrides = {}) {
  const base = {
    repo: 'acme/widgets',
    defaultBranch: 'main',
    pr: { number: 42, merged: true, mergedAt: at(1000), base: 'main', author: 'alice', mergeSha: 'abc', title: 'Fix the widget', body: 'Closes #7', closes: [7], revertedBy: null },
    issue: { number: 7, isPullRequest: false, state: 'closed', stateReason: 'completed', assignees: ['alice'], closedAt: at(1001), closedBy: { pr: 42 } },
    claim: { login: 'alice', address: ADDR, commentId: 1 },
    claimProblem: null,
    anyClaim: true,
    bounty: { id: 1, status: 0, deadline: T + 86400, created: T, vetoWindow: 3600, amount: '25', symbol: 'USDC' },
    registered: true,
    recipient: { ok: true, detail: 'ok' },
    now: T + 1010,
  };
  const out = structuredClone(base);
  for (const [k, v] of Object.entries(overrides)) out[k] = v && typeof v === 'object' && out[k] && !Array.isArray(v) ? { ...out[k], ...v } : v;
  return out;
}

test('pays when every check passes', () => {
  const v = decide(good());
  assert.equal(v.pay, true);
  assert.equal(v.code, 'PAY');
  assert.equal(v.checks.length, 13);
  assert.deepEqual(v.failed, []);
});

const refusals = [
  ['PR_MERGED', { pr: { merged: false, mergedAt: null } }],
  ['DEFAULT_BRANCH', { pr: { base: 'release-1.x' } }],
  ['CLOSING_REFERENCE', { pr: { body: 'Related to #7', closes: [] } }],
  ['CLOSING_REFERENCE', { pr: { closes: [8] } }],
  ['ISSUE_COMPLETED', { issue: { stateReason: 'not_planned' } }],
  ['ISSUE_COMPLETED', { issue: { state: 'open', stateReason: null, closedAt: null } }],
  ['ISSUE_COMPLETED', { issue: { isPullRequest: true } }],
  ['CLOSED_BY_THIS_MERGE', { issue: { closedBy: { pr: 41 } } }],
  ['CLOSED_BY_THIS_MERGE', { issue: { closedBy: null, closedAt: at(100) } }],
  ['CLOSED_BY_THIS_MERGE', { issue: { closedBy: { commit: 'def' } } }],
  ['NOT_REVERTED', { pr: { revertedBy: 'pull request #43 reverted it' } }],
  ['BOUNTY_OPEN', { bounty: { status: 1 } }],
  ['BOUNTY_OPEN', { bounty: null }],
  ['BEFORE_DEADLINE', { bounty: { deadline: T + 500 } }],
  ['MERGED_AFTER_FUNDING', { bounty: { created: T + 2000 } }],
  ['CLAIMED', { claim: null, claimProblem: 'NO_CLAIM' }],
  ['AUTHOR_IS_CLAIMANT', { pr: { author: 'mallory' } }],
  ['REGISTERED_ON_CHAIN', { registered: false }],
  ['BOUNTY_OPEN', { bounty: { status: 1 } }],
  ['RECIPIENT_READY', { recipient: { ok: false, code: 'NO_TRUSTLINE', detail: 'no trustline' } }],
];

for (const [code, overrides] of refusals) {
  test(`refuses with ${code} when ${JSON.stringify(overrides)}`, () => {
    const v = decide(good(overrides));
    assert.equal(v.pay, false);
    assert.ok(v.failed.includes(code), `expected ${code} in ${v.failed}`);
    assert.equal(v.code, v.failed[0]);
  });
}

test('a refusal lists every failed check, not only the first', () => {
  const v = decide(good({ pr: { base: 'dev', author: 'mallory' }, recipient: { ok: false, code: 'NO_TRUSTLINE' } }));
  assert.deepEqual(v.failed, ['DEFAULT_BRANCH', 'AUTHOR_IS_CLAIMANT', 'RECIPIENT_READY']);
});

test('login comparison ignores case', () => {
  assert.equal(decide(good({ pr: { author: 'Alice' } })).pay, true);
});

test('a close by hand counts only after the merge and with the closing link', () => {
  assert.equal(decide(good({ issue: { closedBy: null, closedAt: at(5000) } })).pay, true);
  assert.equal(decide(good({ issue: { closedBy: null, closedAt: at(500) } })).pay, false);
  assert.deepEqual(decide(good({ pr: { closes: [] }, issue: { closedBy: null, closedAt: at(5000) } })).failed, ['CLOSING_REFERENCE', 'CLOSED_BY_THIS_MERGE']);
});

test('a close by the merge commit itself also counts', () => {
  assert.equal(decide(good({ issue: { closedBy: { commit: 'abc' } } })).pay, true);
});

test('the naive baseline pays on any mention with an open bounty', () => {
  assert.equal(decideNaive(good()).pay, true);
  assert.equal(decideNaive(good({ pr: { body: 'Related to #7', closes: [], author: 'mallory', base: 'dev' } })).pay, true);
  assert.equal(decideNaive(good({ pr: { body: 'no reference' } })).pay, false);
  assert.equal(decideNaive(good({ bounty: { status: 3 } })).pay, false);
  assert.equal(decideNaive(good({ pr: { merged: false } })).pay, false);
  assert.equal(decideNaive(good({ anyClaim: false })).pay, false);
});
