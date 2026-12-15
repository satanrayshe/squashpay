// Node-side configuration: the committed deployment record plus environment
// variables. Nothing here is secret; keys come from the environment only.

import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { TESTNET } from './chain.js';

const root = fileURLToPath(new URL('..', import.meta.url));

/** Load `.env` from the repository root if there is one (Node 20.12+). */
export function loadEnv() {
  const file = `${root}.env`;
  if (existsSync(file) && process.loadEnvFile) process.loadEnvFile(file);
}

/** The contract this checkout points at: env overrides deployments/testnet.json. */
export function deployment() {
  const file = `${root}deployments/testnet.json`;
  const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : {};
  return {
    ...saved,
    contractId: process.env.SQUASHPAY_CONTRACT_ID || saved.contractId,
    rpcUrl: process.env.SQUASHPAY_RPC_URL || saved.rpcUrl || TESTNET.rpcUrl,
    networkPassphrase: process.env.SQUASHPAY_NETWORK_PASSPHRASE || saved.networkPassphrase || TESTNET.networkPassphrase,
    dashboardUrl: process.env.SQUASHPAY_DASHBOARD_URL || saved.dashboardUrl,
  };
}

export const repoRoot = root;
