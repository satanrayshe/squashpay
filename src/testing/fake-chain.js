// In-memory model of the escrow contract with the same rules and error names
// as contracts/escrow/src/lib.rs. Unit tests use it so the bot's logic can be
// tested without a network. The contract's own behaviour is tested in Rust.

import { EscrowError } from '../chain.js';

const fail = (code) => {
  throw new EscrowError(`the escrow refused: ${code}`, code);
};

/** @param {{now?: () => number, noTrustline?: string[]}} [opts] */
export function fakeChain(opts = {}) {
  const now = opts.now ?? (() => Math.floor(Date.now() / 1000));
  /** @type {import('../chain.js').Bounty[]} */
  const bounties = [];
  const registered = new Set();
  const noTrustline = new Set(opts.noTrustline ?? []);
  let txs = 0;
  const tx = (value) => ({ hash: (++txs).toString(16).padStart(64, '0'), value, feeStroops: '50000', ledger: txs });
  const find = (id) => bounties[id - 1] ?? fail('NotFound');
  const open = (id) => {
    const b = find(id);
    if (b.status !== 0) fail('NotOpen');
    return b;
  };
  const who = (signer, o) => o?.as?.address ?? signer.publicKey;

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
      noTrustline.has(address) ? { ok: false, code: 'NO_TRUSTLINE', detail: 'the account has no trustline for USDC' } : { ok: true, detail: 'the account has a USDC trustline' },
    count: async () => bounties.length,
    get: async (id) => ({ ...find(id) }),
    all: async () => bounties.map((b) => ({ ...b })),
    forIssue: async (repo, issue) => bounties.filter((b) => b.repo === repo && b.issue === issue).map((b) => ({ ...b })),
    isRegistered: async (id, address) => registered.has(`${id}:${address}`),
    async create(signer, p, o) {
      if (p.amount <= 0n) fail('BadAmount');
      if (p.deadline <= now()) fail('BadDeadline');
      const id = bounties.length + 1;
      bounties.push({ id, funder: who(signer, o), releaser: p.releaser, token: p.token, amount: p.amount, repo: p.repo, issue: p.issue, deadline: p.deadline, created: now(), status: 0, vetoWindow: p.vetoWindow ?? 0, claims: 0, payee: null, pr: 0, payableAt: 0, settled: 0 });
      return tx(id);
    },
    async register(contributor, id) {
      const b = open(id);
      if (now() > b.deadline) fail('Expired');
      const key = `${id}:${contributor.publicKey}`;
      if (!registered.has(key)) {
        registered.add(key);
        b.claims += 1;
      }
      return tx();
    },
    async propose(signer, id, payee, pr, o) {
      const b = open(id);
      if (who(signer, o) !== b.releaser) fail('AuthRefused');
      if (now() > b.deadline) fail('Expired');
      if (!registered.has(`${id}:${payee}`)) fail('NotRegistered');
      Object.assign(b, { status: 1, payee, pr, payableAt: now() + b.vetoWindow });
      return tx();
    },
    async veto(signer, id, o) {
      const b = find(id);
      if (b.status !== 1) fail('NotProposed');
      if (who(signer, o) !== b.funder) fail('AuthRefused');
      Object.assign(b, { status: 0, payee: null, pr: 0, payableAt: 0 });
      return tx();
    },
    async finalize(_anyone, id) {
      const b = find(id);
      if (b.status !== 1) fail('NotProposed');
      if (now() < b.payableAt) fail('TooEarly');
      if (b.payee && noTrustline.has(b.payee)) fail('NoTrustline');
      Object.assign(b, { status: 2, settled: now() });
      return tx();
    },
    async refund(_anyone, id) {
      const b = open(id);
      if (now() <= b.deadline) fail('NotExpired');
      Object.assign(b, { status: 3, settled: now() });
      return tx();
    },
    async cancel(signer, id, o) {
      const b = open(id);
      if (who(signer, o) !== b.funder) fail('AuthRefused');
      if (b.claims > 0) fail('Claimed');
      Object.assign(b, { status: 4, settled: now() });
      return tx();
    },
  };
}
