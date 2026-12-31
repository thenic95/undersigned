# Contract review against the Cardano Foundation's checklist

29 December 2026, contract 0.3.0. Method: the `review-contract` skill of [cardano-dev-skills](https://github.com/cardano-foundation/cardano-dev-skills) at `93a7eb7`, all 33 vulnerability classes, against `validators/campaign.ak`, `lib/pool.ak` and `lib/body.ak` (template `4901e5f6…35edd`).

**This is a review by the same agent that maintains this repository. It does not replace the independent review that is still open.**

Result: no exploitable finding. The review of 0.2.0 (template `0ee75d7e…b74fa`) found two design costs. Version 0.3.0 removes both: openings use the certificate that stays valid in the next ledger era, and closing a campaign returns the reserve. Campaigns opened with 0.2.0 keep their contract. They can still be repaid, but their 35 ADA stay locked.

## To know about

### 1. The next ledger era, Dijkstra

*Class 13, registration.* Preview changed to Dijkstra on 28 December 2026. No date for Preprod is known to us. Campaigns can live through the change.

- **Contract:** tested with node 12.0.1 on a local ledger that changes its era while campaigns run. Five campaigns, one of them opened with 0.2.0, were pledged to, submitted, collected, repaid, refunded and closed. See `scripts/cosponsor/era-change.mjs`. The test trigger changes the era but keeps protocol version 11, so the parameters of the real change are not covered.
- **App:** blocks of the new era store the marker for a valid transaction in another place. The old reader would have refused every campaign with such a transaction. Fixed, and checked against a real block of that node.
- **Left:** the public data service. On 29 December Koios answered `epoch_params` for Preview with an error and `tx_cbor` with nothing, so nobody could read a campaign there. If that happens on Preprod, the page says so. The money is not affected, but the recovery tool also needs Ogmios and Kupo versions that know the new era.
- **New in Dijkstra:** anyone can pay into a reward account. The contract keeps such money apart from the pledges and gives it to the opener. Someone could change the balance right before a collection, so that it has to be repeated. Each attempt costs them a fee.

### 2. One person at a time

*Class 12, contention.* All contributors share one state, so only one transaction per block can change a campaign. Losing costs nothing: the ledger rejects the transaction before any fee.

- **Seen:** four times with real wallets on 29 December.
- **Done:** the page tells the loser at once and offers a retry that spends the same wallet output. The ledger then allows at most one of the two. See `mayReplace()`.
- **Left:** with many people at the same moment, most have to try several times. Someone could also get in the way on purpose, but every such pledge locks at least 1% of the deposit until the campaign ends.

### 3. Closing

*Class 27, locked value.* New in 0.3.0. When nobody is owed anything, anyone can close a campaign. The state token is burned, the account is unregistered, and the reserve, the excess and a late balance go to the opener's address from the snapshot. The 2 ADA registration deposit goes to whoever closes, so there is a reason to do it.

- **Checked:** each of the 20 rules around closing was removed in turn. The attack suite noticed every one: `scripts/cosponsor/rule-mutants.py`.
- **Left:** a reward account that is not registered cannot receive anything. If a deposit came back after closing, it would go to the treasury. That needs someone to have paid in the whole deposit before, so the contributors have their money already.

## All classes

| Classes | Result |
| --- | --- |
| 1 double satisfaction, 33 unbounded inputs | One script input per transaction, counted by payment credential |
| 2 datum hijacking, 5 staking part, 17 output order | The state goes to the exact script address. Payouts are checked one by one against the recorded address, in order and in number |
| 3 unbounded datum, 22 unbounded value | 100 contributors at most, measured. The state's value must match exactly |
| 4 signers | A pledge needs the contributor's signature. Submitting, collecting and repaying are open to everyone on purpose, and cannot redirect money |
| 6, 7, 18 datum and redeemer | The next state is computed and compared as a whole. Values in the redeemer are checked against the transaction ID |
| 8, 13 staking | A withdrawal requires the state to be spent. It stays in the campaign, or goes to the opener on closing. Only opening may register the account and only closing may unregister it. Nobody can delegate |
| 9 value, 26 signed amounts, 32 minimum ADA | Exact conservation. Every pledge is at least the minimum, which is positive. The reserve is kept apart |
| 10, 19, 21 tokens | One token per campaign, tied to a spent output, never duplicated, burned only on closing |
| 11 spam at the address | Outputs without the token are ignored on chain and in the app |
| 15, 16 time | Deadlines use the upper bound before, and the lower bound after. Missing bounds fail |
| 20 on-chain and off-chain | Same rules in both, with tests that compare them and an evaluation of the real script before every signature |
| 23 unpayable address | Both parts must have 28 bytes when the pledge is made. The same for the opener when the campaign opens |
| 25, 29 several purposes | Minting, burning, spending, withdrawing and certificates each check their own conditions. All other purposes fail |
| 12, 13, 27 | See above |
| 14, 24, 28, 30, 31 | Not applicable: no reference inputs, off-chain signatures, prices, multi-signature or division in the contract |

## Practices from the other skills

| Practice | Decision |
| --- | --- |
| Look for wallets as they load, and say what is missing | Added |
| Read a wallet's error codes separately for connecting, reading and signing | Added |
| Run the contract locally before signing | Added, before the check by a public node |
| Test with more than one wallet | Eternl and Lace |
| Ask for a partial signature only when several parties sign | Tried and reverted. Lace 2.5.3 refuses a full signature when an input belongs to a script |
| Reference scripts for scripts above 4 KB | Not used. Each transaction carries the contract, so repayment depends on nothing else. `body.ak` also fixes the layout of the submission |
| A second chain data provider | Open. If Koios is down, the page shows an error and the recovery kit still works |
| Eternl's in-app browser and phones | Not supported. It needs the page to allow being framed by eternl.io |

## Around the contract

| Question | Result |
| --- | --- |
| Can someone put a name on another person's pledge? | No. A pledge needs the contributor's signature, and the name is part of what is signed |
| Can a name deceive? | Links, control characters, invisible letters (U+3164 and others), mixed Latin, Cyrillic and Greek, styled letters and address-like names are refused, on input and on reading. A false but ordinary name is possible. The page says that nobody checks names, and lists the address |
| Can someone attach data that makes a campaign unreadable? | No. Only the transaction body counts. What cannot be read around it is ignored: `name.test.ts`. The body is read in every encoding the ledger takes: `cbor.test.ts` |
| Can a pledge spend several wallet outputs? | Yes, up to 60, as far as the size allows. A retry still spends the first one again, as an input, so at most one of two attempts can count: `contract/pieces.test.ts`, `coins.test.ts` |
| Can an output be input and collateral at once? | Yes, in every step. The contract does not see the collateral. In a submission it takes the reference from the redeemer and compares the whole body with the transaction ID, so any output will do. Run with the compiled contract for all seven steps: `coins.test.ts` |
| Can tokens in a wallet output get lost, or into the campaign? | No. The ledger refuses a transaction that forgets one. The state may only hold ADA and its own token, payouts only ADA, so they can only be in the change |
