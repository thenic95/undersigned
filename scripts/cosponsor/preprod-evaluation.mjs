// Keep using the actual Preprod snapshot parser and builder in these checks.
import { epochStart, preprodMs } from '../../src/lib/cosponsor/campaign.ts';
import { freeze, head, koios } from '../../src/lib/cosponsor/chain.ts';
import { buildAt } from '../../src/lib/cosponsor/builder.ts';
import { runExamples } from './synthetic-evaluation.mjs';
const endpoint = 'https://preprod.koios.rest/api/v1';
const api = koios(endpoint);
await runExamples({
  network: 'Preprod',
  endpoint,
  api,
  readHead: () => head(api),
  epochStart,
  makeCampaign: freeze,
  // As recorded. Transactions of today are valid for longer.
  build: (c, ctx, wallet, action) => buildAt(c, ctx, wallet, action, preprodMs(ctx.slot), undefined, 300),
});
