// Which outputs of a wallet pay, for every step and every kind of wallet. The
// contract runs on each transaction, and a separate check of the ledger's rules.
// COSPONSOR_LONG=1 tries many more wallets.
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { minimum, value, type Coin, type Context, type Preview, type Tokens, type WalletInputs } from './builder.js';
import { CAP, allows, rangeFor, total, type PledgeRange } from './campaign.js';
import { freeze } from './chain.js';
import { afterwards, creditedTo, pay, type Purse } from './coins.js';
import {
  addr, build, bytes, c, ctx, cutoffSlot, fund, hex, initial, keyOf, p, part, readySlot, returned, s, submittedState, target, transition, two, preprodMs,
  type Action, type State,
} from './contract/helpers.js';
import { evaluator } from './evaluate.js';
import { broken, holders, inputsOf } from './__tests__/rules.js';
import { cutoffSlot as cutoff, metadata, url } from './__tests__/example.js';

vi.setConfig({ testTimeout: 900_000 });
const long = process.env.COSPONSOR_LONG === '1';
const evaluate = evaluator(readFileSync('node_modules/@evolution-sdk/aiken-uplc/dist/web/aiken_uplc_bg.wasm'));
// Small and repeatable.
let seed = Number(process.env.COSPONSOR_SEED ?? 20261230);
const rnd = () => {
  seed = (seed * 1664525 + 1013904223) >>> 0;
  return seed / 2 ** 32;
};
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));
const hx = (n: number) => Array.from({ length: n }, () => int(0, 255).toString(16).padStart(2, '0')).join('');
const tada = (n: number) => BigInt(Math.round(n * 1e6));
const bag = (n: number, name = 12): Tokens => Object.fromEntries(Array.from({ length: n }, () => [hx(28) + hx(name), BigInt(int(1, 1e9))]));
let count = 0;
const coin = (amount: number | bigint, tokens?: Tokens, address = addr(1)): Coin => ({
  ref: `${(++count).toString(16).padStart(4, '0').repeat(16)}#${count % 7}`, address, amount: typeof amount === 'bigint' ? amount : tada(amount), ...(tokens ? { tokens } : {}),
});
const purse = (coins: Coin[], more: Partial<Purse> = {}): Purse => ({
  change: addr(1), own: [1, 2, 3].map(addr), coins, hidden: new Set(), gone: 0n, left: 0n, busy: 0n, rest: 0n, ...more,
});
const nobody: State = { ...initial(), stage: 'Closed' };
const crowd = (n: number) => fund(Array.from({ length: n }, (_, i) => [i + 100, BigInt(s.minimum)] as [number, bigint]));
type Kind = Action['kind'];
const amounts = { pledge: tada(100), create: tada(35) } as Partial<Record<Kind, bigint>>;
const contexts: Record<Kind, () => Context> = {
  create: () => ctx(), pledge: () => ctx(part), submit: () => ctx(two), 'collect-return': () => ctx(submittedState, { slot: readySlot, rewards: target }),
  claim: () => ctx(returned, { slot: readySlot }), refund: () => ctx(part, { slot: cutoffSlot }), close: () => ctx(nobody),
};
const kinds = Object.keys(contexts) as Kind[];
function choose(kind: Kind, wallet: Purse, x = contexts[kind](), amount = amounts[kind] ?? 0n) {
  const { wallet: w, made } = pay(wallet, x.params, kind, amount, w => {
    const camp = kind === 'create' ? freeze(p, w.funds.ref, 'x', url, metadata, cutoff, w.change) : c;
    const action: Action =
      kind === 'pledge' ? { kind, credit: { address: creditedTo(wallet, w, x.current?.state.credits), amount } }
        : kind === 'claim' || kind === 'refund' ? { kind, keys: [keyOf(x.current!.state.credits[0].address)] }
          : { kind };
    return { camp, action, tx: build(camp, x, w, action) };
  });
  return { ...made, w, x };
}
async function accepted(kind: Kind, wallet: Purse, x?: Context, amount?: bigint) {
  const r = choose(kind, wallet, x, amount);
  expect(broken(r.tx, r.camp, r.x, wallet.coins), kind).toEqual([]);
  await evaluate({ model: { c: r.camp, ctx: r.x }, wallet: r.w, tx: r.tx });
  return r;
}
const spent = ({ tx }: { tx: Preview }, wallet: Purse) => wallet.coins.filter(x => inputsOf(tx).includes(x.ref));

