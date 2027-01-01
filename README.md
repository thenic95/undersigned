# Undersigned: contract and library

> **Status, December 2026: an experiment on Cardano's test network Preprod, with test ada only.**
> No independent audit. No mainnet version, and none is promised. The contract can have flaws nobody has found. Do not use it with real ada.

This is the open part of [preprod.wetheundersigned.com](https://preprod.wetheundersigned.com), "the site" in these documents.

A Cardano governance action needs a refundable deposit: 1,000 tADA on Preprod, 100,000 ada on mainnet. With this contract, up to 100 people cover it together for one **Info Action**. Nobody holds the money for the others, not even the person who had the idea.

This repository has everything that builds, checks, signs, and recovers a transaction: the Aiken contract, the TypeScript library, the small server, and the recovery tool. The pages of the site are not here. The design is private for now, because the author wants to keep it as his own.

## How it works

```text
        pledge, at least 1% each, up to 100 people
 people ───────────────────────────────► campaign contract
                                           │            │
              full before the deadline     │            │   not submitted by the deadline
              anyone can submit            ▼            ▼
                                    Info Action      refund ─────► each address that pledged
                                           │
              vote over, about             ▼
              35 to 40 days later   deposit back at the contract
                                           │
              anyone can collect it,       ▼
              then claim per person      claim ──────────────────► each address that pledged

 at the end, when nobody is owed anything: close, and the opener gets the reserve back
```

- **One campaign is one contract.** Proposal, deadline, amount, and the opener's address are part of the script. Change one of them, and it is a different contract with a different address.
- **One output holds the whole state**, with a list of who pledged how much. A token that exists once proves that it is the real one. Every change spends this output and creates the next one.
- **Money only goes back to the address it came from.** Whoever pays the fee for a repayment cannot choose another address.
- **The proposal cannot be swapped.** The contract rebuilds the exact bytes of the submission and compares them with the transaction ID.

### What is checked before you sign, and what is not

The library reads the chain through a public service, and it runs where the wallet is.

| It checks | It cannot check |
| --- | --- |
| That the data fits together: the hash of every transaction, every step since the opening, every balance | **That the data is on the chain.** A service that lies could show a campaign that does not exist, or leave out the latest step. The ledger then refuses the payment |
| Where a payment goes. Address and payouts are computed here, never taken from the service | Who the people are. Names and titles are what strangers wrote |
| That the contract accepts the transaction, here and on a public node | Prices, beyond a fixed limit of 1.5 tADA for the fee |
| That the document of the proposal is at the address the chain names. If nobody can load it, the review says so. If the address does not even show which document it is, there is no pledge | That it stays there |

So a false answer can stop a payment or show a wrong number. It cannot send the money somewhere else. If you want certainty about a campaign, look at it with your own node: [RECOVERY.md](cosponsor/RECOVERY.md).

### What a pledge means

| Question | Answer |
| --- | --- |
| When does it come back? | Not submitted: from the deadline on, at most 15 days after the opening. Submitted: about 35 to 40 days after the submission, when the ledger returns the deposit. In the longest case about 50 days after the pledge |
| By itself? | **No.** Somebody has to send a transaction: one that collects the returned deposit, then one for the repayments. Anyone can, for themselves or for others |
| Can I leave early? | **No.** There is no way out before the deadline |
| What does it cost? | A network fee of about 0.5 to 1.1 tADA for the pledge, and as much for the repayment, paid by whoever sends it. More people in the campaign means a higher fee |
| Staking rewards? | None while the ada is pledged. For scale: with mainnet's rewards of late 2026, 1,000 ada would miss about 3 ada in the longest case |
| Voting power? | None while the ada is pledged |
| What does the opener pay? | A fee, a reserve of 33 tADA, and 2 tADA for a registration. The reserve comes back to the opener when the campaign is closed. The 2 tADA go to whoever closes it |
| What if I lose my key? | Then the money still goes to that address, and nobody can use it. No one can change the address |

### Known limits

- **One transaction per block and campaign.** Two people who pledge at the same moment compete. One gets in, the other loses nothing and tries again.
- **A transaction is valid for 15 minutes**, or until the deadline. When somebody fills the blocks, it can expire. Nothing is lost then, and you try again.
- **100 people at most.** Each pledge is at least 1% of the deposit.
- **Info Actions only.** The contract refuses every other governance action.
- **The deposit is fixed when a campaign opens.** If the network changes it before the submission, the campaign cannot be submitted and everybody is refunded after the deadline.
- **Transactions are large.** With 100 people a transaction uses about 14,600 of the 16,384 allowed bytes. If the network lowers its limits, repayments may have to be sent one by one.
- **Reading depends on a public service**, Koios. If it is down or contradicts itself, the library refuses to continue. The recovery tool works with your own node instead.
- **Three wallets are tested**, Eternl, Lace, and VESPR. `installed()` finds the other CIP-30 wallets as well, except two that are left out on purpose, and they go through the same checks, but nobody has signed with them yet. Outputs under another staking key than the wallet's current address are left out, and the library says so.
- **Everyone can put a campaign into the public list**, for the price of a fee. The library reads the newest 250 entries.

## Your first transaction, in about five minutes

You need Node 24 or newer. No wallet, no test ada, no account.

```sh
git clone https://github.com/thenic95/undersigned
cd undersigned
npm ci
npm run example
```

This runs a whole campaign on a small stand-in chain inside one process: opening, two pledges, the submission, the returned deposit, two repayments, and the closing. The library, the server code, and the contract are the real ones. Only the chain and the wallets are made up.

```text
Eternl opens the campaign            fee 0.554875 tADA  Funding, 0 of 100 places, 0 tADA owed
Eternl pledges 600                   fee 0.521023 tADA  Funding, 1 of 100 places, 600 tADA owed
Lace pledges 400                     fee 0.526619 tADA  Funding, 2 of 100 places, 1000 tADA owed
Lace submits the Info Action         fee 0.532339 tADA  Submitted, 2 of 100 places, 1000 tADA owed
...
```

Then open [examples/first-campaign.mjs](examples/first-campaign.mjs) and change something. Let the second pledge be 5 tADA, or claim before the deposit is back. The library says why it refuses.

## Check it yourself

```sh
npm run typecheck
npm test                          # library, server, and attacks on the compiled contract
npm run setup:aiken               # once, a pinned Aiken 1.1.17 for this folder only
npm run check:template            # compiles the contract and compares it with the published one
npm run test:cosponsor:contract   # also 39 properties with 500 cases each, some minutes
npm run test:cosponsor:recovery   # builds the recovery tool and tests it outside this folder
npm run test:cosponsor:bounds     # sizes and costs with up to 100 people
npm run cosponsor:preprod-evaluation -- --replay
```

`check:template` compares with the template `4901e5f63f28e88846f9753c1160cda340c8c24ca4124ba634f35edd`. Every campaign of version 0.3.0 is this template with its own settings.

The recovery tool is built from this repository, and the build always gives the same bytes. `npm run build:cosponsor:recovery` makes `cosponsor/artifacts/recover.mjs` and prints its SHA-256. It must be the one of the file you got from the site. [MANIFEST.json](MANIFEST.json) has that hash under `built`, and under `files` the hash of every file here.

On Linux x86-64 and on Macs with Apple chips there is also a real Cardano network on your own machine, with short epochs: `npm run cosponsor:setup` once (about 360 MB), then `npm run test:cosponsor:local`.

What was tested, where, and what was not: [docs/evidence.md](docs/evidence.md). Our own review against a public checklist: [docs/contract-review.md](docs/contract-review.md).

## What is where

| Folder | What it does |
| --- | --- |
| `cosponsor/validators`, `cosponsor/lib` | The contract in Aiken. `campaign.ak` has the rules for each step, `pool.ak` the accounting, `body.ak` the exact submission |
| `src/lib/cosponsor` | The library. Each module is explained in [docs/library.md](docs/library.md) |
| `src/lib/crypto`, `src/lib/governance` | Hashes, addresses, signatures, and the CIP-108 document |
| `server/proxy.ts` | Passes a short list of questions to Koios and to IPFS gateways, because browsers cannot ask Koios directly. It has no wallet keys and decides nothing |
| `server/cache.ts` and the files next to it | Answers that visitors share for some seconds, and limits for each network. Nothing around a signature comes from there |
| `routes/api/preprod.ts` | How the site mounts that server on Cloudflare with [Void](https://void.cloud). It needs the package `void`, which is not installed here |
| `scripts/cosponsor` | Recovery tool, measurements, and the local network. [RECOVERY.md](cosponsor/RECOVERY.md) explains the tool |
| `scripts/fake-preprod.mjs` | The stand-in chain. `npm run stand-in` starts it with the server in front |
| `cosponsor/evidence`, `docs/evidence` | Recorded results |

The folder and command names say `cosponsor` because this began as an adaptation of CoSponsor. So do the settings `COSPONSOR_...` and the format `dreptalk-cosponsor-1` in saved receipts. They stay, because existing receipts depend on them. This is not the CoSponsor project.

## Build your own interface

Start with [docs/library.md](docs/library.md). In short:

```ts
import { evaluator } from './src/lib/cosponsor/evaluate';
import { site } from './src/lib/cosponsor/live';

const { readLive, openLive, reviewLive, approveLive } = site({
  enabled: true,
  evaluate: evaluator(wasmAddress),
});
const model = await readLive(snapshot);                                  // read, and checked for contradictions
const review = await reviewLive(model.c, 'pledge', 'lace', 25_000_000n); // built, not signed
if (review.document === 'missing') warn();                               // nobody has the proposal's document
// Show what leaves the wallet, what comes back, and when. Then:
await approveLive(review, pending => remember(pending));                 // checked again, signed, sent
```

Four things are up to your interface. The library cannot do them for you:

1. **Say it before the button.** When the money comes back, that somebody has to send a transaction for it, and what it costs.
2. **Pass on the warning about a missing document**, before the signature. Let people go on if they want.
3. **Never show a title or a name as a fact.** Both come from strangers. The library refuses links and hidden characters. It does not judge what a text says.
4. **Offer the recovery file.** People must be able to get their money back without your site.

Please use a name of your own. See below.

## License

- Everything outside `cosponsor/`: [Apache License 2.0](LICENSE), with [NOTICE](NOTICE).
- The contract in `cosponsor/`: [MIT](cosponsor/LICENSE), the license of the CoSponsor contracts it is based on.
- **The name Undersigned and the design of the site are not part of either license.** Copies and forks need their own name.

## Where it comes from

- **[CoSponsor](https://github.com/SundaeSwap-finance/cosponsor-contracts) by Sundae Labs.** The idea of a contract that pools a governance deposit, and the starting point of this one. Most of its commits are by Mark van Zon and Pi Lanningham.
- **[DRepTalk](https://github.com/katomm/dreptalk.com).** This code grew there, in a fork. The modules in `src/lib/crypto` and `src/lib/governance` are by the DRepTalk contributors.

They did not review this version and do not endorse it. [CHANGES.md](CHANGES.md) says what was changed and how the contract differs from CoSponsor.

Found a flaw? Please read [SECURITY.md](SECURITY.md) first. Everything else: [CONTRIBUTING.md](CONTRIBUTING.md).
