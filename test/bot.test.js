import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleEvent, onMerge, sweep, syncClaim } from '../src/bot.js';
import { DAY, HOUR, REPO, world } from './helpers.js';

const OPEN = 0;
const PROPOSED = 1;
const RELEASED = 2;
const REFUNDED = 3;
const status = async (w, id) => (await w.chain.get(id)).status;
const event = (issue, comment) => ({ action: 'created', repository: { full_name: REPO }, issue: { number: issue }, comment });

test('full job: claim, register, merge, proposal, veto window, payout, receipt', async () => {
  const w = world();
  const id = await w.ready(7, { window: HOUR });
  w.hub.pull(42, { author: 'alice', title: 'Fix widget', body: 'Closes #7' });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));

  assert.equal(rec.kind, 'proposed');
  assert.equal(rec.to, w.alice.publicKey);
  assert.equal(await status(w, id), PROPOSED);
  assert.match(w.hub.posted.at(-1).body, /Bounty release proposed: 25 USDC to @alice/);
  assert.match(w.hub.posted.at(-1).body, /unless the funder vetoes/);

  // Inside the window a sweep changes nothing.
  w.hub.tick(HOUR / 2);
  assert.deepEqual((await sweep(w.ctx, REPO)).map((r) => r.kind), ['veto-window']);

  w.hub.tick(HOUR);
  const [paid] = await sweep(w.ctx, REPO);
  assert.equal(paid.kind, 'paid');
  assert.equal(await status(w, id), RELEASED);
  const receipt = w.hub.posted.at(-1);
  assert.equal(receipt.number, 42);
  assert.match(receipt.body, /Bounty paid: 25 USDC/);
  assert.match(receipt.body, /explorer\.test\/tx\//);
});

test('a short veto window is waited out inside the same run', async () => {
  const w = world();
  const id = await w.ready(7, { window: 20 });
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));
  assert.equal(rec.kind, 'paid');
  assert.ok(rec.proposeTx && rec.tx);
  assert.equal(await status(w, id), RELEASED);
  assert.match(w.hub.posted.at(-1).body, /Bounty paid: 25 USDC to @alice/);
});

test('a vetoed release is not paid and not proposed again', async () => {
  const w = world();
  const id = await w.ready(7, { window: HOUR });
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  await onMerge(w.ctx, REPO, w.merged(42));
  await w.chain.veto(w.funder, id);
  w.hub.tick(2 * HOUR);
  const recs = await sweep(w.ctx, REPO);
  assert.deepEqual(recs.map((r) => r.kind), ['vetoed-earlier']);
  assert.equal(await status(w, id), OPEN);
});

test('trap: a mention does not pay', async () => {
  const w = world();
  const id = await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Related to #7' });
  const payload = w.merged(42);
  w.hub.close(7, 'COMPLETED'); // the maintainer closes it by hand
  const [rec] = await onMerge(w.ctx, REPO, payload);
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['CLOSING_REFERENCE', 'CLOSED_BY_THIS_MERGE']);
  assert.equal(await status(w, id), OPEN);
  assert.match(w.hub.posted.at(-1).body, /Bounty not paid/);
});

test('trap: merged into a branch that is not the default', async () => {
  const w = world();
  await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7', base: 'release-1.x' });
  const payload = w.merged(42);
  w.hub.close(7, 'COMPLETED');
  const [rec] = await onMerge(w.ctx, REPO, payload);
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['DEFAULT_BRANCH', 'CLOSING_REFERENCE', 'CLOSED_BY_THIS_MERGE']);
});

test('trap: the author is not the claimant', async () => {
  const w = world();
  await w.ready(7);
  w.hub.pull(42, { author: 'mallory', body: 'Closes #7' });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['AUTHOR_IS_CLAIMANT']);
});

test('trap: the issue was closed as not planned before the merge', async () => {
  const w = world();
  await w.ready(7);
  w.hub.close(7, 'NOT_PLANNED');
  w.hub.tick(HOUR);
  w.hub.pull(42, { author: 'alice', body: 'Fixes #7' });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['ISSUE_COMPLETED', 'CLOSED_BY_THIS_MERGE']);
});

test('trap: two pull requests close the same issue; the second is refused whichever is checked first', async () => {
  const w = world();
  const id = await w.ready(7, { window: HOUR });
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  w.hub.pull(43, { author: 'alice', body: 'Closes #7' });
  w.hub.merge(42);
  w.hub.tick(900);
  const [second] = await onMerge(w.ctx, REPO, w.merged(43));
  assert.equal(second.kind, 'refused');
  assert.deepEqual(second.failed, ['CLOSED_BY_THIS_MERGE']);
  assert.equal(await status(w, id), OPEN);
  const recs = await sweep(w.ctx, REPO);
  assert.equal(recs.find((r) => r.pr === 42).kind, 'proposed');
});

