import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { handleEvent, onMerge, sweep, syncClaim } from '../src/bot.js';
import { DAY, REPO, world } from './helpers.js';

const pullOf = (hub, n) => hub.fetch(`https://api.github.com/repos/${REPO}/pulls/${n}`).then((r) => r.json());
const merge = async (w, n) => {
  w.hub.merge(n);
  w.hub.tick(5);
  return onMerge(w.ctx, REPO, await pullOf(w.hub, n));
};

test('full job: claim, approve, merge, payout, receipt', async () => {
  const w = world();
  const id = await w.ready(7);
  w.hub.pull(42, { author: 'alice', title: 'Fix widget', body: 'Closes #7' });
  const [rec] = await merge(w, 42);

  assert.equal(rec.kind, 'paid');
  assert.equal(rec.to, w.alice);
  assert.equal((await w.chain.get(id)).status, 1);
  assert.equal((await w.chain.get(id)).pr, 42);
  const receipt = w.hub.posted.at(-1);
  assert.equal(receipt.number, 42);
  assert.match(receipt.body, /Bounty paid: 25 USDC to @alice/);
  assert.match(receipt.body, /explorer\.test\/tx\//);
});

test('trap: a mention does not pay', async () => {
  const w = world();
  const id = await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Related to #7' });
  w.hub.merge(42);
  w.hub.tick(30);
  w.hub.close(7, 'completed'); // the maintainer closes it by hand
  const [rec] = await onMerge(w.ctx, REPO, await pullOf(w.hub, 42));
  assert.equal(rec.kind, 'refused');
  assert.equal(rec.code, 'CLOSING_KEYWORD');
  assert.equal((await w.chain.get(id)).status, 0);
  assert.match(w.hub.posted.at(-1).body, /Bounty not paid/);
});

test('trap: merged into a branch that is not the default', async () => {
  const w = world();
  await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7', base: 'release-1.x' });
  w.hub.merge(42);
  w.hub.tick(20);
  w.hub.close(7, 'completed');
  const [rec] = await onMerge(w.ctx, REPO, await pullOf(w.hub, 42));
  assert.equal(rec.kind, 'refused');
  assert.ok(rec.failed.includes('DEFAULT_BRANCH'));
});

test('trap: the author is not the claimant', async () => {
  const w = world();
  await w.ready(7);
  w.hub.pull(42, { author: 'mallory', body: 'Closes #7' });
  const [rec] = await merge(w, 42);
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['AUTHOR_IS_CLAIMANT']);
});

test('trap: the issue was closed as not planned before the merge', async () => {
  const w = world();
  await w.ready(7);
  w.hub.close(7, 'not_planned');
  w.hub.tick(3600);
  w.hub.pull(42, { author: 'alice', body: 'Fixes #7' });
  const [rec] = await merge(w, 42);
  assert.equal(rec.kind, 'refused');
  assert.ok(rec.failed.includes('ISSUE_COMPLETED'));
  assert.ok(rec.failed.includes('CLOSED_BY_THIS_MERGE'));
});

test('trap: two pull requests close the same issue; only the first is paid', async () => {
  const w = world();
  const id = await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  w.hub.pull(43, { author: 'alice', body: 'Closes #7' });
  const [first] = await merge(w, 42);
  assert.equal(first.kind, 'paid');
  w.hub.tick(600);
  const second = await merge(w, 43);
  assert.deepEqual(second, []); // the bounty is no longer open, so nothing is attempted
  assert.equal((await w.chain.get(id)).pr, 42);
});

test('trap: the second closer is refused even if it is verified first', async () => {
  const w = world();
  const id = await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  w.hub.pull(43, { author: 'alice', body: 'Closes #7' });
  w.hub.merge(42);
  w.hub.tick(900);
  w.hub.merge(43);
  w.hub.tick(5);
  const [rec] = await onMerge(w.ctx, REPO, await pullOf(w.hub, 43));
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['CLOSED_BY_THIS_MERGE']);
  assert.equal((await w.chain.get(id)).status, 0);
});

