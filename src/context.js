// Builds the bot's working context from environment variables. Shared by the
// GitHub Action and the command line.

import { keypairSigner, makeChain } from './chain.js';
import { deployment } from './config.js';
import { makeGitHub } from './github.js';
import { ciAuthorizer, findCiRule } from './treasury.js';

/**
 * Environment variables read here (none of them is committed anywhere):
 *
 *   SQUASHPAY_CI_SECRET     S... key the bot signs with; its account pays the fees
 *   SQUASHPAY_TREASURY      C... treasury smart account the key acts for (optional)
 *   GITHUB_TOKEN            token that can read the repository and comment
 *   SQUASHPAY_OPEN_CLAIMS   "true" lets the first claimer hold an unassigned issue
 *   SQUASHPAY_MAX_WAIT      longest veto window, in seconds, to wait out in one run
 *   SQUASHPAY_TRACE_FILE    write every decision, with the facts behind it, to this JSON file
 *
 * @param {NodeJS.ProcessEnv} env
 * @param {{dryRun?: boolean, transport?: import('./github.js').Transport}} [opts]
 * @returns {Promise<import('./bot.js').BotCtx>}
 */
export async function botContext(env, opts = {}) {
  const cfg = deployment();
  if (!cfg.contractId) throw new Error('no escrow contract id: set SQUASHPAY_CONTRACT_ID or commit deployments/testnet.json');
  const chain = makeChain(cfg);
  const gh = makeGitHub({ token: env.GITHUB_TOKEN, transport: opts.transport });
  /** @type {any} */
  const ctx = {
    chain,
    gh,
    dryRun: Boolean(opts.dryRun),
    openClaims: env.SQUASHPAY_OPEN_CLAIMS === 'true',
    dashboardUrl: cfg.dashboardUrl,
    maxWait: env.SQUASHPAY_MAX_WAIT ? Number(env.SQUASHPAY_MAX_WAIT) : 90,
    trace: Boolean(env.SQUASHPAY_TRACE_FILE),
  };
  if (env.SQUASHPAY_CI_SECRET) {
    ctx.signer = keypairSigner(env.SQUASHPAY_CI_SECRET);
    if (env.SQUASHPAY_TREASURY) {
      const rule = await findCiRule(chain, env.SQUASHPAY_TREASURY, cfg.contractId, ctx.signer.publicKey);
      if (!rule) throw new Error(`treasury ${env.SQUASHPAY_TREASURY} has no valid rule that lets ${ctx.signer.publicKey} call the escrow; ask the maintainer to run \`squashpay treasury allow-ci\``);
      ctx.as = ciAuthorizer(env.SQUASHPAY_TREASURY, env.SQUASHPAY_CI_SECRET, rule.id, chain.networkPassphrase);
      ctx.ruleId = rule.id;
    }
  } else if (!opts.dryRun) {
    throw new Error('SQUASHPAY_CI_SECRET is not set. On pull-request events from forks GitHub withholds secrets: trigger on `push` to the default branch instead.');
  }
  return ctx;
}
