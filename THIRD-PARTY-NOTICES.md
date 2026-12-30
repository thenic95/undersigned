# Third-party notices

## CoSponsor

The contract in `cosponsor/` is based on the [CoSponsor contracts](https://github.com/SundaeSwap-finance/cosponsor-contracts) by Sundae Labs. MIT License, Copyright (c) 2024 SundaeSwap Labs. The full text is in [cosponsor/LICENSE](cosponsor/LICENSE) and has to stay there.

## Aiken standard library

The compiled contract in `src/lib/cosponsor/script.json` and `script-0.2.0.json` has parts of [aiken-lang/stdlib](https://github.com/aiken-lang/stdlib) 2.2.0 in it. Apache License 2.0. The tests of the contract also use [aiken-lang/fuzz](https://github.com/aiken-lang/fuzz) 2.2.0, Apache License 2.0. Aiken downloads both when it compiles.

## CIP-108

The JSON-LD context in `src/lib/governance/cip108Canonical.ts` is taken from [CIP-108](https://github.com/cardano-foundation/CIPs/tree/master/CIP-0108), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/legalcode). The part about surveys was added by DRepTalk.

## npm packages

They are not in this repository. `npm ci` installs them with their licenses. The recovery tool bundles some of them. `npm run build:cosponsor:recovery` lists them in `cosponsor/artifacts/manifest.json` and puts their notices at the end of `recover.mjs`.
