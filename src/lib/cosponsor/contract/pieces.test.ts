// Someone whose test ADA is in small pieces. The contract sees every input, so
// each one costs a little more to run.
import { describe, expect, it, vi } from 'vitest';
import { total } from '../campaign.js';
import { MORE, build, checkCosts, coinsOf, type Tokens, type WalletInputs } from '../builder.js';
import { addr, c, coinOut, ctx, evaluate, fund, hex, initial, keyOf, p, s, target, two, utxos, wallet, type Coin } from './helpers.js';

vi.setConfig({ testTimeout: 60_000 });
const piece = (i: number, amount: bigint, address = wallet.change): Coin => ({ ref: `${(100 + i).toString(16).padStart(2, '0').repeat(32)}#${i}`, amount, address });
// Tokens of different policies, with 12 letters each.
const bag = (n: number): Tokens => Object.fromEntries(Array.from({ length: n }, (_, i) => [i.toString(16).padStart(4, '0').repeat(14) + '61'.repeat(12), BigInt(i + 1)]));
const pieces = (n: number, amount = 30_000_000n): WalletInputs => ({
  ...wallet, funds: { ...wallet.funds, amount }, more: Array.from({ length: n }, (_, i) => piece(i, amount)),
});
const many = (count: number) => fund(Array.from({ length: count }, (_, i) => [i + 2, BigInt(s.minimum)] as [number, bigint]));
const spent = (state: Parameters<typeof ctx>[0], w: WalletInputs) => {
  const x = ctx(state);
  const left = target - total(state!);
  const tx = build(c, x, w, { kind: 'pledge', credit: { address: wallet.change, amount: left < 25_000_000n ? left : 25_000_000n } });
  const [{ mem, steps }] = evaluate(tx.unsigned, [...coinsOf(w).map(coinOut), ...utxos(x).slice(2)]);
  return { tx, mem: Number(mem), steps: Number(steps) };
};
describe('a pledge from several wallet outputs', () => {
  it('stays inside the budget with any number of pieces', () => {
    for (const people of [0, 1, 50, 98])
      for (const n of [0, 1, MORE]) {
        const { tx, mem, steps } = spent(people ? many(people) : initial(), pieces(n));
        expect(tx.signedSize).toBeLessThan(p.max_tx_size);
        expect(mem).toBeLessThan(tx.budget[0].mem * 0.95);
        expect(steps).toBeLessThan(tx.budget[0].steps * 0.95);
      }
  });
  it('spends every piece once, gives back the rest, and signs for each address', () => {
    const w = pieces(3, 10_000_000n);
    w.more![2] = piece(9, 10_000_000n, addr(7));
    const { tx } = spent(initial(), w);
    const inputs = (tx.body.get(0n) as { value: [Uint8Array, bigint][] }).value.map(([h, i]) => `${hex(h)}#${i}`);
    expect(inputs.toSorted()).toEqual([...w.more!, w.funds, { ref: ctx(initial()).current!.ref }].map(x => x.ref).toSorted());
    expect(tx.changeAmount).toBe(40_000_000n - 25_000_000n - tx.fee);
    expect(tx.requiredKeys).toEqual([keyOf(wallet.change), keyOf(addr(7))]);
  });
  it('refuses too many, the same one twice, and any for a submission', () => {
    const go = (w: WalletInputs, state = initial(), kind: 'pledge' | 'submit' = 'pledge') =>
      build(c, ctx(state), w, kind === 'submit' ? { kind } : { kind, credit: { address: wallet.change, amount: 25_000_000n } });
    expect(() => go(pieces(MORE + 1))).toThrow('Too many wallet inputs.');
    const twice = pieces(2);
    twice.more![1] = twice.more![0];
    expect(() => go(twice)).toThrow('Invalid fee inputs');
    expect(() => go(pieces(1), two, 'submit')).toThrow('Too many wallet inputs.');
    // One that is spent may be the collateral, but only as it is.
    const w = pieces(1);
    expect(go({ ...w, collateral: w.more![0] }).collateralInput).toBe(30_000_000n);
    for (const change of [{ amount: 31_000_000n }, { address: addr(9) }, { tokens: { ['ab'.repeat(28)]: 1n } }])
      expect(() => go({ ...w, collateral: { ...w.more![0], ...change } })).toThrow('Invalid fee inputs');
  });
});
describe('outputs with tokens', () => {
  it('cost the contract nothing more, in one or in both places', () => {
    for (const people of [1, 50, 98]) {
      const plain = spent(many(people), pieces(1));
      for (const n of [1, 10, 20]) {
        const w = pieces(1);
        w.funds = { ...w.funds, tokens: bag(n) };
        for (const collateral of [w.collateral, w.funds]) {
          const x = spent(many(people), { ...w, collateral });
          expect(x.mem).toBeLessThan(plain.mem * 1.02);
          expect(x.steps).toBeLessThan(plain.steps * 1.02);
        }
      }
    }
  });
  it('never make a transaction that fits cost more than the limit for wrong prices', () => {
    // The largest one: 99 people, a long name, and tokens until it is full.
    const x = ctx(many(98));
    const name = 'श्रीनिवास रामानुजन अय्यंगार'.normalize('NFC');
    let [most, size] = [0n, 0];
    for (let n = 1; n < 120; n++) {
      const w = pieces(20);
      w.funds = { ...w.funds, amount: 90_000_000n, tokens: bag(n) };
      try {
        const tx = build(c, x, w, { kind: 'pledge', credit: { address: wallet.change, amount: BigInt(s.minimum) }, name });
        checkCosts(tx);
        [most, size] = [tx.fee, tx.signedSize];
      } catch (e) {
        expect((e as Error).message).toBe('Transaction exceeds ledger limit. Use an individual claim.');
        break;
      }
    }
    expect(size).toBeGreaterThan(p.max_tx_size - 60);
    expect(most).toBeGreaterThan(1_150_000n);
    expect(most).toBeLessThan(1_300_000n);
  });
});
