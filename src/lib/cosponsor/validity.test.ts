// @vitest-environment happy-dom
// How long a transaction stays valid. On 30 December 2026 somebody filled every
// block on Preprod, and a signed refund expired after five minutes in the queue.
import { Storage } from 'happy-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { bridge } from './__tests__/wallet.js';
import { VALIDITY } from './builder.js';
import { epochStart, keyOf, maxCutoff, preprodMs, type Action, type State } from './campaign.js';
import { assertFresh, context, freeze, readChain } from './chain.js';
import {
  addr, build, type Body, c, ctx, cutoffSlot, evaluate, type Campaign, hex, initial, p, part, pledge, readySlot, returned, slot, submittedState,
  target, two, utxos, wallet,
} from './contract/helpers.js';
import { ledger, metadata, opener, url } from './__tests__/example.js';
import { blocked, connect, getPending, mayReplace, overtaken, pendingStatus, reconcilePending, signAndRelay, type Session } from './wallet.js';

beforeEach(() => {
  vi.stubGlobal('localStorage', new Storage());
  vi.spyOn(Date, 'now').mockReturnValue(preprodMs(slot));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const inputs = (body: Body) => (body.get(0n) as { value: [Uint8Array, bigint][] }).value.map(([h, i]) => `${hex(h)}#${i}`);
const claim: Action = { kind: 'claim', keys: [keyOf(addr(1))] };
const refund: Action = { kind: 'refund', keys: [keyOf(addr(1))] };

describe('fifteen minutes', () => {
  it('for every step, and the contract takes it', () => {
    expect(VALIDITY).toBe(900);
    const cases: [string, State | undefined, Action, number, bigint][] = [
      ['pledge', part, pledge(3, 100_000_000n), cutoffSlot - 5000, 0n],
      ['submit', two, { kind: 'submit' }, cutoffSlot - 5000, 0n],
      ['collect', submittedState, { kind: 'collect-return' }, readySlot, target],
      ['claim', returned, claim, readySlot, 0n],
      ['refund', two, refund, cutoffSlot, 0n],
      ['close', { ...initial(), stage: 'Closed' }, { kind: 'close' }, cutoffSlot, 0n],
    ];
    for (const [name, state, action, at, rewards] of cases) {
      const own = at < cutoffSlot ? later : c;
      const now = at < cutoffSlot ? slot : at;
      const context = ctx(state, { slot: now, rewards });
      const tx = build(own, context, wallet, action);
      expect(tx.ttl, name).toBe(now + 900);
      expect(evaluate(tx.unsigned, utxos(context, own)), name).toHaveLength(tx.purposes.length);
      // Repayments are not valid before now either. That is what the contract asks.
      expect(tx.body.get(8n), name).toBe(['pledge', 'submit'].includes(name) ? undefined : BigInt(now));
    }
  });
  it('are cut short by the deadline, down to the last second, and never a refusal', () => {
    for (const left of [901, 900, 899, 300, 60, 1])
      for (const [state, action] of [[part, pledge(3, 100_000_000n)], [two, { kind: 'submit' }]] as [State, Action][]) {
        const context = ctx(state, { slot: cutoffSlot - left });
        const tx = build(c, context, wallet, action);
        expect(tx.ttl).toBe(Math.min(cutoffSlot - left + 900, cutoffSlot));
        expect(evaluate(tx.unsigned, utxos(context))).toHaveLength(1);
      }
    expect(() => build(c, ctx(part, { slot: cutoffSlot }), wallet, pledge(3, 100_000_000n))).toThrow();
  });
  it('may reach into the next epoch', () => {
    const at = epochStart(p.epoch_no + 1) - 100;
    const far = freeze(p, wallet.funds.ref, 'test', url, metadata, maxCutoff(slot), opener);
    const context = ctx(part, { slot: at });
    const tx = build(far, context, wallet, pledge(3, 100_000_000n));
    expect(tx.ttl).toBeGreaterThan(epochStart(p.epoch_no + 1));
    expect(evaluate(tx.unsigned, utxos(context, far))).toHaveLength(1);
    // An opening keeps the dates of the epoch it was built in. They are the
    // earliest ones, so they still hold if it confirms a few minutes later.
    expect(build(far, { ...ctx(), slot: at }, wallet, { kind: 'create' }).ttl).toBe(at + 900);
    // The last deadline there is ends with an epoch. Nothing reaches past it.
    expect(build(far, ctx(part, { slot: far.s.cutoffSlot - 10, params: { ...p, epoch_no: p.epoch_no + 2 } }), wallet, pledge(3, 100_000_000n)).ttl).toBe(far.s.cutoffSlot);
  });
  it('leave twelve minutes for whoever takes the longest to sign', () => {
    // Older data than this is refused before and after the wallet has signed.
    expect(() => assertFresh(slot, preprodMs(slot + 180))).not.toThrow();
    expect(() => assertFresh(slot, preprodMs(slot + 181))).toThrow();
    expect(VALIDITY - 180).toBe(720);
  });
});
// The usual campaign of these tests ends after ten minutes. This one after a day.
const later: Campaign = freeze(p, wallet.funds.ref, 'test', url, metadata, slot + 86_400, opener);

describe('waiting', () => {
  // One browser with two tabs: the same storage, and each its own review.
  async function tabs() {
    const l = ledger();
    l.next({ kind: 'create' });
    const b = bridge();
    const session = await connect('lace', b.extensions);
    const at = async (now: number) => {
      vi.mocked(Date.now).mockReturnValue(preprodMs(now));
      l.h.slot = now;
      return context(c, await readChain(c, l.api));
    };
    const review = (s: Session, state: Awaited<ReturnType<typeof at>>, tada: bigint) =>
      build(c, state, s.wallet, { kind: 'pledge', credit: { address: s.wallet.funds.address, amount: tada * 1_000_000n } });
    const send = (s: Session, tx: ReturnType<typeof build>, from: number) => signAndRelay(s, c.id, tx, from, async () => tx.txId, window.localStorage, vi.fn());
    return { l, b, session, at, review, send };
  }
  it('stops a second pledge from another tab until the first can no longer confirm', async () => {
    const { b, session, at, review, send } = await tabs();
    const first = review(session, await at(slot), 100n);
    const other = review(session, await at(slot), 200n);
    await send(session, first, slot);
    await expect(send(session, other, slot)).rejects.toThrow('still pending');
    expect(b.api.signTx).toHaveBeenCalledOnce();
    const p = getPending(window.localStorage, c.id)!;
    // The deadline of this campaign is ten minutes away.
    expect(p).toMatchObject({ txId: first.txId, ttl: cutoffSlot, sent: preprodMs(slot) });
    const history = [{ hash: 'open', ref: p.spends! }];
    for (const now of [slot, slot + 301, p.ttl - 1]) {
      expect(pendingStatus(p, history, now, false)).toBe('pending');
      expect(blocked(p, history)).toBe(true);
    }
    // Really lost: nobody else went first. Then it takes the whole time.
    expect(reconcilePending(window.localStorage, c.id, history, p.ttl, false)).toMatchObject({ pending: null, notice: expect.stringContaining('expired') });
  });
  it('is over at once after a lost race, and only one of the two can count', async () => {
    const { l, session, at, review, send } = await tabs();
    const lost = review(session, await at(slot), 100n);
    await send(session, lost, slot);
    const p = getPending(window.localStorage, c.id)!;
    // Someone else goes first. Half a minute later comes the second try.
    l.next(pledge(7, 50_000_000n));
    const now = await at(slot + 30);
    const history = [{ hash: 'open', ref: p.spends! }, { hash: 'other', ref: now.current!.ref }];
    expect(overtaken(p, history)).toBe(true);
    expect(blocked(p, history)).toBe(false);
    const retry = review(session, now, 100n);
    expect(mayReplace(p, now.current!.ref, session.wallet.funds.ref)).toBe(true);
    await send(session, retry, slot + 30);
    // The first one is still valid, but both spend the same wallet output.
    expect(lost.ttl).toBeGreaterThan(slot + 30);
    expect(inputs(lost.body as Body)).toContain(session.wallet.funds.ref);
    expect(inputs(retry.body as Body)).toContain(session.wallet.funds.ref);
    expect(getPending(window.localStorage, c.id)!.txId).toBe(retry.txId);
  });
  it('keeps when it began, and refuses a damaged record', () => {
    const p = { txId: 'aa'.repeat(32), ttl: slot, sent: 5 };
    window.localStorage.setItem(`cosponsor.preprod.${c.id}`, JSON.stringify(p));
    expect(getPending(window.localStorage, c.id)).toEqual(p);
    window.localStorage.setItem(`cosponsor.preprod.${c.id}`, JSON.stringify({ ...p, sent: 'x' }));
    expect(() => getPending(window.localStorage, c.id)).toThrow('Unreadable');
  });
});
