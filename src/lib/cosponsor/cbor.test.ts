// The ledger accepts numbers, lengths and tags in any width. The SDK does not.
// So everything from the chain goes through cbor.ts, on the site and in the
// recovery kit. A campaign stays readable however a contributor writes a pledge.
import { CBOR, Data } from '@evolution-sdk/evolution';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sources } from '../../../scripts/cosponsor/independent.mjs';
import { bytesToHex as hex, hexToBytes as bytes } from '../crypto/hex.js';
import { addr, c, cutoffSlot, ledger, params, pledge, readySlot, s, slot, target, wallet } from './__tests__/example.js';
import { build } from './builder.js';
import { datum, digest, keyOf, locked, preprodMs, readDatum, type State } from './campaign.js';
import { bodyOf, decode, shortest } from './cbor.js';
import { ending, event, readChain, submissionTtl, type Koios } from './chain.js';
import { coinOut, stateOutput, verdict, wallet as signer } from './contract/helpers.js';
import { readListing } from './listing.js';
import { listing } from './wallet.js';

const WIDTHS = [1, 2, 4, 8];
const head = (major: number, n: number, width: number) =>
  ((major << 5) | (24 + Math.log2(width))).toString(16).padStart(2, '0') + n.toString(16).padStart(2 * width, '0');
// Writes every head of an item in one width, wherever that is possible.
function widen(raw: string, width: number): string {
  const b = bytes(raw);
  const item = (at: number): [string, number] => {
    const major = b[at] >> 5;
    const info = b[at] & 31;
    if (major === 7) return [hex(b.subarray(at, at + 1)), at + 1];
    const own = info < 24 ? 0 : 1 << (info - 24);
    let n = info < 24 ? info : 0;
    for (let i = 1; i <= own; i++) n = n * 256 + b[at + i];
    let next = at + 1 + own;
    let out = own > width ? hex(b.subarray(at, next)) : head(major, n, width);
    if (info === 31) out = hex(b.subarray(at, ++at));
    if (info === 31) next = at;
    if (major === 2 || major === 3) return [out + hex(b.subarray(next, next + n)), next + n];
    if (major < 2) return [out, next];
    const add = () => {
      const [text, end] = item(next);
      out += text;
      next = end;
    };
    if (info === 31) {
      while (b[next] !== 0xff) add();
      return [`${out}ff`, next + 1];
    }
    for (let i = 0; i < (major === 4 ? n : major === 5 ? 2 * n : 1); i++) add();
    return [out, next];
  };
  return item(0)[0];
}
const plain = (x: unknown) => JSON.stringify(x, (_, v) => (typeof v === 'bigint' ? `${v}n` : v instanceof Map ? [...v] : v instanceof Uint8Array ? hex(v) : v));
// An odd copy of a transaction: the body, and the state inside it. Not the
// evaluator's part, so the contract sees the same transaction.
function odd(raw: string, state: State, width: number) {
  const body = bodyOf(bytes(raw));
  const inner = hex(datum(state));
  const wide = widen(inner, width);
  const from = `d818${hex(CBOR.toCBORBytes(bytes(inner)))}`;
  const to = `d818${hex(CBOR.toCBORBytes(bytes(wide)))}`;
  expect(hex(body)).toContain(from);
  const changed = widen(hex(body).replace(from, to), width);
  return { cbor: `84${changed}${raw.slice(2 + 2 * body.length)}`, hash: digest(bytes(changed)) };
}

afterEach(() => void vi.restoreAllMocks());