test('trap: merged, then reverted', async () => {
  const w = world();
  const id = await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  w.hub.merge(42);
  w.hub.tick(120);
  w.hub.revert(42, 43);
  w.hub.tick(60);
  const rec = (await sweep(w.ctx, REPO)).find((r) => r.pr === 42);
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['NOT_REVERTED']);
  assert.equal(await status(w, id), OPEN);
});

test('trap: the bounty expired before the merge; the sweep refunds it', async () => {
  const w = world();
  const id = await w.ready(7, { days: 1 });
  w.hub.tick(2 * DAY);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['BEFORE_DEADLINE']);
  const [refund] = await sweep(w.ctx, REPO);
  assert.equal(refund.kind, 'refunded');
  assert.equal(await status(w, id), REFUNDED);
  assert.match(w.hub.posted.at(-1).body, /Bounty refunded/);
});

test('trap: the claimed address cannot receive the token; a later sweep pays once it can', async () => {
  const w = world();
  w.chain.noTrustline.add(w.alice.publicKey);
  const id = await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['RECIPIENT_READY']);
  w.chain.noTrustline.clear();
  w.hub.tick(HOUR);
  assert.equal((await sweep(w.ctx, REPO)).find((r) => r.pr === 42).kind, 'paid');
  assert.equal(await status(w, id), RELEASED);
});

test('trap: the claimed address never registered on-chain', async () => {
  const w = world();
  const id = await w.ready(7, { register: false });
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['REGISTERED_ON_CHAIN']);
  await w.chain.register(w.alice, id);
  w.hub.tick(60);
  assert.equal((await sweep(w.ctx, REPO)).find((r) => r.pr === 42).kind, 'paid');
});

test('trap: nobody claimed', async () => {
  const w = world();
  w.hub.issue(7, { assignees: ['alice'] });
  await w.chain.create(w.funder, { releaser: w.ci.publicKey, token: 'CTOKEN', amount: 1n, repo: REPO, issue: 7, deadline: w.now() + DAY });
  w.hub.tick(60);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['CLAIMED', 'AUTHOR_IS_CLAIMANT', 'REGISTERED_ON_CHAIN', 'RECIPIENT_READY']);
});

test('trap: the merge predates the bounty', async () => {
  const w = world();
  w.hub.issue(7, { assignees: ['alice'] });
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  w.hub.merge(42);
  w.hub.tick(HOUR);
  const { value: id } = await w.chain.create(w.funder, { releaser: w.ci.publicKey, token: 'CTOKEN', amount: 1n, repo: REPO, issue: 7, deadline: w.now() + DAY });
  w.hub.comment(7, 'alice', `/claim ${w.alice.publicKey}`);
  await w.chain.register(w.alice, id);
  assert.deepEqual((await sweep(w.ctx, REPO)).find((r) => r.pr === 42).failed, ['MERGED_AFTER_FUNDING']);
});

test('the bot only acts on bounties that name its releaser', async () => {
  const w = world();
  w.hub.issue(7, { assignees: ['alice'] });
  const { value: id } = await w.chain.create(w.funder, { releaser: w.key().publicKey, token: 'CTOKEN', amount: 1n, repo: REPO, issue: 7, deadline: w.now() + DAY });
  w.hub.comment(7, 'alice', `/claim ${w.alice.publicKey}`);
  await w.chain.register(w.alice, id);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  assert.deepEqual(await onMerge(w.ctx, REPO, w.merged(42)), []);
  assert.deepEqual(await sweep(w.ctx, REPO), []);
});

test('a treasury releaser is used through its authorizer', async () => {
  const w = world();
  const treasury = { address: 'CTREASURY', signAuthEntry: async (e) => e };
  w.ctx.as = treasury;
  w.hub.issue(7, { assignees: ['alice'] });
  const { value: id } = await w.chain.create(w.funder, { releaser: 'CTREASURY', token: 'CTOKEN', amount: 1n, repo: REPO, issue: 7, deadline: w.now() + DAY }, { as: treasury });
  w.hub.comment(7, 'alice', `/claim ${w.alice.publicKey}`);
  await w.chain.register(w.alice, id);
  w.hub.tick(60);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));
  assert.equal(rec.kind, 'paid');
});

test('a claim tells the contributor to register; after registering it says so', async () => {
  const w = world();
  const id = await w.ready(7, { register: false });
  let recs = await syncClaim(w.ctx, REPO, 7, { by: 'alice' });
  assert.equal(recs[0].kind, 'claim-unregistered');
  assert.match(w.hub.posted.at(-1).body, /one step left for @alice/);
  await w.chain.register(w.alice, id);
  recs = await syncClaim(w.ctx, REPO, 7, { by: 'alice' });
  assert.equal(recs[0].kind, 'claim-registered');
  assert.match(w.hub.posted.at(-1).body, /can no longer withdraw/);
});