describe('one output is enough', () => {
  it.each(kinds)('for %s: it pays and is the collateral, and the contract agrees', async kind => {
    const wallet = purse([coin(1_200)]);
    const { tx, w } = await accepted(kind, wallet);
    expect(w.collateral).toBe(w.funds);
    expect(w.more).toBeUndefined();
    // A failed contract would cost 150% of the fee, not the output.
    expect(tx.collateral).toBe((tx.fee * 150n + 99n) / 100n);
    const [to, back] = tx.body.get(16n) as [Uint8Array, bigint];
    expect([hex(to), back]).toEqual([wallet.change, tada(1_200) - tx.collateral]);
  });
  it.each(kinds)('for %s: also when the rest is dust, or everything is in small pieces', async kind => {
    const dust = purse([coin(1), coin(1.2), coin(1_200), coin(0.98)]);
    await accepted(kind, dust);
    const pieces = purse(Array.from({ length: 45 }, () => coin(3.1)));
    const r = await accepted(kind, pieces);
    expect(spent(r, pieces).length).toBeLessThanOrEqual(36);
  });
  it.each(kinds.filter(x => x !== 'submit'))('for %s: next to tokens, and all of them come back', async kind => {
    for (const n of [1, 10, 24]) {
      const tokens = bag(n);
      const wallet = purse([coin(1_200, tokens)]);
      const { tx, camp } = await accepted(kind, wallet);
      expect(tx.tokens).toEqual(tokens);
      // In the change, and nowhere else: not in a payout, not in the campaign.
      expect([...holders(tx, camp.id)]).toEqual([wallet.change]);
    }
  });
});

describe('a submission', () => {
  it('spends the largest plain output, and never one with tokens', async () => {
    const plain = coin(3);
    const wallet = purse([coin(1_200, bag(1)), plain, coin(2)]);
    const { w } = await accepted('submit', wallet);
    expect([w.funds, w.collateral]).toEqual([plain, plain]);
  });
  it('says what helps when there is none', () => {
    expect(() => choose('submit', purse([coin(1_200, bag(1)), coin(1.1)]))).toThrow('A submission can’t carry tokens');
    expect(() => choose('submit', purse([coin(1_200, bag(1))]))).toThrow('A submission can’t carry tokens');
    expect(() => choose('submit', purse([coin(1.4), coin(1.3)]))).toThrow('A submission needs about 1.77 tADA in one piece. The largest one in your wallet has 1.4 tADA.');
  });
  it('is refused by the builder with tokens in either place', () => {
    const [a, b] = [coin(50), coin(50, bag(1))];
    for (const [funds, collateral] of [[a, b], [b, a], [b, b]])
      expect(() => build(c, ctx(two), { change: addr(1), funds, collateral }, { kind: 'submit' })).toThrow('A submission cannot carry tokens');
  });
});

