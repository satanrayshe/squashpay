// The maintainer's treasury: an OpenZeppelin stellar-accounts v0.8 smart
// account whose rules decide which key may do what in its name.
//
//   rule 0  "multisig"    Default context     the maintainer's admin key (anything)
//   rule N  "ci-release"  CallContract(escrow) the CI key, until an expiry ledger
//
// The CI rule matches calls to the escrow contract and nothing else. A token
// transfer out of the treasury, or a change to the account's own rules, is a
// different context, and no rule gives the CI key a say in it.
//
// Node only (uses smart-account-kit, which needs Node 22.12 or later).

import { Address, Keypair, Operation, StrKey, hash, xdr } from '@stellar/stellar-sdk';
import { Ed25519Signer, KNOWN_AUTH_DIGEST_SCHEMES, computeEntryAuthDigest, signAuthEntryWithSigners } from 'smart-account-kit';
import { Client as SmartAccountClient } from 'smart-account-kit-bindings';
import { EscrowError } from './chain.js';

/**
 * Testnet deployment of OpenZeppelin stellar-accounts v0.8.0, as published in
 * https://github.com/stellar/smart-account-kit/blob/main/docs/deployments-stellar-accounts-0.8-2026-10-25.md
 */
export const STELLAR_ACCOUNTS = Object.freeze({
  accountWasmHash: 'c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1',
  ed25519Verifier: 'CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4',
});
const SCHEME = KNOWN_AUTH_DIGEST_SCHEMES[STELLAR_ACCOUNTS.accountWasmHash];
/** Testnet closes a ledger roughly every five seconds. */
export const LEDGERS_PER_DAY = 17_280;
const ADMIN_RULE = 0;

const client = (chain, treasury) => new SmartAccountClient({ contractId: treasury, networkPassphrase: chain.networkPassphrase, rpcUrl: chain.rpcUrl });
const ed25519 = (secret) => Ed25519Signer.fromSecret(secret, STELLAR_ACCOUNTS.ed25519Verifier);
/** The on-chain identity of an Ed25519 key on a rule. */
const ruleSigner = (publicKey) => ({ tag: 'External', values: [STELLAR_ACCOUNTS.ed25519Verifier, Buffer.from(StrKey.decodeEd25519PublicKey(publicKey))] });

/** How many separate authorization contexts one entry carries (root call plus nested calls). */
function contexts(invocation) {
  return 1 + invocation.subInvocations.reduce((n, sub) => n + contexts(sub), 0);
}

/**
 * Deploy a new treasury whose only signer is the admin key.
 * @param {ReturnType<import('./chain.js').makeChain>} chain
 * @param {import('./chain.js').Signer} payer  pays the fee
 * @param {string} adminPublicKey  G... key of the maintainer
 * @returns {Promise<{treasury: string, hash: string}>}
 */
export async function deployTreasury(chain, payer, adminPublicKey) {
  const spec = client(chain, payer.publicKey).spec;
  const constructorArgs = spec.funcArgsToScVals('__constructor', { signers: [ruleSigner(adminPublicKey)], policies: new Map() });
  const tx = await chain.submit(
    payer,
    Operation.createCustomContract({ address: new Address(payer.publicKey), wasmHash: Buffer.from(STELLAR_ACCOUNTS.accountWasmHash, 'hex'), salt: Buffer.from(hash(Keypair.random().rawPublicKey())), constructorArgs }),
    { soroban: true },
  );
  return { treasury: tx.value, hash: tx.hash };
}

/**
 * Sign as the treasury with one key under one rule, with no client-side
 * checks at all. The account contract decides on-chain whether the rule lets
 * that key do what the entry asks. The leaked-key drill uses this to act as
 * an attacker who holds a key and does not care what a polite client refuses.
 * @param {string} treasury  C... address
 * @param {string} secret
 * @param {number} ruleId
 * @returns {import('./chain.js').Authorizer}
 */
export function keyAuthorizer(treasury, secret, ruleId, networkPassphrase) {
  const signer = ed25519(secret);
  return {
    address: treasury,
    async signAuthEntry(entry, expirationLedger) {
      const ruleIds = Array(contexts(entry.rootInvocation)).fill(ruleId);
      const { authDigest } = computeEntryAuthDigest(networkPassphrase, entry, expirationLedger, ruleIds, SCHEME);
      return withSignature(entry, expirationLedger, ruleIds, signer.signer, signer.signAuthDigest(authDigest));
    },
  };
}

/**
 * The maintainer acting as the treasury. Signs under the Default rule, so it
 * can authorize anything, including changes to the account itself.
 * @param {string} treasury  C... address
 * @param {string} adminSecret
 * @returns {import('./chain.js').Authorizer}
 */
export const adminAuthorizer = (treasury, adminSecret, networkPassphrase) => keyAuthorizer(treasury, adminSecret, ADMIN_RULE, networkPassphrase);

