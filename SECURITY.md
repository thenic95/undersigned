# Security

This is about the code here and about the site, [preprod.wetheundersigned.com](https://preprod.wetheundersigned.com). Both are an experiment on a test network. Nobody independent has audited them.

## Report a flaw in private

Use [Report a vulnerability](https://github.com/thenic95/undersigned/security/advisories/new) on the Security page of this repository. Only the maintainer sees it. Please do not open a public issue for a flaw that could cost somebody their pledge.

What helps:

- what an attacker gains, and what they need for it,
- a test or a transaction that shows it. `src/lib/cosponsor/contract/attacks.test.ts` is a good place to start, it changes one thing in a valid transaction at a time,
- the version: the commit, or the template hash of the contract.

Please test on your own machine with `npm run stand-in` or the local network. Do not attack campaigns of other people on Preprod, and do not try to overload the site or Koios.

There is one maintainer, so an answer can take a few days. **There is no bounty.** If you want, you are named when the flaw is fixed and published.

## What matters most

1. **The contract:** money that goes to anyone but the address that pledged it, money that is locked for good, a submission of another proposal, two payments counted once, a repayment that somebody can block.
2. **The library:** a transaction that does something else than what the review says. Wrong data from the server or from Koios that makes somebody sign it anyway. A second pledge by accident.
3. **The recovery tool:** a wrong address or amount, or a real receipt it cannot handle.
4. **The server:** use as an open proxy, answers that reach the wrong person, a way to get its key.

A campaign that is delayed or cannot be read is also worth a report. So is a name or title that deceives people.

## Known, and not a finding

- Only one transaction per block can change a campaign, so somebody can compete for it. The [review](docs/contract-review.md) says what that costs them.
- Pledges cannot be withdrawn before the deadline.
- Repayments do not happen by themselves.
- A data service that lies can show a campaign that does not exist. The ledger refuses a pledge to it.
- One person can pledge everything that is still missing. The contract cannot tell people from wallets.
- Names and titles are not checked for truth.
- Whoever serves a page can change it. That is why the recovery tool works without one.

## What happens then

A contract on the chain cannot be changed. A flaw in it means a new version for new campaigns. For running campaigns the site can stop new openings and pledges, but nobody can stop repayments, and nobody has a key that moves the money. Reports, fixes, and what happened are published here when it is safe to do so.
