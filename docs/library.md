# The library

The part of [preprod.wetheundersigned.com](https://preprod.wetheundersigned.com) that reads, checks, builds, and signs.

TypeScript without a build step of its own. It is not on npm. Copy it, or add this repository as a submodule, and import the files from `src/lib/cosponsor`. It runs in browsers and in Node 24 or newer. A bundler has to resolve the imports, as Vite and esbuild do.

All amounts are `bigint` in lovelace. 1 tADA is 1,000,000 lovelace. All addresses inside the library are raw bytes in hex, not `addr_test1...`.

Nothing here is a stable API yet. Version numbers follow the contract.

## The modules

| Module | What it does | Trusts |
| --- | --- | --- |
| `campaign.ts` | The rules of the contract once more in TypeScript: settings of a campaign, its script and address, the state, and what each step may change | Nothing |
| `builder.ts` | Builds an unsigned transaction and says what it costs: `build()`, `checkCosts()`, `verifyEvaluation()` | The protocol parameters it is given. `checkCosts()` stops at a fee of 1.5 tADA |
| `chain.ts` | Reads a campaign from its opening to now and recomputes every step: `readChain()`, `freeze()`, `bundle()`, `restore()` | That the data is on the chain, and that the newest steps are not left out. It only sees whether everything fits together |
| `cbor.ts` | Reads the binary format of transactions. The ledger takes every length and number in several widths, so everything from the chain or a wallet is brought into one form first. Hashes always cover the original bytes | Nothing |
| `client.ts` | `verifyView()` compares balances with the history. `prepare()` connects a wallet and builds a transaction. The rest talks to the older interface in DRepTalk and is only used by tests | The same as `chain.ts` |
| `wallet.ts` | CIP-30: find every wallet in the browser, each once: `installed()`. Connect, find out what the wallet has, check signatures, send. `glance()` reads the address and the outputs that the wallet shows, for a balance on your page. Remembers unconfirmed transactions | The wallet for its addresses. What is on them comes from the chain, through `unspentAt()` and `readCoins()` in `chain.ts`, because a wallet can be behind for a long time and hides outputs |
| `coins.ts` | Chooses the outputs that pay: `pay()`. One is enough, it can be the collateral as well. Tokens come back in the change. Says what is missing when it cannot work, and where a pledge is paid back to: `creditedTo()` | Nothing. The builder has the exact check |
| `evaluate.ts` | Runs the compiled contract on this machine | Nothing |
| `live.ts` | Puts it all together for a site: `site()`. See below | The same as `chain.ts` |
| `questions.ts` | Sends questions that come up at the same moment in one request | Nothing |
| `proposal.ts` | The text of an Info Action, the exact document that is pinned, and its address on IPFS: `metadataOf()`, `cidOf()`, `names()` | Nothing |
| `link.ts` | Links that carry a campaign and its text, never a balance | Nothing |
| `listing.ts` | Finds open campaigns by their public label, 100101, among the newest 250 transactions with it | The data source, for the amounts in a list |
| `name.ts` | The name next to a pledge, label 100100: what is allowed, and how it is stored | Nothing. A name can be false |
| `gate.ts` | Both settings that switch real wallets on. There is no mainnet setting | |
| `acceptance.ts` | Collects the public data of a finished campaign for a reviewer | Koios |
| `errors.ts` | Error texts of the older interface | |
| `script.json`, `script-0.2.0.json` | The compiled contract, current and previous. Version 0.2.0 cannot be opened any more, but it can be read and repaid | |

## A site: `live.ts`

```ts
import wasm from './node_modules/@evolution-sdk/aiken-uplc/dist/web/aiken_uplc_bg.wasm?url'; // Vite
import { evaluator } from './src/lib/cosponsor/evaluate';
import { site } from './src/lib/cosponsor/live';

export const { readLive, listCampaigns, openLive, reviewLive, approveLive } = site({
  enabled: true,
  evaluate: evaluator(wasm),
  endpoint: '/api/preprod',
});
```

`site()` also takes `told(wallet, purse, listed)`. It hears what the wallet has by the chain, before every review, also one that is refused. With `spendable()` from `coins.ts` a page can show the same balance as the refusal.

Other bundlers have their own way to get the address of a file. In Node pass the bytes of the file, as [the example](../examples/first-campaign.mjs) does.

| Function | What it does |
| --- | --- |
| `readLive(snapshot, proposal?, fresh?)` | Reads a campaign and refuses data that does not fit together. It cannot tell whether the data is on the chain. Throws `Unopened` when the service does not know its opening yet, and `ServiceError` when it does not answer or only knows half of the latest news. Without `fresh`, answers may be up to 15 seconds old, and up to two minutes while Koios does not answer. If they contradict each other, it asks once more, past the cache |
| `listCampaigns()` | Open campaigns, newest first. For an overview only. Call `readLive()` before somebody pledges |
| `findCampaign(id)` | The campaign with this ID in every state, or null. For short links, see `shortLink()` in `link.ts`. Pass its `s` to `readLive()` |
| `findable(model)` | Whether its ID alone leads to a campaign that was read. Not without the public label |
| `openLive(proposal, cutoffSlot, url, wallet)` | Builds the opening. `url` is the `ipfs://` address of the document from `metadataOf(proposal)`. Pin exactly these bytes first. Refused when the data service names another voting period than six epochs |
| `reviewLive(campaign, kind, wallet, amount?, address?, proposal?, name?)` | Builds one step: `pledge`, `submit`, `collect-return`, `claim`, `refund`, or `close`. A pledge is refused when the campaign was opened with another voting period than six epochs. `claim` and `refund` need the address that is paid. For `pledge` and `submit` it also looks for the document, see below |
| `approveLive(review, onPending)` | Reads the chain again, builds the same transaction again, runs the contract here and on a public node, asks the wallet, checks its signatures, and sends |

`openLive()` and `reviewLive()` return a review: `tx.fee`, `tx.contribution`, `tx.payouts`, `tx.collateral`, `tx.changeAmount`, and more. `tx.tokens` lists what lies next to the ADA and comes back in the change. `tx.collateral` is the most that a refused contract can cost. Show it before you call `approveLive()`. The function refuses when anything has changed since then, or after about 90 seconds.

**The document of the proposal.** The chain keeps its hash and its address. Someone who opens a campaign with a tool of their own can name an address that leads elsewhere, or nowhere. So before a pledge or a submission `reviewLive()` loads it from there:

| Result | Meaning | What to do |
| --- | --- | --- |
| `review.document === 'found'` | It is there, and it is the text you show | Nothing |
| `review.document === 'missing'` | The address belongs to the text you show, but no gateway had it within ten seconds | Warn people before they sign. Voters may not be able to read it. They can still go on |
| An error | Another document is there, or nobody has it and the address does not show which one it is. `names()` knows the usual addresses of small files: `bafkrei…`, and `Qm…` and `bafybei…` as most services make them | `reviewLive()` refuses. There is nothing to sign |

Repayments never ask for the document. It is `undefined` there. If a campaign takes no more pledges and nobody has its document, `readLive()` still opens it, with the text `UNREAD` from `proposal.ts` in its place.

`onPending` gives you the transaction ID and the slot after which it can no longer confirm. That is 15 minutes after the review, or the deadline if it comes first. When blocks are full, a transaction can need most of it. The library keeps both in `localStorage`, with the time it was sent. After a transaction, read the campaign with `fresh`, then call `reconcilePending()` from `wallet.ts`. It clears the entry when the transaction confirmed or expired. Until then a second attempt is refused, so nobody pledges twice by accident. The one exception is a lost race: see `mayReplace()`. Before you tell somebody that a transaction is lost, check `doubtful()`. If it says yes, read again with `fresh`, because a shared answer may only be too old.

**What is never shared.** `openLive()`, `reviewLive()`, and `approveLive()` ask past every cache. `api` and `live` are the two data sources behind them, for your own calls to `chain.ts`: `api` may share, `live` never does.

Useful helpers: `amount('12.5')` turns text into lovelace, `pledgeRange()` says which amounts are possible now, `maxCutoff()` gives the latest deadline, `canClose()` says whether a campaign can be closed.

## The server: `server/proxy.ts`

One function that takes a `Request` and returns a `Response`. The site runs it on Cloudflare Workers, the tests and the example run it in Node.

```ts
import { proxy } from './server/proxy';

export default {
  fetch: (request, env) => proxy(request, env, async visitor => true /* your rate limit */),
};
```

The site also gives it a cache and more limits. All of them are optional:

```ts
proxy(request, env, perVisitor, fetch, new Shelf(caches.default, origin, work => ctx.waitUntil(work)), { outside, wide, rare, fresh });
```

| File | What it does |
| --- | --- |
| `Limits` in `proxy.ts` | Count only what goes out to Koios. `outside` for each network, `wide` for a /48 of IPv6, `rare` for questions that somebody can invent without end, `fresh` for everything past the cache, from all visitors together |
| `cache.ts` | `Shelf` keeps answers: the tip and the state of a campaign for 15 seconds, parameters for ten minutes, transactions and documents for a week. An answer with `fresh: true` in the question never comes from it. Cloudflare's cache only works on a domain of your own |
| `genuine.ts` | A transaction is only kept for a week if its bytes match its hash |
| `document.ts` | The same for documents, also under the older addresses, and how much is read of an answer |
| `visitor.ts` | Counts one IPv6 network as one visitor: a /64, and a /48 with a higher limit |
| `stand-in.ts` | A cache and a data service for tests |

A question is `{ "read": "tip" }` and the like, see `read()` in `proxy.ts`. `unspent` takes up to 40 addresses of one wallet, only of payment keys on a test network. Tell your visitors that your server and Koios see them. Up to six can travel together as `{ "read": "many", "ask": [...] }`. `live.ts` does that by itself.

It answers only with these settings: `CARDANO_NETWORK=preprod` and `COSPONSOR_PILOT=rehearsal`. `COSPONSOR_PAUSE_FUNDING=true` stops openings and pledges on your site, never repayments. `KOIOS_API_KEY` is optional and stays on the server. Please use your own key for your own site. Koios limits how many requests each address may send in a day.

It refuses requests from other sites, unknown questions, and anything that is not on its list. It cannot sign or send a transaction.

## Without a site

`chain.ts`, `builder.ts`, and `campaign.ts` need no browser. In Node, `koios('https://preprod.koios.rest/api/v1')` gives you a data source for `readChain()` and `listOpen()`:

```ts
import { campaign } from './src/lib/cosponsor/campaign';
import { koios, readChain } from './src/lib/cosponsor/chain';

const view = await readChain(campaign(snapshot), koios('https://preprod.koios.rest/api/v1'));
```

`npm run cosponsor -- --help` shows the command line tool. It builds unsigned transactions with your own node. [RECOVERY.md](../cosponsor/RECOVERY.md) explains it.

## What a campaign is

The snapshot is the frozen part, and the script hash is the campaign's ID, its token, and its address:

| Field | Meaning |
| --- | --- |
| `seed` | A wallet output that the opening spends. It can be spent once, so a campaign can be opened once |
| `anchorUrl`, `anchorHash` | Address and hash of the proposal document |
| `epoch`, `lifetime` | Epoch of the opening, and how many epochs an action stays open for votes |
| `cutoffSlot`, `cutoffMs` | The deadline, at most the end of the second epoch after the opening |
| `earliestReturnMs` | Before this, nobody can collect the returned deposit |
| `target`, `minimum`, `reserve` | The deposit, 1% of it, and what the opener sets aside for the state |
| `opener` | Gets the reserve back when the campaign is closed |
| `nonce` | Random, so nobody can work out the address before the opening |

The stages are `Funding`, `Submitted`, `Returned`, `Refunding`, and `Closed`. `phase()` turns them, the amounts, and the time into what people need to know.
