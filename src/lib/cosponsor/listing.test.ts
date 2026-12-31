import { CBOR } from '@evolution-sdk/evolution';
import { describe, expect, it } from 'vitest';
import { bytesToHex as hex, hexToBytes as bytes } from '../crypto/hex.js';
import { LISTED_FROM, MAX_LISTED } from '../../../server/proxy.js';
import { addr, c, cutoffSlot, ledger, metadata, opener, params, pledge, s, slot, url, wallet } from './__tests__/example.js';
import { build, stateOutput } from './builder.js';
import recorded from './__tests__/preprod-0.2.0.json';
import { campaign, campaignId, digest, encode, type Action, type Campaign, type State } from './campaign.js';
import { event, freeze, type Koios } from './chain.js';
import { LIST_LABEL, LIST_MAX, LIST_PAGES, findOpening, listOpen, listingData, readListing } from './listing.js';

const create: Action = { kind: 'create', title: 'Should delegates explain every vote?' };
const opening = (x: Campaign = c, w = wallet, action: Action = create) =>
  build(x, { params, slot, registered: false, rewards: 0n }, w, action);
// Another transaction with a label of the attacker's choice.
const relabel = (raw: string, note: CBOR.CBOR, edit: (b: Map<bigint, CBOR.CBOR>) => void = () => {}) => {
  const tx = CBOR.fromCBORHex(raw) as [Map<bigint, CBOR.CBOR>, CBOR.CBOR, boolean, CBOR.CBOR];
  tx[0].set(7n, bytes(digest(encode(note))));
  edit(tx[0]);
  tx[3] = note;
  return { txId: digest(encode(tx[0])), unsigned: hex(encode(tx)) };
};

describe('the public label of an opening', () => {
  it('gives back the campaign and the title, also from a block of the next era', () => {
    const tx = opening();
    expect(readListing(tx.txId, tx.unsigned)).toEqual({ s, id: c.id, title: 'Should delegates explain every vote?' });
    const [body, witness, valid, note] = CBOR.fromCBORHex(tx.unsigned) as CBOR.CBOR[];
    expect(readListing(tx.txId, hex(encode([body, witness, note, valid])))?.id).toBe(c.id);
    // Same campaign with and without the label. It costs a few cents of test ADA.
    const plain = opening(c, wallet, { kind: 'create' });
    expect(event(c, tx.txId, tx.unsigned).state).toEqual(event(c, plain.txId, plain.unsigned).state);
    expect(tx.fee - plain.fee).toBeLessThan(60_000n);
    expect(readListing(plain.txId, plain.unsigned)).toBeNull();
  });
  it('keeps every piece within the 64 bytes the ledger allows', () => {
    const title = 'ガバナンス'.repeat(16);
    const label = listingData(s, title).get(LIST_LABEL)!;
    for (const part of [...label.values()].flat()) expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(64);
    const tx = opening(c, wallet, { kind: 'create', title });
    expect(readListing(tx.txId, tx.unsigned)?.title).toBe(title);
  });
  it('ignores a label that is not in the opening itself', () => {
    const tx = opening();
    const lie = listingData(s, 'Another title');
    // The seed is spent once. Any other transaction has other inputs.
    const other = relabel(tx.unsigned, lie, b => b.set(0n, (ledgerInputs('34'.repeat(32)))));
    expect(readListing(other.txId, other.unsigned)).toBeNull();
    const unminted = relabel(tx.unsigned, lie, b => b.delete(9n));
    expect(readListing(unminted.txId, unminted.unsigned)).toBeNull();
    // A server that swaps the label, or the whole transaction.
    const swapped = CBOR.fromCBORHex(tx.unsigned) as CBOR.CBOR[];
    swapped[3] = lie;
    expect(readListing(tx.txId, hex(encode(swapped)))).toBeNull();
    expect(readListing('ab'.repeat(32), tx.unsigned)).toBeNull();
  });
  it('ignores broken labels and titles that hide something', () => {
    const tx = opening();
    const label = (campaign: CBOR.CBOR, title: CBOR.CBOR) => new Map([[LIST_LABEL, new Map([['campaign', campaign], ['title', title]])]]) as CBOR.CBOR;
    const good = JSON.stringify(s);
    for (const note of [
      new Map(), new Map([[LIST_LABEL, 5n]]), label('{', 'A'), label(good, 5n), label(good, ''), label(good, ' A'), label(good, 'A\u202eB'), label(good, 'A\nB'),
      label(good, 'x'.repeat(81)), label(JSON.stringify({ ...s, target: '2000000000' }), 'A'), label(JSON.stringify({ ...s, more: 1 }), 'A'), label('null', 'A'),
    ]) {
      const x = relabel(tx.unsigned, note as CBOR.CBOR);
      expect(readListing(x.txId, x.unsigned)).toBeNull();
    }
  });
});
const ledgerInputs = (id: string) => (CBOR.fromCBORHex(`d9010281825820${id}00`));

