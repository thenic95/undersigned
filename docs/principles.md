# Principles

They decide what is changed here, and what is not.

| Principle | Why | What follows |
| --- | --- | --- |
| **The chain is the only record of a campaign** | A server that reports balances has to be trusted | No database. A link carries the frozen proposal, never a balance |
| **The person who signs checks** | Then a broken or hostile server can block a payment or show a wrong number, but not misdirect a payment | The machine with the wallet checks that history, inputs, and proposal fit together, and computes where money goes. The server only passes data on. Whether the data is on the chain, only a node of your own can tell |
| **The contract does not change by accident** | Another template is another contract, with another review | The template is pinned. `npm run check:template` compares it with a fresh build |
| **A simulation never looks real, and never reaches a wallet** | Confusing them costs people money or trust | `approveLive()` refuses a simulation, and the recovery tool refuses its receipts |
| **Say what was observed, and where** | "Tested" means little without it | Simulated, local, stand-in, and public results are listed apart in [evidence.md](evidence.md) |

Fixed limits: Preprod only. No keys, recovery phrases, or signing on a server. Nobody has a key that can move or hold back a pledge.

## Decisions worth knowing

- **Check in the browser, not on the server.** The first design did it on the server. Then people have to trust the server, and reading 100 pledges took 3.2 seconds of its time. Now it takes about 0.3 seconds on the visitor's machine.
- **Share answers, but never around a signature.** Koios allows a fixed number of requests a day. So visitors share answers for a few seconds. Everything that a signature depends on is asked for again, and a transaction is never called lost because of a shared answer.
- **Links carry the text of the proposal.** One public IPFS gateway answered every request with an error. The document is still pinned, because the governance action refers to it. It is always compared with the frozen hash, wherever it comes from.
- **A retry after a lost race spends the same wallet output.** The ledger lets an output be spent once. So the lost transaction and the retry exclude each other, even when the chain data is wrong. That is safer than to trust a service that says the first one is lost.
- **A transaction stays valid for 15 minutes.** Five were not enough when somebody filled every block on Preprod. A longer time risks nothing: when anything has changed in between, the ledger refuses the transaction before any fee. The price is the wait when one gets lost without a reason.
- **What a wallet offers is compared with the chain first.** A real wallet went on offering an output of an expired transaction for more than 25 minutes. Only outputs that exist are used. A retry still takes the same one as before, or none.
- **A pledge may combine many wallet outputs, a submission only one.** At most 60, and fewer when the transaction gets too large. The contract rebuilds the exact bytes of a submission, with one wallet input, and that only has to cover the fee. For every step a single output can be input and collateral at once.
- **Names are data, never proof.** What is attached to a pledge can neither change a campaign nor hide it.
- **Every opening carries a public label.** So a site can find open campaigns without a database. A label counts only in the transaction that opened the campaign, so nobody else can list it or change its title. Somebody could push campaigns out of the list with many cheap transactions. Links still work then.
- **No staking inside the contract.** It would win back less than one ada per 1,000, somebody would have to choose the pool, and it needs a new contract. It is more honest to say what a pledge costs.
