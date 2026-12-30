// Someone whose test ADA is in small pieces. The contract sees every input, so
// each one costs a little more to run.
import { describe, expect, it, vi } from 'vitest';
import { total } from '../campaign.js';
import { MORE, build, coinsOf, type WalletInputs } from '../builder.js';
import { gather } from '../wallet.js';
import { addr, c, coinOut, ctx, evaluate, fund, hex, initial, keyOf, p, s, target, two, utxos, wallet, type Coin } from './helpers.js';

vi.setConfig({ testTimeout: 60_000 });
const piece = (i: number, amount: bigint, address = wallet.change): Coin => ({ ref: `${(100 + i).toString(16).padStart(2, '0').repeat(32)}#${i}`, amount, address });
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
    expect(() => go({ ...pieces(1), more: [wallet.collateral] })).toThrow('Invalid fee inputs');
    expect(() => go(pieces(1), two, 'submit')).toThrow('Too many wallet inputs.');
  });
});
describe('choosing the pieces', () => {
  const session = (amounts: bigint[]) => ({ wallet: { ...wallet, funds: { ...wallet.funds, amount: 89_000_000n } } as WalletInputs, spare: amounts.map((a, i) => piece(i, a)) });
  it('takes only what it needs, largest first, and always keeps the first one', () => {
    const s = session([69_000_000n, 40_000_000n]);
    expect(gather(s, 50_000_000n)).toBe(s);
    expect(gather(s, 100_000_000n).wallet.more).toEqual([s.spare[0]]);
    expect(gather(s, 190_000_000n).wallet.more).toEqual(s.spare);
    expect(gather(s, 190_000_000n).wallet.funds).toEqual(s.wallet.funds);
  });
  it('says how much there is when it is not enough', () => {
    expect(() => gather(session([69_000_000n]), 200_000_000n)).toThrow('Your wallet can spend 158 tADA');
  });
});
