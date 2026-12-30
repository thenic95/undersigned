# Contributing

Bug reports, questions, and tests are welcome. A flaw that could cost somebody money belongs into a [private report](SECURITY.md).

## Before you write code

- **[Open an issue](https://github.com/thenic95/undersigned/issues) first** for anything bigger than a small fix.
- **The contract stays as it is.** A change of one character gives another template, which is another contract with another review. `npm run check:template` must keep reporting `4901e5f63f28e88846f9753c1160cda340c8c24ca4124ba634f35edd`. Ideas for a next version are welcome as issues.
- **The site works from the same files.** They are developed in a private repository together with the pages and copied here, file by file. So a pull request is taken over by hand, with your name on the commit.

## Checks

```sh
npm ci
npm run typecheck
npm run lint
npm test
npm run example
```

After a change in the library also run `npm run test:cosponsor:recovery` and `npm run test:cosponsor:bounds`. After a change that touches transactions, `npm run test:cosponsor:local`, see the README.

- Every fix comes with a test that failed before.
- Say what you observed and where: simulated, on the stand-in chain, on a local network, or on Preprod.
- Error texts are plain English sentences that tell people what to do next. The site translates them by their exact words, so mention it when you change one.
- Never commit recovery phrases, keys, or tokens. Wallet tests use throwaway keys made in the test.

By contributing you agree that your work is under the license of the files you change: Apache 2.0, or MIT in `cosponsor/`.
