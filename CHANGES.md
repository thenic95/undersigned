# Changes

## Against DRepTalk

The files here come from [thenic95/dreptalk.com at c22f0c1](https://github.com/thenic95/dreptalk.com/tree/c22f0c167265cb135038cb109a90fc0e0295e5a2), a fork of [DRepTalk](https://github.com/katomm/dreptalk.com), Apache License 2.0. This list was made on December 30, 2026 by comparing every file with that commit.

**Changed for this repository, by Nicolas Cerny:**

- `cosponsor/`: `RECOVERY.md`, `aiken.toml`, `validators/campaign.ak`, `lib/pool.ak`, `lib/body.test.ak`, `lib/pool.test.ak`, and in `evidence/` the files `bounds.json`, `local.json`, `local-100.json`, `preprod-evaluation.json`
- `scripts/cosponsor/`: `check-ledger.mjs`, `commands.mjs`, `devnet.mjs`, `hundred.mjs`, `independent.mjs`, `install-tools.sh`, `local-budget.mjs`, `measure.mjs`, `package.mjs`, `run-local.mjs`, `standalone-test.mjs`, `synthetic-evaluation.mjs`
- `src/lib/cosponsor/`: `builder.ts`, `campaign.ts`, `chain.ts`, `client.ts`, `errors.ts`, `wallet.ts`, `script.json`, `campaign.test.ts`, `chain.test.ts`, `guards.test.ts`, `wallet.test.ts`, `contract/attacks.test.ts`, `contract/helpers.ts`, `contract/rounds.test.ts`, `__tests__/example.ts`
- `src/lib/governance/cip108Canonical.ts`: only the types and the static contexts are left

**Taken over without changes:**

- `LICENSE`
- `cosponsor/`: `.gitignore`, `LICENSE`, `aiken.lock`, `lib/body.ak`, and in `evidence/` the files `preprod.json`, `tip.json`
- `scripts/cosponsor/`: `blueprint.mjs`, `cli.mjs`, `mutation.mjs`, `preprod-evaluation.mjs`, `properties.mjs`
- `src/lib/cosponsor/`: `acceptance.ts`, `gate.ts`, `acceptance.test.ts`, `lifetime.test.ts`, `localLedger.test.ts`, `opening.test.ts`, `__tests__/wallet.ts`
- `src/lib/crypto/`: all four files
- `src/lib/governance/`: `evaluateContract.ts`, `infoActionLimits.ts`, `infoActionMetadata.ts`

`NOTICE` was extended. `THIRD-PARTY-NOTICES.md` was written anew, because DRepTalk's own lists parts that are not here. **Everything else is new.**

## Against CoSponsor

The contract began with the design of [CoSponsor by Sundae Labs](https://github.com/SundaeSwap-finance/cosponsor-contracts), MIT License. It is a separate implementation and not compatible with it. Compared with their main branch at [91759bf](https://github.com/SundaeSwap-finance/cosponsor-contracts/tree/91759bff0433092c871decca6a000f04528c27c5) of July 7, 2026, which was still the newest on December 30:

| | CoSponsor | Here |
| --- | --- | --- |
| Actions | Governance actions in general | One Info Action per campaign |
| Contract | One for all proposals, with shared state for expired ones | One per campaign, with its own address and return account |
| Proof of a pledge | A token. Whoever holds it can redeem it | An entry in the campaign, with the address that pledged. No token, nothing to trade |
| Leaving early | Possible while the proposal lacks the full amount | Not possible before the deadline |
| Pledges at the same time | Separate outputs, joined later | One output for all, so one after another, 100 people at most |
| Deadline | None for the funding | Fixed at the opening, at most three epochs |

Each has its price. CoSponsor takes pledges in parallel and covers more kinds of actions. This one does less, and binds each repayment to an address.

## Versions of the contract

**0.3.0**, December 29, 2026, template `4901e5f6…35edd`. Openings use the registration certificate that stays valid in the next ledger era. Closing a campaign returns the reserve to its opener.

**0.2.0**, template `0ee75d7e…b74fa`. Still readable and repayable. Its reserve of 33 tADA stays locked for good, and new campaigns cannot use it.
