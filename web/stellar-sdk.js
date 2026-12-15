// The page loads the official browser build of @stellar/stellar-sdk with a
// plain script tag; this module hands the names the chain client imports.
const sdk = globalThis.StellarSdk;
export const { Account, Address, Asset, BASE_FEE, Contract, Keypair, Networks, Operation, StrKey, TransactionBuilder, nativeToScVal, rpc, scValToNative } = sdk;
