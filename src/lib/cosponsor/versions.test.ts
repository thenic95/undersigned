// Campaigns keep the contract they were opened with. The first part reads three
// real 0.2.0 campaigns from recorded Preprod data. One of them holds a deposit
// until February 2027. The second part ends a 0.3.0 campaign.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addr, c, cutoffSlot, ledger, opener, params, pledge, readySlot, s, slot, target, wallet,
} from './__tests__/example.js';
import recorded from './__tests__/preprod-0.2.0.json';
import { build, buildAt } from './builder.js';
import {
  VERSION, campaign, closable, epochStart, instantiate, keyOf, preprodMs, readDatum, total,
} from './campaign.js';
import { bundle, context, ending, freeze, json, phase, readChain, restore, type Koios } from './chain.js';
import { verifyView } from './client.js';
import { hexToBytes as bytes } from '../crypto/hex.js';

afterEach(() => vi.restoreAllMocks());

const source = (key: 'a' | 'b' | 'c', at: { slot: number; rewards?: bigint }): Koios => async path => {
  const x = recorded.campaigns[key];
  const epoch = recorded.params[0].epoch_no;
  if (path === 'tip') return [{ ...recorded.tip[0], abs_slot: at.slot, epoch_no: epochAt(at.slot, epoch) }];
  if (path === 'epoch_params?limit=1')
    return [{ ...recorded.params[0], epoch_no: epochAt(at.slot, epoch), cost_models: params.cost_models }];
  if (path === 'asset_utxos') return x.utxos;
  if (path === 'account_info')
    return [{ status: 'registered', stake_address: campaign(x.snapshot).reward, rewards_available: String(at.rewards ?? 0n) }];
  if (path.startsWith('asset_txs?')) return x.txs;
  if (path === 'tx_cbor') return x.cbor;
  throw Error(path);
};
const epochAt = (at: number, from: number) => {
  let epoch = from;
  while (epochStart(epoch + 1) <= at) epoch++;
  return epoch;
};
const seen = recorded.tip[0].abs_slot;

describe('real campaigns of version 0.2.0', () => {
  it.each([
    ['a', 'Awaiting ledger return', 1_000_000_000n, 7],
    ['b', 'Closed', 0n, 5],
    ['c', 'Closed', 0n, 7],
  ] as const)('reads campaign %s', async (key, expected, owed, length) => {
    vi.spyOn(Date, 'now').mockReturnValue(preprodMs(seen));
    const x = recorded.campaigns[key];
    const old = campaign(x.snapshot);
    // The same script as on the chain, so the same address and token.
    expect(old.id).toBe(x.id);
    expect(old.templateHash).toBe('0ee75d7ec3c756efaf1ad951886b18c35ce5ac8bc3821f56828b74fa');
    const view = await readChain(old, source(key, { slot: seen }));
    const state = verifyView(old, view);
    expect(phase(old.s, state, seen)).toBe(expected);
    expect(total(state)).toBe(owed);
    expect(view.history).toHaveLength(length);
    expect(view.ended).toBeNull();
    // It cannot give back its reserve. Do not offer it.
    expect(closable(old.s, state, preprodMs(readySlot))).toBe(false);
    expect(restore(JSON.parse(json(bundle(old)))).c.id).toBe(x.id);
  });
  // Dijkstra blocks put the marker for a valid transaction last. Checked with a
  // block of node 12.0.1: scripts/cosponsor/era-change.mjs.
  it('reads the same history from blocks of the next era, and says when data is missing', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(preprodMs(seen));
    const old = campaign(recorded.campaigns.a.snapshot);
    const from = source('a', { slot: seen });
    const now = await readChain(old, from);
    const moved = (cbor: string, flag = 'f5') => {
      expect(cbor.endsWith('f5f6')).toBe(true);
      return `${cbor.slice(0, -4)}f6${flag}`;
    };
    const served = (edit: (rows: { tx_hash: string; cbor: string }[]) => unknown): Koios => async (path, body) =>
      path === 'tx_cbor' ? edit((await from(path, body)) as { tx_hash: string; cbor: string }[]) : from(path, body);
    const next = await readChain(old, served(rows => rows.map(r => ({ ...r, cbor: moved(r.cbor) }))));
    expect({ ...next, submissionCbor: '' }).toEqual({ ...now, submissionCbor: '' });
    expect(verifyView(old, next)).toEqual(verifyView(old, now));
    await expect(readChain(old, served(rows => rows.map(r => ({ ...r, cbor: moved(r.cbor, 'f4') }))))).rejects.toThrow('Invalid transaction.');
    await expect(readChain(old, served(rows => rows.slice(1)))).rejects.toThrow('does not affect the pledges');
  });
  it('can still collect the deposit and pay all five contributors', async () => {
    const x = recorded.campaigns.a;
    const old = campaign(x.snapshot);
    const back = epochStart(old.s.epoch + old.s.lifetime + 2) + 100;
    vi.spyOn(Date, 'now').mockReturnValue(preprodMs(back));
    const view = await readChain(old, source('a', { slot: back, rewards: target }));
    const ctx = context(old, view);
    const collected = build(old, ctx, wallet, { kind: 'collect-return' });
    expect(collected.next.stage).toBe('Returned');
    let current = { ref: `${collected.txId}#0`, state: collected.next };
    const paid: Record<string, bigint> = {};
    for (const credit of readDatum(bytes(view.current.datum), old.s).credits) {
      const tx = build(old, { ...ctx, rewards: 0n, current }, wallet, { kind: 'claim', keys: [keyOf(credit.address)] });
      for (const p of tx.payouts) paid[p.address] = p.amount;
      current = { ref: `${tx.txId}#0`, state: tx.next };
    }
    expect(current.state.stage).toBe('Closed');
    expect(Object.values(paid)).toEqual(Array(5).fill(200_000_000n));
  });
  it('cannot be opened again', () => {
    const { opener: _, ...rest } = s;
    const old = campaign({ ...rest, version: '0.2.0' });
    expect(() => build(old, ledger().context(), wallet, { kind: 'create' })).toThrow('current contract version');
    expect(() => instantiate({ ...s, version: '0.2.0' })).toThrow('Invalid campaign version');
    expect(() => instantiate({ ...rest, version: '0.3.0' })).toThrow('Invalid campaign version');
  });
});

