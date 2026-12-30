// Runs the contract on exactly these bytes, on this machine. Counterpart of
// scripts/cosponsor/local-budget.mjs. Not a confirmation: the inputs are what
// the caller says they are.
import { Redeemer } from '@evolution-sdk/evolution';
import init, { eval_phase_two_raw } from '../../../node_modules/@evolution-sdk/aiken-uplc/dist/web/aiken_uplc.js';
import { hexToBytes as bytes } from '../crypto/hex.js';
import { coinsOf, stateOutput, verifyEvaluation, type Context, type Preview, type WalletInputs } from './builder.js';
import { encode, reference, type Campaign } from './campaign.js';

export type Evaluation = { model: { c: Campaign; ctx: Context }; wallet: WalletInputs; tx: Preview };

// `wasm` is @evolution-sdk/aiken-uplc/dist/web/aiken_uplc_bg.wasm: its address in
// a browser, its bytes in Node. Every bundler names it differently.
export const evaluator = (wasm: string | URL | BufferSource) => async ({ model: { c, ctx }, wallet, tx }: Evaluation) => {
  await init({ module_or_path: wasm });
  const { params: p, current } = ctx;
  const inputs = coinsOf(wallet);
  const refs = inputs.map(i => encode(reference(i.ref)));
  const outs = inputs.map(i => encode([bytes(i.address), i.amount]));
  if (current) {
    refs.push(encode(reference(current.ref)));
    outs.push(encode(stateOutput(c, current.state)));
  }
  const measured = eval_phase_two_raw(
    bytes(tx.unsigned),
    refs,
    outs,
    encode(new Map([[2n, p.cost_models.PlutusV3.map(BigInt)]])),
    BigInt(p.max_tx_ex_steps),
    BigInt(p.max_tx_ex_mem),
    1655769600000n,
    86400n,
    1000,
  ).map(raw => {
    const { tag, index, exUnits: r } = Redeemer.fromCBORBytes(raw);
    return { tag, index: Number(index), mem: Number(r.mem), steps: Number(r.steps) };
  });
  verifyEvaluation(tx, measured);
};
