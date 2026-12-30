// Several campaigns and several purposes in one transaction, on the compiled
// contract. From an attack on 30 December 2026, which found nothing here. Every
// line has to be refused by the contract itself, except the harmless ones.
import { afterEach, describe, expect, it } from 'vitest';
import { Data } from '@evolution-sdk/evolution';
import {
  addr, asData, type Body, build, bytes, type C, type Campaign, c, change, constr, ctx, cutoffSlot, encode, hex, initial, keyOf, outs, part, pledge,
  reference, returned, s, set, slot, type State, stateOutput, submittedState, target, two, type Utxo, utxos, verdict, wallet,
} from './helpers.js';
import { campaign, digest } from '../campaign.js';
import { event } from '../chain.js';

const other = campaign({ ...s, seed: `${'34'.repeat(32)}#0`, draft: 'other' }) as Campaign;
const { opener: _o, nonce: _n, ...rest } = s;
const old = campaign({ ...rest, version: '0.2.0', seed: `${'35'.repeat(32)}#0` }) as Campaign;
const REF2 = `${'98'.repeat(32)}#0`;
const REF1 = `${'99'.repeat(32)}#1`;
const tok = (id: string, n = 1n) => [bytes(id), new Map([[new Uint8Array(), n]])] as const;
const units = [3_000_000n, 1_500_000_000n];
const index = (b: Body, ref: string) => {
  const sorted = (b.get(0n) as { value: [Uint8Array, bigint][] }).value.map(([h, i]) => `${hex(h)}#${i}`).sort();
  return BigInt(sorted.indexOf(ref));
};
const inputs = (b: Body, refs: string[]) => b.set(0n, set([...refs].sort().map(reference)));
const rows: [string, string, 'refused' | 'harmless'][] = [];
const note = (name: string, raw: string, u: Utxo[], want: 'refused' | 'harmless' = 'refused') => {
  rows.push([name, verdict(raw, u).slice(0, 80), want]);
};
afterEach(() => {
  const seen = rows.splice(0);
  expect(seen.length).toBeGreaterThan(0);
  expect(seen.filter(([, v, want]) => !v.startsWith(want === 'refused' ? 'SCRIPT' : 'ACCEPTED'))).toEqual([]);
});
const spend = (keys: string[]) => asData(constr(3, keys.map(bytes)));
const K = keyOf(addr(1));

// A refund of one campaign, turned into one that also touches a second campaign.
function both(name: string, second: Campaign, secondState: State, act: C, edit?: (b: Body, r: Map<C, C>) => void) {
  const context = ctx(two, { slot: cutoffSlot });
  const tx = build(c, context, wallet, { kind: 'refund', keys: [K] });
  const raw = change(tx.unsigned, x => {
    inputs(x.body, [wallet.funds.ref, REF1, REF2]);
    x.redeemers.clear();
    x.redeemers.set([0n, index(x.body, REF1)], [spend([K]), units]);
    x.redeemers.set([0n, index(x.body, REF2)], [act, units]);
    x.witness.set(7n, set([bytes(c.code), bytes(second.code)]));
    edit?.(x.body, x.redeemers);
  });
  note(name, raw, [...utxos(context), [REF2, stateOutput(second, secondState)]]);
}

