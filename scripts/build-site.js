// Assemble the static ledger page into _site/: the files in web/, the chain
// client the page shares with the bot, and the committed deployment record.
// No dependencies, so the Pages job does not need `npm ci`.
import { cpSync, mkdirSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
rmSync(`${root}_site`, { recursive: true, force: true });
mkdirSync(`${root}_site/lib`, { recursive: true });
cpSync(`${root}web`, `${root}_site`, { recursive: true });
cpSync(`${root}src/chain.js`, `${root}_site/lib/chain.js`);
cpSync(`${root}deployments/testnet.json`, `${root}_site/deployment.json`);
console.log('built _site/');
