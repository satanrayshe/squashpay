// In-memory model of the escrow contract with the same rules and error names
// as contracts/escrow/src/lib.rs. Unit tests use it so the bot's logic can be
// tested without a network. The contract's own behaviour is tested in Rust.

import { EscrowError } from '../chain.js';

const fail = (code) => {
  throw new EscrowError(`the escrow refused: ${code}`, code);
};

/** @param {{now?: () => number, noTrustline?: string[], missing?: string[]}} [opts] */
export function fakeChain(opts = {}) {
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  /** @type {import('../chain.js').Bounty[]} */
  const bounties = [];
  const noTrustline = new Set(opts.noTrustline ?? []);
  const missing = new Set(opts.missing ?? []);
  let txs = 0;
  const tx = (value) => ({ hash: (++txs).toString(16).padStart(64, '0'), value, feeStroops: '50000', ledger: txs });
  const open = (id) => {
    const b = bounties[id - 1] ?? fail('NotFound');
    if (b.status !== 0) fail('NotOpen');
    return b;
  };

  return {
    contractId: 'CDEMO',
    bounties,
    noTrustline,
    now: async () => now(),
    txUrl: (hash) => `https://explorer.test/tx/${hash}`,
    contractUrl: () => 'https://explorer.test/contract/CDEMO',
    accountUrl: (a) => `https://explorer.test/account/${a}`,
    tokenInfo: async () => ({ symbol: 'USDC', decimals: 7, asset: null }),
    recipientReady: async (address) =>
      missing.has(address)
        ? { ok: false, code: 'ACCOUNT_MISSING', detail: 'the account does not exist on this network yet' }
        : noTrustline.has(address)
          ? { ok: false, code: 'NO_TRUSTLINE', detail: 'the account has no trustline for USDC' }
          : { ok: true, detail: 'the account has a USDC trustline' },
    count: async () => bounties.length,
    get: async (id) => ({ ...(bounties[id - 1] ?? fail('NotFound')) }),
    all: async () => bounties.map((b) => ({ ...b })),
    forIssue: async (repo, issue) => bounties.filter((b) => b.repo === repo && b.issue === issue).map((b) => ({ ...b })),
    async create(funder, p) {
      if (p.amount <= 0n) fail('BadAmount');
      if (p.deadline <= now()) fail('BadDeadline');
      const id = bounties.length + 1;
      bounties.push({ id, funder: funder.publicKey, releaser: p.releaser, token: p.token, amount: p.amount, repo: p.repo, issue: p.issue, deadline: p.deadline, created: now(), status: 0, autoAssign: Boolean(p.autoAssign), assignee: null, pr: 0, settled: 0 });
      return tx(id);
    },
    async assign(by, id, contributor) {
      const b = open(id);
      if (!(by.publicKey === b.funder || (b.autoAssign && by.publicKey === b.releaser))) fail('NotAllowed');
      if (now() > b.deadline) fail('Expired');
      if (b.assignee) fail('Assigned');
      b.assignee = contributor;
      return tx();
    },
    async unassign(assignee, id) {
      const b = open(id);
      if (!b.assignee) fail('NotAssigned');
      if (assignee.publicKey !== b.assignee) fail('NotAllowed');
      b.assignee = null;
      return tx();
    },
    async release(releaser, id, pr) {
      const b = open(id);
      if (releaser.publicKey !== b.releaser) fail('NotAllowed');
      if (now() > b.deadline) fail('Expired');
      if (!b.assignee) fail('NotAssigned');
      if (noTrustline.has(b.assignee)) fail('NoTrustline');
      Object.assign(b, { status: 1, pr, settled: now() });
      return tx();
    },
    async refund(_anyone, id) {
      const b = open(id);
      if (now() <= b.deadline) fail('NotExpired');
      Object.assign(b, { status: 2, settled: now() });
      return tx();
    },
    async cancel(funder, id) {
      const b = open(id);
      if (funder.publicKey !== b.funder) fail('NotAllowed');
      if (b.assignee) fail('Assigned');
      Object.assign(b, { status: 3, settled: now() });
      return tx();
    },
  };
}