describe('the contract refuses', { timeout: 60_000 }, () => {
it('several campaigns in one transaction', () => {
  // One payout of 400 for two campaigns that both owe 400 to the same person.
  const next = { ...two, stage: 'Refunding' as const, credits: two.credits.slice(1) };
  both('two refunds share one payout', other, two, spend([K]), b => outs(b).splice(1, 0, stateOutput(other, next)));
  both('0.3.0 and 0.2.0 refunds share one payout', old, two, spend([K]), b => outs(b).splice(1, 0, stateOutput(old, next)));
  both('second campaign spent without any continuation', other, two, spend([K]));
  both('0.2.0 campaign spent beside a 0.3.0 refund', old, two, spend([K]));
  const empty = { ...initial(), stage: 'Closed' as const };
  both('close one campaign while refunding another', other, empty, asData(constr(4)), (b, r) => {
    b.set(9n, new Map([tok(other.id, -1n)]));
    b.set(4n, set([[8n, [1n, bytes(other.id)], 2000000n]]));
    r.set([1n, 0n], [asData(constr(0)), units]);
    r.set([2n, 0n], [asData(constr(0)), units]);
  });
  // Close two at once, one reserve for both.
  const done = ctx({ ...initial(), stage: 'Closed' }, { slot: cutoffSlot });
  const close = build(c, done, wallet, { kind: 'close' });
  const mints = (ids: string[], n: bigint) => new Map([...ids].sort().map(id => tok(id, n)));
  note('two closings share one reserve', change(close.unsigned, x => {
    inputs(x.body, [wallet.funds.ref, REF1, REF2]);
    x.body.set(9n, mints([c.id, other.id], -1n));
    x.body.set(4n, set([[8n, [1n, bytes(c.id)], 2000000n], [8n, [1n, bytes(other.id)], 2000000n]]));
    x.redeemers.clear();
    for (const r of [REF1, REF2]) x.redeemers.set([0n, index(x.body, r)], [asData(constr(4)), units]);
    for (const i of [0n, 1n]) for (const t of [1n, 2n]) x.redeemers.set([t, i], [asData(constr(0)), units]);
    x.witness.set(7n, set([bytes(c.code), bytes(other.code)]));
  }), [...utxos(done), [REF2, stateOutput(other, { ...initial(), stage: 'Closed' })]]);
  // Open two at once.
  const open = build(c, ctx(), wallet, { kind: 'create' });
  for (const [name, second] of [['two openings', other], ['0.3.0 and 0.2.0 openings', old]] as const)
    note(`${name} in one transaction`, change(open.unsigned, x => {
      inputs(x.body, [wallet.funds.ref, second.s.seed]);
      outs(x.body).splice(1, 0, stateOutput(second, initial()));
      x.body.set(9n, mints([c.id, second.id], 1n));
      x.body.set(4n, set([[7n, [1n, bytes(c.id)], 2000000n], [second === old ? 0n : 7n, [1n, bytes(second.id)], ...(second === old ? [] : [2000000n])]]));
      x.redeemers.clear();
      for (const i of [0n, 1n]) x.redeemers.set([1n, i], [asData(constr(0)), units]);
      x.redeemers.set([2n, 0n], [asData(constr(0)), units]);
      if (second !== old) x.redeemers.set([2n, 1n], [asData(constr(0)), units]);
      x.witness.set(7n, set([bytes(c.code), bytes(second.code)]));
    }), [...utxos(ctx()), [second.s.seed, [bytes(addr(1)), 100000000n]]]);
});

it('the script in roles it does not have', () => {
  const tx = build(c, ctx(part), wallet, pledge(1, target / 8n));
  const only = (name: string, edit: (b: Body, r: Map<C, C>) => void) =>
    note(name, change(tx.unsigned, x => {
      // An ordinary payment that only names the script in another role.
      inputs(x.body, [wallet.funds.ref]);
      x.body.set(1n, [[bytes(addr(1)), wallet.funds.amount - tx.fee]]);
      x.body.delete(14n);
      x.redeemers.clear();
      edit(x.body, x.redeemers);
    }), utxos(ctx(part)));
  const red = (r: Map<C, C>, t: bigint) => r.set([t, 0n], [asData(constr(0)), units]);
  const cert = (name: string, x: C) => only(name, (b, r) => { b.set(4n, set([x])); red(r, 2n); });
  const cred = [1n, bytes(c.id)];
  cert('delegate the return account to a pool', [2n, cred, bytes('cd'.repeat(28))]);
  cert('delegate its votes', [9n, cred, [2n]]);
  cert('register it without the token', [7n, cred, 2000000n]);
  cert('unregister it without closing', [8n, cred, 2000000n]);
  cert('register with a pool in one step', [11n, cred, bytes('cd'.repeat(28)), 2000000n]);
  cert('make it a DRep', [16n, cred, 500000000n, null]);
  cert('give up a DRep role', [17n, cred, 500000000n]);
  cert('make it a committee member', [14n, cred, cred]);
  only('withdraw nothing from the return account', (b, r) => { b.set(5n, new Map([[bytes(`f0${c.id}`), 0n]])); red(r, 3n); });
  only('vote as the script (DRep)', (b, r) => {
    b.set(19n, new Map([[[3n, bytes(c.id)], new Map([[[bytes('ee'.repeat(32)), 0n], [1n, null]]])]]) as C);
    red(r, 4n);
  });
  only('propose with it as the guardrail script', (b, r) => {
    b.set(20n, set([[1000000000n, bytes(`e0${K}`), [2n, new Map([[bytes(`e0${K}`), 1n]]), bytes(c.id)], [s.anchorUrl, bytes(s.anchorHash)]]]));
    red(r, 5n);
  });
  only('mint under another name', (b, r) => { b.set(9n, new Map([[bytes(c.id), new Map([[bytes('ff'), 1n]])]])); red(r, 1n); });
  only('burn a token that is not there', (b, r) => { b.set(9n, new Map([tok(c.id, -1n)])); red(r, 1n); });
});

it('a state that is not the state', () => {
  const context = ctx(two, { slot: cutoffSlot });
  const tx = build(c, context, wallet, { kind: 'refund', keys: [K] });
  const u = utxos(context);
  const swapState = (fn: (o: Map<bigint, C>) => void) => u.map(([r, o]) => {
    if (r !== REF1) return [r, o] as Utxo;
    const copy = new Map(o as Map<bigint, C>);
    fn(copy);
    return [r, copy] as Utxo;
  });
  note('an output at the script with no token', tx.unsigned, swapState(o => o.set(1n, 1033000000n)));
  note('with a token of another campaign', tx.unsigned, swapState(o => o.set(1n, [1033000000n, new Map([tok(other.id)])])));
  note('with a stake part in its address', tx.unsigned, swapState(o => o.set(0n, bytes(`10${c.id}${'ab'.repeat(28)}`))), 'harmless'); // cannot exist: every output with the token goes to the plain address
  note('with no datum', tx.unsigned, swapState(o => o.delete(2n)));
  note('state only as a reference input', change(tx.unsigned, x => {
    inputs(x.body, [wallet.funds.ref]);
    x.body.set(18n, set([reference(REF1)]));
    x.redeemers.clear();
    x.redeemers.set([3n, 0n], [asData(constr(0)), units]);
    x.body.set(5n, new Map([[bytes(`f0${c.id}`), 5n]]));
  }), u);
  // Withdraw early, and let another action carry the state.
  for (const [name, st, act, at] of [
    ['withdraw during a pledge', part, pledge(1, target / 8n), slot],
    ['withdraw during a claim', returned, { kind: 'claim', keys: [K] }, slot],
  ] as const) {
    const t = build(c, ctx(st, { slot: at }), wallet, act as never);
    note(name, change(t.unsigned, x => {
      x.body.set(5n, new Map([[bytes(`f0${c.id}`), 7n]]));
      x.redeemers.set([3n, 0n], [asData(constr(0)), units]);
    }), utxos(ctx(st)));
  }
  note('refund a submitted campaign after the cutoff', change(tx.unsigned, x => {
    outs(x.body)[0] = stateOutput(c, { ...submittedState, stage: 'Refunding', credits: two.credits.slice(1) });
  }), utxos(ctx(submittedState)));
  // A datum with a sixth field, a stage with content, or a stage that does not exist.
  for (const [name, d] of [
    ['a state with a fifth field', constr(0, constr(0), [], 0n, new Uint8Array(), 1n)],
    ['a stage with content', constr(0, constr(0, 5n), [], 0n, new Uint8Array())],
    ['a sixth stage', constr(0, constr(5), [], 0n, new Uint8Array())],
  ] as const)
    note(`open with ${name}`, change(build(c, ctx(), wallet, { kind: 'create' }).unsigned, x => {
      (outs(x.body)[0] as Body).set(2n, [1n, { _tag: 'Tag', tag: 24, value: Data.toCBORBytes(d) }]);
    }), utxos(ctx()));
});
});
it('takes what a contributor may add to a pledge, and the page can still read it', () => {
  const tx = build(c, ctx(part), wallet, pledge(1, target / 8n));
  const extra = (name: string, edit: (b: Body) => void) => {
    let id = '';
    const raw = change(tx.unsigned, x => {
      edit(x.body);
      id = digest(encode(x.body));
    });
    note(name, raw, utxos(ctx(part)), 'harmless');
    expect(event(c, id, raw).state.credits, name).toHaveLength(tx.next.credits.length);
  };
  extra('a vote of a stake pool', b => b.set(19n, new Map([[[4n, bytes('aa'.repeat(28))], new Map([[[bytes('ee'.repeat(32)), 0n], [1n, ['https://x', bytes('ab'.repeat(32))]]]])]]) as C));
  extra('a treasury donation', b => b.set(22n, 1n));
  extra('the treasury balance', b => b.set(21n, 12345n));
  extra('ten reference inputs', b => b.set(18n, set([reference(wallet.collateral.ref)])));
  extra('the state behind five other outputs', b => { const [st, ...r] = outs(b); b.set(1n, [...Array.from({ length: 5 }, () => [bytes(addr(3)), 2000000n] as C), st, ...r]); });
  extra('an output with a reference script', b => outs(b).push(new Map<bigint, C>([[0n, bytes(addr(3))], [1n, 30000000n], [3n, { _tag: 'Tag', tag: 24, value: encode([3n, bytes(c.code)]) }]])));
  extra('a second signer', b => b.set(14n, set([bytes(K), bytes(keyOf(addr(2)))])));
});