describe('every way to write CBOR that the ledger takes', () => {
  it.each(WIDTHS)('reads heads of %i extra bytes', width => {
    const text = hex(new TextEncoder().encode('ada'));
    for (const [major, n, rest, short] of [
      [0, 7, '', '07'],
      [1, 7, '', '27'],
      [2, 3, 'abcdef', '43abcdef'],
      [3, 3, text, `63${text}`],
      [4, 2, '0102', '820102'],
      [5, 1, '0102', 'a10102'],
      [6, 121, '80', 'd87980'],
      [6, 2, '4105', 'c24105'],
    ] as const) {
      const wide = head(major, n, width) + rest;
      expect(hex(shortest(bytes(wide))), wide).toBe(short);
      expect(plain(decode(bytes(wide))), wide).toBe(plain(CBOR.fromCBORHex(short)));
    }
    expect(plain(decode(bytes(widen('d901028201a10203', width))))).toBe(plain(CBOR.fromCBORHex('d901028201a10203')));
  });
  it('keeps the largest numbers, and what has no shorter form', () => {
    for (const same of ['1bffffffffffffffff', '3bffffffffffffffff', '1a00010000', '190100', '1818', 'f5', 'f4', 'f6', 'f93c00', 'c249010000000000000000'])
      expect(hex(shortest(bytes(same)))).toBe(same);
    expect(decode(bytes('1bffffffffffffffff'))).toBe(2n ** 64n - 1n);
  });
  it('reads open byte strings, texts, lists and maps, with pieces of any width', () => {
    expect(decode(bytes('5f41ab5b0000000000000001cdff'))).toEqual(bytes('abcd'));
    expect(decode(bytes('7f61617b000000000000000162ff'))).toBe('ab');
    expect(decode(bytes('9f019b0000000000000001029f03ffff'))).toEqual([1n, [2n], [3n]]);
    expect(decode(bytes('bf1b0000000000000001da00000102 9fffff'.replace(' ', '')))).toEqual(new Map([[1n, { _tag: 'Tag', tag: 258, value: [] }]]));
    expect(decode(bytes('5fff'))).toEqual(new Uint8Array());
  });
  it('refuses what is not CBOR, or ends too early', () => {
    for (const bad of [
      '', '1c', '1d', '1e', '3c', '5c', '7d', '9e', 'bc', 'dc', 'fc', // reserved
      '1f', '3f', 'df01', 'ff', // open numbers and tags, a lone break
      '18', '1b00', '42ab', '5b00000000000000', '5b0000000000000002ab', '820 1'.replace(' ', ''), 'a101', 'd879', // cut off
      '5bffffffffffffffff', '9bffffffffffffffff', 'bb8000000000000001', // longer than anything
      '5f5f41abffff', '5f6161ff', '7f4161ff', '5f01ff', '5f41ab', '9f01', 'bf01ff', '9fc1ff', '82ff01', // broken open items
      '0101', '8000', // something behind it
    ])
      expect(() => decode(bytes(bad)), bad).toThrow();
  });
  it('does not overflow on deep or long input', () => {
    expect(hex(shortest(bytes(`${'81'.repeat(16000)}01`)))).toHaveLength(32002);
    expect(() => shortest(bytes('9f'.repeat(16000)))).toThrow('Invalid CBOR.');
  });
});