describe('the end of a 0.3.0 campaign', () => {
  beforeEach(() => {
    vi.spyOn(Date, 'now').mockReturnValue(preprodMs(slot));
  });
  const finish = (rewards = 0n) => {
    const l = ledger();
    l.next({ kind: 'create' });
    l.next(pledge(1, 400_000_000n));
    l.next(pledge(2, 100_000_000n));
    l.h.slot = cutoffSlot;
    l.next({ kind: 'refund', keys: [keyOf(addr(1))] });
    expect(() => l.next({ kind: 'close' })).toThrow('fully repaid');
    l.next({ kind: 'refund', keys: [keyOf(addr(2))] });
    l.h.rewards = rewards;
    vi.spyOn(Date, 'now').mockReturnValue(preprodMs(cutoffSlot));
    const before = l.txs.length;
    const funds = { ...wallet.funds, address: addr(9), ref: `${'77'.repeat(32)}#3`, amount: 20_000_000n };
    const tx = build(c, l.context(), { ...wallet, funds, change: addr(9) }, { kind: 'close' });
    // What Koios answers once the token is burned.
    const api: Koios = async (path, body) => {
      if (path === 'asset_utxos') return [];
      if (path.startsWith('asset_txs?')) return [{ tx_hash: tx.txId }, ...((await l.api(path, body)) as object[])];
      if (path === 'tx_cbor') return [...((await l.api(path, body)) as object[]), { tx_hash: tx.txId, cbor: tx.unsigned }];
      return l.api(path, body);
    };
    return { l, tx, api, before };
  };
  it('returns the reserve to the opener, whoever closes it, and stays readable', async () => {
    const { tx, api, before } = finish();
    expect(VERSION).toBe('0.3.0');
    expect(tx.payouts).toEqual([{ address: opener, amount: 33_000_000n, topUp: 0n }]);
    // The registration deposit pays for the fee of whoever closes it.
    expect(tx.refund).toBe(2_000_000n);
    expect(tx.changeAmount).toBe(20_000_000n + 2_000_000n - tx.fee);
    const view = await readChain(c, api);
    expect(view.ended).toEqual({ hash: tx.txId, fee: String(tx.fee), returned: '33000000' });
    expect(view.history).toHaveLength(before);
    expect(verifyView(c, view).stage).toBe('Closed');
    expect(context(c, view).registered).toBe(false);
    expect(() => build(c, context(c, view), wallet, { kind: 'close' })).toThrow('Registration');
  });
  it('sends a balance that arrived late to the opener as well', () => {
    const { tx } = finish(700n);
    expect(tx.payouts[0].amount).toBe(33_000_700n);
    expect(tx.purposes.map(x => x.tag)).toEqual(['spend', 'mint', 'cert', 'reward']);
  });
  it('refuses a history whose end does not pay the opener', async () => {
    const { api } = finish();
    const other = campaign({ ...s, opener: addr(3) });
    expect(other.id).not.toBe(c.id);
    const end = ((await api('tx_cbor', { _tx_hashes: [] })) as { tx_hash: string; cbor: string }[]).at(-1)!;
    expect(() => ending({ ...c, s: { ...s, opener: addr(3) } }, end.tx_hash, end.cbor)).toThrow('did not go to the opener');
  });
  it('closes an empty campaign only after the cutoff', () => {
    const l = ledger();
    l.next({ kind: 'create' });
    expect(() => l.next({ kind: 'close' })).toThrow('fully repaid');
    l.h.slot = cutoffSlot;
    expect(l.next({ kind: 'close' }).payouts[0]).toMatchObject({ address: opener, amount: 33_000_000n });
  });
  it('refunds the registration deposit that was paid, not the current one', () => {
    const l = ledger();
    l.next({ kind: 'create' });
    l.h.slot = cutoffSlot;
    const ctx = { ...l.context(), deposit: 3_000_000n };
    const tx = buildAt(c, ctx, { ...wallet, funds: { ...wallet.funds, ref: `${'78'.repeat(32)}#0` } }, { kind: 'close' }, preprodMs(cutoffSlot));
    expect(tx.refund).toBe(3_000_000n);
  });
  it('binds the opener to the campaign', () => {
    const other = freeze(params, s.seed, 'test', s.anchorUrl, 'x', cutoffSlot, addr(2));
    expect(other.id).not.toBe(freeze(params, s.seed, 'test', s.anchorUrl, 'x', cutoffSlot, addr(3)).id);
  });
});
