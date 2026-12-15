#!/usr/bin/env node
// Deploy the escrow contract to testnet from a compiled wasm file.
//
//   node scripts/deploy.js [path/to/bounty_escrow.wasm]
//
// Uses DEPLOYER_SECRET if set; otherwise makes a throwaway key and funds it
// from friendbot. Writes deployments/testnet.json.

import { readFileSync, writeFileSync } from 'node:fs';
import { Address, Keypair, Operation, hash } from '@stellar/stellar-sdk';
import { TESTNET, keypairSigner, makeChain } from '../src/chain.js';
import { loadEnv, repoRoot } from '../src/config.js';

loadEnv();
const wasmPath = process.argv[2] ?? `${repoRoot}contracts/escrow/bounty_escrow.wasm`;
const wasm = readFileSync(wasmPath);
const chain = makeChain({});

const keypair = process.env.DEPLOYER_SECRET ? Keypair.fromSecret(process.env.DEPLOYER_SECRET) : Keypair.random();
const signer = keypairSigner(keypair.secret());
if (!process.env.DEPLOYER_SECRET) {
  console.log(`funding throwaway deployer ${signer.publicKey} from friendbot`);
  await chain.friendbot(signer.publicKey);
}

const wasmHash = Buffer.from(hash(wasm));
console.log(`uploading ${wasm.length} bytes, hash ${wasmHash.toString('hex')}`);
const upload = await chain.submit(signer, Operation.uploadContractWasm({ wasm }), { soroban: true });
console.log(`  ${chain.txUrl(upload.hash)}`);

const create = await chain.submit(signer, Operation.createCustomContract({ address: new Address(signer.publicKey), wasmHash }), { soroban: true });
const contractId = create.value;
console.log(`contract ${contractId}`);
console.log(`  ${chain.txUrl(create.hash)}`);

const record = {
  network: 'testnet',
  contractId,
  wasmHash: wasmHash.toString('hex'),
  rpcUrl: TESTNET.rpcUrl,
  networkPassphrase: TESTNET.networkPassphrase,
  deployer: signer.publicKey,
  uploadTx: upload.hash,
  createTx: create.hash,
  deployedAt: new Date().toISOString(),
};
writeFileSync(`${repoRoot}deployments/testnet.json`, `${JSON.stringify(record, null, 2)}\n`);
console.log('wrote deployments/testnet.json');
