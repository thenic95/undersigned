// @vitest-environment happy-dom
// What an independent review of the choice of outputs found on 30 December 2026.
// Each test failed before.
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from 'happy-dom';
import { ed25519 } from '@noble/curves/ed25519.js';
import { build, coinOutput, set, type Coin, type Tokens, type WalletInputs } from './builder.js';
import { afterwards, creditedTo, pay, type Purse } from './coins.js';
import { connect, pendingKey, reconcilePending, taken, withWitnesses, type Look } from './wallet.js';
import { broken, inputsOf } from './__tests__/rules.js';
import { bridge } from './__tests__/wallet.js';
import { c, s, params as p, addr, slot, cutoffSlot } from './__tests__/example.js';
import { encode, keyOf, preprodMs, reference, type State } from './campaign.js';
import { blake2b224 } from '../crypto/blake.js';
import { bytesToHex as hex, hexToBytes as bytes } from '../crypto/hex.js';
const wide = (i: number, times: number) => i.toString(16).padStart(4, '0').repeat(times);
const crowd = (n: number) => Array.from({ length: n }, (_, i) => ({ address: `00${wide(i + 1000, 14)}${'88'.repeat(28)}`, amount: BigInt(s.minimum) }));
const ctx = (credits: State['credits'], more = {}) => ({ slot, params: p, current: { ref: `${'aa'.repeat(32)}#0`, state: { stage: 'Funding' as const, credits, excess: 0n, integrity: '' } }, registered: true, rewards: 0n, ...more });
const bag = (n: number, from = 0): Tokens => Object.fromEntries(Array.from({ length: n }, (_, i) => [wide(i + from + 1, 14) + '61'.repeat(12), 1n]));
beforeEach(() => { vi.stubGlobal('localStorage', new Storage()); vi.spyOn(Date, 'now').mockReturnValue(preprodMs(slot)); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

it('F1: somebody whose circle filled up can pledge to the next one with the same output', async () => {
  const { api, payment, extensions } = bridge();
  const only: Coin = { ref: `${wide(1, 16)}#0`, address: payment, amount: 10_000_000_000n };
  api.getUtxos.mockResolvedValue([hex(encode([reference(only.ref), coinOutput(only)]))]);
  // The first circle: this browser's pledge lost the race for the last place.
  const lost = { txId: 'aa'.repeat(32), ttl: slot + 880, spends: `${'01'.repeat(32)}#0`, funds: only.ref, sent: preprodMs(slot) };
  window.localStorage.setItem(pendingKey('first'), JSON.stringify(lost));
  // The page has read the first circle again, and shows that somebody was faster.
  const step = (x: string) => ({ ref: `${x.repeat(32)}#0`, hash: x.repeat(32) });
  reconcilePending(window.localStorage, 'first', [step('01'), step('02')], slot, false);
  // The chain still has the output. Both pledges would spend it, so at most one can count.
  const look: Look = { unspent: async () => ({ coins: [only], all: true }), read: async () => new Map([[only.ref, only]]), prove: async x => x, ...taken(window.localStorage, 'second', slot - 180), wanted: 50_000_000n };
  // It is lost, so nobody has to wait until it expires.
  const session = await connect('lace', extensions, undefined, 1, look);
  const credit = { address: payment, amount: 50_000_000n };
  const { made } = pay(session.purse, p, 'pledge', credit.amount, w => ({ tx: build(c, ctx([]), w, { kind: 'pledge', credit }) }));
  // Spent, not only the collateral.
  expect((made.tx.body.get(0n) as { value: [Uint8Array, bigint][] }).value.map(([h]) => hex(h))).toContain(only.ref.slice(0, 64));
});
it('F2: a pledge from outputs at 24 addresses can be signed', async () => {
  const keys = Array.from({ length: 24 }, (_, i) => new Uint8Array(32).fill(i + 1));
  const at = keys.map(k => `00${hex(blake2b224(ed25519.getPublicKey(k)))}${'33'.repeat(28)}`);
  const coins = at.map((address, i): Coin => ({ ref: `${wide(i + 1, 16)}#0`, address, amount: 5_000_000n }));
  const w: WalletInputs = { change: at[0], funds: coins[0], more: coins.slice(1), collateral: coins[1] };
  const tx = build(c, ctx(crowd(5)), w, { kind: 'pledge', credit: { address: at[0], amount: 60_000_000n } });
  const witness = hex(encode(new Map([[0n, set(keys.map(k => [ed25519.getPublicKey(k), ed25519.sign(bytes(tx.txId), k)]))]])));
  // From 24 signatures on, their list has a header of 2 bytes.
  expect((await withWitnesses(tx, witness)).length / 2).toBeLessThanOrEqual(tx.signedSize);
});
it('F3: what stays after a pledge can pay for the refund, or the review says what to do first', () => {
  const plain: Coin = { ref: `${wide(1, 16)}#0`, address: addr(1), amount: 102_100_000n };
  const rich: Coin = { ref: `${wide(2, 16)}#0`, address: addr(1), amount: 40_000_000n, tokens: bag(60) };
  const purse = (coins: Coin[]): Purse => ({ change: addr(1), own: [addr(1)], coins, hidden: new Set(), gone: 0n, left: 0n, busy: 0n, rest: 0n });
  const start = purse([plain, rich]);
  const x = ctx(crowd(1));
  const r = pay(start, p, 'pledge', 100_000_000n, w => ({ tx: build(c, x, w, { kind: 'pledge', credit: { address: creditedTo(start, w, x.current.state.credits), amount: 100_000_000n } }) }));
  // 1.57 stays next to the output with 60 tokens. That may not fit into a refund
  // from a full circle, so the review says that some ada has to be separated first.
  expect(afterwards(start, r.wallet, r.made.tx, p).state).toBe('crowded');
  const own = r.made.tx.next.credits.at(-1)!;
  const later = ctx([own, ...crowd(59)], { slot: cutoffSlot });
  const tokens = r.made.tx.tokens;
  const change = { ref: `${r.made.tx.txId}#1`, address: addr(1), amount: r.made.tx.changeAmount, tokens };
  const refund = (coins: Coin[]) => pay(purse(coins), p, 'refund', 0n, w => ({ tx: build(c, later, w, { kind: 'refund', keys: [keyOf(own.address)] }) }));
  expect(() => refund([change, rich])).toThrow(/^This needs one output of about 2\.\d+ tADA without tokens, and your wallet has none\./);
  // After that advice.
  const five = { ref: `${wide(3, 16)}#0`, address: addr(1), amount: 5_000_000n };
  expect(refund([change, { ...rich, amount: rich.amount - 5_200_000n }, five]).wallet.funds).toEqual(five);
});
it('F4: does not depend on an output that the wallet hides when the visible one is enough', () => {
  const shown: Coin = { ref: `${wide(1, 16)}#0`, address: addr(1), amount: 500_000_000n };
  // Sent away a minute ago with another app. The chain doesn't know yet, the wallet does.
  const sent: Coin = { ref: `${wide(2, 16)}#0`, address: addr(1), amount: 8_000_000n };
  const q: Purse = { change: addr(1), own: [addr(1)], coins: [shown, sent], hidden: new Set([sent.ref]), gone: 0n, left: 0n, busy: 0n, rest: 0n };
  const x = { slot, params: p, current: { ref: `${'aa'.repeat(32)}#0`, state: { stage: 'Funding' as const, credits: [], excess: 0n, integrity: '' } }, registered: true, rewards: 0n };
  const { made, wallet } = pay(q, p, 'pledge', 100_000_000n, w => ({ tx: build(c, x, w, { kind: 'pledge', credit: { address: creditedTo(q, w, []), amount: 100_000_000n } }) }));
  expect(inputsOf(made.tx)).toContain(shown.ref);
  // Once the other transaction is in a block, a node refuses this one.
  expect(broken(made.tx, c, x, [shown])).toEqual([]);
  expect(wallet.collateral.ref).toBe(shown.ref);
});