test('trap: merged, then reverted', async () => {
  const w = world();
  const id = await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  w.hub.merge(42);
  w.hub.tick(120);
  w.hub.revert(42, 43);
  w.hub.tick(60);
  const recs = await sweep(w.ctx, REPO);
  const rec = recs.find((r) => r.pr === 42);
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['NOT_REVERTED']);
  assert.equal((await w.chain.get(id)).status, 0);
});

test('trap: the bounty expired before the merge', async () => {
  const w = world();
  const id = await w.ready(7, { days: 1 });
  w.hub.tick(2 * DAY);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const [rec] = await merge(w, 42);
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['BEFORE_DEADLINE']);
  const [refund] = await sweep(w.ctx, REPO);
  assert.equal(refund.kind, 'refunded');
  assert.equal((await w.chain.get(id)).status, 2);
  assert.match(w.hub.posted.at(-1).body, /Bounty refunded/);
});

test('trap: the claimed address has no trustline', async () => {
  const w = world();
  w.chain.noTrustline.add(w.alice);
  const id = await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const [rec] = await merge(w, 42);
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['RECIPIENT_READY']);
  // Once the trustline exists, the next sweep pays without anyone asking.
  w.chain.noTrustline.clear();
  w.hub.tick(3600);
  const recs = await sweep(w.ctx, REPO);
  assert.equal(recs.find((r) => r.pr === 42).kind, 'paid');
  assert.equal((await w.chain.get(id)).status, 1);
});

test('trap: nobody registered an address', async () => {
  const w = world();
  w.hub.issue(7, { assignees: ['alice'] });
  await w.chain.create(w.funder, { releaser: w.releaser.publicKey, token: 'CTOKEN', amount: 1n, repo: REPO, issue: 7, deadline: w.now() + DAY });
  w.hub.tick(60);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const [rec] = await merge(w, 42);
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['CLAIMED', 'AUTHOR_IS_CLAIMANT', 'ASSIGNED_ON_CHAIN', 'ADDRESS_MATCHES', 'RECIPIENT_READY']);
});

test('trap: the merge predates the bounty', async () => {
  const w = world();
  w.hub.issue(7, { assignees: ['alice'] });
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  w.hub.merge(42);
  w.hub.tick(3600);
  const { value: id } = await w.chain.create(w.funder, { releaser: w.releaser.publicKey, token: 'CTOKEN', amount: 1n, repo: REPO, issue: 7, deadline: w.now() + DAY });
  w.hub.comment(7, 'alice', `/claim ${w.alice}`);
  await w.chain.assign(w.funder, id, w.alice);
  const recs = await sweep(w.ctx, REPO);
  assert.deepEqual(recs.find((r) => r.pr === 42).failed, ['MERGED_AFTER_FUNDING']);
});

test('the CI key cannot bind a locked bounty to its own address', async () => {
  const w = world();
  const id = await w.ready(7, { approve: false });
  const thief = Keypair.random().publicKey();
  await assert.rejects(w.chain.assign(w.releaser, id, thief), { code: 'NotAllowed' });
  await assert.rejects(w.chain.release(w.releaser, id, 1), { code: 'NotAssigned' });
  await assert.rejects(w.chain.cancel(w.releaser, id), { code: 'NotAllowed' });
});

test('a locked bounty waits for the funder; the bot says so', async () => {
  const w = world();
  const id = await w.ready(7, { approve: false });
  const recs = await syncClaim(w.ctx, REPO, 7, { by: 'alice' });
  assert.equal(recs[0].kind, 'claim-pending');
  assert.equal((await w.chain.get(id)).assignee, null);
  assert.match(w.hub.posted.at(-1).body, /waits for its funder/);
});

test('an auto-assign bounty is bound by the bot when the claim arrives', async () => {
  const w = world();
  w.hub.issue(7, { assignees: ['alice'] });
  const { value: id } = await w.chain.create(w.funder, { releaser: w.releaser.publicKey, token: 'CTOKEN', amount: 5n, repo: REPO, issue: 7, deadline: w.now() + DAY, autoAssign: true });
  const comment = w.hub.comment(7, 'alice', `/claim ${w.alice}`);
  const recs = await handleEvent(w.ctx, 'issue_comment', { action: 'created', repository: { full_name: REPO }, issue: { number: 7 }, comment });
  assert.equal(recs[0].kind, 'claim-assigned');
  assert.equal((await w.chain.get(id)).assignee, w.alice);
});

