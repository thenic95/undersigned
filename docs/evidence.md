# What was checked, and where

As of December 31, 2026, for contract 0.3.0, template `4901e5f6…35edd`. Every line says where it was observed. A result on a stand-in chain or a local network is not a result on Preprod.

| Check | Where | Result |
| --- | --- | --- |
| Properties of the contract | Aiken, seed 42001 | 39 passed, 500 cases each |
| Attacks on the compiled contract | Evaluator on one machine | 344 cases, all as expected. Removing any of the 20 rules around closing makes this suite fail |
| Several campaigns and roles in one transaction | Evaluator on one machine | 31 more attacks, all refused by the contract. Seven harmless additions to a pledge accepted and read |
| A data service that lies | Test on one machine | 12 false answers about a campaign noticed, 5 false prices and 6 other false parameters refused. An invented campaign is not noticed, see the README |
| Local network, 8 people | cardano-node 11.2.4 | Passed. Three campaigns repaid and closed. Taking the reserve was refused. [Record](../cosponsor/evidence/local.json) |
| Local network, 100 people | cardano-node 11.2.4 | Passed. Two campaigns repaid and closed. [Record](../cosponsor/evidence/local-100.json) |
| Change of the ledger era, Conway to Dijkstra | cardano-node 12.0.1, local | Five campaigns finished, one of them opened with contract 0.2.0. [Record](../cosponsor/evidence/era-change.json) |
| Sizes and costs with up to 100 people | Evaluator, recorded parameters | Within the limits of Preprod. [Record](../cosponsor/evidence/bounds.json) |
| Evaluation by public nodes | Preprod, made-up inputs, nothing sent | Every step accepted on December 29, and again with the same costs on December 31. [Record](../cosponsor/evidence/preprod-evaluation.json) of the first time |
| One output as input and collateral at once | Evaluator on one machine, and local networks with 8 people and across the change of era | Every step accepted. With tokens in it as well, except for a submission, which cannot carry any. Across the change of era only without tokens |
| The site with test wallets | Stand-in chain | Opening, pledges, submission, repayment, refunds, a lost race, an outage |

## Campaigns on public Preprod

Real transactions with test ada on December 29, 2026. All wallets belong to the author, and scripts operated them.

| Campaign | What happened |
| --- | --- |
| D `626a85e5…5f75855e` | Opened with Eternl. A pledge of 13. The deadline passed. Lace paid the fee for the refund to the Eternl user, then closed the campaign: 33 tADA back to the opener, 2 tADA to Lace |
| E `157c7700…acbb8565` | 1,000 from two wallets, submitted. One pledge came from two wallet outputs. The deposit is due from February 5, 2027 |
| F `67df02ed…3803cf43` | Lace pledged 30, Eternl 970. Lace submitted. The deposit is due from February 5, 2027 |

A separate Python program that uses none of this code read the public chain and found every amount exact: [chain-check.txt](evidence/preprod-0.3.0/chain-check.txt). To repeat it:

```sh
cd docs/evidence/preprod-0.3.0
python3 chain-check.py campaign-d.link campaign-e.link campaign-f.link
```

Three earlier campaigns used contract 0.2.0. Two missed their deadline, and all 120 tADA in them were refunded. The third was submitted and waits for its deposit. Their transactions are test data in `src/lib/cosponsor/__tests__/preprod-0.2.0.json`.

## Not checked

- **Collecting a returned deposit on public Preprod.** No deposit has come back there yet. It worked on the local network.
- **An independent review of the contract and the library.** The [review](contract-review.md) in this repository is our own.
- People who use it on their own. All wallets so far belong to the author.
- Hardware wallets, and wallets other than Eternl, Lace, and VESPR.
- The real parameters of the next ledger era.

## The recorded files

`cosponsor/evidence` has the inputs and results of these runs. `npm run test:cosponsor:bounds` and `npm run cosponsor:preprod-evaluation -- --replay` calculate their records again and compare every number. Both run in the workflow on GitHub, the second one also in `npm test`, which checks as well that the amounts in the local records add up. **All records have input and collateral in two outputs.** Since December 30 one output can be both. The local networks with 8 people and across the change of era were run again with that, but not recorded here. The one with 100 people was not run again. The title of the test proposal in the local records has the word CoSponsor in it, from before this project had its own name.
