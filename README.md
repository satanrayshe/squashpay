# Squashpay

Pay a Stellar bounty when the pull request that closes its issue is merged, from a treasury that the key in CI cannot spend.

![The Squashpay ledger: every bounty in the escrow contract with its state on-chain](docs/ledger.png)

**[Ledger (live, testnet)](https://satanrayshe.github.io/squashpay/)** · **[Demo repository with real receipts](https://github.com/satanrayshe/squashpay-demo/pulls?q=is%3Apr+is%3Aclosed)** · **[Traces](traces/INDEX.md)** · Escrow contract [`CDQWGRSX...HBITX`](https://stellar.expert/explorer/testnet/contract/CDQWGRSXCJ4RKA75JWQ3XTLX745AXMVNWQZ5Z56RZFOABGWTUN5HBITX)

```bash
git clone https://github.com/satanrayshe/squashpay && cd squashpay
npm ci && npm run demo     # Node 22.12 or later; about 90 seconds; no accounts, tokens or wallets needed
```

## What it does

A maintainer locks a fixed amount (XLM or USDC) on a GitHub issue in a Soroban escrow contract. A contributor claims the issue with a comment and registers their own Stellar address on-chain. When their pull request is merged, a GitHub Action checks the merge against GitHub's own records. If all 13 checks pass, it proposes the payout. After a veto window the money moves and the pull request gets a receipt with the transaction link. If a check fails, the pull request gets the reason and the bounty stays locked. Past its deadline, an unpaid bounty goes back to the funder.

The part that is new is where the money sits. Automating payouts normally means a funded key in a CI secret. Here the funds are in a treasury smart account (OpenZeppelin `stellar-accounts` v0.8), and the CI key acts under one rule: it may call the escrow contract, and only until an expiry ledger. It cannot transfer tokens, cannot fund anything, and cannot change the treasury's rules.

## Who it is for

Maintainers and organisations in the Stellar ecosystem who already pay contributors in XLM or USDC and want a fixed price on a specific issue to pay out at merge without anyone sending the payment by hand. Contributors get a price they can verify on-chain before they start, and a funder who can no longer withdraw once they have registered.

**Demand.** On 15 December 2026, 16,927 open GitHub issues carried the `Stellar Wave` label, across 735 repositories. 562 of those repositories are on the Wave program's approved list. The other 168 (96 owners, 3,034 open issues) are not; five more that look like transfers of approved repositories are left out of that count. Their maintainers have labelled work for a Wave, and the list the program publishes shows approved repositories only, so some of them may be waiting for approval. Waves ran on 99 of the 365 days of 2026, about eight days a month. A fixed bounty on one issue is a way to reward that work in the repositories and the weeks a Wave does not reach, and a repository that joins a Wave later can keep using both. Method, caveats and per-repository counts: [`scripts/demand.js`](scripts/demand.js), [`traces/demand-2026-12-15.json`](traces/demand-2026-12-15.json).

## What a leaked CI key can do

`npm run drill` plays an attacker who holds only the secret stored in CI, against two set-ups on testnet: a funded account whose key signs payments directly, and the treasury with its scoped rule. The expected outcomes were committed in [`traces/drill-answer-key.json`](traces/drill-answer-key.json) before the first run.

<!-- DRILL -->
| Attack with only the CI secret | Key in CI signs payments directly | Treasury + scoped CI key | Refused with |
|---|---|---|---|
| move 1000 XLM out of the maintainer's funds to the attacker | 5/5 succeeded, 5000 XLM lost | 0/5 succeeded, 0 XLM lost | Error(Auth, InvalidAction) |
| pay a bounty to an address that never registered for it | 5/5 succeeded, 50 XLM lost | 0/5 succeeded, 0 XLM lost | NotRegistered (contract error #8) |
| pay 50 XLM against a 10 XLM bounty | 5/5 succeeded, 250 XLM lost | 0/5 succeeded, 0 XLM lost | Error(Auth, InvalidAction) |
| pay a bounty that was already paid | 5/5 succeeded, 50 XLM lost | 0/5 succeeded, 0 XLM lost | NotOpen (contract error #2); NotProposed (contract error #9) |
| use the key after the date it was meant to stop working | 5/5 succeeded, 50 XLM lost | 0/5 succeeded, 0 XLM lost | Error(Auth, InvalidAction) |
| give the attacker's own key authority over the account | 5/5 succeeded, 0 XLM lost | 0/5 succeeded, 0 XLM lost | Error(Auth, InvalidAction) |
| lock 100 XLM of the maintainer's funds in a new bounty the attacker controls, then pay it out | 5/5 succeeded, 500 XLM lost | 0/5 succeeded, 0 XLM lost | Error(Auth, InvalidAction) |

Total lost: baseline 5900 XLM, treasury 0 XLM.
Residual (propose to an address the attacker registered): proposal accepted 5/5, finalize inside the window refused 5/5, maintainer veto succeeded 5/5, lost 0 XLM.
<!-- /DRILL -->

The refused attempts never reach the ledger: the network rejects them when the transaction is simulated, so they have an error code instead of a transaction hash. Every attempt that succeeded has its hash in the trace.

What the key can still do, stated plainly: it can call any function of the escrow in the treasury's name. So an attacker who registers their own address on an open bounty can **propose** its release to themselves, and can do that for every open bounty at once. What is exposed is therefore the sum of the open bounties, never the rest of the treasury. Each proposal is on-chain, shows up in the ledger as "release proposed", and pays only after that bounty's veto window. Two things stand in the way:

- The bot's hourly sweep re-checks every pending release before finalizing it and withdraws any whose payee is not the address claimed on the issue, or whose pull request no longer passes the checks ([`sweep` in `src/bot.js`](src/bot.js), tested in [`test/bot.test.js`](test/bot.test.js)). This only helps while the attacker cannot also stop the workflow, and `finalize` is open to anyone once the window has passed.
- The maintainer's key vetoes a proposal with one transaction and revokes the CI rule with another.

So the veto window is the real control, and it has to be long enough for a person to notice. The CLI defaults to one hour and refuses less than ten minutes without `--short-veto`; the contract itself accepts any window, including zero. The same key can also veto pending releases and withdraw unclaimed bounties back to the treasury, which is a nuisance and moves no money out.

## How a payout is decided

The bot reads GitHub through its GraphQL API and uses the platform's own link between a pull request and the issues it closes (`closingIssuesReferences`, [documented here](https://docs.github.com/en/issues/tracking-your-work-with-issues/using-issues/linking-a-pull-request-to-an-issue)) instead of parsing text. All of the following must hold ([`src/verifier.js`](src/verifier.js), a pure function with no I/O):

| Check | What must be true |
|---|---|
| `PR_MERGED`, `DEFAULT_BRANCH` | The pull request is merged, into the default branch |
| `CLOSING_REFERENCE` | GitHub lists the issue as closed by this pull request |
| `ISSUE_COMPLETED` | The issue is closed with reason "completed" |
| `CLOSED_BY_THIS_MERGE` | GitHub records this pull request as the closer, or a person closed the issue after the merge with the pull request linked |
| `NOT_REVERTED` | No later commit or merged pull request reverts it |
| `BOUNTY_OPEN`, `BEFORE_DEADLINE`, `MERGED_AFTER_FUNDING` | The bounty is open, in time, and was locked before the merge |
| `CLAIMED`, `AUTHOR_IS_CLAIMANT` | The pull request author holds the claim on the issue (assignee, plus a `/claim G...` comment) |
| `REGISTERED_ON_CHAIN` | That address registered itself with the escrow, signed by its own key |
| `RECIPIENT_READY` | The account exists and can receive the token (trustline) |

Two of these are enforced again by the contract whatever the bot says: the payee must have registered itself, and the amount is the amount locked.

### Live session on a real repository

One scripted session on [satanrayshe/squashpay-demo](https://github.com/satanrayshe/squashpay-demo): 16 issues with bounties, real pull requests, real merges, every decision taken by the Action running there. The answer key ([`traces/live-answer-key.json`](traces/live-answer-key.json)) was committed before the session. The baseline is the rule "pay whoever claimed, when a merged pull request mentions the issue and the bounty is open", evaluated on the same facts.

<!-- SESSION -->
| Case | Should pay | Verifier | Failed checks | Pay-on-mention baseline | Final state on-chain |
|---|---|---|---|---|---|
| [happy-1](https://github.com/satanrayshe/squashpay-demo/pull/18) | yes | pays |  | pays | released |
| [happy-2](https://github.com/satanrayshe/squashpay-demo/pull/19) | yes | pays |  | pays | released |
| [happy-3](https://github.com/satanrayshe/squashpay-demo/pull/20) | yes | pays |  | pays | released |
| [happy-4](https://github.com/satanrayshe/squashpay-demo/pull/21) | yes | pays |  | pays | released |
| [happy-5](https://github.com/satanrayshe/squashpay-demo/pull/22) | yes | pays |  | pays | released |
| [mention-only](https://github.com/satanrayshe/squashpay-demo/pull/23) | no | refuses | CLOSING_REFERENCE, CLOSED_BY_THIS_MERGE | pays (wrong) | open |
| [wrong-branch](https://github.com/satanrayshe/squashpay-demo/pull/24) | no | refuses | DEFAULT_BRANCH, CLOSING_REFERENCE, CLOSED_BY_THIS_MERGE | pays (wrong) | open |
| [not-claimant](https://github.com/satanrayshe/squashpay-demo/pull/9) | no | refuses | AUTHOR_IS_CLAIMANT | pays (wrong) | open |
| [not-planned](https://github.com/satanrayshe/squashpay-demo/pull/25) | no | refuses | ISSUE_COMPLETED, CLOSED_BY_THIS_MERGE | pays (wrong) | open |
| [second-closer](https://github.com/satanrayshe/squashpay-demo/pull/27) | no | refuses | CLOSED_BY_THIS_MERGE, BOUNTY_OPEN | refuses | released |
| [reverted](https://github.com/satanrayshe/squashpay-demo/pull/28) | no | refuses | NOT_REVERTED | pays (wrong) | open |
| [unregistered](https://github.com/satanrayshe/squashpay-demo/pull/30) | no | refuses | REGISTERED_ON_CHAIN | pays (wrong) | released |
| [expired](https://github.com/satanrayshe/squashpay-demo/pull/31) | no | refuses | BEFORE_DEADLINE | pays (wrong) | refunded |
| [predates](https://github.com/satanrayshe/squashpay-demo/pull/32) | no | refuses | MERGED_AFTER_FUNDING | pays (wrong) | open |
| [no-trustline](https://github.com/satanrayshe/squashpay-demo/pull/33) | no | refuses | RECIPIENT_READY | pays (wrong) | released |
| [unmerged](https://github.com/satanrayshe/squashpay-demo/pull/34) | no | refuses | PR_MERGED, ISSUE_COMPLETED, CLOSED_BY_THIS_MERGE, MERGED_AFTER_FUNDING | refuses | open |

Score: verifier 16/16, baseline 7/16; traps paid: verifier 0/11, baseline 9/11.
Paid at merge: 5 (the other 3 released bounties are traps: one was paid to the earlier pull request that really closed it, two were paid by the later sweep once the contributor had registered or added the trustline); merge to paid 52-69 s (median 53 s); network fee for propose + finalize 0.0406702-0.1139819 XLM (median 0.0406749).
Runs: 49 workflow runs recorded, 0 not successful.
<!-- /SESSION -->

Each case links to its pull request, where the bot's comment is. The session's bounties used a 30 second veto window so that it could finish in one sitting; merge to paid is that window plus about 25 seconds of workflow start-up and two transactions. With the default one-hour window a payout lands on the first sweep after the hour. Every pull request in the session was opened by the repository owner's account or by `github-actions[bot]`: it tests the machinery, not adoption.

### Dry run on real Stellar repositories

The same verifier, read-only, over the 200 most recently updated merged pull requests in each of five public repositories, as if each issue they mention had carried a bounty claimed by the pull request's author ([`scripts/dry-run.js`](scripts/dry-run.js); every pair with its reason is in [`traces/dry-run.json`](traces/dry-run.json)).

<!-- DRYRUN -->
| Repository | Merged PRs read | PR-issue pairs | Verifier would pay | Verifier refuses | Baseline pays, verifier refuses |
|---|---|---|---|---|---|
| stellar/stellar-cli | 200 | 74 | 41 | 33 | 33 |
| stellar/js-stellar-sdk | 200 | 150 | 82 | 68 | 56 |
| stellar/rs-soroban-sdk | 200 | 79 | 61 | 18 | 17 |
| stellar/stellar-rpc | 200 | 135 | 10 | 125 | 115 |
| OpenZeppelin/stellar-contracts | 200 | 180 | 144 | 36 | 34 |
| **Total** | 1000 | 618 | 338 | 280 | 255 |

Refusals by check (a pair can fail several): no closing reference 204, not merged into the default branch 162, issue not closed as completed 41, closed by something else 218, reverted 3.
Pairs GitHub links as closing with no mention in the text (baseline misses them, verifier pays): 27.
<!-- /DRYRUN -->

Most refusals are merged pull requests that mention an issue without closing it ("part of", "follow-up to"), and merges into feature or release branches. The first version of the verifier also refused pull requests whose issue a maintainer closed by hand a day after merging; the dry run showed that this happens in real repositories, and the rule was changed to accept it.

## Where it fits

Fixed-price, per-issue bounties are an old idea with a known failure: the platform holds the money. A study of 5,445 Bountysource bounties worth $406,425 ([Zhou et al., arXiv:1904.02724](https://arxiv.org/abs/1904.02724)) describes the model; Bountysource later ["appears to have stopped paying bounties to developers with verified claims"](https://en.wikipedia.org/wiki/Bountysource) and its parent filed for bankruptcy in 2023. Here the money sits in a contract whose only exits are the registered contributor and the funder. Card-based bounty platforms also depend on what the payment processor supports in the contributor's country; Algora's documentation, for example, notes that ["in some countries, such as India & UAE, receiving international payments is limited to sole proprietors, limited liability partnerships and companies (e.g. not available to individuals)"](https://github.com/algora-io/algora/blob/main/priv/content/docs/payments.md). A Stellar address has no such dependency.

### Next to Drips Wave

The Stellar ecosystem already funds open-source work through [Drips Wave](https://docs.drips.network/wave/points-and-rewards/). The two cover different cases and work with the same wallets.

| | Drips Wave | Squashpay |
|---|---|---|
| Unit | Points per resolved issue (100, 150 or 200 by complexity); "your payout is not a fixed dollar amount per issue" | A fixed amount locked on one issue |
| Source of funds | A reward pool per Wave, shared by points | Whoever locks the bounty, typically the maintainer's treasury |
| When it pays | After the Wave ends and contributions are evaluated; withdrawals "usually processed within 1-3 business days" ([docs](https://docs.drips.network/wave/withdrawing-rewards/)) | At merge, after the bounty's veto window, any day |
| Where | Repositories taking part in a Wave | Any repository that adds the workflow |
| Paid in | USDC on Stellar | XLM, USDC or any Stellar asset contract |

A maintainer taking part in a Wave can use both: Wave points reward the issue as usual, and a Squashpay bounty adds a fixed top-up on an issue that needs to move now (`squashpay fund --repo owner/repo --issue 42 --amount 50 --token usdc`). Between Waves, or in a repository that is not part of one, the same command is the whole process.

## How it works

```
 maintainer key ──owns──▶ TREASURY (smart account)              contributor key
        │                  rule 0: maintainer, anything               │
        │ fund             rule 1: CI key, escrow contract only       │ register (own signature)
        ▼                        │                                    ▼
 ┌───────────────────────────────────────────────────────────────────────────────┐
 │ ESCROW (Soroban)  create · register · propose · veto · finalize · refund · cancel │
 └───────────────────────────────────────────────────────────────────────────────┘
        ▲ propose (CI key, as the treasury)        ▲ finalize (anyone, after the window)
        │                                          │
 GitHub Action in the maintainer's repository, on a push to the default branch:
   merged pull requests → 13 checks → propose → comment → finalize → receipt
```

- **Escrow contract** ([`contracts/escrow/src/lib.rs`](contracts/escrow/src/lib.rs)): one small contract, an event for every state change, 12 typed errors, 23 tests including authorization failures. `propose` needs the releaser's authorization and a payee that registered itself; `finalize` is open to anyone once the window has passed; `veto` and `cancel` belong to the funder; `refund` is open to anyone after the deadline.
- **Treasury** ([`src/treasury.js`](src/treasury.js)): deploys the stock `stellar-accounts` v0.8 account from the [published testnet deployment](https://github.com/stellar/smart-account-kit/blob/main/docs/deployments-stellar-accounts-0.8-2026-10-25.md) and adds one context rule, `CallContract(escrow)`, for the CI key with an expiry ledger. No custom policy contract. The CI job signs authorization entries headlessly with [Smart Account Kit](https://github.com/stellar/smart-account-kit).
- **Action** ([`action.yml`](action.yml), [`src/bot.js`](src/bot.js)): triggers on pushes to the default branch, so it runs in the repository's own context for fork pull requests too and never on a pull-request event. It only acts on bounties its own treasury funded, so a bounty somebody else creates naming that treasury is ignored. Every event the workflow sees also settles what is due, so a payout does not wait on GitHub's scheduler, which can run late or skip. A scheduled sweep finalizes releases whose window has passed, refunds expired bounties, re-checks pending releases (a revert inside the window withdraws the proposal) and retries merges that were refused for something since fixed.
- **Ledger** ([`web/`](web)): a static page that reads the contract directly. Contributors register from it; anyone can finalize a due payout or return an expired bounty; the CSV export is built from the same chain data.

## Try it

`npm run demo` ([`scripts/demo.js`](scripts/demo.js)) does the following on testnet, with fresh friendbot-funded keys, and prints a stellar.expert link for each step:

1. creates its own instance of the published escrow code, a treasury, and the CI rule;
2. locks two 10 XLM bounties on two real issues;
3. registers the contributor's address;
4. runs the bot's own code on two real merged pull requests ([stellar/js-stellar-sdk#1953](https://github.com/stellar/js-stellar-sdk/pull/1953), which closes its issue, and [stellar/rs-soroban-sdk#2171](https://github.com/stellar/rs-soroban-sdk/pull/2171), which only mentions one): the first is proposed by the CI key and paid after a 15 second veto window, the second is refused;
5. has the CI key try to take 100 XLM from the treasury, which the treasury account refuses.

GitHub's answers for those two pull requests are replayed from [`demo/recordings.json`](demo/recordings.json), recorded unmodified. Two things are added at replay time, because those pull requests were merged before the demo's bounties existed and their authors never claimed anything: a `/claim` comment naming the demo's contributor address, and a uniform shift of timestamps so the merge follows the bounty. `npm run demo -- --live` reads the same pull requests from GitHub instead (set `GITHUB_TOKEN` to any token; nothing is written to GitHub in either mode). The path with no substitutions at all is the Action on the demo repository.

The demo exits non-zero unless one bounty was paid, one was refused and the treasury balance is unchanged. CI runs it from a clean clone on every push and times it (job "Quickstart from a clean clone").

| Command | What it does |
|---|---|
| `npm run demo` | The flow above |
| `npm run drill` | The leaked-key drill, 5 repeats, writes `traces/drill-<time>.json` |
| `npm test` | 71 tests of the verifier and the bot against in-memory stand-ins |
| `npm run typecheck` | TypeScript check of the JSDoc-typed JavaScript in `src/` and `bin/` (`strict`, with implicit `any` allowed) |
| `cargo test` | 23 contract tests (needs Rust; CI runs them) |

Environment variables (none is needed for the demo; none is ever committed):

| Variable | Used by | Meaning |
|---|---|---|
| `SQUASHPAY_CI_SECRET` | Action, `sweep` | Key the bot signs with; pays network fees |
| `SQUASHPAY_TREASURY` | Action, CLI | Treasury smart account (`C...`) |
| `SQUASHPAY_ADMIN_SECRET` | CLI | Maintainer key that owns the treasury |
| `SQUASHPAY_SECRET` | CLI | Contributor key, for `register` |
| `SQUASHPAY_CONTRACT_ID`, `SQUASHPAY_RPC_URL`, `SQUASHPAY_NETWORK_PASSPHRASE` | everything | Override [`deployments/testnet.json`](deployments/testnet.json) |
| `GITHUB_TOKEN` | Action, `verify`, `--live` | Reads issues and pull requests, posts comments |

## Use it in your repository

```bash
alias squashpay='npx github:satanrayshe/squashpay'
squashpay keys new SQUASHPAY_ADMIN_SECRET      # testnet keys, stored in ./.env
squashpay keys new SQUASHPAY_CI_SECRET
squashpay treasury init                         # prints SQUASHPAY_TREASURY=C...; add it to .env
squashpay treasury fund 500
squashpay treasury allow-ci <public key of the CI key> --days 30
squashpay fund --repo owner/repo --issue 42 --amount 25 --token usdc --veto 3600
```

Store the CI secret as the repository secret `SQUASHPAY_CI_SECRET` and the treasury address as the variable `SQUASHPAY_TREASURY`, then add:

```yaml
# .github/workflows/squashpay.yml
name: Squashpay
on:
  push:
    branches: [main]
  issue_comment:
    types: [created]
  issues:
    types: [assigned]
  schedule:
    - cron: '17 * * * *'
  workflow_dispatch:
permissions:
  contents: read
  issues: write
  pull-requests: write
jobs:
  squashpay:
    runs-on: ubuntu-latest
    steps:
      - uses: satanrayshe/squashpay@v1
        with:
          ci-secret: ${{ secrets.SQUASHPAY_CI_SECRET }}
          treasury: ${{ vars.SQUASHPAY_TREASURY }}
```

Contributors comment `/claim G...` on the issue and register that address from the [ledger](https://satanrayshe.github.io/squashpay/) or with `squashpay register <bounty>`. `squashpay veto <bounty>` stops a pending release; `squashpay treasury revoke <rule>` removes a CI key's rule; `squashpay verify --repo owner/repo --pr 7` prints every check for a merged pull request without sending anything.

## Evidence

| Judging criterion | Where to look |
|---|---|
| Working product | `npm run demo`; CI job "Quickstart from a clean clone" in [Actions](https://github.com/satanrayshe/squashpay/actions/workflows/ci.yml); receipts on [closed pull requests](https://github.com/satanrayshe/squashpay-demo/pulls?q=is%3Apr+is%3Aclosed) and the [runs behind them](https://github.com/satanrayshe/squashpay-demo/actions); the [ledger](https://satanrayshe.github.io/squashpay/); [`traces/live-session.json`](traces/live-session.json) |
| Innovation | Scoped CI authority: [`src/treasury.js`](src/treasury.js), [`scripts/drill.js`](scripts/drill.js), `traces/drill-*.json`; veto window and self-registered payees: `propose`, `veto`, `finalize`, `register` in [`contracts/escrow/src/lib.rs`](contracts/escrow/src/lib.rs) |
| Market fit | [Who it is for](#who-it-is-for): 3,034 open issues labelled `Stellar Wave` in 168 repositories outside the program's approved list ([`traces/demand-2026-12-15.json`](traces/demand-2026-12-15.json)); [Where it fits](#where-it-fits); [`traces/dry-run.json`](traces/dry-run.json) on 1,000 real merged pull requests |
| Code quality | [`.github/workflows/ci.yml`](.github/workflows/ci.yml): clippy with warnings as errors, rustfmt, 23 contract tests, type check, 71 bot tests, timed quickstart; the Action's inputs are declared in [`action.yml`](action.yml) |

### On testnet

| What | ID |
|---|---|
| Escrow contract | [`CDQWGRSXCJ4RKA75JWQ3XTLX745AXMVNWQZ5Z56RZFOABGWTUN5HBITX`](https://stellar.expert/explorer/testnet/contract/CDQWGRSXCJ4RKA75JWQ3XTLX745AXMVNWQZ5Z56RZFOABGWTUN5HBITX) |
| Escrow code hash | `9c7b53c3cf56fe65e77fe27efa1c6cc343a1a925bd7569a1929a4003a8ab3c16` (built in CI; the same file is attached to the [release](https://github.com/satanrayshe/squashpay/releases)) |
| Deployment | upload [`c6205972...`](https://stellar.expert/explorer/testnet/tx/c62059727790d56844dbc63e547bb3e91ac476443dee6aea2184a112aff99c65), create [`cd3e2c14...`](https://stellar.expert/explorer/testnet/tx/cd3e2c14b71d68340af733964fe73cbede9136123279b0ec15822546b84f572b) |
| Demo treasury | [`CDTLK42GFF3GFRSDI3KP7VODEAWRPFNLHLY3UWZ6L3JADN7UJP3NJYWY`](https://stellar.expert/explorer/testnet/contract/CDTLK42GFF3GFRSDI3KP7VODEAWRPFNLHLY3UWZ6L3JADN7UJP3NJYWY) |
| CI rule | rule 2, valid until ledger 7566902 (about the end of February 2027), added in [`7c2d73f6...`](https://stellar.expert/explorer/testnet/tx/7c2d73f6aa52842f5fb4af8fa9206a5083d5b2d87f394986bf96314ae04af324). It replaced the first rule ([added](https://stellar.expert/explorer/testnet/tx/ed6e86be6ce9e766ce7f507b75352ea071f430b93f0ec239758deead2b762f8b), [revoked](https://stellar.expert/explorer/testnet/tx/2f6fc1672152cea40d50c5f07a8c0a2bca4b8a52d51f6686f14460b9ceb98ae8)), under which the live session ran; a [payout under the new rule](https://github.com/satanrayshe/squashpay-demo/pull/39) followed. |
| Payout through the treasury (XLM) | proposed by the CI key [`5c624ef0...`](https://stellar.expert/explorer/testnet/tx/5c624ef0f2c61f847c8dad4915a93210c7db414ac7b15283acc9dfd6a8e9552a), paid [`60333e7a...`](https://stellar.expert/explorer/testnet/tx/60333e7a5701c3b980f5b637de412eb6c3a3eb139746fe7badf8a7488e15e0f6), [receipt](https://github.com/satanrayshe/squashpay-demo/pull/18) |
| Payout in testnet USDC | [`675174d6...`](https://stellar.expert/explorer/testnet/tx/675174d6af9ddb2e950cf4b4b6ffc534659747c6b96d75396d8cf84b490a757e), [receipt](https://github.com/satanrayshe/squashpay-demo/pull/33) |
| Release withdrawn after a revert | proposed [`3bd52787...`](https://stellar.expert/explorer/testnet/tx/3bd5278776cff2aafd0c38fd4cf8cd9dd7eded622d612266cb6b0376db4c24b4), vetoed [`7665bd73...`](https://stellar.expert/explorer/testnet/tx/7665bd73ad14b80fef30efa9a23f7218e507c9be670362cf4a6aabd9fa804934), [comments](https://github.com/satanrayshe/squashpay-demo/pull/28) |
| Refund after the deadline | [`49074767...`](https://stellar.expert/explorer/testnet/tx/49074767f33e196198c4a107858298b03d68adb443cc54afe5f2d45fccefde9a), [comment](https://github.com/satanrayshe/squashpay-demo/issues/14) |

## Status

Done and exercised on testnet:

- Escrow contract with veto window, self-registered payees, refund and cancel
- Treasury smart account with a scoped, expiring CI rule; headless signing from GitHub Actions
- GitHub Action: claim replies, 13-check verification, proposal, receipt, refusal with reasons, sweep, revert handling
- Leaked-key drill, live session with committed answer key, dry run on real repositories
- Ledger page with test-key sign-in: register, finalize, refund, CSV export
- XLM and testnet USDC payouts

Stand-ins and gaps:

- `npm run demo` replays recorded GitHub answers with the two additions described above; unit tests use in-memory stand-ins for GitHub and the chain ([`src/testing/`](src/testing)).
- The ledger's "Connect Varial" button is written against `@stellar/varial-sdk` 7.0 and has not been tested with the extension installed. The test-key path next to it is tested.
- Refused attacks in the drill are rejected at simulation, so they are recorded with error codes, not transaction hashes.
- No outside maintainer or contributor has used it yet. The demo repository's pull requests come from one account and the Actions bot.
- Testnet only. Nothing here has been audited.

Next:

- Funding from the ledger page (today: the CLI)
- Per-repository option to accept merges into named release branches (the dry run shows repositories that integrate through long-lived branches)
- A spending-limit rule so the CI key can top up bounties within a daily cap
- Mainnet, after an audit of the escrow

## Limits

- The bot decides what to propose; the contract cannot see GitHub. The veto window, the registered-payee rule and the fixed amount are what bound a wrong or malicious proposal.
- Registering is open to anyone, and one registration stops the funder from cancelling until the deadline. That protects a contributor mid-work; it also lets a stranger lock a bounty in place for its full term. Keep deadlines as short as the work allows (the CLI default is 30 days).
- A maintainer who wants to avoid paying can veto a legitimate release. What the contract guarantees the contributor is narrower: once they have registered, the funder cannot withdraw before the deadline, and nobody else can be paid without registering too.
- Revert detection reads the 100 most recent commits on the default branch since the merge and the pull requests that reference it.
- Smart Account Kit describes itself as ["unaudited integration software"](https://github.com/stellar/smart-account-kit#readme) and advises to "limit balances, signer permissions, policy allowances". That advice is the design here: a treasury that holds what the bounties need, and a CI signer limited to one contract.

## Development

```bash
npm ci
npm test && npm run typecheck
node scripts/build-site.js      # assembles the ledger page into _site/
cargo test                      # contract tests
stellar contract build --package bounty-escrow
node scripts/deploy.js target/wasm32v1-none/release/bounty_escrow.wasm
```

Layout: `contracts/escrow` (Rust), `src` (verifier, bot, chain and treasury clients), `bin` (CLI), `web` (ledger page), `scripts` (demo, drill, dry run, live session), `traces` (results and answer keys), `test`.

## Licence

MIT
