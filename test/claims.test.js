import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Keypair } from '@stellar/stellar-sdk';
import { parseClaim, resolveClaim } from '../src/claims.js';

const A = Keypair.random().publicKey();
const B = Keypair.random().publicKey();
const CONTRACT = 'CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC';
let id = 0;
const c = (author, body) => ({ id: ++id, author, body, createdAt: new Date(id * 1000).toISOString() });

test('parseClaim reads a well-formed claim', () => {
  assert.deepEqual(parseClaim(`/claim ${A}`), { kind: 'claim', address: A });
  assert.deepEqual(parseClaim(`I'll take this.\n  /claim ${A}  \nthanks`), { kind: 'claim', address: A });
  assert.deepEqual(parseClaim(`/claim ${CONTRACT}`), { kind: 'claim', address: CONTRACT });
});

test('parseClaim ignores ordinary comments', () => {
  assert.equal(parseClaim('nice work').kind, 'none');
  assert.equal(parseClaim(`my address is ${A}`).kind, 'none');
  assert.equal(parseClaim(`please /claim ${A}`).kind, 'none');
  assert.equal(parseClaim(null).kind, 'none');
});

test('parseClaim rejects bad addresses with a reason', () => {
  const typo = A.slice(0, 55) + (A.endsWith('A') ? 'B' : 'A');
  assert.equal(parseClaim(`/claim ${typo}`).kind, 'invalid');
  assert.equal(parseClaim('/claim').kind, 'invalid');
  assert.equal(parseClaim('/claim GABC').kind, 'invalid');
  assert.equal(parseClaim(`/claim ${A} ${B}`).kind, 'invalid');
  assert.equal(parseClaim(`/claim S${A.slice(1)}`).kind, 'invalid');
});

test('with assignees, only an assignee holds the claim', () => {
  const comments = [c('drive-by', `/claim ${B}`), c('alice', `/claim ${A}`)];
  const { claim } = resolveClaim(comments, ['Alice']);
  assert.equal(claim.login, 'alice');
  assert.equal(claim.address, A);
  assert.deepEqual(resolveClaim([c('drive-by', `/claim ${B}`)], ['alice']), { claim: null, problem: 'NO_CLAIM' });
});

test('without assignees, claims are closed unless openClaims is set', () => {
  const comments = [c('alice', `/claim ${A}`), c('bob', `/claim ${B}`)];
  assert.deepEqual(resolveClaim(comments, []), { claim: null, problem: 'CLAIMS_CLOSED' });
  assert.equal(resolveClaim(comments, [], { openClaims: true }).claim.login, 'alice');
});

test('the holder can correct their address; others cannot change it', () => {
  const comments = [c('alice', `/claim ${A}`), c('bob', `/claim ${B}`), c('alice', `/claim ${CONTRACT}`), c('alice', '/claim nonsense')];
  const { claim } = resolveClaim(comments, [], { openClaims: true });
  assert.equal(claim.login, 'alice');
  assert.equal(claim.address, CONTRACT);
});

test('no comments means no claim', () => {
  assert.deepEqual(resolveClaim([], ['alice']), { claim: null, problem: 'NO_CLAIM' });
  assert.deepEqual(resolveClaim([c('alice', 'on it')], ['alice']), { claim: null, problem: 'NO_CLAIM' });
});