/**
 * The CI key acting as the treasury under one context rule. Uses the kit's
 * sign-only helper, which refuses to sign changes to the account itself.
 * @param {string} treasury  C... address
 * @param {string} ciSecret
 * @param {number} ruleId    the "ci-release" rule
 * @returns {import('./chain.js').Authorizer}
 */
export function ciAuthorizer(treasury, ciSecret, ruleId, networkPassphrase) {
  const signer = ed25519(ciSecret);
  return {
    address: treasury,
    signAuthEntry: (entry, expirationLedger) =>
      signAuthEntryWithSigners(entry, [signer], {
        networkPassphrase,
        authDigestScheme: SCHEME,
        contextRuleIds: Array(contexts(entry.rootInvocation)).fill(ruleId),
        expiration: expirationLedger,
      }),
  };
}

/**
 * Let `ciPublicKey` call `escrow` in the treasury's name until the rule expires.
 * @param {import('./chain.js').Signer} payer
 * @param {import('./chain.js').Authorizer} admin  from adminAuthorizer
 * @param {{escrow: string, ciPublicKey: string, days?: number, name?: string}} p
 * @returns {Promise<{ruleId: number, validUntil: number, hash: string}>}
 */
export async function addCiRule(chain, payer, admin, p) {
  const latest = (await chain.server.getLatestLedger()).sequence;
  const validUntil = latest + Math.round((p.days ?? 30) * LEDGERS_PER_DAY);
  const args = client(chain, admin.address).spec.funcArgsToScVals('add_context_rule', {
    context_type: { tag: 'CallContract', values: [p.escrow] },
    name: p.name ?? 'ci-release',
    valid_until: validUntil,
    signers: [ruleSigner(p.ciPublicKey)],
    policies: new Map(),
  });
  const tx = await chain.invoke(payer, admin.address, 'add_context_rule', args, { as: admin });
  return { ruleId: Number(tx.value.id), validUntil, hash: tx.hash };
}

/** Remove a rule: the one-transaction kill switch for a CI key. */
export async function removeRule(chain, payer, admin, ruleId) {
  const args = client(chain, admin.address).spec.funcArgsToScVals('remove_context_rule', { context_rule_id: ruleId });
  return chain.invoke(payer, admin.address, 'remove_context_rule', args, { as: admin });
}

/**
 * Active rules of a treasury.
 * @returns {Promise<Array<{id: number, name: string, context: string, target: string|null, validUntil: number|null, signers: string[]}>>}
 */
export async function listRules(chain, treasury) {
  const account = client(chain, treasury);
  const count = Number((await account.get_context_rules_count()).result);
  const out = [];
  // Rule ids are never reused, so after a removal the ids run past the count: scan until every rule is found.
  for (let id = 0; out.length < count && id < count + 64; id += 1) {
    try {
      const rule = (await account.get_context_rule({ context_rule_id: id })).result;
      out.push({
        id,
        name: rule.name,
        context: rule.context_type.tag,
        target: rule.context_type.tag === 'CallContract' ? rule.context_type.values[0] : null,
        validUntil: rule.valid_until ?? null,
        signers: rule.signers.map((s) => (s.tag === 'External' ? StrKey.encodeEd25519PublicKey(Buffer.from(s.values[1])) : s.values[0])),
      });
    } catch {
      // removed rules leave a gap in the id sequence
    }
  }
  return out;
}

/** The rule that lets `ciPublicKey` call `escrow`, if the treasury has one that is still valid. */
export async function findCiRule(chain, treasury, escrow, ciPublicKey) {
  const latest = (await chain.server.getLatestLedger()).sequence;
  const rules = await listRules(chain, treasury);
  return rules.find((r) => r.context === 'CallContract' && r.target === escrow && r.signers.includes(ciPublicKey) && (r.validUntil === null || r.validUntil >= latest)) ?? null;
}

/** Attach an AuthPayload signature to an authorization entry (stellar-accounts v0.8 format). */
function withSignature(entry, expirationLedger, ruleIds, signer, signatureBytes) {
  const current = entry.credentials.addressV2 ?? entry.credentials.address;
  if (!current) throw new EscrowError('only address credentials can be signed for a smart account');
  const signerKey = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol('External'), xdr.ScVal.scvAddress(Address.fromString(signer.values[0]).toScAddress()), xdr.ScVal.scvBytes(signer.values[1])]);
  const signature = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('context_rule_ids'), val: xdr.ScVal.scvVec(ruleIds.map((id) => xdr.ScVal.scvU32(id))) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol('signers'), val: xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: signerKey, val: xdr.ScVal.scvBytes(signatureBytes) })]) }),
  ]);
  const next = new xdr.SorobanAddressCredentials({ address: current.address, nonce: current.nonce, signatureExpirationLedger: expirationLedger, signature });
  const credentials = entry.credentials.addressV2 ? xdr.SorobanCredentials.sorobanCredentialsAddressV2(next) : xdr.SorobanCredentials.sorobanCredentialsAddress(next);
  return new xdr.SorobanAuthorizationEntry({ credentials, rootInvocation: entry.rootInvocation });
}
