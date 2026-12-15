# Traces

Every number in the README comes from a file here. `node scripts/summarize.js` prints the README tables from them.

| File | What it is | Produced by |
|---|---|---|
| [live-answer-key.json](live-answer-key.json) | Expected verdict for each of the 16 live cases. Committed before the session ran. | written by hand |
| [live-session.json](live-session.json) | One session on [satanrayshe/squashpay-demo](https://github.com/satanrayshe/squashpay-demo), 2026-12-15T22:51Z to 23:14Z: 16 bounties, 8 paid, 11 traps refused at decision time, 1 refunded, 1 release withdrawn after a revert. Per case: steps, the Action's records, the facts behind the decision, transaction hashes, run ids. Verifier 16/16, baseline 7/16. | `node scripts/live-session.js` |
| [drill-answer-key.json](drill-answer-key.json) | Expected outcome of each leaked-key attack. Committed before the drill ran. | written by hand |
| [drill-2026-12-15T23-10-00.json](drill-2026-12-15T23-10-00.json) | Leaked-key drill, 5 repeats, 7 attacks against a key-in-CI wallet and against the treasury. Earlier run: one baseline attempt (fund-own-bounty, repeat 3) did not run because of a network error ("fetch failed") and was recorded as refused; the script now retries and labels such cases "not-run". Kept for completeness. | `npm run drill` |
| [drill-2026-12-15T23-21-35.json](drill-2026-12-15T23-21-35.json) | Leaked-key drill, 5 repeats, 7 attacks against a key-in-CI wallet and against the treasury. Baseline lost 5900 XLM, treasury 0. | `npm run drill` |
| [dry-run.json](dry-run.json) | Read-only run of the verifier over 1,000 merged pull requests in 5 public Stellar repositories: 618 pull request and issue pairs, each with its verdict and reason. | `node scripts/dry-run.js` |
| [demand-2026-12-15.json](demand-2026-12-15.json) | Public-data survey: 16,927 open issues labelled `Stellar Wave` in 735 repositories, compared with the 970 repositories on the Wave program's approved list (168 repositories with 3,034 issues are outside it), and the days of 2026 on which a Wave ran (99 of 365). | `node scripts/demand.js` |

Where the same evidence lives outside this repository:

- Receipts and refusals: the bot's comments on [closed pull requests](https://github.com/satanrayshe/squashpay-demo/pulls?q=is%3Apr+is%3Aclosed) of the demo repository.
- The runs behind them: [Actions](https://github.com/satanrayshe/squashpay-demo/actions) of the demo repository. Each run uploads its decisions as an artifact.
- The bounties themselves: the [ledger](https://satanrayshe.github.io/squashpay/), read from contract `CDQWGRSXCJ4RKA75JWQ3XTLX745AXMVNWQZ5Z56RZFOABGWTUN5HBITX`.

Not in the session: one smoke run of six cases was made beforehand on a scratch repository against an earlier contract instance to test the session script itself. The answer key was already committed at that point, and the session recorded here is the first and only one on the demo repository.