describe('what is taken', () => {
  const take = (coins: Coin[], kind: Kind = 'pledge', more: Partial<Purse> = {}) => {
    const wallet = purse(coins, more);
    const r = choose(kind, wallet);
    expect(broken(r.tx, r.camp, r.x, coins)).toEqual([]);
    return { spent: spent(r, wallet), collateral: r.w.collateral, r };
  };
  it('is the same as before for a wallet with a separate small output', () => {
    const [large, middle, small] = [coin(400), coin(90), coin(6)];
    expect(take([small, middle, large])).toMatchObject({ spent: [large], collateral: small });
    expect(take([small, middle, large], 'refund')).toMatchObject({ spent: [large], collateral: small });
    const [five, three] = [coin(5), coin(3)];
    expect(take([five, three], 'refund')).toMatchObject({ spent: [three], collateral: five });
  });
  it('is not a handful of small ones only to keep the large one apart', () => {
    const large = coin(500);
    const x = take([coin(1), coin(1.1), large, coin(1.2)], 'refund');
    expect(x).toMatchObject({ spent: [large], collateral: large });
  });
  it('is the small one too, when the amount needs it', () => {
    const [large, small] = [coin(98), coin(9)];
    const x = take([large, small]);
    expect(x.spent).toEqual([large, small]);
    expect(x.collateral).toBe(small);
  });
  it('is the fewest, largest first', () => {
    const coins = [30, 20, 60, 50, 10, 40].map(n => coin(n));
    // 60 and 50 are enough with 10 set apart.
    expect(take(coins).spent.map(x => x.amount)).toEqual([tada(60), tada(50)]);
    // One is enough, although less than 3 are left after the fee.
    const [a, b, d] = [coin(102), coin(50), coin(10)];
    expect(take([a, b, d]).spent).toEqual([a]);
  });
  it('is without tokens when that is enough, and else as little of them as possible', () => {
    const [plain, rich, small] = [coin(150), coin(900, bag(3)), coin(7)];
    expect(take([rich, plain, small]).spent).toEqual([plain]);
    const [low, heavy, light] = [coin(20), coin(500, bag(60)), coin(300, bag(1))];
    const x = take([low, heavy, light]);
    expect(x.spent).toEqual([heavy]);
    // The return has to carry the tokens of the collateral, so the plain one.
    expect(x.collateral).toBe(low);
  });
  it('is what the wallet shows before what it hides, and still the hidden one if needed', () => {
    const [shown, hidden] = [coin(150), coin(900)];
    expect(take([shown, hidden], 'pledge', { hidden: new Set([hidden.ref]) }).spent).toEqual([shown]);
    const little = coin(8);
    expect(take([little, hidden], 'pledge', { hidden: new Set([hidden.ref]) }).spent).toEqual([hidden]);
  });
  // Real Eternl and Lace leave out what is set aside as collateral. But what they
  // hide may as well be on its way in another transaction.
  it('is nothing that the wallet hides, if the rest is enough: then as collateral first, and spent last', () => {
    const [aside, large] = [coin(5), coin(400)];
    const hidden = new Set([aside.ref]);
    expect(take([aside, large], 'pledge', { hidden })).toMatchObject({ spent: [large], collateral: large });
    expect(take([aside, large], 'submit', { hidden })).toMatchObject({ spent: [large], collateral: large });
    expect(take([aside, coin(50), coin(200, bag(2))], 'pledge', { hidden }).collateral).not.toBe(aside);
    // None of these can be the collateral.
    const crumbs = [coin(1.5), coin(1.5)];
    expect(take([aside, ...crumbs], 'refund', { hidden })).toMatchObject({ spent: [crumbs[0]], collateral: aside });
    const [ninety, two] = [coin(97), coin(2)];
    expect(take([aside, ninety, two], 'pledge', { hidden }).spent).toEqual([aside, ninety]);
    expect(take([aside], 'refund', { hidden })).toMatchObject({ spent: [aside], collateral: aside });
  });
  it('fits into the transaction: a lighter one stands in for one with too many tokens', () => {
    // Two of these would not fit into one output.
    const coins = [coin(60, bag(70)), coin(59, bag(70)), coin(58, bag(2))];
    expect(take(coins).spent.map(x => Object.keys(x.tokens!).length).sort((a, b) => a - b)).toEqual([2, 70]);
  });
  it('gives up in time, with many outputs that do not fit together', () => {
    // Without a limit this would try every combination, and encode every token in
    // each of them. Counted, because seconds depend on the laptop.
    let read = 0;
    const counted = (tokens: Tokens) => new Proxy(tokens, { ownKeys: x => (read++, Reflect.ownKeys(x)) });
    const rich = Array.from({ length: 35 }, (_, i) => ({ ...coin(20 + i / 3), tokens: counted(bag(20 + i)) }));
    const hiding = [coin(8), coin(9)];
    const mixed = purse([...rich, coin(3), coin(2), coin(4), ...hiding], { hidden: new Set(hiding.map(x => x.ref)) });
    let builds = 0;
    try {
      pay(mixed, p, 'pledge', tada(200), w => ({ tx: (builds++, build(c, ctx(crowd(50)), w, { kind: 'pledge', credit: { address: addr(1), amount: tada(200) } })) }));
    } catch (e) {
      expect((e as Error).message).toContain('too many tokens');
    }
    expect(builds).toBeLessThan(150);
    // The builder reads what it spends. Without a memory this was above 100,000.
    expect(read).toBeLessThan(5_000);
    const heavy = purse(Array.from({ length: 40 }, (_, i) => coin(30 + i / 100, bag(60 + i))));
    const make = vi.fn((w: WalletInputs) => ({ tx: build(c, ctx(crowd(50)), w, { kind: 'pledge', credit: { address: addr(1), amount: tada(200) } }) }));
    expect(() => pay(heavy, p, 'pledge', tada(200), make)).toThrow('too many tokens');
    expect(make.mock.calls.length).toBeLessThan(60);
  });
  it('says what helps when it cannot fit', () => {
    const stuffed = [coin(80, bag(100)), coin(79, bag(100))];
    expect(() => take(stuffed)).toThrow('Use your wallet to send your test ADA to your own address, without tokens, in one or more transfers');
    expect(() => take(stuffed, 'pledge')).toThrow('in too many pieces or next to too many tokens');
    // 60 outputs are the most, and these have 126.
    const crumbs = purse(Array.from({ length: 68 }, () => coin(2.1)));
    expect(() => choose('pledge', crumbs, undefined, tada(130))).toThrow('in too many pieces');
  });
  it('names the one output that is missing for the collateral, and that advice works', () => {
    const late = ctx(crowd(50), { slot: cutoffSlot });
    const refund = (...coins: number[]) => {
      try {
        return choose('refund', purse(coins.map(n => coin(n))), late).w.collateral.amount;
      } catch (e) {
        return (e as Error).message;
      }
    };
    const fee = 0.17;
    for (const coins of [[2.15, 2], [1.5, 1.5], [1.4, 1.3, 1.2]]) {
      const all = coins.reduce((sum, x) => sum + x, 0);
      const [, piece] = /^This needs one output of about ([\d.]+) tADA without tokens, and your wallet has none\./.exec(String(refund(...coins)))!;
      const one = Number(piece);
      // Sent to the own address: that much, or everything when too little would remain.
      const rest = all - one - fee;
      expect(typeof refund(...(rest >= 0.97 ? [one, rest] : [all - fee]))).toBe('bigint');
      // The number is the right one.
      expect(refund(one, 1)).toBe(tada(one));
      expect(refund(one - 0.02, 1)).toContain('one output of about');
    }
    // Together it is too little. Then more has to come from outside.
    expect(refund(1.1, 1.1)).toMatch(/^This needs about 2\.\d+ tADA, for the network fee .* can spend 2\.2 tADA\.$/);
  });
});

