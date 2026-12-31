// The public label on the opening of a campaign, so that a site can find open
// campaigns without a database. It carries the frozen snapshot and the title.
// The contract never sees it. Everything read back is recomputed here.
import { z } from 'zod';
import { bytesToHex as hex, hexToBytes as bytes } from '../crypto/hex.js';
import {
  FUNDING_EPOCHS, HASH, campaignId, check, digest, encode, epochOf, epochStart, locked, lovelace, readDatum, snapshotSchema, total, type Snapshot,
} from './campaign.js';
import { bodyOf, decode } from './cbor.js';
import { encodeBech32 } from '../crypto/bech32.js';
import { pieces } from './name.js';
import type { Koios } from './chain.js';

// From the range CIP-10 leaves for private use, next to the one for names.
export const LIST_LABEL = 100_101n;
// Labelled transactions are read in pages, newest first. Everyone can write the
// label into a transaction of their own, for the price of a fee. More pages make
// it more expensive to push real campaigns out of the list.
export const LIST_MAX = 50;
export const LIST_PAGES = 5;
const TITLE_MAX = 80;

export const listingData = (s: Snapshot, title: string) =>
  new Map([[LIST_LABEL, new Map([['campaign', pieces(JSON.stringify(s))], ['title', pieces(title)]])]]);

const joined = (value: unknown) => {
  const parts = Array.isArray(value) ? value : [value];
  check(parts.length <= 64 && parts.every(x => typeof x === 'string'), 'Invalid label.');
  return parts.join('');
};
export type Listing = { s: Snapshot; id: string; title: string };
// Null unless this is the transaction that opened the campaign. It spends the
// seed, which the ledger allows once, so nobody else can put another title on a
// campaign or list it a second time.
export function readListing(hash: string, raw: string): Listing | null {
  try {
    const original = bodyOf(bytes(raw));
    check(digest(original) === hash, 'Wrong transaction.');
    const body = decode(original) as Map<bigint, unknown>;
    const parts = decode(bytes(raw)) as unknown[];
    // The note is the third part in blocks of the next era. See chain.ts.
    const note = parts.slice(2).find(x => x instanceof Map) as Map<bigint, Map<string, unknown>> | undefined;
    const noted = body.get(7n);
    check(note && noted instanceof Uint8Array && digest(encode(note as never)) === hex(noted), 'No label.');
    const label = note.get(LIST_LABEL);
    const s = snapshotSchema.parse(JSON.parse(joined(label?.get('campaign'))));
    const title = joined(label?.get('title'));
    check([...title].length <= TITLE_MAX && title.trim() === title && title && !/[\p{C}\p{Zl}\p{Zp}]/u.test(title), 'Invalid title.');
    const inputs = body.get(0n) as { value?: [Uint8Array, bigint][] } & [Uint8Array, bigint][];
    check((inputs.value ?? inputs).some(([tx, i]) => `${hex(tx)}#${i}` === s.seed), 'Not the opening.');
    const id = campaignId(s);
    const minted = body.get(9n) as Map<Uint8Array, Map<Uint8Array, bigint>> | undefined;
    check(minted?.size === 1 && [...minted].every(([policy, x]) => hex(policy) === id && [...x.values()][0] === 1n), 'Not the opening.');
    return { s, id, title };
  } catch {
    return null;
  }
}

// The opening of one campaign, by its ID alone, in every state. The ID is the hash
// of the contract with these settings in it. So whatever a service answers, this
// is that campaign or none. Null when nothing was found, or it carries no label.
// Two questions at most, whatever stands there: anybody can invent such an ID.
export async function findOpening(api: Koios, id: string): Promise<Listing | null> {
  const rows = rowsOf.parse(await api(`asset_txs?_asset_policy=${id}&_asset_name=&_history=true&limit=1000&offset=0`)).map(x => x.tx_hash);
  // No campaign has that many steps: at most 100 people, and each is paid once.
  if (!rows.length || rows.length >= 1000) return null;
  // Koios names the newest first, so the opening is the last one. The others are
  // there for a service that mixes up what came in the same block.
  const oldest = [...new Set(rows)].slice(-25);
  const found = z.array(z.object({ tx_hash: z.string(), cbor: z.string() })).parse(await api('tx_cbor', { _tx_hashes: oldest }));
  for (const r of found.slice(0, 25)) {
    const x = oldest.includes(r.tx_hash) ? readListing(r.tx_hash, r.cbor) : null;
    if (x?.id === id) return x;
  }
  return null;
}

export type Listed = { snapshot: Snapshot; id: string; title: string; pledged: bigint; people: number };
const rowsOf = z.array(z.object({ tx_hash: z.string().regex(HASH) }));
const outputs = z.array(
  z.object({
    address: z.string(),
    value: lovelace,
    is_spent: z.boolean(),
    asset_list: z.array(z.object({ policy_id: z.string() })),
    inline_datum: z.object({ bytes: z.string() }).nullable(),
  }),
);
// Campaigns that take pledges now, newest first. For an overview only: it trusts
// the data service for the amounts. Opening one checks its whole history.
export async function listOpen(api: Koios, slot: number): Promise<Listed[]> {
  // Nothing older can still be open.
  const since = epochStart(epochOf(slot) - FUNDING_EPOCHS + 1);
  const page = async (n: number) =>
    rowsOf
      .parse(
        await api(
          `tx_by_metalabel?_label=${LIST_LABEL}&absolute_slot=gte.${since}&order=absolute_slot.desc&limit=${LIST_MAX}` +
            (n ? `&offset=${n * LIST_MAX}` : ''),
        ),
      )
      // A service may answer with more than it was asked for.
      .slice(0, LIST_MAX)
      .map(x => x.tx_hash);
  const all = await page(0);
  // Usually that was everything. The other pages come at the same time.
  if (all.length === LIST_MAX)
    all.push(...(await Promise.all(Array.from({ length: LIST_PAGES - 1 }, (_, i) => page(i + 1)))).flat());
  const hashes = [...new Set(all)];
  const batches = Array.from({ length: Math.ceil(hashes.length / 25) }, (_, i) => hashes.slice(i * 25, i * 25 + 25));
  const rows = await Promise.all(
    batches.map(async batch =>
      z
        .array(z.object({ tx_hash: z.string(), cbor: z.string() }))
        .parse(await api('tx_cbor', { _tx_hashes: batch }))
        .filter(r => batch.includes(r.tx_hash)),
    ),
  );
  const found = new Map<string, Listing>();
  for (const r of rows.flat()) {
    const x = readListing(r.tx_hash, r.cbor);
    if (x && x.s.cutoffSlot > slot) found.set(x.id, x);
  }
  if (!found.size) return [];
  const states: z.infer<typeof outputs> = [];
  const ids = [...found.keys()].map(id => [id, '']);
  for (let i = 0; i < ids.length; i += LIST_MAX)
    states.push(...outputs.parse(await api('asset_utxos', { _asset_list: ids.slice(i, i + LIST_MAX), _extended: true })));
  return [...found.values()].flatMap(({ s, id, title }) => {
    const address = encodeBech32('addr_test', bytes(`70${id}`));
    const u = states.find(x => x.address === address && x.asset_list.some(a => a.policy_id === id));
    try {
      const state = readDatum(bytes(u!.inline_datum!.bytes), s);
      check(!u!.is_spent && state.stage === 'Funding' && BigInt(u!.value) === locked(s, state), 'Not open.');
      return { snapshot: s, id, title, pledged: total(state), people: state.credits.length };
    } catch {
      return [];
    }
  });
}
