// Client for the escrow contract. Works in Node and in the browser: signing is
// delegated to a Signer, so the same code runs with a local key or a wallet.

import {
  Account,
  Address,
  Asset,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  Operation,
  StrKey,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';

export const TESTNET = Object.freeze({
  rpcUrl: 'https://soroban-testnet.stellar.org',
  networkPassphrase: Networks.TESTNET,
  explorer: 'https://stellar.expert/explorer/testnet',
});

/** Circle's USDC issuer on the Stellar testnet (https://developers.circle.com/stablecoins/usdc-contract-addresses). */
export const TESTNET_USDC = new Asset('USDC', 'GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5');

/** Any funded-or-not account works as the source of a read-only simulation. */
const READ_SOURCE = 'GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF';

export const ERRORS = Object.freeze({
  1: 'NotFound',
  2: 'NotOpen',
  3: 'BadAmount',
  4: 'BadDeadline',
  5: 'Expired',
  6: 'NotExpired',
  7: 'Claimed',
  8: 'NotRegistered',
  9: 'NotProposed',
  10: 'TooEarly',
  11: 'BadRepo',
  12: 'BadWindow',
});

export class EscrowError extends Error {
  /** @param {string} message @param {string} [code] contract error name, when there is one */
  constructor(message, code) {
    super(message);
    this.name = 'EscrowError';
    this.code = code;
  }
}

/**
 * @typedef {Object} Signer
 * @property {string} publicKey
 * @property {(xdr: string, networkPassphrase: string) => Promise<string>} signTransaction  returns signed XDR
 */

/** @param {string} secret  S... secret key @returns {Signer} */
export function keypairSigner(secret) {
  const kp = Keypair.fromSecret(secret);
  return {
    publicKey: kp.publicKey(),
    async signTransaction(xdr, networkPassphrase) {
      const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
      tx.sign(kp);
      return tx.toXDR();
    },
  };
}

/**
 * Signs authorization entries for a contract account (for example a treasury
 * smart account), so that a key can act in that account's name.
 * @typedef {Object} Authorizer
 * @property {string} address   the C... account this authorizer signs for
 * @property {(entry: any, expirationLedger: number) => Promise<any>} signAuthEntry
 *
 * @typedef {{as?: Authorizer}} WriteOpts  `as`: act as this contract account instead of the signer's own address
 *
 * @typedef {Object} Bounty
 * @property {number} id
 * @property {string} funder
 * @property {string} releaser
 * @property {string} token       token contract id
 * @property {bigint} amount      in the token's smallest unit
 * @property {string} repo
 * @property {number} issue
 * @property {number} deadline    unix seconds
 * @property {number} created     unix seconds
 * @property {number} status      0 open, 1 proposed, 2 released, 3 refunded, 4 cancelled
 * @property {number} vetoWindow  seconds between propose and the earliest finalize
 * @property {number} claims      how many contributors registered
 * @property {string|null} payee  payee of the pending or completed release
 * @property {number} pr
 * @property {number} payableAt   unix seconds, 0 unless a release is pending or done
 * @property {number} settled     unix seconds, 0 before settlement
 *
 * @typedef {Object} TxResult
 * @property {string} hash
 * @property {any} value          decoded return value
 * @property {string} feeStroops  fee charged, in stroops
 * @property {number} ledger
 */

/** Convert a decimal string to the token's smallest unit. */
export function toUnits(amount, decimals = 7) {
  const text = String(amount).trim();
  if (!/^\d+(\.\d+)?$/.test(text)) throw new EscrowError(`not a valid amount: ${amount}`);
  const [whole, frac = ''] = text.split('.');
  if (frac.length > decimals) throw new EscrowError(`at most ${decimals} decimal places`);
  return BigInt(whole + frac.padEnd(decimals, '0'));
}

/** Convert smallest units back to a trimmed decimal string. */
export function fromUnits(units, decimals = 7) {
  const big = BigInt(units);
  const text = (big < 0n ? -big : big).toString().padStart(decimals + 1, '0');
  const whole = text.slice(0, text.length - decimals);
  const frac = text.slice(text.length - decimals).replace(/0+$/, '');
  return `${big < 0n ? '-' : ''}${whole}${frac ? `.${frac}` : ''}`;
}

/**
 * @param {{rpcUrl?: string, networkPassphrase?: string, contractId?: string, explorer?: string}} cfg  contractId may be left out only for deployment
 */
export function makeChain(cfg) {
  const rpcUrl = cfg.rpcUrl ?? TESTNET.rpcUrl;
  const networkPassphrase = cfg.networkPassphrase ?? TESTNET.networkPassphrase;
  const explorer = cfg.explorer ?? TESTNET.explorer;
  const server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
  const escrow = cfg.contractId ? new Contract(cfg.contractId) : null;
  /** @type {Map<string, {symbol: string, decimals: number, asset: Asset|null}>} */
  const tokenCache = new Map();

  const u32 = (n) => nativeToScVal(Number(n), { type: 'u32' });
  const addr = (a) => new Address(a).toScVal();

  /** Run a contract call read-only and decode its return value. */
  async function read(contract, method, ...args) {
    const tx = new TransactionBuilder(new Account(READ_SOURCE, '0'), { fee: BASE_FEE, networkPassphrase })
      .addOperation(contract.call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw toEscrowError(sim.error);
    if (!sim.result) throw new EscrowError('the simulation returned no value');
    return scValToNative(sim.result.retval);
  }

  /**
   * Simulate, sign, submit and wait for one contract call.
   * @param {Signer} signer  pays the fee and signs the transaction
   * @param {WriteOpts} [opts]
   * @returns {Promise<TxResult>}
   */
  async function write(signer, contract, method, args, opts = {}) {
    return submit(signer, contract.call(method, ...args), { soroban: true, auth: opts.as ? [opts.as] : [] });
  }

  /**
   * Sign and submit one operation.
   * @param {Signer} signer
   * @param {{soroban?: boolean, auth?: Authorizer[]}} [opts]  soroban: simulate first; auth: contract accounts to sign for
   * @returns {Promise<TxResult>}
   */
  async function submit(signer, operation, opts = {}) {
    const build = async (op) => new TransactionBuilder(await server.getAccount(signer.publicKey), { fee: BASE_FEE, networkPassphrase }).addOperation(op).setTimeout(90).build();
    let tx = await build(operation);
    if (opts.soroban) {
      let sim = await server.simulateTransaction(tx);
      if (rpc.Api.isSimulationError(sim)) throw toEscrowError(sim.error);
      const entries = sim.result?.auth ?? [];
      const signed = [];
      for (const entry of entries) {
        const authorizer = (opts.auth ?? []).find((a) => a.address === entryAddress(entry));
        signed.push(authorizer ? await authorizer.signAuthEntry(entry, sim.latestLedger + 120) : entry);
      }
      if (signed.some((entry, i) => entry !== entries[i])) {
        // A contract account checks its signatures on-chain, so simulate again
        // with them attached to size the transaction correctly.
        tx = await build(Operation.invokeHostFunction({ func: /** @type {any} */ (tx.operations[0]).func, auth: signed }));
        sim = await server.simulateTransaction(tx);
        if (rpc.Api.isSimulationError(sim)) throw toEscrowError(sim.error);
      }
      tx = rpc.assembleTransaction(tx, sim).build();
    }
    const signedTx = TransactionBuilder.fromXDR(await signer.signTransaction(tx.toXDR(), networkPassphrase), networkPassphrase);
    const sent = await server.sendTransaction(signedTx);
    if (sent.status !== 'PENDING' && sent.status !== 'DUPLICATE') {
      throw new EscrowError(`the network rejected the transaction (${sent.status}${sent.errorResult?.result?.type ? `: ${sent.errorResult.result.type}` : ''})`);
    }
    const done = await server.pollTransaction(sent.hash, { attempts: 40, sleepStrategy: () => 1000 });
    if (done.status !== 'SUCCESS') throw new EscrowError(`transaction ${sent.hash} ended as ${done.status}`);
    return {
      hash: sent.hash,
      value: done.returnValue ? scValToNative(done.returnValue) : undefined,
      feeStroops: String(done.resultXdr.feeCharged),
      ledger: done.ledger,
    };
  }

  /** @returns {Bounty} */
  function toBounty(raw) {
    return {
      id: raw.id,
      funder: raw.funder,
      releaser: raw.releaser,
      token: raw.token,
      amount: BigInt(raw.amount),
      repo: raw.repo,
      issue: raw.issue,
      deadline: Number(raw.deadline),
      created: Number(raw.created),
      status: Number(raw.status),
      vetoWindow: Number(raw.veto_window),
      claims: Number(raw.claims),
      payee: raw.payee ?? null,
      pr: raw.pr,
      payableAt: Number(raw.payable_at),
      settled: Number(raw.settled),
    };
  }

  /** Symbol, decimals and (for wrapped classic assets) the Asset behind a token contract. */
  async function tokenInfo(tokenId) {
    const cached = tokenCache.get(tokenId);
    if (cached) return cached;
    const token = new Contract(tokenId);
    const [symbol, decimals, name] = await Promise.all([read(token, 'symbol'), read(token, 'decimals'), read(token, 'name')]);
    let asset = null;
    if (name === 'native') asset = Asset.native();
    else if (/^[A-Za-z0-9]{1,12}:G[A-Z2-7]{55}$/.test(name)) {
      const [code, issuer] = name.split(':');
      asset = new Asset(code, issuer);
    }
    const info = { symbol: asset?.isNative() ? 'XLM' : String(symbol), decimals: Number(decimals), asset };
    tokenCache.set(tokenId, info);
    return info;
  }

  /**
   * Can `address` receive `tokenId` right now?
   * @returns {Promise<{ok: boolean, code?: 'BAD_ADDRESS'|'ACCOUNT_MISSING'|'NO_TRUSTLINE', detail: string}>}
   */
  async function recipientReady(address, tokenId) {
    if (StrKey.isValidContract(address)) return { ok: true, detail: 'contract addresses hold tokens without a trustline' };
    if (!StrKey.isValidEd25519PublicKey(address)) return { ok: false, code: 'BAD_ADDRESS', detail: 'not a valid Stellar address' };
    try {
      await server.getAccountEntry(address);
    } catch (err) {
      if (!isMissing(err)) throw err;
      return { ok: false, code: 'ACCOUNT_MISSING', detail: 'the account does not exist on this network yet (it needs a first deposit of XLM)' };
    }
    const { asset, symbol } = await tokenInfo(tokenId);
    if (!asset || asset.isNative() || asset.getIssuer() === address) return { ok: true, detail: `the account can receive ${symbol}` };
    try {
      await server.getTrustline(address, asset);
      return { ok: true, detail: `the account has a ${symbol} trustline` };
    } catch (err) {
      if (!isMissing(err)) throw err;
      return { ok: false, code: 'NO_TRUSTLINE', detail: `the account has no trustline for ${symbol} (${(asset.getIssuer() ?? "").slice(0, 4)}...), so a payment would bounce` };
    }
  }

  return {
    server,
    rpcUrl,
    networkPassphrase,
    contractId: cfg.contractId,
    tokenInfo,
    recipientReady,
    submit,
    entryAddress,

    txUrl: (hash) => `${explorer}/tx/${hash}`,
    contractUrl: () => `${explorer}/contract/${cfg.contractId}`,
    accountUrl: (address) => `${explorer}/${address.startsWith('C') ? 'contract' : 'account'}/${address}`,

    /** Token contract id of a classic asset (its Stellar Asset Contract). */
    tokenId: (asset) => asset.contractId(networkPassphrase),

    /** Close time of the latest ledger, unix seconds: the clock the contract itself uses. */
    now: async () => Number((await server.getLatestLedger()).closeTime),

    /** @returns {Promise<number>} */
    count: () => read(escrow, 'count'),
    /** @returns {Promise<Bounty>} */
    get: async (id) => toBounty(await read(escrow, 'get', u32(id))),
    /** @returns {Promise<number[]>} */
    byIssue: (repo, issue) => read(escrow, 'by_issue', nativeToScVal(repo), u32(issue)),
    /** Every bounty, oldest first. @returns {Promise<Bounty[]>} */
    async all() {
      const out = [];
      for (let start = 1; ; start += 50) {
        const page = await read(escrow, 'list', u32(start), u32(50));
        out.push(...page.map(toBounty));
        if (page.length < 50) return out;
      }
    },
    /** Bounties locked for one issue. @returns {Promise<Bounty[]>} */
    async forIssue(repo, issue) {
      const ids = await read(escrow, 'by_issue', nativeToScVal(repo), u32(issue));
      return Promise.all(ids.map(async (id) => toBounty(await read(escrow, 'get', u32(id)))));
    },

    /** @returns {Promise<boolean>} */
    isRegistered: (id, address) => read(escrow, 'is_registered', u32(id), addr(address)),

    /**
     * Lock a bounty. Resolves with `value` set to the new bounty id.
     * The funder is `opts.as` when given, otherwise the signer.
     * @param {Signer} signer
     * @param {{releaser: string, token: string, amount: bigint, repo: string, issue: number, deadline: number, vetoWindow?: number}} p
     * @param {WriteOpts} [opts]
     */
    create: (signer, p, opts = {}) =>
      write(
        signer,
        escrow,
        'create',
        [
          addr(opts.as?.address ?? signer.publicKey),
          addr(p.releaser),
          addr(p.token),
          nativeToScVal(p.amount, { type: 'i128' }),
          nativeToScVal(p.repo),
          u32(p.issue),
          nativeToScVal(BigInt(p.deadline), { type: 'u64' }),
          nativeToScVal(BigInt(p.vetoWindow ?? 0), { type: 'u64' }),
        ],
        opts,
      ),
    /** A contributor registers their own address as a possible payee. @param {Signer} contributor */
    register: (contributor, id) => write(contributor, escrow, 'register', [u32(id), addr(contributor.publicKey)]),
    /** The releaser proposes a registered payee; the veto window starts. @param {Signer} signer @param {WriteOpts} [opts] */
    propose: (signer, id, payee, pr, opts) => write(signer, escrow, 'propose', [u32(id), addr(payee), u32(pr)], opts),
    /** The funder stops a pending release. @param {Signer} signer @param {WriteOpts} [opts] */
    veto: (signer, id, opts) => write(signer, escrow, 'veto', [u32(id)], opts),
    /** Pay a pending release after its veto window. @param {Signer} anyone */
    finalize: (anyone, id) => write(anyone, escrow, 'finalize', [u32(id)]),
    /** @param {Signer} anyone  pays the fee; the money goes to the funder */
    refund: (anyone, id) => write(anyone, escrow, 'refund', [u32(id)]),
    /** The funder withdraws an unclaimed bounty. @param {Signer} signer @param {WriteOpts} [opts] */
    cancel: (signer, id, opts) => write(signer, escrow, 'cancel', [u32(id)], opts),

    /** Balance of `address` in `tokenId`, smallest units. @returns {Promise<bigint>} */
    balance: async (tokenId, address) => BigInt(await read(new Contract(tokenId), 'balance', addr(address))),

    /** Create and fund a testnet account through friendbot. */
    async friendbot(address) {
      const { friendbotUrl } = await server.getNetwork();
      if (!friendbotUrl) throw new EscrowError('this network has no friendbot');
      const res = await fetch(`${friendbotUrl.replace(/\/$/, '')}/?addr=${address}`);
      if (!res.ok && res.status !== 400) throw new EscrowError(`friendbot answered ${res.status}`);
    },

    /** Add a trustline so `signer` can hold a classic asset. */
    trust: (signer, asset) => submit(signer, Operation.changeTrust({ asset })),

    /** Call any contract function: `invoke(signer, contractId, 'transfer', [args], { as })`. */
    invoke: (signer, contractId, method, args, opts) => write(signer, new Contract(contractId), method, args, opts),
    /** Read any contract function without sending a transaction. */
    view: (contractId, method, ...args) => read(new Contract(contractId), method, ...args),

    /** Buy exactly `amount` of a classic asset with XLM on the built-in exchange. */
    buy: (signer, asset, amount, maxXlm) =>
      submit(signer, Operation.pathPaymentStrictReceive({ sendAsset: Asset.native(), sendMax: String(maxXlm), destination: signer.publicKey, destAsset: asset, destAmount: String(amount) })),
  };
}

/** The address an authorization entry is for, or null for source-account credentials. */
export function entryAddress(entry) {
  const creds = entry.credentials.addressV2 ?? entry.credentials.address ?? entry.credentials.addressWithDelegates?.addressCredentials;
  return creds ? Address.fromScAddress(creds.address).toString() : null;
}

function isMissing(err) {
  const text = `${err?.message ?? err}`;
  return err?.code === 404 || /not found|no such|does not exist|missing/i.test(text);
}

/** Turn a simulation failure into an error with the contract's own error name. */
function toEscrowError(text) {
  const message = String(text);
  const m = message.match(/Error\(Contract, #(\d+)\)/);
  if (m && ERRORS[m[1]]) return new EscrowError(`the escrow refused: ${ERRORS[m[1]]} (contract error #${m[1]})`, ERRORS[m[1]]);
  if (/Error\(Auth, /.test(message)) return new EscrowError(`authorization refused: Error(Auth, ${message.match(/Error\(Auth, (\w+)\)/)?.[1] ?? "?"})`, 'AuthRefused');
  if (/trustline/i.test(message)) return new EscrowError('the escrow refused: a trustline is missing', 'NoTrustline');
  if (/balance is not sufficient|insufficient/i.test(message)) return new EscrowError('the escrow refused: not enough balance', 'Balance');
  return new EscrowError(message.split('\n')[0].slice(0, 300));
}