describe('a retry after a lost race', () => {
  // Both transactions have to spend one output. Then the ledger takes at most one.
  it('spends the same output in every wallet, or nothing at all', () => {
    let [again, refused] = [0, 0];
    for (let i = 0; i < (long ? 400 : 60); i++) {
      const coins = Array.from({ length: int(1, 6) }, () => coin(int(2, 140) + 0.5, rnd() < 0.4 ? bag(int(1, 30)) : undefined, addr(int(1, 3))));
      const wallet = purse(coins);
      const kind = (['pledge', 'refund'] as const)[int(0, 1)];
      const amount = kind === 'pledge' ? BigInt(int(25_000_000, 90_000_000)) : 0n;
      let first: ReturnType<typeof choose>;
      try {
        first = choose(kind, wallet, undefined, amount);
      } catch {
        continue;
      }
      const lost = first.w.funds;
      expect(inputsOf(first.tx)).toContain(lost.ref);
      // Something else is larger now, or the rest is gone.
      const later = purse([...coins.filter(x => x === lost || rnd() < 0.7), coin(500), coin(6)], { keep: lost.ref, hidden: new Set(rnd() < 0.5 ? [lost.ref] : []) });
      const next = ctx(transition(s, part, { kind: 'pledge', credit: { address: addr(77), amount: tada(50) } }, preprodMs(s.cutoffSlot - 100), 0n), kind === 'refund' ? { slot: cutoffSlot } : {});
      try {
        const second = choose(kind, later, next, amount);
        expect(inputsOf(second.tx)).toContain(lost.ref);
        expect(second.w.funds).toBe(lost);
        expect(broken(second.tx, c, next, later.coins)).toEqual([]);
        again++;
      } catch (e) {
        expect((e as Error).message).toMatch(/too many tokens/);
        refused++;
      }
      // Gone: nothing takes its place.
      expect(() => choose(kind, { ...later, coins: later.coins.filter(x => x !== lost) }, next, amount)).toThrow('that one may still count');
    }
    expect(again).toBeGreaterThan(20);
    expect(refused).toBeLessThan(5);
  });
  it('to another circle spends it as well, if it is there, but does not need it', () => {
    const [lost, large, small] = [coin(150), coin(900), coin(6)];
    const again = new Set([lost.ref]);
    // As the collateral alone it would not exclude the first one.
    const r = choose('pledge', purse([lost, large, small], { again }));
    expect(inputsOf(r.tx)).toContain(lost.ref);
    expect(choose('pledge', purse([large, small], { again })).w.funds).toBe(large);
    // Repayments are free to use any.
    expect(choose('refund', purse([lost, large, small], { again })).w.funds).toBe(large);
  });
  it('waits when the lost one had tokens and the next step is a submission', () => {
    const lost = coin(200, bag(1));
    expect(() => choose('submit', purse([lost, coin(50)], { keep: lost.ref }))).toThrow('that one may still count');
  });
});

