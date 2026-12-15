import { Keypair } from '@stellar/stellar-sdk';
import { makeGitHub } from '../src/github.js';
import { fakeChain } from '../src/testing/fake-chain.js';
import { fakeGitHub } from '../src/testing/fake-github.js';

export const REPO = 'acme/widgets';
export const T0 = 1_800_000_000;
export const DAY = 86_400;
export const HOUR = 3_600;

/** A repository, an escrow and a few people, all in memory. */
export function world(opts = {}) {
  const hub = fakeGitHub(REPO, { start: T0 });
  const now = () => hub.tick(0);
  const chain = fakeChain({ now });
  const key = () => ({ publicKey: Keypair.random().publicKey() });
  const funder = key();
  const ci = key();
  const alice = key();
  const ctx = { gh: makeGitHub({ transport: hub.transport }), chain, signer: ci, now, sleep: async () => hub.tick(5), openClaims: false, dashboardUrl: 'https://ledger.test/', ...opts };

  /**
   * Lock a bounty on a fresh issue assigned to alice, who has claimed it and
   * registered her address. `window` is the veto window in seconds.
   */
  async function ready(issue, { days = 30, window = 0, register = true, who = alice, login = 'alice' } = {}) {
    hub.issue(issue, { assignees: [login] });
    const { value: id } = await chain.create(funder, { releaser: ci.publicKey, token: 'CTOKEN', amount: 250_000_000n, repo: REPO, issue, deadline: now() + days * DAY, vetoWindow: window });
    hub.tick(60);
    hub.comment(issue, login, `/claim ${who.publicKey}`);
    if (register) await chain.register(who, id);
    hub.tick(60);
    return id;
  }

  /** Merge a pull request and hand the webhook payload to the bot a few seconds later. */
  const merged = (number) => {
    const payload = hub.merge(number);
    hub.tick(5);
    return payload;
  };

  return { hub, chain, ctx, funder, ci, alice, key, ready, merged, now };
}