test('claims by people who are not assigned are noted but do not count', async () => {
  const w = world();
  await w.ready(7, { register: false });
  const comment = w.hub.comment(7, 'mallory', `/claim ${w.key().publicKey}`);
  const recs = await handleEvent(w.ctx, 'issue_comment', event(7, comment));
  assert.equal(recs[0].login, 'alice'); // the claim still belongs to the assignee
  assert.match(w.hub.posted.at(-1).body, /@mallory the claim on this issue is held by @alice/);
});

test('an unreadable claim gets a reply, and bot comments are ignored', async () => {
  const w = world();
  await w.ready(7);
  const bad = w.hub.comment(7, 'alice', '/claim GNOTANADDRESS');
  const recs = await handleEvent(w.ctx, 'issue_comment', event(7, bad));
  assert.equal(recs[0].kind, 'claim-invalid');
  const bot = w.hub.comment(7, 'github-actions[bot]', `/claim ${w.key().publicKey}`, 'Bot');
  assert.deepEqual(await handleEvent(w.ctx, 'issue_comment', event(7, bot)), []);
  const { claim } = await import('../src/claims.js').then(async (m) => m.resolveClaim((await w.ctx.gh.issueThread(REPO, 7)).comments, ['github-actions[bot]', 'alice']));
  assert.equal(claim.login, 'alice');
});

test('/bounty reports what is locked', async () => {
  const w = world();
  await w.ready(7, { window: HOUR });
  await handleEvent(w.ctx, 'issue_comment', event(7, w.hub.comment(7, 'someone', '/bounty')));
  assert.match(w.hub.posted.at(-1).body, /\*\*25 USDC\*\*/);
  assert.match(w.hub.posted.at(-1).body, /60 min/);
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
  assert.equal(await status(w, paid), RELEASED);
  assert.equal(await status(w, waiting), OPEN);
  assert.equal(await status(w, expired), REFUNDED);

  const posts = w.hub.posted.length;
  assert.deepEqual((await sweep(w.ctx, REPO)).map((r) => r.kind), ['waiting']);
  assert.equal(w.hub.posted.length, posts);
});

test('a refusal is commented once, however often the sweep runs', async () => {
  const w = world();
  await w.ready(7);
  w.hub.pull(42, { author: 'mallory', body: 'Closes #7' });
  await onMerge(w.ctx, REPO, w.merged(42));
  const posts = w.hub.posted.length;
  await sweep(w.ctx, REPO);
  await sweep(w.ctx, REPO);
  assert.equal(w.hub.posted.length, posts);
});

test('a dry run decides but sends nothing', async () => {
  const w = world({ dryRun: true });
  const id = await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));
  assert.equal(rec.kind, 'would-pay');
  assert.equal(await status(w, id), OPEN);
  assert.equal(w.hub.posted.length, 0);
});

test('unmerged pull requests and unrelated events do nothing', async () => {
  const w = world();
  await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const payload = { action: 'closed', repository: { full_name: REPO }, pull_request: w.hub.payload(42) };
  assert.deepEqual(await handleEvent(w.ctx, 'pull_request_target', payload), []);
  assert.deepEqual(await handleEvent(w.ctx, 'release', { repository: { full_name: REPO } }), []);
  assert.equal(w.hub.posted.length, 0);
});

test('a revert inside the veto window withdraws the release', async () => {
  const w = world();
  // The treasury funds and releases, so the bot's key may veto in its name.
  const treasury = { address: 'CTREASURY', signAuthEntry: async (e) => e };
  w.ctx.as = treasury;
  w.hub.issue(7, { assignees: ['alice'] });
  const { value: id } = await w.chain.create(w.ci, { releaser: 'CTREASURY', token: 'CTOKEN', amount: 250_000_000n, repo: REPO, issue: 7, deadline: w.now() + DAY, vetoWindow: HOUR }, { as: treasury });
  w.hub.comment(7, 'alice', `/claim ${w.alice.publicKey}`);
  await w.chain.register(w.alice, id);
  w.hub.tick(60);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));
  assert.equal(rec.kind, 'proposed');
  assert.equal(rec.naive, 'pay');

  w.hub.tick(300);
  w.hub.revert(42, 43);
  w.hub.tick(60);
  const [again] = await sweep(w.ctx, REPO);
  assert.equal(again.kind, 'withdrawn');
  assert.deepEqual(again.failed, ['NOT_REVERTED']);
  assert.equal(await status(w, id), OPEN);
  assert.match(w.hub.posted.at(-1).body, /Bounty release withdrawn/);

  w.hub.tick(2 * HOUR);
  assert.deepEqual((await sweep(w.ctx, REPO)).map((r) => r.kind), ['vetoed-earlier']);
});