describe('enough', () => {
  const single = (amount: bigint, tokens?: Tokens) => purse([{ ...coin(0), amount, ...(tokens ? { tokens } : {}) }]);
  // The smallest amount in one output for which this holds.
  function least(from: bigint, works: (amount: bigint) => boolean) {
    let [low, high] = [from, from + tada(40)];
    while (high - low > 1n) {
      const middle = (low + high) / 2n;
      if (works(middle)) high = middle;
      else low = middle;
    }
    return high;
  }
  const passes = (fn: () => unknown) => {
    try {
      return !!fn();
    } catch {
      return false;
    }
  };
  it('is what the network needs, to the lovelace: amount, fee and the least that an output can have', async () => {
    for (const [people, tokens] of [[0, undefined], [50, undefined], [98, undefined], [10, bag(12)]] as const) {
      const x = ctx(people ? crowd(people) : initial());
      const amount = people === 98 ? tada(10) : tada(100);
      const border = least(amount, n => passes(() => choose('pledge', single(n, tokens), x, amount)));
      const { tx } = await accepted('pledge', single(border, tokens), x, amount);
      expect(tx.changeAmount).toBe(minimum([bytes(addr(1)), value(tx.changeAmount, tokens)], p));
      expect(border).toBe(amount + tx.fee + tx.changeAmount);
      // One less doesn't work, and the message has the true number.
      let said = '';
      try {
        choose('pledge', single(border - 1n, tokens), x, amount);
      } catch (e) {
        said = (e as Error).message;
      }
      const [, need, have] = /^This needs about ([\d.]+) tADA: the amount, the network fee, and what has to stay in an output\. Your wallet can spend ([\d.]+) tADA/.exec(said)!;
      const missing = tada(Number(need)) - tada(Number(have));
      expect(missing).toBeGreaterThanOrEqual(1n);
      expect(missing).toBeLessThan(10_300n);
    }
  });
  it('never means refused because of the way back. That is said, with an amount that leaves enough', () => {
    const wallet = purse([coin(102)]);
    const r = choose('pledge', wallet, ctx(initial()), tada(100));
    const after = afterwards(wallet, r.w, r.tx, p);
    expect(after).toEqual({ state: 'low', left: r.tx.changeAmount, less: tada(97) });
    const lower = choose('pledge', wallet, ctx(initial()), after.less);
    expect(afterwards(wallet, lower.w, lower.tx, p)).toMatchObject({ state: 'fine', less: 0n });
    // Close to the goal the circle takes only some amounts. 100 are missing here.
    const nearly = ctx(fund([[50, tada(450)], [51, tada(450)]]));
    const last = choose('pledge', wallet, nearly);
    const suggestion = (range: PledgeRange) => afterwards(wallet, last.w, last.tx, p, range).less;
    const range = rangeFor(s, nearly.current!.state, addr(1))!;
    expect(range).toMatchObject({ exact: tada(100), to: tada(90) });
    expect(suggestion(range)).toBe(tada(90));
    expect(allows(range, tada(90))).toBe(true);
    expect(suggestion({ ...range, to: null })).toBe(0n);
    expect(suggestion({ ...range, from: tada(95) })).toBe(0n);
    // Something else is left, unless the wallet hides it: it may be spent already.
    const [near, other] = [coin(102), coin(4.5)];
    for (const [hidden, state] of [[[], 'fine'], [[other.ref], 'low']] as const) {
      const two = purse([near, other], { hidden: new Set(hidden) });
      const x = choose('pledge', two, ctx(initial()), tada(100));
      expect(afterwards(two, x.w, x.tx, p).state).toBe(state);
    }
    // Enough ADA, but next to many tokens.
    const [plain, rich] = [coin(102.1), coin(40, bag(60))];
    const full = purse([plain, rich]);
    const y = choose('pledge', full, ctx(crowd(1)), tada(100));
    expect(spent(y, full)).toEqual([plain]);
    expect(afterwards(full, y.w, y.tx, p).state).toBe('crowded');
  });
  // Whoever reads nothing can get everything back without anybody's help: after
  // the deadline, or after a submission with the collection first.
  it.each([1, 2, 50, CAP])('is said to be too little for the way back when it is, with %i people at the end', async n => {
    for (const tokens of [undefined, bag(8)]) {
      const amount = n === CAP ? BigInt(s.target) - BigInt(s.minimum) * BigInt(CAP - 1) : tada(50);
      const x = ctx(n > 1 ? crowd(n - 1) : initial());
      const fine = (has: bigint) => {
        const wallet = single(has, tokens);
        const r = choose('pledge', wallet, x, amount);
        return afterwards(wallet, r.w, r.tx, p).state === 'fine' ? r : null;
      };
      const { tx } = fine(least(amount, has => passes(() => fine(has))))!;
      const left = { ref: `${tx.txId}#1`, address: addr(1), amount: tx.changeAmount, ...(tokens ? { tokens } : {}) };
      const own: State = { ...tx.next, credits: [tx.next.credits.at(-1)!, ...tx.next.credits.slice(0, -1)] };
      await accepted('refund', purse([left]), ctx(own, { slot: cutoffSlot }));
      // Others fill it up later, as many as fit.
      const share = BigInt(s.minimum);
      const others = Math.min(CAP - 1, Number((target - total(own)) / share) + own.credits.length - 1);
      const filled = [own.credits[0], ...Array.from({ length: others }, (_, i) => ({ address: addr(i + 100), amount: share }))];
      const missing = target - filled.reduce((sum, x) => sum + x.amount, 0n);
      const full: State = { ...own, credits: filled.map((x, i) => (i === 1 ? { ...x, amount: x.amount + missing } : x)), stage: 'Submitted', integrity: '21'.repeat(32) };
      expect(total(full)).toBe(target);
      const collect = await accepted('collect-return', purse([left]), ctx(full, { slot: readySlot, rewards: target }));
      const rest = { ...left, ref: `${collect.tx.txId}#1`, amount: collect.tx.changeAmount };
      await accepted('claim', purse([rest]), ctx(collect.tx.next, { slot: readySlot }));
    }
  });
});