test('claims by people who are not assigned are noted but not bound', async () => {
  const w = world();
  w.hub.issue(7, { assignees: ['alice'] });
  const { value: id } = await w.chain.create(w.funder, { releaser: w.releaser.publicKey, token: 'CTOKEN', amount: 5n, repo: REPO, issue: 7, deadline: w.now() + DAY, autoAssign: true });
  const comment = w.hub.comment(7, 'mallory', `/claim ${Keypair.random().publicKey()}`);
  const recs = await handleEvent(w.ctx, 'issue_comment', { action: 'created', repository: { full_name: REPO }, issue: { number: 7 }, comment });
  assert.equal(recs[0].kind, 'claim-waiting');
  assert.equal((await w.chain.get(id)).assignee, null);
});

test('an unreadable claim gets a reply, and bot comments are ignored', async () => {
  const w = world();
  await w.ready(7);
  const bad = w.hub.comment(7, 'alice', '/claim GNOTANADDRESS');
  const recs = await handleEvent(w.ctx, 'issue_comment', { action: 'created', repository: { full_name: REPO }, issue: { number: 7 }, comment: bad });
  assert.equal(recs[0].kind, 'claim-invalid');
  const bot = w.hub.comment(7, 'github-actions[bot]', '/claim x', 'Bot');
  assert.deepEqual(await handleEvent(w.ctx, 'issue_comment', { action: 'created', repository: { full_name: REPO }, issue: { number: 7 }, comment: bot }), []);
});

test('/bounty reports what is locked', async () => {
  const w = world();
  await w.ready(7);
  const comment = w.hub.comment(7, 'someone', '/bounty');
  await handleEvent(w.ctx, 'issue_comment', { action: 'created', repository: { full_name: REPO }, issue: { number: 7 }, comment });
  assert.match(w.hub.posted.at(-1).body, /\*\*25 USDC\*\*/);
});

test('a sweep handles several bounties in one pass and never pays twice', async () => {
  const w = world();
  const paid = await w.ready(1);
  const waiting = await w.ready(2);
  const expired = await w.ready(3, { days: 1 });
  w.hub.pull(10, { author: 'alice', body: 'Closes #1' });
  w.hub.merge(10);
  w.hub.tick(2 * DAY);

  const first = await sweep(w.ctx, REPO);
  assert.deepEqual(first.map((r) => r.kind).sort(), ['paid', 'refunded', 'waiting']);
  assert.equal((await w.chain.get(paid)).status, 1);
  assert.equal((await w.chain.get(waiting)).status, 0);
  assert.equal((await w.chain.get(expired)).status, 2);

  const posts = w.hub.posted.length;
  const second = await sweep(w.ctx, REPO);
  assert.deepEqual(second.map((r) => r.kind), ['waiting']);
  assert.equal(w.hub.posted.length, posts);
});

test('a refusal is commented once, however often the sweep runs', async () => {
  const w = world();
  await w.ready(7);
  w.hub.pull(42, { author: 'mallory', body: 'Closes #7' });
  await merge(w, 42);
  const posts = w.hub.posted.length;
  await sweep(w.ctx, REPO);
  await sweep(w.ctx, REPO);
  assert.equal(w.hub.posted.length, posts);
});

test('unmerged pull requests and unrelated events do nothing', async () => {
  const w = world();
  await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const payload = { action: 'closed', repository: { full_name: REPO }, pull_request: { ...(await pullOf(w.hub, 42)), merged: false } };
  assert.deepEqual(await handleEvent(w.ctx, 'pull_request_target', payload), []);
  assert.deepEqual(await handleEvent(w.ctx, 'push', { repository: { full_name: REPO } }), []);
  assert.equal(w.hub.posted.length, 0);
});
