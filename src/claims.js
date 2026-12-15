// Who may be paid for an issue, read from the issue's comment trail.
//
// A contributor registers a payout address by commenting
//     /claim G...   (or a C... contract address)
// on the issue. GitHub authenticates the comment author, so the comment binds
// a GitHub login to a Stellar address without any extra sign-up.

import { StrKey } from '@stellar/stellar-sdk';

const CLAIM_RE = /^[ \t]*\/claim[ \t]+([A-Z2-7]{56})[ \t]*$/m;
const CLAIM_ATTEMPT_RE = /^[ \t]*\/claim\b/m;

/** @param {string} address */
export function isPayableAddress(address) {
  return StrKey.isValidEd25519PublicKey(address) || StrKey.isValidContract(address);
}

/**
 * Read one comment body.
 * @param {string} body
 * @returns {{kind: 'none'} | {kind: 'invalid', reason: string} | {kind: 'claim', address: string}}
 */
export function parseClaim(body) {
  const text = String(body ?? '');
  if (!CLAIM_ATTEMPT_RE.test(text)) return { kind: 'none' };
  const m = text.match(CLAIM_RE);
  if (!m) return { kind: 'invalid', reason: 'expected `/claim` followed by one Stellar address (G... or C...)' };
  if (!isPayableAddress(m[1])) return { kind: 'invalid', reason: 'the address fails its checksum; copy it again from your wallet' };
  return { kind: 'claim', address: m[1] };
}

/**
 * @typedef {Object} Comment
 * @property {number} id
 * @property {string} author       GitHub login
 * @property {string} body
 * @property {string} createdAt    ISO time
 * @property {boolean} [bot]       written by a bot account; never counts as a claim
 * @property {string} [url]
 */

/**
 * @typedef {Object} Claim
 * @property {string} login        GitHub login that will be paid
 * @property {string} address      Stellar address from their latest valid claim
 * @property {number} commentId
 * @property {string} [commentUrl]
 */

/**
 * Decide whose claim counts.
 *
 * - If the issue has assignees, only an assignee can hold the claim (the
 *   maintainer chose them on GitHub). The first assignee to claim wins.
 * - If it has none, the first valid claimer wins when `openClaims` is true;
 *   otherwise nobody does until the maintainer assigns the issue.
 * - The holder's most recent valid claim sets the address, so they can correct
 *   a typo by commenting again.
 *
 * @param {Comment[]} comments  oldest first
 * @param {string[]} assignees  GitHub logins assigned to the issue
 * @param {{openClaims?: boolean}} [opts]
 * @returns {{claim: Claim | null, problem: null | 'NO_CLAIM' | 'CLAIMS_CLOSED'}}
 */
export function resolveClaim(comments, assignees, opts = {}) {
  const lower = (s) => String(s).toLowerCase();
  const allowed = new Set(assignees.map(lower));
  const valid = [];
  for (const c of comments) {
    if (c.bot) continue;
    const parsed = parseClaim(c.body);
    if (parsed.kind === 'claim') valid.push({ ...c, address: parsed.address });
  }
  if (valid.length === 0) return { claim: null, problem: 'NO_CLAIM' };

  let holder;
  if (allowed.size > 0) {
    holder = valid.find((c) => allowed.has(lower(c.author)))?.author;
    if (!holder) return { claim: null, problem: 'NO_CLAIM' };
  } else if (opts.openClaims) {
    holder = valid[0].author;
  } else {
    return { claim: null, problem: 'CLAIMS_CLOSED' };
  }

  const latest = valid.filter((c) => lower(c.author) === lower(holder)).at(-1);
  if (!latest) return { claim: null, problem: 'NO_CLAIM' };
  return {
    claim: { login: latest.author, address: latest.address, commentId: latest.id, commentUrl: latest.url },
    problem: null,
  };
}
