// One campaign from its opening to the last repayment, on a made-up chain that
// runs in this process. The library, the server code and the contract are the
// real ones. The keys are throwaway keys, and nothing leaves this machine.
//   npm run example
import { readFileSync } from 'node:fs';
import { CAP, amount, maxCutoff, returnMs, toSlot, total } from '../src/lib/cosponsor/campaign.ts';
import { reconcilePending } from '../src/lib/cosponsor/wallet.ts';
import { evaluator } from '../src/lib/cosponsor/evaluate.ts';
import { site } from '../src/lib/cosponsor/live.ts';
import { cidOf, metadataOf } from '../src/lib/cosponsor/proposal.ts';

// 1. The stand-in: a small chain, the server code in front of it, two wallets.
const port = 4191;
process.argv[2] = String(port);
await import('../scripts/fake-preprod.mjs');
const origin = `http://127.0.0.1:${port}`;
const ask = async (name, data = {}) => {
  const res = await fetch(`${origin}/fake/${name}`, { method: 'POST', body: JSON.stringify(data) });
  const { value, error } = await res.json();
  if (error) throw Error(error);
  return value;
};
for (let tries = 0; !(await ask('now').catch(() => 0)); tries++) if (tries > 50) throw Error('The stand-in did not start.');

// The calls every Cardano wallet answers (CIP-30). In a browser, extensions put
// themselves into window.cardano. The library knows Eternl and Lace.
const wallet = name => ({
  enable: async () => ({
    getNetworkId: async () => 0,
    getChangeAddress: () => ask('address', { name }),
    getUtxos: () => ask('utxos', { name }),
    signTx: tx => ask('sign', { name, tx }),
    submitTx: tx => ask('submit', { tx }),
  }),
});
globalThis.window = { cardano: { eternl: wallet('eternl'), lace: wallet('lace') } };

// 2. The library. A page only passes `enabled` and `evaluate`.
const kept = new Map();
const storage = {
  getItem: key => kept.get(key) ?? null,
  setItem: (key, value) => void kept.set(key, value),
  removeItem: key => void kept.delete(key),
};
const { readLive, openLive, reviewLive, approveLive } = site({
  enabled: true,
  evaluate: evaluator(readFileSync('node_modules/@evolution-sdk/aiken-uplc/dist/web/aiken_uplc_bg.wasm')),
  endpoint: `${origin}/api/preprod`,
  // A browser adds the origin by itself.
  send: (url, init) => fetch(url, { ...init, headers: { ...init.headers, origin } }),
  storage: () => storage,
});

// 3. Every change goes the same way: review, check once more, sign, send, and
// then read the campaign from the chain again.
const tada = n => `${Number(n) / 1e6} tADA`;
async function run(what, review) {
  await approveLive(review, () => {});
  // Fresh: other answers are shared, and up to 15 seconds old.
  const model = await readLive(review.model.c.s, undefined, true);
  reconcilePending(storage, model.c.id, [...model.history, model.ended ?? {}], model.ctx.slot, false);
  const { stage, credits } = model.ctx.current.state;
  const state = model.ended ? 'the campaign is over' : `${stage}, ${credits.length} of ${CAP} places, ${tada(total(model.ctx.current.state))} owed`;
  console.log(`${what.padEnd(36)} fee ${tada(review.tx.fee).padEnd(14)} ${state}`);
  return model;
}
const before = { eternl: await ask('balance', { name: 'eternl' }), lace: await ask('balance', { name: 'lace' }) };

const proposal = {
  title: 'Should we hold a workshop?',
  abstract: 'Ask ada holders about a workshop.',
  motivation: 'Nobody knows how many would come.',
  rationale: 'An Info Action shows the interest. It binds nobody.',
};
// Pinning is up to the author. The address of a small file is its own hash.
const text = metadataOf(proposal);
const cid = await cidOf(text);
await ask('pin', { cid, text });

const opening = await openLive(proposal, maxCutoff(toSlot(Date.now())), `ipfs://${cid}`, 'eternl');
const { c } = opening.model;
await run('Eternl opens the campaign', opening);
await run('Eternl pledges 600', await reviewLive(c, 'pledge', 'eternl', amount('600')));
await run('Lace pledges 400', await reviewLive(c, 'pledge', 'lace', amount('400')));
const submitted = await run('Lace submits the Info Action', await reviewLive(c, 'submit', 'lace'));

// 4. Weeks later the ledger pays the deposit back to the contract, not to a person.
await ask('credit', { id: c.id });
await ask('advance', { to: returnMs(c.s, submitted.ctx.slot) });
await run('Lace collects the returned deposit', await reviewLive(c, 'collect-return', 'lace'));
// Anyone may pay the fee for a repayment. The money goes to whoever pledged.
for (const { address } of submitted.ctx.current.state.credits)
  await run(`Lace pays back …${address.slice(-6, -2)}${address.slice(2, 6)}`, await reviewLive(c, 'claim', 'lace', undefined, address));
await run('Lace closes the campaign', await reviewLive(c, 'close', 'lace'));

for (const [name, was] of Object.entries(before))
  console.log(`${name}: ${tada(was)} before, ${tada(await ask('balance', { name }))} after`);
process.exit();