test('a later pull request on an already settled bounty is recorded but not commented', async () => {
  const w = world();
  await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  w.hub.pull(43, { author: 'alice', body: 'Closes #7' });
  await onMerge(w.ctx, REPO, w.merged(42));
  const posts = w.hub.posted.length;
  w.hub.tick(600);
  const [rec] = await onMerge(w.ctx, REPO, w.merged(43));
  assert.equal(rec.kind, 'refused');
  assert.deepEqual(rec.failed, ['CLOSED_BY_THIS_MERGE', 'BOUNTY_OPEN']);
  assert.equal(rec.naive, 'refuse');
  assert.equal(w.hub.posted.length, posts);
});

test('a push to the default branch settles the pull requests its commits came from', async () => {
  const w = world();
  const id = await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const pr = w.merged(42);
  const push = (ref) => ({ ref, repository: { full_name: REPO, default_branch: 'main' }, commits: [{ id: pr.merge_commit_sha }] });
  assert.deepEqual(await handleEvent(w.ctx, 'push', push('refs/heads/other')), []);
  const [rec] = await handleEvent(w.ctx, 'push', push('refs/heads/main'));
  assert.equal(rec.kind, 'paid');
  assert.equal(await status(w, id), RELEASED);
  assert.deepEqual(await handleEvent(w.ctx, 'push', push('refs/heads/main')), []);
});

test('an issue linked in the sidebar, with no mention in the text, is paid at merge', async () => {
  const w = world();
  const id = await w.ready(7);
  w.hub.pull(42, { author: 'alice', body: 'Tidy the parser', linked: [7] });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));
  assert.equal(rec.kind, 'paid');
  assert.equal(await status(w, id), RELEASED);
});

test('a release proposed to an address other than the claimed one is withdrawn, not finalized', async () => {
  const w = world();
  const treasury = { address: 'CTREASURY', signAuthEntry: async (e) => e };
  w.ctx.as = treasury;
  w.hub.issue(7, { assignees: ['alice'] });
  const { value: id } = await w.chain.create(w.funder, { releaser: 'CTREASURY', token: 'CTOKEN', amount: 1n, repo: REPO, issue: 7, deadline: w.now() + DAY, vetoWindow: HOUR }, { as: treasury });
  w.hub.comment(7, 'alice', `/claim ${w.alice.publicKey}`);
  await w.chain.register(w.alice, id);
  w.hub.tick(60);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  w.merged(42);
  // Someone holding the CI key registers their own address and proposes alice's real pull request to it.
  const mallory = w.key();
  await w.chain.register(mallory, id);
  await w.chain.propose(w.ci, id, mallory.publicKey, 42, { as: treasury });
  w.hub.tick(2 * HOUR);
  const recs = await sweep(w.ctx, REPO);
  assert.deepEqual(recs.map((r) => [r.kind, r.code]), [['withdrawn', 'PAYEE_IS_CLAIMANT']]);
  assert.equal(await status(w, id), OPEN);
  assert.match(w.hub.posted.at(-1).body, /not the address claimed on the issue/);
});

test('a bounty that names the treasury as releaser but was funded by someone else is ignored', async () => {
  const w = world();
  w.ctx.as = { address: 'CTREASURY', signAuthEntry: async (e) => e };
  w.hub.issue(7, { assignees: ['alice'] });
  const { value: id } = await w.chain.create(w.key(), { releaser: 'CTREASURY', token: 'CFAKEUSDC', amount: 1n, repo: REPO, issue: 7, deadline: w.now() + DAY });
  w.hub.comment(7, 'alice', `/claim ${w.alice.publicKey}`);
  await w.chain.register(w.alice, id);
  w.hub.tick(60);
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  assert.deepEqual(await onMerge(w.ctx, REPO, w.merged(42)), []);
  assert.deepEqual(await sweep(w.ctx, REPO), []);
  assert.equal(await status(w, id), OPEN);
});

test('without any scheduled run, the next event in the repository finalizes a release that is due', async () => {
  const w = world();
  const id = await w.ready(7, { window: HOUR });
  w.hub.pull(42, { author: 'alice', body: 'Closes #7' });
  const [rec] = await onMerge(w.ctx, REPO, w.merged(42));
  assert.equal(rec.kind, 'proposed');
  w.hub.tick(2 * HOUR);
  w.hub.issue(8, {});
  const recs = await handleEvent(w.ctx, 'issue_comment', { action: 'created', repository: { full_name: REPO }, issue: { number: 8 }, comment: { body: 'thanks!', user: { login: 'bob', type: 'User' } } });
  assert.deepEqual(recs.map((r) => r.kind), ['paid']);
  assert.equal(await status(w, id), RELEASED);
});