describe('the ID of a campaign without applying the parameter', () => {
  it('is the one of the real script, for both versions and any settings', () => {
    const made = Array.from({ length: 12 }, (_, i) =>
      freeze(params, `${(i * 17 + 1).toString(16).padStart(2, '0').repeat(32)}#${i * i * 9}`, 'x'.repeat(1 + i * 12), `ipfs://b${'a2'.repeat(9 + i * 4)}`, `${metadata}${i}`, cutoffSlot + i, i % 3 ? addr(i) : `60${'ab'.repeat(28)}`, i % 2 ? undefined : 'cd'.repeat(16)),
    );
    for (const x of [...made, campaign(recorded.campaigns.a.snapshot), campaign(recorded.campaigns.b.snapshot)]) expect(campaignId(x.s)).toBe(x.id);
    expect(() => campaignId({ ...s, target: '1' })).toThrow();
    expect(() => campaignId({ ...s, cutoffMs: s.cutoffMs + 1 })).toThrow();
  });
  it('is quick enough for a full list', () => {
    const tx = opening();
    readListing(tx.txId, tx.unsigned);
    const started = performance.now();
    for (let i = 0; i < LIST_MAX; i++) expect(readListing(tx.txId, tx.unsigned)).not.toBeNull();
    expect(performance.now() - started).toBeLessThan(3000);
  });
});

describe('a campaign by its ID alone', () => {
  const real = opening();
  // Pledges came after it, and the service names the newest first.
  const later = Array.from({ length: 60 }, (_, i) => ({ tx_hash: digest(encode(BigInt(i))), cbor: '84a0a0f5f6' }));
  const source = (rows: { tx_hash: string; cbor: string }[], asked: string[] = []): Koios => async (path, body) => {
    asked.push(path);
    if (path.startsWith('asset_txs')) return rows.map(x => ({ tx_hash: x.tx_hash }));
    return rows.filter(x => (body as { _tx_hashes: string[] })._tx_hashes.includes(x.tx_hash));
  };
  const row = { tx_hash: real.txId, cbor: real.unsigned };
  it('is found with two questions, as the oldest one or close to it', async () => {
    for (const rows of [[row], [...later, row], [...later, row, ...later.slice(0, 20).map(x => ({ ...x, tx_hash: digest(encode(x.tx_hash)) }))]]) {
      const asked: string[] = [];
      expect((await findOpening(source(rows, asked), c.id))?.s).toEqual(s);
      expect(asked).toEqual([`asset_txs?_asset_policy=${c.id}&_asset_name=&_history=true&limit=1000&offset=0`, 'tx_cbor']);
    }
  });
  it('costs two questions at most, however many transactions somebody makes up', async () => {
    const junk = Array.from({ length: 1000 }, (_, i) => ({ tx_hash: digest(encode(BigInt(i))), cbor: '84a0a0f5f6' }));
    // A full page is no history of a campaign. The next page is never read.
    for (const [rows, questions] of [[junk, 1], [[...junk.slice(1), row], 1], [junk.slice(1), 2], [[row, ...junk.slice(2)], 2]] as const) {
      const asked: string[] = [];
      const batches: number[] = [];
      const api = source([...rows], asked);
      const counted: Koios = (path, body) => {
        if (path === 'tx_cbor') batches.push((body as { _tx_hashes: string[] })._tx_hashes.length);
        return api(path, body);
      };
      expect(await findOpening(counted, c.id)).toBeNull();
      expect(asked).toHaveLength(questions);
      for (const n of batches) expect(n).toBeLessThanOrEqual(25);
    }
    // The longest history a real one can have: 100 people, each paid once.
    const asked: string[] = [];
    expect((await findOpening(source([...junk.slice(0, 220), row], asked), c.id))?.id).toBe(c.id);
    expect(asked).toHaveLength(2);
  });
  it('is never another one, whatever the service answers', async () => {
    // The opening of this campaign, handed out for the ID of another.
    expect(await findOpening(source([row]), 'ab'.repeat(28))).toBeNull();
    expect(await findOpening(source([{ ...row, tx_hash: later[0].tx_hash }]), c.id)).toBeNull();
    // More than was asked for.
    const generous: Koios = async path => (path.startsWith('asset_txs') ? [{ tx_hash: later[0].tx_hash }] : [row]);
    expect(await findOpening(generous, c.id)).toBeNull();
    expect(await findOpening(source([]), c.id)).toBeNull();
  });
  it('without the public label is not found', async () => {
    const bare = opening(c, wallet, { kind: 'create' });
    expect(await findOpening(source([{ tx_hash: bare.txId, cbor: bare.unsigned }]), c.id)).toBeNull();
  });
});