describe('what a message says', () => {
  const refusal = (more: Partial<Purse>, coins = [coin(40)], kind: Kind = 'pledge') => {
    try {
      choose(kind, purse(coins, more));
      return '';
    } catch (e) {
      return (e as Error).message;
    }
  };
  it('names what would be enough, and only then', () => {
    expect(refusal({ gone: tada(90) })).toContain('still shows test ADA that is spent');
    expect(refusal({ busy: tada(90), until: s.cutoffSlot })).toMatch(/^Your last transaction is still on its way.*at most until \d\d:\d\d UTC\.$/);
    expect(refusal({ left: tada(90) })).toMatch(/^This needs about 101\.\d+ tADA, and your wallet can spend 40 tADA here\. Another 90 tADA is under another staking key.*Send it to your current address/);
    expect(refusal({ left: tada(20) })).toMatch(/Another 20 tADA is under another staking key.*Together that is not enough\.$/);
    // A gift from a stranger says nothing about this wallet.
    expect(refusal({ left: tada(1.2), gone: tada(3), busy: tada(3) })).toMatch(/^This needs about 101\.\d+ tADA: the amount, the network fee, and what has to stay in an output/);
    expect(refusal({ rest: tada(90) })).toContain('in too many pieces');
  });
  it('gives advice that works when there are too many pieces or tokens', () => {
    const heap = (amounts: number[], more: Partial<Purse> = {}) => refusal(more, amounts.map(n => coin(n)));
    const said = /^Your wallet has enough test ADA, but in too many pieces .* so that it becomes a few large amounts\. Wait a minute, then try again\.$/;
    // 400 of 1.2: the page looks at 68 of them. No part of it could be pledged.
    const crumbs = Array.from({ length: 68 }, () => 1.2);
    expect(heap(crumbs, { rest: tada(332 * 1.2) })).toMatch(said);
    expect(() => choose('pledge', purse(crumbs.map(n => coin(n))), undefined, tada(25))).toThrow('This needs one output of about');
    // After three transfers of the wallet to itself, 0.6 for their fees.
    expect(choose('pledge', purse([200, 160, 119.4].map(n => coin(n)))).tx.contribution).toBe(tada(100));
    // The same with tokens: 100 different ones hold back about 20 in each output.
    const [a, b] = [bag(100), bag(100)];
    expect(refusal({}, [coin(80, a), coin(79, b)])).toMatch(said);
    expect(choose('pledge', purse([coin(110), coin(24, a), coin(24.5, b)])).tx.contribution).toBe(tada(100));
  });
  it('says why ada in outputs of other applications does not count', () => {
    const said = refusal({ bound: tada(500) });
    expect(said).toMatch(/^This needs about 101\.\d+ tADA, and your wallet can spend 40 tADA here\. Another 500 tADA does not count, because it lies in outputs with a datum or a script\. Those belong to other applications/);
    // Little of it explains nothing.
    expect(refusal({ bound: tada(1.2) })).toMatch(/^This needs about 101\.\d+ tADA: the amount/);
    // What helps more easily comes first.
    expect(refusal({ bound: tada(500), gone: tada(90) })).toContain('still shows test ADA that is spent');
  });
  it('does not count what the tokens hold back', () => {
    expect(refusal({}, [coin(40), coin(22, bag(100))])).toMatch(/Your wallet can spend 4\d(\.\d+)? tADA, not counting what its tokens need/);
    expect(refusal({}, [coin(1.3)], 'refund')).toMatch(/^This needs about 1\.\d+ tADA, for the network fee and what has to stay in an output\. Your wallet can spend 1\.3 tADA\.$/);
  });
});

