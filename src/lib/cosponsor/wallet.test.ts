// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { Storage } from 'happy-dom';
import { encodeBech32 } from '../crypto/bech32.js';
import { MAX_OUTPUTS } from '../../../server/proxy.js';
import { build, coinsOf, type Coin } from './builder.js';
import { sortCoins } from './chain.js';
import { pilot } from './gate.js';
import { bridge } from './__tests__/wallet.js';
import { c, addr, cutoffSlot, ledger, pledge, slot } from './__tests__/example.js';
import { encode, keyOf, preprodMs, reference, type Action } from './campaign.js';
import { bytesToHex, hexToBytes } from '../crypto/hex.js';
import {
  connect,
  gather,
  signAndRelay,
  pendingStatus,
  getPending,
  pendingKey,
  reconcilePending,
  lockOnce,
  mayReplace,
  walletProblem,
  type Probe,
  type WalletName,
} from './wallet.js';

beforeEach(() => {
  vi.stubGlobal('localStorage', new Storage());
  vi.spyOn(Date, 'now').mockReturnValue(preprodMs(slot));
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
const scenario = async (name: WalletName = 'lace') => {
  const { extensions, entry, api } = bridge();
  const session = await connect(name, extensions);
  const tx = build(c, ledger().context(), session.wallet, { kind: 'create' });
  const evaluate = vi.fn(async () => tx.txId);
  const onPending = vi.fn();
  const send = () =>
    signAndRelay(session, c.id, tx, slot, evaluate, window.localStorage, onPending);
  return { entry, api, tx, send, evaluate, onPending };
};
describe('T07 CIP-30 wallet doubles', () => {
  it('only enables the explicit Preprod rehearsal', () => {
    for (const net of ['mainnet', 'preview', undefined])
      expect(pilot(net, { COSPONSOR_PILOT: 'rehearsal' })).toBe(false);
    expect(pilot('preprod', {})).toBe(false);
    expect(pilot('preprod', { COSPONSOR_PILOT: 'rehearsal' })).toBe(true);
  });
  it.each(['eternl', 'lace'] as const)(
    'checks the %s witness, relays one exact transaction and reconciles after reload',
    async name => {
      const { entry, api, tx, send, evaluate, onPending } = await scenario(name);
      const lock = lockOnce();
      await Promise.all([lock(send), lock(send)]);
      expect(entry.enable).toHaveBeenCalledWith({ extensions: [{ cip: 142 }] });
      expect(evaluate).toHaveBeenCalledTimes(1);
      expect(api.signTx).toHaveBeenCalledWith(tx.unsigned, true);
      expect(api.submitTx).toHaveBeenCalledTimes(1);
      const stored = getPending(window.localStorage, c.id);
      expect(stored).toEqual({ txId: tx.txId, ttl: tx.ttl, funds: c.s.seed, sent: preprodMs(slot) });
      expect(onPending).toHaveBeenCalledWith(stored);
      await expect(send()).rejects.toThrow('A previous transaction is still pending.');
      const confirmed = reconcilePending(
        window.localStorage,
        c.id,
        [{ hash: tx.txId, ref: `${tx.txId}#0` }],
        slot + 1,
        false,
      );
      expect(confirmed.pending).toBeNull();
      expect(reconcilePending(window.localStorage, c.id, [], slot + 2, false).pending).toEqual(
        stored,
      );
      expect(reconcilePending(window.localStorage, c.id, [], tx.ttl, true).pending).toEqual(stored);
      expect(reconcilePending(window.localStorage, c.id, [], tx.ttl, false).notice).toContain(
        'expired',
      );
    },
  );
  it('can pay a recovery fee when the only large input must be collateral', async () => {
    const { api, payment, extensions } = bridge();
    const coin = (i: number, amount: bigint) =>
      bytesToHex(encode([reference(`${'ab'.repeat(32)}#${i}`), [hexToBytes(payment), amount]]));
    const collateral = coin(0, 5_000_000n);
    api.getUtxos.mockResolvedValue([collateral, coin(1, 3_000_000n)]);
    const { wallet } = await connect('lace', extensions);
    expect(wallet.collateral.amount).toBe(5_000_000n);
    expect(wallet.funds.amount).toBe(3_000_000n);
    api.getUtxos.mockResolvedValue([collateral, collateral]);
    await expect(connect('lace', extensions)).rejects.toThrow(/two plain ADA/);
  });
  // Real Lace 2.5.3 went on offering an output of an expired transaction for more
  // than 25 minutes, and it was the largest one.
  describe('outputs that the chain does not have', () => {
    const ref = (i: number) => `${i.toString(16).padStart(2, '0').repeat(32)}#0`;
    const offer = (...amounts: number[]) => {
      const { api, payment, extensions } = bridge();
      api.getUtxos.mockResolvedValue(amounts.map((x, i) => bytesToHex(encode([reference(ref(i)), [hexToBytes(payment), BigInt(x) * 1_000_000n]]))));
      return extensions;
    };
    // A data service like Koios: no row for what it has never seen.
    const chain = (state: (i: number) => object | null) => {
      const asked: string[][] = [];
      const probe = (coins: Coin[]) =>
        sortCoins(async (_path, body) => {
          const refs = (body as { _utxo_refs: string[] })._utxo_refs;
          asked.push(refs);
          return refs.flatMap(r => {
            const more = state(Number.parseInt(r.slice(0, 2), 16));
            const coin = coins.find(x => x.ref === r)!;
            return more ? [{ tx_hash: r.slice(0, 64), tx_index: 0, is_spent: false, value: String(coin.amount), address: encodeBech32('addr_test', hexToBytes(coin.address)), asset_list: [], datum_hash: null, reference_script: null, ...more }] : [];
          });
        }, coins);
      return { asked, probe };
    };
    const tada = (n: number) => BigInt(n) * 1_000_000n;
    const use = (extensions: ReturnType<typeof offer>, probe: Probe, keep?: string) => connect('lace', extensions, keep, 1, probe);
    it('are left out, with one question, and the others are used', async () => {
      for (const lost of [() => null, () => ({ is_spent: true }), () => ({ value: '5' }), () => ({ asset_list: [{}] }), () => ({ datum_hash: 'aa' }), () => ({ address: 'addr_test1other' })]) {
        const { asked, probe } = chain(i => (i === 0 ? lost() : {}));
        const session = await use(offer(900, 300, 200, 10), probe);
        expect([session.wallet.funds.amount, session.wallet.collateral.amount]).toEqual([tada(300), tada(10)]);
        expect(coinsOf(gather(session, tada(400)).wallet).map(x => x.ref)).not.toContain(ref(0));
        expect(asked.map(x => x.length)).toEqual([4]);
      }
      // Also when it would have been the collateral.
      const { probe } = chain(i => (i === 3 ? null : {}));
      expect((await use(offer(900, 300, 200, 10), probe)).wallet.collateral.amount).toBe(tada(200));
    });
    it('are asked for in groups that the server takes, and only as many as can be used', async () => {
      const { asked, probe } = chain(() => ({}));
      const session = await use(offer(...Array.from({ length: 80 }, (_, i) => 100 - i)), probe);
      expect(asked.map(x => x.length)).toEqual([MAX_OUTPUTS, MAX_OUTPUTS, MAX_OUTPUTS]);
      expect(new Set(asked.flat()).size).toBe(3 * MAX_OUTPUTS);
      expect([session.wallet.funds.amount, session.wallet.collateral.amount]).toEqual([tada(100), tada(21)]);
    });
    it('are named only when they are what is missing', async () => {
      const spent = 'Your wallet still shows test ADA that is spent';
      const only = (...good: number[]) => chain(i => (good.includes(i) ? {} : { is_spent: true })).probe;
      // Nothing or only one is left, although the wallet shows enough.
      await expect(use(offer(900, 300), only())).rejects.toThrow(spent);
      await expect(use(offer(900, 300, 10), only(1))).rejects.toThrow(spent);
      const session = await use(offer(900, 300, 10), only(1, 2));
      expect(() => gather(session, tada(500))).toThrow(spent);
      // More than the wallet ever had.
      expect(() => gather(session, tada(5000))).toThrow('This needs about');
      // The wallet has too little by itself.
      await expect(use(offer(3, 2), only(0))).rejects.toThrow('Keep two plain ADA outputs');
      await expect(use(offer(900), only(0))).rejects.toThrow('two separate amounts');
      // Not one of them is known. Then it may be the other test network.
      await expect(use(offer(900, 300), chain(() => null).probe)).rejects.toThrow('not to Preview');
    });
    it('do not loosen the rule for a second try', async () => {
      const all = offer(900, 300, 200, 10);
      // The first try spent the third one. It is taken again, not a larger one.
      const again = await use(all, chain(i => (i === 0 ? null : {})).probe, ref(2));
      expect(again.wallet.funds.ref).toBe(ref(2));
      expect(gather(again, tada(250)).wallet.funds.ref).toBe(ref(2));
      // Spent or unknown by now: no other one takes its place, however large.
      for (const lost of [null, { is_spent: true }, { value: '1' }])
        await expect(use(all, chain(i => (i === 2 ? lost : {})).probe, ref(2))).rejects.toThrow('that one may still count');
    });
  });
  it('says what to do when everything from the faucet is in one output', async () => {
    const { api, payment, extensions } = bridge();
    const coins = (...amounts: bigint[]) =>
      api.getUtxos.mockResolvedValue(amounts.map((x, i) => bytesToHex(encode([reference(`${'ab'.repeat(32)}#${i}`), [hexToBytes(payment), x]]))));
    coins(10_000_000_000n);
    await expect(connect('lace', extensions)).rejects.toThrow('This needs two separate amounts. Send 20 tADA to your own address, wait a minute, then try again.');
    // After that advice: the small one is the collateral, the rest can be spent.
    coins(20_000_000n, 9_979_800_000n);
    const { wallet } = await connect('lace', extensions);
    expect([wallet.collateral.amount, wallet.funds.amount]).toEqual([20_000_000n, 9_979_800_000n]);
    // Too little for that advice.
    coins(12_000_000n);
    await expect(connect('lace', extensions)).rejects.toThrow(/two plain ADA/);
  });
  // An account has one staking key and many payment keys. Eternl and Lace both
  // hand out new addresses and list outputs on all of them.
  describe('several addresses', () => {
    const at = (key: number, stake: string) => `00${key.toString(16).padStart(2, '0').repeat(28)}${stake}`;
    const mine = '33'.repeat(28);
    const with_ = (change: string, ...coins: [string, bigint][]) => {
      const { api, extensions } = bridge();
      api.getChangeAddress.mockResolvedValue(change);
      api.getUtxos.mockResolvedValue(coins.map(([a, n], i) => bytesToHex(encode([reference(`${'ab'.repeat(32)}#${i}`), [hexToBytes(a), n]]))));
      return extensions;
    };
    it.each(['eternl', 'lace'] as const)('uses all of an ordinary %s account', async name => {
      const own: [string, bigint][] = [[at(1, mine), 400_000_000n], [at(2, mine), 90_000_000n], [at(3, mine), 30_000_000n], [at(4, mine), 6_000_000n]];
      const session = await connect(name, with_(at(5, mine), ...own));
      expect(session.wallet.funds.amount).toBe(400_000_000n);
      expect(session.wallet.collateral.amount).toBe(6_000_000n);
      expect(session.spare?.map(x => x.amount)).toEqual([90_000_000n, 30_000_000n]);
    });
    it('leaves out an output with the staking part of someone else', async () => {
      // More than the own ones, so it would be taken first and decide where the
      // pledge is paid back.
      const gift: [string, bigint] = [at(1, 'dd'.repeat(28)), 401_000_000n];
      const { wallet, spare } = await connect('eternl', with_(at(1, mine), gift, [at(1, mine), 400_000_000n], [at(2, mine), 10_000_000n]));
      expect(wallet.funds.address).toBe(at(1, mine));
      expect(spare).toEqual([]);
    });
    it('takes an address of the wallet that has no staking part', async () => {
      const plain = `60${'01'.repeat(28)}`;
      const { wallet } = await connect('lace', with_(at(1, mine), [plain, 500_000_000n], [at(1, mine), 10_000_000n]));
      expect([wallet.funds.address, wallet.collateral.address]).toEqual([plain, at(1, mine)]);
    });
    it('says so when what is missing is under another staking key', async () => {
      const second = at(9, '99'.repeat(28));
      const said = 'under another staking key';
      await expect(connect('eternl', with_(at(1, mine), [second, 500_000_000n], [second, 10_000_000n]))).rejects.toThrow(said);
      // Here the usual advice is enough.
      await expect(connect('eternl', with_(at(1, mine), [at(1, mine), 500_000_000n], [second, 10_000_000n]))).rejects.toThrow('two separate amounts. Send 20 tADA');
      const session = await connect('eternl', with_(at(1, mine), [second, 500_000_000n], [at(1, mine), 50_000_000n], [at(2, mine), 10_000_000n]));
      expect(() => gather(session, 200_000_000n)).toThrow(said);
      // A little gift from a stranger does not change the message.
      expect(() => gather(session, 2_000_000_000n)).toThrow('This needs about');
      await expect(connect('eternl', with_(at(1, mine), [second, 1_000_000n], [at(1, mine), 10_000_000n]))).rejects.toThrow('two plain ADA');
    });
    it('works for a wallet without a staking part', async () => {
      const bare = (key: string) => `60${key.repeat(28)}`;
      const { wallet } = await connect('lace', with_(bare('01'), [bare('01'), 50_000_000n], [bare('02'), 8_000_000n]));
      expect([wallet.funds.amount, wallet.collateral.amount]).toEqual([50_000_000n, 8_000_000n]);
    });
  });
  it('fails before a signing prompt on mainnet, Preview or a switched wallet', async () => {
    for (const reason of ['network', 'magic', 'change', 'inputs', 'mismatch', 'cancel']) {
      const { api, send, evaluate } = await scenario();
      if (reason === 'network') api.getNetworkId.mockResolvedValue(1);
      if (reason === 'magic') api.cip142.getNetworkMagic.mockResolvedValue(2);
      if (reason === 'change') api.getChangeAddress.mockResolvedValue(addr(7));
      if (reason === 'inputs') api.getUtxos.mockResolvedValue([]);
      if (reason === 'mismatch') evaluate.mockResolvedValue('ab'.repeat(32));
      if (reason === 'cancel') evaluate.mockRejectedValue(Error('cancelled'));
      await expect(send()).rejects.toThrow();
      expect(api.signTx).not.toHaveBeenCalled();
      expect(api.submitTx).not.toHaveBeenCalled();
      expect(getPending(window.localStorage, c.id)).toBeNull();
    }
  });
  it('refuses unusually high charges before a signing prompt', async () => {
    const { extensions, api } = bridge();
    const session = await connect('lace', extensions);
    const l = ledger();
    const send = (prices: object, action: Action) => {
      const context = l.context();
      const params = { ...context.params, ...prices };
      const tx = build(c, { ...context, params }, session.wallet, action);
      const evaluate = async () => tx.txId;
      return signAndRelay(session, c.id, tx, l.h.slot, evaluate, window.localStorage, vi.fn());
    };
    const create = { kind: 'create' } as const;
    await expect(send({ min_fee_b: 4_000_000 }, create)).rejects.toThrow(/Unusually high/);
    await expect(send({ collateral_percent: 2000 }, create)).rejects.toThrow(/Unusually high/);
    l.next(create);
    l.next(pledge(1, 1000000000n));
    l.h.slot = cutoffSlot;
    vi.spyOn(Date, 'now').mockReturnValue(preprodMs(cutoffSlot));
    const refund = { kind: 'refund', keys: [keyOf(addr(1))] } as const;
    await expect(send({ coins_per_utxo_size: '150000' }, { ...refund, keys: [...refund.keys] })).rejects.toThrow(/Unusually high/);
    expect(api.signTx).not.toHaveBeenCalled();
    await send({}, { ...refund, keys: [...refund.keys] });
    expect(api.submitTx).toHaveBeenCalledOnce();
  });
  it('blocks stale previews and malformed or refused signatures', async () => {
    for (const mode of ['cancel', 'invalid', 'switch', 'stale', 'wrong-body']) {
      const { api, send, tx } = await scenario();
      if (mode === 'cancel') api.signTx.mockRejectedValueOnce(Error('User declined'));
      if (mode === 'invalid') api.signTx.mockResolvedValueOnce('a0');
      if (mode === 'switch') api.getNetworkId.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
      if (mode === 'stale') vi.spyOn(Date, 'now').mockReturnValue(preprodMs(slot + 181));
      if (mode === 'wrong-body') tx.body.set(15n, 1n);
      await expect(send()).rejects.toThrow();
      expect(api.submitTx).not.toHaveBeenCalled();
      expect(getPending(window.localStorage, c.id)).toBeNull();
      vi.spyOn(Date, 'now').mockReturnValue(preprodMs(slot));
    }
  });
  it('says a transaction may have confirmed when the campaign moved on without it', async () => {
    const l = ledger();
    l.next({ kind: 'create' });
    const { extensions } = bridge();
    const session = await connect('lace', extensions);
    const tx = build(c, l.context(), session.wallet, {
      kind: 'pledge',
      credit: { address: session.wallet.funds.address, amount: 130_000_000n },
    });
    await signAndRelay(session, c.id, tx, slot, async () => tx.txId, window.localStorage, vi.fn());
    const state = `${l.txs[0].txId}#0`;
    const stored = getPending(window.localStorage, c.id);
    expect(stored).toEqual({
      txId: tx.txId,
      ttl: tx.ttl,
      sent: preprodMs(slot),
      spends: state,
      funds: session.wallet.funds.ref,
    });
    const opened = { hash: l.txs[0].txId, ref: state };
    // The output it spent is still current, so it cannot have confirmed.
    expect(reconcilePending(window.localStorage, c.id, [opened], tx.ttl, false).notice).toBe(
      'The transaction expired without a confirmed payment. Check the history below before making a new attempt.',
    );
    window.localStorage.setItem(pendingKey(c.id), JSON.stringify(stored));
    const other = 'ab'.repeat(32);
    const moved = reconcilePending(
      window.localStorage,
      c.id,
      [opened, { hash: other, ref: `${other}#0` }],
      tx.ttl,
      false,
    );
    expect(moved.notice).toBe(
      'According to the chain data, someone else’s transaction went first and yours did not go through. Your test ADA should still be in your wallet. Check the balance there before you try again.',
    );
    expect(moved.pending).toBeNull();
    // Records written before this field existed still read.
    const old = { txId: tx.txId, ttl: tx.ttl };
    window.localStorage.setItem(pendingKey(c.id), JSON.stringify(old));
    expect(getPending(window.localStorage, c.id)).toEqual(old);
    window.localStorage.setItem(
      pendingKey(c.id),
      JSON.stringify({ ...old, spends: state.slice(1) }),
    );
    expect(() => getPending(window.localStorage, c.id)).toThrow(
      'Unreadable pending record. Check your wallet history first.',
    );
  });
  it('lets a lost pledge be retried at once, but only with the same wallet output', async () => {
    const l = ledger();
    l.next({ kind: 'create' });
    const { extensions, api } = bridge();
    const session = await connect('lace', extensions);
    const credit = { address: session.wallet.funds.address, amount: 130_000_000n };
    const make = (over = session.wallet) => build(c, l.context(), over, { kind: 'pledge', credit });
    const send = (tx: ReturnType<typeof make>, s = session) =>
      signAndRelay(s, c.id, tx, slot, async () => tx.txId, window.localStorage, vi.fn());
    const first = make();
    await send(first);
    // Nothing changed on the chain. A second pledge could confirm as well.
    await expect(send(make())).rejects.toThrow('still pending');
    // Someone else goes first.
    l.next(pledge(2, 100_000_000n));
    // Another wallet output: both could confirm after a rollback.
    const spare = { ...session.wallet, funds: { ...session.wallet.funds, ref: `${'cd'.repeat(32)}#0` } };
    await expect(send(make(spare), { ...session, wallet: spare })).rejects.toThrow('still pending');
    expect(api.signTx).toHaveBeenCalledTimes(1);
    const retry = make();
    await send(retry);
    expect(getPending(window.localStorage, c.id)?.txId).toBe(retry.txId);
    // The ledger spends an output once, so at most one of the two can confirm.
    const inputs = (tx: typeof first) =>
      (tx.body.get(0n) as { value: [Uint8Array, bigint][] }).value.map(([h, i]) => `${bytesToHex(h)}#${i}`);
    expect(inputs(first)).toContain(session.wallet.funds.ref);
    expect(inputs(retry)).toContain(session.wallet.funds.ref);
  });
  it('refuses to replace what an older record or an opening left behind', () => {
    const [s1, s2, f] = ['01', '02', '03'].map(x => `${x.repeat(32)}#0`);
    const p = { txId: 'aa'.repeat(32), ttl: slot };
    expect(mayReplace({ ...p, spends: s1, funds: f }, s2, f)).toBe(true);
    expect(mayReplace({ ...p, spends: s1, funds: f }, s1, f)).toBe(false);
    expect(mayReplace({ ...p, spends: s1, funds: f }, s2, s2)).toBe(false);
    expect(mayReplace({ ...p, spends: s1 }, s2, f)).toBe(false);
    expect(mayReplace({ ...p, funds: f }, s2, f)).toBe(false);
    expect(mayReplace({ ...p, spends: s1, funds: f }, undefined, f)).toBe(false);
  });
  it('keeps the output of a lost transaction and says when the wallet still holds it', async () => {
    const { extensions } = bridge();
    const usual = await connect('eternl', extensions);
    const { funds, collateral } = usual.wallet;
    const kept = await connect('eternl', extensions, collateral.ref);
    expect(kept.wallet).toMatchObject({ funds: { ref: collateral.ref }, collateral: { ref: funds.ref } });
    await expect(connect('eternl', extensions, `${'ee'.repeat(32)}#0`, 1)).rejects.toThrow('still holds');
    // It appears a little later.
    const { extensions: slow, api } = bridge();
    const all = await api.getUtxos();
    api.getUtxos.mockResolvedValueOnce(all.slice(1)).mockResolvedValueOnce(all.slice(1));
    vi.useFakeTimers({ toFake: ['setTimeout'] });
    const waiting = connect('eternl', slow, funds.ref);
    await vi.advanceTimersByTimeAsync(4000);
    expect((await waiting).wallet.funds.ref).toBe(funds.ref);
    vi.useRealTimers();
  });
  it.each([
    ['connect', { code: -3, info: 'x' }, 'Allow it in the wallet'],
    ['connect', { code: -2, info: 'locked' }, 'Wallet message: locked'],
    ['read', { code: -4, info: 'x' }, 'You switched accounts'],
    ['read', { code: -3, info: 'x' }, 'no longer connected'],
    ['sign', { code: 2, info: 'user declined' }, 'You declined in the wallet. Nothing was sent.'],
    ['sign', { code: 1, info: 'x' }, 'cannot sign this transaction'],
    // Code 2 only means "declined" when signing.
    ['read', { code: 2, info: 'x' }, 'did not answer'],
    ['sign', Error('Popup closed'), 'did not sign. Nothing was sent. Wallet message: Popup closed'],
  ] as const)('explains a failed %s call: %o', (step, error, text) => {
    expect(walletProblem(step, error)).toContain(text);
  });
  it('keeps an uncertain relay pending until the matching transaction is found or expired', async () => {
    const { api, tx, send } = await scenario();
    api.submitTx.mockRejectedValueOnce(Error('timeout'));
    await expect(send()).rejects.toThrow(/Relay/);
    const item = getPending(window.localStorage, c.id)!;
    expect(item.txId).toBe(tx.txId);
    expect(pendingStatus(item, [], tx.ttl - 1, false)).toBe('pending');
    expect(pendingStatus(item, [], tx.ttl + 1, true)).toBe('pending');
    expect(pendingStatus(item, [{ hash: tx.txId }], tx.ttl + 1, false)).toBe('confirmed');
    expect(pendingStatus(item, [], tx.ttl, false)).toBe('expired');
    await expect(send()).rejects.toThrow(/pending/);
    expect(api.submitTx).toHaveBeenCalledTimes(1);
  });
});