describe('open campaigns for the front page', () => {
  const second = freeze(params, `${'56'.repeat(32)}#3`, 'test', url, metadata, cutoffSlot, opener);
  const two = [
    { x: c, tx: opening() },
    { x: second, tx: opening(second, { ...wallet, funds: { ...wallet.funds, ref: `${'56'.repeat(32)}#3` } }, { kind: 'create', title: 'Second' }) },
  ];
  const pledged = (n: number) => { const l = ledger(); l.next(create); for (let i = 1; i <= n; i++) l.next(pledge(i, 200_000_000n)); return l.context().current!.state; };
  const utxo = (x: Campaign, state: State, more = {}) => {
    const out = stateOutput(x, state) as Map<bigint, CBOR.CBOR>;
    const value = (out.get(1n) as [bigint])[0];
    const datum = (out.get(2n) as [bigint, { value: Uint8Array }])[1].value;
    return { address: x.address, value: String(value), is_spent: false, asset_list: [{ policy_id: x.id }], inline_datum: { bytes: hex(datum) }, ...more };
  };
  const api = (states: unknown[], asked: string[] = []): Koios => async path => {
    asked.push(path);
    if (path.startsWith('tx_by_metalabel')) return two.map(t => ({ tx_hash: t.tx.txId, absolute_slot: slot }));
    if (path === 'tx_cbor') return two.map(t => ({ tx_hash: t.tx.txId, cbor: t.tx.unsigned }));
    if (path === 'asset_utxos') return states;
    throw Error(path);
  };
  it('lists what takes pledges, with the amount and the number of people', async () => {
    const asked: string[] = [];
    const list = await listOpen(api([utxo(c, pledged(2)), utxo(second, pledged(0))], asked), slot);
    expect(list.map(x => [x.id, x.title, x.pledged, x.people])).toEqual([
      [c.id, 'Should delegates explain every vote?', 400_000_000n, 2],
      [second.id, 'Second', 0n, 0],
    ]);
    expect(list[0].snapshot).toEqual(s);
    // Three requests, however many people pledged.
    expect(asked).toHaveLength(3);
    expect(LIST_MAX).toBe(MAX_LISTED);
    expect(LISTED_FROM.map(x => x ?? 0)).toEqual(Array.from({ length: LIST_PAGES }, (_, i) => i * LIST_MAX));
  });
  it('looks behind a flood of labels, up to a limit', async () => {
    const real = { tx_hash: two[0].tx.txId, cbor: two[0].tx.unsigned };
    const behind = async (junk: number) => {
      const all = [...Array.from({ length: junk }, (_, i) => ({ tx_hash: digest(encode(BigInt(i))), cbor: '84a0a0f5f6' })), real];
      const asked: string[] = [];
      const source: Koios = async (path, body) => {
        asked.push(path);
        if (path === 'asset_utxos') return [utxo(c, pledged(1))];
        if (path === 'tx_cbor') return all.filter(x => (body as { _tx_hashes: string[] })._tx_hashes.includes(x.tx_hash));
        const q = new URLSearchParams(path.split('?')[1]);
        const from = Number(q.get('offset') ?? 0);
        return all.slice(from, from + Number(q.get('limit')));
      };
      const list = await listOpen(source, slot);
      return [list.length, asked.filter(x => x.startsWith('tx_by_metalabel')).length];
    };
    expect(await behind(0)).toEqual([1, 1]);
    // The first page is full, so the other four are asked for at once.
    expect(await behind(LIST_MAX)).toEqual([1, LIST_PAGES]);
    expect(await behind(LIST_MAX * LIST_PAGES - 1)).toEqual([1, LIST_PAGES]);
    expect(await behind(LIST_MAX * LIST_PAGES)).toEqual([0, LIST_PAGES]);
  });
  it('takes no more of a page than it asked for', async () => {
    const asked: string[] = [];
    const greedy: Koios = async (path, body) => {
      asked.push(path);
      if (path.startsWith('tx_by_metalabel')) return Array.from({ length: 6_000 }, (_, i) => ({ tx_hash: digest(encode(BigInt(asked.length * 10_000 + i))) }));
      expect((body as { _tx_hashes: string[] })._tx_hashes.length).toBeLessThanOrEqual(25);
      return [];
    };
    expect(await listOpen(greedy, slot)).toEqual([]);
    // Five pages, and their transactions in tens of 25.
    expect(asked).toHaveLength(LIST_PAGES + (LIST_PAGES * LIST_MAX) / 25);
  });
  it('leaves out what is over, missing or does not add up', async () => {
    const full: State = { ...pledged(2), stage: 'Submitted', integrity: '21'.repeat(32) };
    const wrong = [
      [], [utxo(c, full)], [utxo(c, pledged(1), { value: '1' })], [utxo(c, pledged(1), { address: addr(3) })], [utxo(c, pledged(1), { is_spent: true })],
      [utxo(c, pledged(1), { inline_datum: null })], [utxo(c, pledged(1), { inline_datum: { bytes: 'zz' } })], [utxo(c, pledged(1), { asset_list: [] })],
    ];
    for (const states of wrong) expect(await listOpen(api(states), slot)).toEqual([]);
    expect(await listOpen(api([utxo(c, pledged(1))]), cutoffSlot)).toEqual([]);
  });
});
