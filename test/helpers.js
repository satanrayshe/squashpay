import { Keypair } from '@stellar/stellar-sdk';
import { makeGitHub } from '../src/github.js';
import { fakeChain } from '../src/testing/fake-chain.js';
import { fakeGitHub } from '../src/testing/fake-github.js';

export const REPO = 'acme/widgets';
export const T0 = 1_800_000_000;
export const DAY = 86_400;

/** A repository, an escrow and three people, all in memory. */
export function world(opts = {}) {
  const hub = fakeGitHub(REPO, { start: T0 });
  const now = () => hub.tick(0);
  const chain = fakeChain({ now });
  const funder = { publicKey: Keypair.random().publicKey() };
  const releaser = { publicKey: Keypair.random().publicKey() };
  const alice = Keypair.random().publicKey();
  const ctx = { gh: makeGitHub({ fetch: hub.fetch }), chain, releaser, now, sleep: async () => {}, openClaims: false, dashboardUrl: 'https://ledger.test/', ...opts };

  /** Lock a bounty on a fresh issue that alice is assigned to and has claimed. */
  async function ready(issue, { autoAssign = false, days = 30, approve = true, address = alice } = {}) {
    hub.issue(issue, { assignees: ['alice'] });
    const { value: id } = await chain.create(funder, { releaser: releaser.publicKey, token: 'CTOKEN', amount: 250_000_000n, repo: REPO, issue, deadline: now() + days * DAY, autoAssign });
    hub.tick(60);
    hub.comment(issue, 'alice', `/claim ${address}`);
    if (approve) await chain.assign(funder, id, address);
    hub.tick(60);
    return id;
  }

  return { hub, chain, ctx, funder, releaser, alice, ready, now };
}