describe('a campaign with odd transactions', () => {
  function lifecycle() {
    const l = ledger();
    l.next({ kind: 'create' });
    l.next(pledge(1, 400_000_000n));
    l.next(pledge(2, target - 400_000_000n));
    l.h.slot = cutoffSlot - 1;
    l.next({ kind: 'submit' });
    l.h.slot = readySlot;
    l.h.rewards = target;
    l.next({ kind: 'collect-return' });
    l.h.rewards = 0n;
    l.next({ kind: 'claim', keys: [keyOf(addr(1))] });
    return l;
  }
  it.each(WIDTHS)('reads each step as before, with heads of %i bytes', width => {
    for (const tx of lifecycle().txs) {
      const o = odd(tx.unsigned, tx.next, width);
      expect(o.hash).not.toBe(tx.txId);
      const [was, is] = [event(c, tx.txId, tx.unsigned), event(c, o.hash, o.cbor)];
      // `outs` holds the datum as it was written. Payouts are read from the rest.
      const same = (x: typeof was) => plain({ ...x, ref: '', hash: '', outs: x.outs.slice(1) });
      expect(same(is)).toBe(same(was));
      expect(is.ref).toBe(`${o.hash}#0`);
      expect(submissionTtl(o.cbor)).toBe(tx.ttl);
      // The hash covers the bytes on the chain, not what they mean.
      expect(() => event(c, tx.txId, o.cbor)).toThrow('hash mismatch');
      expect(() => event(c, o.hash, tx.unsigned)).toThrow('hash mismatch');
    }
  });
  it.each(WIDTHS)('the contract takes such a pledge, and the page reads the campaign: %i bytes', async width => {
    vi.spyOn(Date, 'now').mockReturnValue(preprodMs(slot));
    const l = ledger();
    l.next({ kind: 'create' });
    l.next(pledge(1, 400_000_000n));
    const before = l.context().current!;
    const tx = l.next(pledge(2, 10_000_000n));
    const o = odd(tx.unsigned, tx.next, width);
    const spent = [
      coinOut({ ...signer.funds, ref: `${l.txs[1].txId}#1`, amount: l.txs[1].changeAmount }),
      coinOut(signer.collateral),
      [before.ref, stateOutput(c, before.state)] as [string, CBOR.CBOR],
    ];
    expect(verdict(o.cbor, spent)).toBe('ACCEPTED 1');
    const api: Koios = async (path, body) => {
      if (path === 'tx_cbor')
        return [...((await l.api(path, body)) as object[]), { tx_hash: o.hash, cbor: o.cbor }];
      return JSON.parse(JSON.stringify(await l.api(path, body)).replaceAll(tx.txId, o.hash));
    };
    const view = await readChain(c, api);
    expect(view.current.ref).toBe(`${o.hash}#0`);
    expect(view.history.at(-1)!.credited).toEqual([{ address: addr(2), amount: '10000000' }]);
  });
  it('reads an odd closing and an odd opening with its label', () => {
    const l = ledger();
    const opening = build(c, l.context(), wallet, { kind: 'create', title: 'A title' });
    l.next({ kind: 'create' });
    l.h.slot = cutoffSlot;
    const closing = l.next({ kind: 'close' });
    for (const width of WIDTHS) {
      const wide = (raw: string) => {
        const body = bodyOf(bytes(raw));
        const changed = widen(hex(body), width);
        return [digest(bytes(changed)), `84${changed}${raw.slice(2 + 2 * body.length)}`] as const;
      };
      expect(ending(c, ...wide(closing.unsigned))?.returned).toBe('33000000');
      expect(readListing(...wide(opening.unsigned))).toMatchObject({ id: c.id, title: 'A title' });
    }
  });
  it('reads an odd datum, and still refuses a wrong one', () => {
    const { next } = lifecycle().txs[2];
    for (const width of WIDTHS) expect(readDatum(bytes(widen(hex(datum(next)), width)), s)).toEqual(next);
    // Constructors can also be written as tag 102, and numbers as bignums.
    const raw = hex(datum(next));
    const amount = CBOR.toCBORHex(next.credits[0].amount);
    expect(raw).toContain(amount);
    expect(readDatum(bytes(raw.replace(amount, `da00000002 5b0000000000000008${next.credits[0].amount.toString(16).padStart(16, '0')}`.replace(' ', ''))), s)).toEqual(next);
    const short = { ...next, credits: [{ ...next.credits[0], amount: 1n }] };
    for (const width of WIDTHS) expect(() => readDatum(bytes(widen(hex(datum(short)), width)), s)).toThrow('Invalid credit value');
    expect(() => readDatum(bytes(`${raw}00`), s)).toThrow();
    expect(Data.fromCBORBytes(shortest(bytes(widen(raw, 8))))).toEqual(Data.fromCBORBytes(bytes(raw)));
  });
  it('the recovery kit reads it from a node', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(preprodMs(slot));
    const { next, txId } = lifecycle().txs[1];
    const answers: Record<string, unknown> = {
      'queryNetwork/genesisConfiguration': { networkMagic: 1, network: 'testnet' },
      'queryLedgerState/tip': { slot },
      'queryLedgerState/epoch': params.epoch_no,
      'queryLedgerState/protocolParameters': {
        governanceActionDeposit: { ada: { lovelace: Number(params.gov_action_deposit) } },
        governanceActionLifetime: params.gov_action_lifetime,
        stakeCredentialDeposit: { ada: { lovelace: Number(params.key_deposit) } },
        minFeeCoefficient: params.min_fee_a, minFeeConstant: { ada: { lovelace: params.min_fee_b } },
        maxTransactionSize: { bytes: params.max_tx_size }, minUtxoDepositCoefficient: Number(params.coins_per_utxo_size),
        scriptExecutionPrices: { memory: '577/10000', cpu: '721/10000000' }, collateralPercentage: params.collateral_percent,
        maxExecutionUnitsPerTransaction: { memory: params.max_tx_ex_mem, cpu: params.max_tx_ex_steps },
        plutusCostModels: { 'plutus:v3': params.cost_models.PlutusV3 },
      },
      'queryLedgerState/rewardAccountSummaries': [],
    };
    for (const width of WIDTHS) {
      answers['queryLedgerState/utxo'] = [{
        transaction: { id: txId }, index: 0, address: c.address,
        value: { ada: { lovelace: Number(locked(s, next)) }, [c.id]: { '': 1 } }, datum: widen(hex(datum(next)), width),
      }];
      vi.stubGlobal('fetch', async (_: unknown, init: { body: string }) => Response.json({ result: answers[JSON.parse(init.body).method] }));
      const found = await sources({ kupo: 'http://127.0.0.1:1442', ogmios: 'http://127.0.0.1:1337', socket: undefined }).inspect(c);
      vi.unstubAllGlobals();
      expect(found.current.state).toEqual(next);
    }
  });
});

it('one odd output that a stranger sent does not lock anyone out of a wallet', () => {
  const [ref, out] = [`825820${'ab'.repeat(32)}00`, `8258390${addr(1).slice(1)}1a00989680`];
  const good = `82${ref}${out}`;
  const seen = { ref: `${'ab'.repeat(32)}#0`, address: addr(1), amount: 10_000_000n };
  expect(listing(good)?.coin).toEqual(seen);
  for (const width of WIDTHS) expect(listing(widen(good, width))?.coin).toEqual(seen);
  expect(listing('8258')).toBeNull();
});
