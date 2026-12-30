// What a data service that lies can do, and what it cannot. In between may be
// the public service, this site's server, or anyone who controls one of them.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { addr, c, cutoffSlot, ledger, params, pledge, slot, target, wallet } from './__tests__/example.js';
import { build, checkCosts, type Context, type Parameters } from './builder.js';
import { keyOf, minimumPledge, preprodMs, total, type Action, type State } from './campaign.js';
import { context, readChain, type Koios } from './chain.js';
import { verifyView } from './client.js';

const at = (n: number) => vi.spyOn(Date, 'now').mockReturnValue(preprodMs(n));
afterEach(() => vi.restoreAllMocks());
type Row = Record<string, unknown>;

describe('false answers about a campaign', () => {
  const l = ledger();
  l.next({ kind: 'create' });
  l.next(pledge(2, 100_000_000n));
  l.next(pledge(3, 100_000_000n));
  const ask = async (answer: (path: string, rows: Row[]) => unknown) => {
    at(slot);
    const api: Koios = async (path, body) => answer(path, (await l.api(path, body)) as Row[]);
    const view = await readChain(c, api);
    verifyView(c, view);
    return context(c, view);
  };
  const only = (key: string, edit: (rows: Row[]) => unknown) => (path: string, rows: Row[]) =>
    path.startsWith(key) ? edit(rows) : rows;
  it('are noticed when they do not fit together', async () => {
    const lies: Record<string, [string, (rows: Row[]) => unknown]> = {
      'the history twice': ['asset_txs', r => [...r, ...r]],
      'the last step missing': ['asset_txs', r => r.slice(1)],
      'the opening missing': ['asset_txs', r => r.slice(0, -1)],
      'the state of an earlier step': ['asset_utxos', r => [{ ...r[0], tx_hash: l.txs[1].txId, value: '133000000' }]],
      'one lovelace more': ['asset_utxos', r => [{ ...r[0], value: String(BigInt(r[0].value as string) + 1n) }]],
      'two states': ['asset_utxos', r => [...r, ...r]],
      'a state at another address': ['asset_utxos', r => [{ ...r[0], address: 'addr_test1vz' }]],
      'a tip four minutes old': ['tip', r => [{ ...r[0], abs_slot: slot - 240 }]],
      'a tip one minute ahead': ['tip', r => [{ ...r[0], abs_slot: slot + 60 }]],
      'a tip of another epoch': ['tip', r => [{ ...r[0], epoch_no: params.epoch_no + 1 }]],
      'the account of someone else': ['account_info', r => [{ ...r[0], stake_address: 'stake_test1xyz' }]],
      'another amount in a transaction': ['tx_cbor', r => r.map(x => ({ ...x, cbor: (x.cbor as string).replace('1a05f5e100', '1a05f5e101') }))],
    };
    for (const [name, [key, edit]] of Object.entries(lies)) await expect(ask(only(key, edit)), name).rejects.toThrow();
    // The order in which it lists the steps says nothing.
    await expect(ask(only('asset_txs', r => [...r].reverse()))).resolves.toBeDefined();
  });
  // The ledger then refuses the payment, because that state is spent.
  it('can leave out the latest step', async () => {
    const old = await ask((path, rows) =>
      path === 'asset_utxos'
        ? [{ ...rows[0], tx_hash: l.txs[1].txId, value: '133000000' }]
        : path.startsWith('asset_txs') ? rows.slice(1) : rows,
    );
    expect(total(old.current!.state)).toBe(100_000_000n);
  });
  // Nothing here was signed or sent. So a page can say that the data fits
  // together. It cannot say that it is on the chain.
  it('can be a whole campaign that does not exist', async () => {
    const all = ledger();
    all.next({ kind: 'create' });
    for (let i = 2; i <= 34; i++) all.next(pledge(i, 30_000_000n));
    at(slot);
    const view = await readChain(c, all.api);
    expect(total(verifyView(c, view))).toBe(990_000_000n);
    // A payment still goes to the campaign and back to the person, nowhere else.
    const mine = { ...wallet, funds: { ...wallet.funds, ref: `${'77'.repeat(32)}#0` } };
    const tx = build(c, context(c, view), mine, pledge(1, 10_000_000n));
    const outs = (tx.body.get(1n) as unknown[]).map(o => Buffer.from((o instanceof Map ? o.get(0n) : (o as unknown[])[0]) as Uint8Array).toString('hex'));
    expect(outs).toEqual([`70${c.id}`, wallet.change]);
    expect(tx.next.credits.at(-1)).toEqual({ address: addr(1), amount: 10_000_000n });
  });
});
describe('false prices', () => {
  const l = ledger();
  l.next({ kind: 'create' });
  l.next(pledge(2, 100_000_000n));
  const mine = { ...wallet, funds: { ...wallet.funds, ref: `${'77'.repeat(32)}#0` } };
  const cost = (p: Partial<Parameters>, action: Action = pledge(1, 100_000_000n), x: Partial<Context> = {}) => {
    const tx = build(c, { ...l.context(), ...x, params: { ...params, ...p } }, mine, action);
    checkCosts(tx);
    return tx.fee;
  };
  it('cannot make a transaction expensive', () => {
    const honest = cost({});
    expect(honest).toBeLessThan(600_000n);
    // The highest fee that still passes is 1.5 test ada.
    expect(cost({ min_fee_b: params.min_fee_b + 900_000 })).toBeLessThanOrEqual(1_500_000n);
    for (const lie of [
      { min_fee_b: params.min_fee_b + 1_000_000 },
      { min_fee_a: params.min_fee_a * 5 },
      { price_mem: params.price_mem * 100 },
      { price_step: params.price_step * 100 },
      { collateral_percent: 900 },
    ])
      expect(() => cost(lie), JSON.stringify(lie)).toThrow('Unusually high network charges');
    const refund: Action = { kind: 'refund', keys: [keyOf(addr(2))] };
    expect(() => cost({ coins_per_utxo_size: '474100' }, refund, { slot: cutoffSlot })).toThrow();
  });
  it('and other false parameters stop a pledge', () => {
    for (const lie of [{ gov_action_deposit: '999000000' }, { gov_action_lifetime: 7 }, { coins_per_utxo_size: '5603' }, { max_tx_ex_mem: 1000 }, { max_tx_size: 1000 }, { epoch_no: params.epoch_no - 1 }])
      expect(() => cost(lie), JSON.stringify(lie)).toThrow();
  });
  // The limit must never stop somebody who does nothing unusual.
  it('leave room for the most expensive step of a full campaign', () => {
    const share = minimumPledge(target);
    const credits = Array.from({ length: 99 }, (_, i) => ({ address: addr(i + 10), amount: share }));
    const state: State = { stage: 'Funding', credits, excess: 0n, integrity: '' };
    const coin = (i: number) => ({ ref: `${i.toString(16).padStart(2, '0').repeat(32)}#${i}`, address: addr(i), amount: 5_000_000n });
    const many = { funds: { ...coin(1), amount: 20_000_000n }, more: Array.from({ length: 15 }, (_, i) => ({ ...coin(i + 120), address: addr(120 + (i % 10)) })), collateral: coin(200), change: addr(1) };
    const ctx = { params, slot, rewards: 0n, registered: true, current: { ref: `${'99'.repeat(32)}#0`, state } };
    const tx = build(c, ctx, many, { kind: 'pledge', credit: { address: addr(1), amount: share }, name: 'श्रीनिवास रामानुजन अय्यंगार'.normalize('NFC') });
    expect(() => checkCosts(tx)).not.toThrow();
    expect(tx.fee).toBeGreaterThan(1_100_000n);
    expect(tx.fee).toBeLessThan(1_300_000n);
    const paid = { ...state, credits: [...credits, { address: addr(1), amount: share }] };
    const refund = build(c, { ...ctx, slot: cutoffSlot, current: { ...ctx.current, state: paid } }, mine, { kind: 'refund', keys: [keyOf(addr(1))] });
    expect(() => checkCosts(refund)).not.toThrow();
  });
});
