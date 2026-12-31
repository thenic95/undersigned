// @vitest-environment happy-dom
import { beforeEach, afterEach, describe, it, expect, vi } from 'vitest';
import { Storage } from 'happy-dom';
import { encodeBech32 } from '../crypto/bech32.js';
import { MAX_ADDRESSES, MAX_OUTPUTS } from '../../../server/proxy.js';
import { build, coinOutput, set, type Coin } from './builder.js';
import { ADDRESSES, OUTPUTS, proven, readCoins, unspentAt } from './chain.js';
import { pilot } from './gate.js';
import { bridge } from './__tests__/wallet.js';
import { c, addr, cutoffSlot, ledger, pledge, slot } from './__tests__/example.js';
import { digest, encode, keyOf, preprodMs, reference, type Action } from './campaign.js';
import { bytesToHex, hexToBytes } from '../crypto/hex.js';
import {
  connect,
  signAndRelay,
  pendingStatus,
  getPending,
  pendingKey,
  reconcilePending,
  lockOnce,
  mayReplace,
  sameWallet,
  walletProblem,
  taken,
  type Look,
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
  it('takes the largest, sets a small one apart, and needs only one', async () => {
    const { api, payment, extensions } = bridge();
    const put = (...amounts: bigint[]) => api.getUtxos.mockResolvedValue(amounts.map((n, i) => bytesToHex(encode([reference(`${'ab'.repeat(32)}#${i}`), [hexToBytes(payment), n]]))));
    const amounts = async () => {
      const { wallet } = await connect('lace', extensions);
      return [wallet.funds.amount, wallet.collateral.amount];
    };
    put(5_000_000n, 3_000_000n);
    expect(await amounts()).toEqual([3_000_000n, 5_000_000n]);
    put(20_000_000n, 9_979_800_000n);
    expect(await amounts()).toEqual([9_979_800_000n, 20_000_000n]);
    // How a wallet looks after the faucet.
    put(10_000_000_000n);
    const { wallet } = await connect('lace', extensions);
    expect(wallet.collateral).toBe(wallet.funds);
    // Listed twice, it is still one.
    const [only] = await api.getUtxos();
    api.getUtxos.mockResolvedValue([only, only]);
    expect((await connect('lace', extensions)).purse.coins).toHaveLength(1);
    put();
    await expect(connect('lace', extensions)).rejects.toThrow('There is no test ADA in this wallet that can be spent here');
  });
  it('reads tokens in every form, and leaves out what has a datum or a script', async () => {
    const { api, payment, extensions } = bridge();
    const to = hexToBytes(payment);
    const [policy, name] = ['ab'.repeat(28), '746f6b656e'];
    const bag = new Map([[hexToBytes(policy), new Map([[hexToBytes(name), 5n], [new Uint8Array(), 2n]])]]);
    const [n, script] = [500_000_000n, { _tag: 'Tag', tag: 24, value: hexToBytes('82008200581c' + 'cd'.repeat(28)) } as never];
    const forms = [
      [to, n], new Map([[0n, to], [1n, n]] as never), [to, [n, new Map()]], [to, [n, bag]], new Map([[0n, to], [1n, [n, bag]]] as never),
      [to, n, hexToBytes('11'.repeat(32))], new Map([[0n, to], [1n, n], [2n, [0n, hexToBytes('11'.repeat(32))]]] as never),
      new Map([[0n, to], [1n, n], [2n, [1n, { _tag: 'Tag', tag: 24, value: hexToBytes('01') }]]] as never), new Map([[0n, to], [1n, n], [3n, script]] as never),
      [hexToBytes(`70${'ab'.repeat(28)}`), n], [to, 0n], [to, [n, 5n]],
    ];
    api.getUtxos.mockResolvedValue([...forms.map((x, i) => bytesToHex(encode([reference(`${'ab'.repeat(32)}#${i}`), x as never]))), 'ff', '82']);
    const { purse } = await connect('lace', extensions);
    const tokens = { [policy + name]: 5n, [policy]: 2n };
    expect(purse.coins.map(x => [x.ref.slice(65), x.tokens])).toEqual([['0', undefined], ['1', undefined], ['2', undefined], ['3', tokens], ['4', tokens]]);
  });
  // Real Lace 2.5.3 went on offering an output of an expired transaction for more
  // than 25 minutes, and it was the largest one. And wallets hide what they have
  // set aside, or believe to be spent.
  describe('what the chain says about the outputs of a wallet', () => {
    const ref = (i: number) => `${i.toString(16).padStart(4, '0').repeat(16)}#0`;
    const tada = (n: number) => BigInt(n) * 1_000_000n;
    const { payment } = bridge();
    const at = (i: number, amount: number, more: Partial<Coin> = {}): Coin => ({ ref: ref(i), address: payment, amount: tada(amount), ...more });
    // A data service like Koios: no row for what it has never seen.
    const chain = (there: Coin[], change: (x: Coin) => object = () => ({}), light: (x: Coin) => object = () => ({})) => {
      const asked: { addresses: string[][]; refs: string[][] } = { addresses: [], refs: [] };
      const row = (x: Coin) => ({
        tx_hash: x.ref.slice(0, 64), tx_index: 0, is_spent: false, value: String(x.amount), address: encodeBech32('addr_test', hexToBytes(x.address)), datum_hash: null,
      });
      const api = async (path: string, body: unknown) => {
        const { _addresses, _utxo_refs } = body as { _addresses: string[]; _utxo_refs: string[] };
        if (path.startsWith('address_utxos')) {
          asked.addresses.push(_addresses);
          const from = Number(new URLSearchParams(path.split('?')[1]).get('offset'));
          return there.map(x => ({ ...row(x), ...light(x) })).filter(x => _addresses.includes(x.address)).slice(from, from + 1000);
        }
        asked.refs.push(_utxo_refs);
        return there.filter(x => _utxo_refs.includes(x.ref)).map(x => ({
          ...row(x), reference_script: null, inline_datum: null,
          asset_list: Object.entries(x.tokens ?? {}).map(([unit, n]) => ({ policy_id: unit.slice(0, 56), asset_name: unit.slice(56), quantity: String(n) })), ...change(x),
        }));
      };
      const look = (wanted = 0, busy: string[] = []): Look => ({ unspent: a => unspentAt(api, a), read: r => readCoins(api, r), prove: async x => x, busy: new Map(busy.map(x => [x, slot + 900])), wanted: tada(wanted) });
      return { asked, look };
    };
    const offer = (...coins: Coin[]) => {
      const b = bridge();
      b.api.getUtxos.mockResolvedValue(coins.map(x => bytesToHex(encode([reference(x.ref), coinOutput(x)]))));
      return b;
    };
    const use = (b: ReturnType<typeof offer>, look: Look, keep?: string) => connect('lace', b.extensions, keep, 1, look);
    const refs = (x: { purse: { coins: Coin[] } }) => x.purse.coins.map(y => y.ref);
    it('counts: one that does not exist is never taken, and a hidden one is found', async () => {
      const [ghost, small, hidden] = [at(1, 900), at(2, 30), at(3, 700)];
      const { asked, look } = chain([small, hidden]);
      const session = await use(offer(ghost, small), look());
      expect(refs(session)).toEqual([hidden.ref, small.ref]);
      expect([...session.purse.hidden]).toEqual([hidden.ref]);
      expect(session.purse.gone).toBe(tada(900));
      // One question for the addresses, one for what lies next to the ADA.
      expect(asked).toEqual({ addresses: [[encodeBech32('addr_test', hexToBytes(payment))]], refs: [[small.ref, hidden.ref]] });
      // The same for one that was spent 27 minutes ago, as with real Lace.
      const old = chain([ghost, small], x => (x === ghost ? { is_spent: true } : {}), x => (x === ghost ? { is_spent: true } : {}));
      expect(refs(await use(offer(ghost, small), old.look()))).toEqual([small.ref]);
      // The wallet shows nothing real at all.
      expect(refs(await use(offer(ghost), look()))).toEqual([hidden.ref, small.ref]);
      expect(refs(await use(offer(), look()))).toEqual([hidden.ref, small.ref]);
    });
    it('is asked for every address of the wallet, used ones first of all', async () => {
      const own = (i: number) => `00${i.toString(16).padStart(2, '0').repeat(28)}${'33'.repeat(28)}`;
      const b = offer(at(1, 50));
      const far = { ...at(2, 700), address: own(9) };
      const { asked, look } = chain([at(1, 50), far]);
      const used = vi.fn(async () => [own(7), own(9), own(7), `00${'09'.repeat(28)}${'99'.repeat(28)}`, `70${'ab'.repeat(28)}`, 'nonsense']);
      const unused = vi.fn(async () => [own(8)]);
      Object.assign(b.api, { getUsedAddresses: used, getUnusedAddresses: unused });
      expect(refs(await use(b, look()))).toEqual([far.ref, ref(1)]);
      expect(asked.addresses.flat()).toEqual([payment, own(7), own(9)].map(a => encodeBech32('addr_test', hexToBytes(a))));
      expect(unused).not.toHaveBeenCalled();
      // A new wallet has no used ones. One that cannot answer is no obstacle.
      used.mockResolvedValue([]);
      expect((await use(b, look())).purse.own).toEqual([payment, own(8)]);
      used.mockRejectedValue(Error('unknown'));
      unused.mockRejectedValue(Error('unknown'));
      expect((await use(b, look())).purse.own).toEqual([payment]);
      // Many of them, in groups that the server and Koios take.
      used.mockResolvedValue(Array.from({ length: 200 }, (_, i) => own(i + 20 > 255 ? 255 : i + 20)));
      asked.addresses = [];
      await use(b, look());
      expect(ADDRESSES).toBe(MAX_ADDRESSES);
      expect(asked.addresses.map(x => x.length)).toEqual([40, 40, 40]);
      expect(asked.addresses.flat()).toContain(encodeBech32('addr_test', hexToBytes(payment)));
    });
    it('is asked in groups, and not for more than is needed', async () => {
      const many = Array.from({ length: 80 }, (_, i) => at(i + 1, 100 - i));
      const { asked, look } = chain(many);
      expect(OUTPUTS).toBe(MAX_OUTPUTS);
      const first = await use(offer(...many), look(50));
      expect(asked.refs.map(x => x.length)).toEqual([OUTPUTS]);
      // The smallest that can be the collateral is among them.
      expect(first.wallet).toMatchObject({ funds: { amount: tada(100) }, collateral: { amount: tada(21) } });
      asked.refs = [];
      const all = await use(offer(...many), look(5000));
      expect(asked.refs.map(x => x.length)).toEqual([OUTPUTS, OUTPUTS, OUTPUTS, OUTPUTS]);
      expect(new Set(asked.refs.flat()).size).toBe(4 * OUTPUTS);
      expect(all.purse.rest).toBe(many.filter(x => !refs(all).includes(x.ref)).reduce((n, x) => n + x.amount, 0n));
    });
    it('keeps what a stranger may have sent from deciding anything', async () => {
      const real = at(1, 500);
      // Thousands of small ones, in front.
      const dust = Array.from({ length: 6000 }, (_, i) => at(i + 10, 1));
      const { look } = chain([...dust, real]);
      const session = await use(offer(real), look());
      expect(session.purse.coins[0]).toEqual(real);
      // One that nobody can read does not stop the others.
      for (const bad of [{ asset_list: [{}] }, { asset_list: 5 }, { value: 'x' }, { address: 5 }, { asset_list: [{ policy_id: 'ab', asset_name: 'zz', quantity: '-1' }] }]) {
        const { look } = chain([at(2, 900), real], x => (x === real ? {} : bad));
        expect(refs(await use(offer(real), look()))).toEqual([real.ref]);
      }
      const { look: odd } = chain([at(2, 900), real], undefined, x => (x === real ? {} : { value: null }));
      expect(refs(await use(offer(real), odd()))).toEqual([real.ref]);
    });
    it('leaves out a datum, a script, a stranger’s address, and what the wallet knows differently', async () => {
      const [real, other] = [at(1, 30), at(2, 900)];
      // The wallet lists each as plain. Real Lace does so for one with a script.
      const cases: [object, object][] = [
        [{ datum_hash: 'aa' }, {}], [{}, { datum_hash: 'aa' }], [{}, { inline_datum: { bytes: '01' } }], [{}, { reference_script: { hash: 'aa' } }],
        [{ address: 'addr_test1other' }, {}], [{}, { address: encodeBech32('addr_test', hexToBytes(addr(9))) }], [{ is_spent: true }, {}], [{}, { is_spent: true }],
        [{}, { value: '5' }], [{}, { asset_list: [{ policy_id: 'ab'.repeat(28), asset_name: null, quantity: '1' }] }],
      ];
      for (const [light, full] of cases) {
        const { look } = chain([real, other], x => (x === other ? full : {}), x => (x === other ? light : {}));
        expect(refs(await use(offer(real, other), look())), JSON.stringify([light, full])).toEqual([real.ref]);
      }
      // A name that is missing is an empty name.
      const rich = at(2, 900, { tokens: { ['ab'.repeat(28)]: 1n } });
      const { look } = chain([real, rich], x => (x === rich ? { asset_list: [{ policy_id: 'ab'.repeat(28), asset_name: null, quantity: '1' }] } : {}));
      expect((await use(offer(real, rich), look())).purse.coins[0]).toEqual(rich);
    });
    it('has to be proven for what the wallet does not show', async () => {
      const [shown, silent] = [at(1, 30), at(2, 900)];
      const { look } = chain([shown, silent]);
      const prove = vi.fn(async (coins: Coin[]) => coins.filter(() => false));
      expect(refs(await use(offer(shown), { ...look(), prove }))).toEqual([shown.ref]);
      expect(prove).toHaveBeenCalledWith([silent]);
      // Nothing to prove when the wallet says the same.
      await use(offer(shown, silent), { ...look(), prove });
      expect(prove).toHaveBeenCalledTimes(1);
      // The wallet says that there is a datum, and the service forgot it.
      const b = offer(shown);
      const datum = new Map<bigint, unknown>([[0n, hexToBytes(payment)], [1n, silent.amount], [2n, [0n, hexToBytes('11'.repeat(32))]]]);
      b.api.getUtxos.mockResolvedValue([...(await b.api.getUtxos()), bytesToHex(encode([reference(silent.ref), datum as never]))]);
      expect(refs(await use(b, look()))).toEqual([shown.ref]);
    });
    it('is proven by the hash of the transaction that made it', async () => {
      const to = hexToBytes(payment);
      const bag = { ['ab'.repeat(28)]: 3n };
      const outs = [[to, 5n], coinOutput({ ref: '', address: payment, amount: 7n, tokens: bag }), new Map<bigint, unknown>([[0n, to], [1n, 9n], [2n, [0n, hexToBytes('11'.repeat(32))]]])];
      const body = encode(new Map<bigint, unknown>([[0n, set([reference(ref(1))])], [1n, outs], [2n, 1n], [16n, [to, 11n]]]) as never);
      const id = digest(body);
      const cbor = `84${bytesToHex(body)}a0f5f6`;
      const coin = (i: number, amount: bigint, more = {}): Coin => ({ ref: `${id}#${i}`, address: payment, amount, ...more });
      const good = [coin(0, 5n), coin(1, 7n, { tokens: bag }), coin(3, 11n)];
      const bad = [coin(0, 6n), coin(1, 7n), coin(1, 7n, { tokens: { ['ab'.repeat(28)]: 2n } }), coin(2, 9n), coin(0, 5n, { address: addr(3) }), coin(4, 5n), { ...coin(0, 5n), ref: ref(8) }];
      const asked: unknown[] = [];
      const api = (rows: unknown[]) => async (path: string, data: unknown) => {
        asked.push([path, data]);
        return rows;
      };
      expect(await proven(api([{ tx_hash: id, cbor }]), [...good, ...bad])).toEqual(good);
      expect(asked).toEqual([['tx_cbor', { _tx_hashes: [id, ref(8).slice(0, 64)] }]]);
      // Other bytes, or none.
      for (const rows of [[], [{ tx_hash: id, cbor: cbor.replace('05', '06') }], [{ tx_hash: id }], [null]]) expect(await proven(api(rows), good)).toEqual([]);
    });
    it('counts what lies next to a datum or a script, only to say why it is not used', async () => {
      const [real, script] = [at(1, 30), at(2, 900)];
      // Lace lists one with a script as if it were plain. Only the chain knows.
      const { look } = chain([real, script], x => (x === script ? { reference_script: { hash: 'aa' } } : {}));
      const session = await use(offer(real, script), look());
      expect(refs(session)).toEqual([real.ref]);
      expect(session.purse).toMatchObject({ bound: tada(900), gone: 0n });
      // One with a datum, by the wallet's own words, and nothing else.
      const b = offer();
      const datum = new Map<bigint, unknown>([[0n, hexToBytes(payment)], [1n, tada(500)], [2n, [0n, hexToBytes('11'.repeat(32))]]]);
      b.api.getUtxos.mockResolvedValue([bytesToHex(encode([reference(ref(3)), datum as never]))]);
      await expect(use(b, chain([]).look())).rejects.toThrow('Your wallet can spend 0 tADA here. Its 500 tADA does not count, because it lies in outputs with a datum or a script.');
    });
    it('explains when nothing is left', async () => {
      const only = at(1, 900);
      await expect(use(offer(only), chain([]).look())).rejects.toThrow('not to Preview');
      await expect(use(offer(), chain([]).look())).rejects.toThrow('There is no test ADA in this wallet');
      await expect(use(offer(only), chain([only]).look(0, [only.ref]))).rejects.toThrow(`at most until ${new Date(preprodMs(slot + 960)).toISOString().slice(11, 16)} UTC.`);
      expect((await use(offer(only, at(2, 20)), chain([only, at(2, 20)]).look(0, [only.ref]))).purse).toMatchObject({ busy: tada(900), coins: [{ ref: ref(2) }] });
    });
    it('does not loosen the rule for a second try', async () => {
      const all = [at(1, 900), at(2, 300), at(3, 200), at(4, 10)];
      const wallet = offer(...all);
      // The first try spent the third one. It is taken again, not a larger one.
      const again = await use(wallet, chain(all).look(), ref(3));
      expect(again.wallet.funds.ref).toBe(ref(3));
      expect(again.purse.keep).toBe(ref(3));
      // Also when the wallet still believes that it is spent.
      const late = offer(all[0], at(9, 199));
      expect((await use(late, chain(all).look(), ref(3))).wallet.funds.ref).toBe(ref(3));
      // Spent, unknown or different by now: no other one takes its place.
      const third = (x: Coin) => x.ref === ref(3);
      for (const lost of [chain(all.filter(x => !third(x))), chain(all, x => (third(x) ? { is_spent: true } : {})), chain(all, x => (third(x) ? { value: '1' } : {})), chain(all, undefined, x => (third(x) ? { value: '1' } : {}))])
        await expect(use(wallet, lost.look(), ref(3))).rejects.toThrow('that one may still count');
    });
    it('is compared with the wallet again right before and after the signature', async () => {
      const [shown, hidden] = [at(1, 30), at(2, 900)];
      const b = offer(shown);
      const { look } = chain([shown, hidden]);
      const session = await use(b, look());
      const same = { ...session, wallet: { ...session.wallet, funds: hidden, collateral: shown } };
      await expect(sameWallet(same)).resolves.toBeUndefined();
      // Another account: the address is not in this one.
      const elsewhere = { ...same, wallet: { ...same.wallet, funds: { ...hidden, address: addr(9) } } };
      await expect(sameWallet(elsewhere)).rejects.toThrow('changed');
      // What it showed at the review has to stay.
      b.api.getUtxos.mockResolvedValue([]);
      await expect(sameWallet(same)).rejects.toThrow('changed');
    });
  });
  it('knows which outputs are promised to another circle', async () => {
    const store = window.localStorage;
    const [a, b2, d] = ['0a', '0b', '0c'].map(x => `${x.repeat(32)}#0`);
    const p = { txId: 'aa'.repeat(32), ttl: slot + 100 };
    store.setItem(pendingKey('other'), JSON.stringify({ ...p, funds: a, more: [b2] }));
    store.setItem(pendingKey('mine'), JSON.stringify({ ...p, funds: d }));
    store.setItem(pendingKey('broken'), 'x');
    store.setItem('something', 'else');
    expect(taken(store, 'mine', slot)).toEqual({ busy: new Map([[a, p.ttl], [b2, p.ttl]]), again: new Set() });
    expect([...taken(store, 'other', slot).busy.keys()]).toEqual([d]);
    // Expired: it can no longer confirm.
    expect(taken(store, 'mine', slot + 100).busy.size).toBe(0);
    // Lost, says the chain: free again, until a rollback says otherwise.
    const [spends, faster] = ['0d', '0e'].map(x => ({ hash: x.repeat(32), ref: `${x.repeat(32)}#0` }));
    store.setItem(pendingKey('other'), JSON.stringify({ ...p, funds: a, more: [b2], spends: spends.ref }));
    expect(reconcilePending(store, 'other', [spends, faster], slot, false).pending).toMatchObject({ funds: a, lost: true });
    expect(taken(store, 'mine', slot)).toEqual({ busy: new Map(), again: new Set([a]) });
    expect(reconcilePending(store, 'other', [spends], slot, false).pending?.lost).toBeUndefined();
    expect([...taken(store, 'mine', slot).busy.keys()]).toEqual([a, b2]);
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
      expect(session.purse.coins.map(x => x.amount)).toEqual(own.map(x => x[1]));
    });
    it('leaves out an output with the staking part of someone else', async () => {
      // More than the own ones, so it would be taken first and decide where the
      // pledge is paid back.
      const gift: [string, bigint] = [at(1, 'dd'.repeat(28)), 401_000_000n];
      const { wallet, purse } = await connect('eternl', with_(at(1, mine), gift, [at(1, mine), 400_000_000n], [at(2, mine), 10_000_000n]));
      expect(wallet.funds.address).toBe(at(1, mine));
      expect(purse.coins.map(x => x.amount)).toEqual([400_000_000n, 10_000_000n]);
      expect(purse).toMatchObject({ own: [at(1, mine), at(2, mine)], left: 401_000_000n });
    });
    it('takes an address of the wallet that has no staking part', async () => {
      const plain = `60${'01'.repeat(28)}`;
      const { wallet } = await connect('lace', with_(at(1, mine), [plain, 500_000_000n], [at(1, mine), 10_000_000n]));
      expect([wallet.funds.address, wallet.collateral.address]).toEqual([plain, at(1, mine)]);
    });
    it('says so, with the amount, when everything is under another staking key', async () => {
      const second = at(9, '99'.repeat(28));
      await expect(connect('eternl', with_(at(1, mine), [second, 500_000_000n], [second, 10_000_000n]))).rejects.toThrow(
        'Your wallet can spend 0 tADA here. Its 510 tADA is under another staking key than your wallet’s current address.',
      );
      // How much is missing otherwise: coins.test.ts.
      expect((await connect('eternl', with_(at(1, mine), [second, 500_000_000n], [at(1, mine), 50_000_000n]))).purse.left).toBe(500_000_000n);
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