describe('where a pledge is paid back to', () => {
  const w = (funds: Coin): WalletInputs => ({ change: addr(1), funds, collateral: funds });
  it('is the address of the first output that is spent', () => {
    expect(creditedTo(purse([]), w(coin(9, undefined, addr(2))), [])).toBe(addr(2));
  });
  it('is the same as before when the wallet is in the circle already', async () => {
    const wallet = purse([coin(500, undefined, addr(3))]);
    const state = fund([[2, tada(50)], [9, tada(50)]]);
    const r = await accepted('pledge', wallet, ctx(state));
    expect(r.tx.next.credits).toEqual([{ address: addr(2), amount: tada(150) }, { address: addr(9), amount: tada(50) }]);
    // The wallet has to sign for that address as well.
    expect(r.tx.requiredKeys.toSorted()).toEqual([keyOf(addr(2)), keyOf(addr(3))].toSorted());
  });
  it('keeps the staking part that the contract has for this key', () => {
    const old = `60${keyOf(addr(2))}`;
    expect(creditedTo(purse([]), w(coin(9)), [{ address: old, amount: 1n }])).toBe(old);
  });
});

describe('any wallet', () => {
  const floor = (n: number) => 970_000 + n * 46 * 4310;
  const people = [1, 50, 99];
  const crowds = new Map(people.map(n => [n, crowd(n)]));
  const anyWay = (coins: Coin[], make: (w: WalletInputs) => Preview) => {
    for (let m = 1; m < 2 ** coins.length; m++) {
      const [funds, ...more] = coins.filter((_, i) => m & (1 << i));
      for (const collateral of coins)
        try {
          const tx = make({ change: addr(1), funds, more, collateral });
          return !!tx;
        } catch {
          // This one doesn't work. The next may.
        }
    }
    return false;
  };
  it('can go on whenever any choice of its outputs works', () => {
    const seen = { yes: 0, no: 0 };
    for (let i = 0; i < (long ? 1_500 : 90); i++) {
      const n = people[i % 3];
      const coins = Array.from({ length: int(1, 5) }, () => {
        const k = rnd() < 0.5 ? 0 : [1, 5, 10, 24, 48, 100][int(0, 5)];
        return coin(BigInt(floor(k) + (int(0, 1) ? int(0, 3e6) : int(0, 3e7))), k ? bag(k, int(0, 12)) : undefined, addr(int(1, 3)));
      });
      const kind = (['pledge', 'refund', 'submit'] as const)[int(0, 2)];
      const amount = kind === 'pledge' ? (n === 99 ? BigInt(s.minimum) : BigInt(int(10_000_000, 30_000_000))) : 0n;
      const x = kind === 'submit' ? ctx(two) : ctx(crowds.get(n)!, kind === 'refund' ? { slot: cutoffSlot } : {});
      const wallet = purse(coins);
      try {
        const r = choose(kind, wallet, x, amount);
        expect(broken(r.tx, c, x, coins)).toEqual([]);
        expect([...holders(r.tx, c.id)].filter(a => a !== addr(1))).toEqual([]);
        seen.yes++;
      } catch (e) {
        if ((e as { matcherResult?: unknown }).matcherResult) throw e;
        const make = (w: WalletInputs) => build(c, x, w, kind === 'pledge' ? { kind, credit: { address: w.funds.address, amount } } : kind === 'refund' ? { kind, keys: [keyOf(addr(100))] } : { kind });
        expect(anyWay(coins, make), `${i} ${n} ${kind} ${amount} ${(e as Error).message} ${coins.map(y => `${y.amount}/${Object.keys(y.tokens ?? {}).length}`)}`).toBe(false);
        seen.no++;
      }
    }
    expect(seen.yes).toBeGreaterThan(40);
    expect(seen.no).toBeGreaterThan(5);
  });
});
