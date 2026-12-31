import { z } from 'zod';
import { bytesToHex as hex, hexToBytes as bytes } from '../crypto/hex.js';
import { decodeBech32, encodeBech32 } from '../crypto/bech32.js';
import {
  ADDRESS,
  HASH,
  REF,
  RESERVE,
  VERSION,
  campaign,
  check,
  datum,
  digest,
  encode,
  epochStart,
  locked,
  lovelace,
  minimumPledge,
  preprodMs,
  readDatum,
  sameState,
  total,
  keyOf,
  transition,
  utf8,
  type Campaign,
  type Snapshot,
  type State,
} from './campaign.js';
import { bodyOf, decode } from './cbor.js';
import { readName } from './name.js';
import { isToken, paramsSchema, same, type Context, type Coin, type Current, type Parameters, type Tokens } from './builder.js';

export const json = (data: unknown) =>
  JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
export function freeze(
  params: Parameters,
  seed: string,
  draft: string,
  url: string,
  metadata: string,
  cutoffSlot: number,
  // The reserve goes back to this address. It cannot be changed later.
  opener: string,
  nonce?: string,
) {
  return campaign({
    version: VERSION,
    network: 'preprod',
    magic: 1,
    action: 'InfoAction',
    draft,
    seed,
    anchorUrl: url,
    anchorHash: digest(utf8(metadata)),
    epoch: params.epoch_no,
    lifetime: params.gov_action_lifetime,
    cutoffSlot,
    cutoffMs: preprodMs(cutoffSlot),
    earliestReturnMs: preprodMs(epochStart(params.epoch_no + params.gov_action_lifetime + 2)),
    target: params.gov_action_deposit,
    reserve: String(RESERVE),
    minimum: String(minimumPledge(params.gov_action_deposit)),
    ...(nonce === undefined ? {} : { nonce }),
    opener,
  });
}
export const newNonce = () => hex(crypto.getRandomValues(new Uint8Array(16)));
// Everything around the body. The hash does not cover it, the contract never
// sees it, and a contributor can put anything there. So if it cannot be read,
// that must not make the campaign unreadable: the body is what counts.
// Conway: [body, witnesses, valid, note]. In blocks of the next era, Dijkstra:
// [body, witnesses, note, valid].
function envelope(tx: Uint8Array): { valid: boolean; note: unknown } {
  let parts: unknown;
  try {
    parts = decode(tx);
  } catch {
    return { valid: true, note: null };
  }
  check(Array.isArray(parts), 'Invalid transaction.');
  const rest = parts.slice(2);
  return { valid: !rest.includes(false), note: rest.find(x => typeof x !== 'boolean') };
}
// Whether these bytes are the transaction with this name.
export function genuine(hash: unknown, raw: unknown) {
  try {
    return digest(bodyOf(bytes(raw as string))) === hash;
  } catch {
    return false;
  }
}
export function event(c: Campaign, hash: string, raw: string) {
  const tx = bytes(raw);
  const original = bodyOf(tx);
  check(digest(original) === hash, 'Confirmed transaction hash mismatch.');
  const body = decode(original);
  const { valid, note } = envelope(tx);
  check(body instanceof Map && valid, 'Invalid transaction.');
  const outs = body.get(1n);
  check(Array.isArray(outs), 'Missing transaction outputs.');
  const matches: Current[] = [];
  for (const [i, out] of outs.entries()) {
    if (
      !(out instanceof Map) ||
      !(out.get(0n) instanceof Uint8Array) ||
      hex(out.get(0n)) !== `70${c.id}`
    )
      continue;
    const value = out.get(1n);
    if (!Array.isArray(value) || !(value[1] instanceof Map)) continue;
    const policy = [...value[1]].find(([k]) => hex(k) === c.id);
    if (!policy) continue;
    const tokens = [...policy[1]];
    check(
      value[1].size === 1 &&
        tokens.length === 1 &&
        tokens[0][0].length === 0 &&
        tokens[0][1] === 1n,
      'Invalid campaign NFT.',
    );
    const d = out.get(2n);
    check(d?.[0] === 1n && d[1].tag === 24, 'Missing inline datum.');
    const state = readDatum(d[1].value, c.s);
    check(locked(c.s, state) === value[0], 'Unreconciled script value.');
    matches.push({ ref: `${hash}#${i}`, state });
  }
  check(matches.length === 1, 'Missing or ambiguous campaign state.');
  const result = matches[0];
  const proposals = body.get(20n);
  if (result.state.stage === 'Submitted') {
    check(
      proposals?.tag === 258 &&
        proposals.value.length === 1 &&
        hex(encode(proposals.value[0])) === c.procedureHex,
      'Confirmed proposal does not match the funded action.',
    );
  } else check(!proposals, 'Unexpected proposal.');
  const inputs = body.get(0n);
  const refs: string[] = (inputs.value ?? inputs).map(
    ([id, index]: [Uint8Array, bigint]) => `${hex(id)}#${index}`,
  );
  check(!body.has(15n) || body.get(15n) === 0n, 'Wrong transaction network.');
  const { stage, credits } = result.state;
  if (stage === 'Funding' || stage === 'Submitted') {
    const ttl = body.get(3n);
    check(
      typeof ttl === 'bigint' && ttl <= BigInt(c.s.cutoffSlot),
      'Missing or late campaign deadline.',
    );
  }
  let deposit: bigint | undefined;
  if (stage === 'Funding' && !credits.length) {
    const certificates = body.get(4n);
    const list = certificates?.value ?? certificates;
    const [cert] = list ?? [];
    check(
      list?.length === 1 &&
        (cert[0] === 0n || cert[0] === 7n) &&
        cert[1][0] === 1n &&
        hex(cert[1][1]) === c.id,
      'Missing campaign stake registration.',
    );
    if (typeof cert[2] === 'bigint') deposit = cert[2];
  }
  if (stage === 'Submitted') {
    const hash = body.get(11n);
    check(
      hash instanceof Uint8Array && hex(hash) === result.state.integrity,
      'Script integrity mismatch.',
    );
  }
  const withdrawals = body.get(5n);
  let withdrawn = 0n;
  if (withdrawals) {
    check(withdrawals instanceof Map && withdrawals.size === 1, 'Unexpected withdrawal.');
    const [[account, value]] = withdrawals;
    check(
      stage === 'Returned' &&
        hex(account) === `f0${c.id}` &&
        typeof value === 'bigint' &&
        value >= BigInt(c.s.target),
      'Invalid deposit collection.',
    );
    withdrawn = value;
  }
  const fee = body.get(2n);
  check(typeof fee === 'bigint' && fee > 0n, 'Missing network fee.');
  const name = readName(note, body.get(7n));
  return { ...result, refs, hash, fee: String(fee), withdrawn, outs, deposit, name };
}
// The transaction that closes a campaign burns its token and leaves no state.
// Null for every other transaction.
export function ending(c: Campaign, hash: string, raw: string) {
  const tx = bytes(raw);
  const original = bodyOf(tx);
  check(digest(original) === hash, 'Confirmed transaction hash mismatch.');
  const body = decode(original);
  const { valid } = envelope(tx);
  check(body instanceof Map, 'Invalid transaction.');
  const minted = body.get(9n);
  const policy = minted instanceof Map ? [...minted].find(([k]) => hex(k) === c.id)?.[1] : null;
  if (!(policy instanceof Map) || [...policy.values()][0] !== -1n) return null;
  const outs = body.get(1n);
  const fee = body.get(2n);
  check(valid && Array.isArray(outs) && typeof fee === 'bigint', 'Invalid closing.');
  const { address, amount } = payment(outs[0]);
  check(address === c.s.opener, 'The reserve did not go to the opener.');
  const inputs = body.get(0n);
  const refs: string[] = (inputs.value ?? inputs).map(
    ([id, index]: [Uint8Array, bigint]) => `${hex(id)}#${index}`,
  );
  return { hash, refs, fee: String(fee), returned: String(amount) };
}
export type Event = ReturnType<typeof event>;
export function reconcile(c: Campaign, events: Event[], latest: string) {
  const byRef = new Map(events.map(e => [e.ref, e]));
  check(byRef.size === events.length, 'Duplicate indexed event.');
  const history: Event[] = [];
  let cursor = byRef.get(latest);
  while (cursor) {
    history.push(cursor);
    byRef.delete(cursor.ref);
    const parents = cursor.refs.filter(r => byRef.has(r));
    check(parents.length <= 1, 'Ambiguous transaction lineage.');
    cursor = byRef.get(parents[0]);
  }
  const first = history.at(-1);
  check(
    first &&
      !byRef.size &&
      first.refs.includes(c.s.seed) &&
      first.state.stage === 'Funding' &&
      !first.state.credits.length,
    'Incomplete or rolled-back campaign history.',
  );
  history.reverse();
  for (let i = 1; i < history.length; i++) verifyStep(c.s, history[i - 1].state, history[i]);
  return history;
}

// Anyone can pay a claim or refund with their own builder. The ledger accepts
// plain ADA as `amount` or as `[amount, {}]`, so both must be readable here.
function payment(output: unknown) {
  const fields =
    output instanceof Map && output.size === 2 ? [output.get(0n), output.get(1n)] : output;
  check(Array.isArray(fields) && fields.length === 2, 'Missing dedicated payout.');
  const [address, value] = fields;
  const amount =
    Array.isArray(value) && value.length === 2 && value[1] instanceof Map && !value[1].size
      ? value[0]
      : value;
  check(
    address instanceof Uint8Array && typeof amount === 'bigint',
    'Missing dedicated payout.',
  );
  return { address: hex(address), amount };
}

// Reconcile the actual outputs with each removed credit. Replaying a legal
// state change alone cannot identify where the ledger sent the ADA.
function verifyStep(s: Snapshot, old: State, e: Event) {
  const { state, outs } = e;
  let next: State;
  if (state.stage === 'Funding') {
    const increases = state.credits.flatMap(x => {
      const prior = old.credits.find(y => y.address === x.address)?.amount ?? 0n;
      return x.amount > prior ? [{ address: x.address, amount: x.amount - prior }] : [];
    });
    check(increases.length === 1, 'Ambiguous pledge.');
    next = transition(s, old, { kind: 'pledge', credit: increases[0] }, s.cutoffMs - 1, 0n);
  } else if (state.stage === 'Submitted') {
    next = transition(s, old, { kind: 'submit' }, s.cutoffMs - 1, 0n);
    next.integrity = state.integrity;
  } else if (e.withdrawn) {
    next = transition(s, old, { kind: 'collect-return' }, s.earliestReturnMs, e.withdrawn);
  } else {
    const paid = old.credits.filter(x => !state.credits.some(y => x.address === y.address));
    next = transition(
      s,
      old,
      {
        kind: old.stage === 'Returned' ? 'claim' : 'refund',
        keys: paid.map(x => keyOf(x.address)),
      },
      s.cutoffMs,
      0n,
    );
    check(e.ref.endsWith('#0') && outs.length === paid.length + 2, 'Invalid payout layout.');
    for (const [i, credit] of paid.entries()) {
      const output = payment(outs[i + 1]);
      check(
        output.address === credit.address && output.amount >= credit.amount,
        'Confirmed payout does not cover the recorded address and amount.',
      );
    }
  }
  check(
    next.excess <= state.excess && sameState({ ...next, excess: state.excess }, state),
    'Inconsistent confirmed campaign accounting.',
  );
}

export function phase(s: Snapshot, state: State, slot: number) {
  switch (state.stage) {
    case 'Closed':
      return 'Closed';
    case 'Funding':
      if (preprodMs(slot) >= s.cutoffMs) return state.credits.length ? 'Refundable' : 'Closed';
      return total(state) === BigInt(s.target) ? 'Funded' : 'Funding';
    case 'Refunding':
      return 'Refundable';
    case 'Submitted':
      return 'Awaiting ledger return';
    case 'Returned':
      return 'Claimable';
  }
}
// Validity end of the confirmed submission. At most 15 minutes after it, so
// close to an epoch boundary the return date derived from it can be one epoch
// late, never early.
export function submissionTtl(raw: string) {
  const body = decode(bodyOf(bytes(raw)));
  const ttl = body instanceof Map ? body.get(3n) : undefined;
  check(typeof ttl === 'bigint', 'Invalid submission.');
  return Number(ttl);
}
export function historyView(events: Event[]) {
  return events.map(({ ref, state, hash, fee, withdrawn, name }, index) => {
    const previous = events[index - 1]?.state;
    const credited = state.credits.flatMap(x => {
      const delta = x.amount - (previous?.credits.find(y => y.address === x.address)?.amount ?? 0n);
      return delta > 0n ? [{ address: x.address, amount: delta.toString() }] : [];
    });
    const paid = (previous?.credits ?? [])
      .filter(x => !state.credits.some(y => y.address === x.address))
      .map(x => ({ ...x, amount: String(x.amount) }));
    const payoutTopUp = paid.reduce(
      (sum, x, i) => sum + payment(events[index].outs[i + 1]).amount - BigInt(x.amount),
      0n,
    );
    return {
      ref,
      hash,
      fee,
      credited,
      paid,
      stage: state.stage,
      withdrawn: String(withdrawn),
      payoutTopUp: String(payoutTopUp),
      ...(name && credited.length ? { name } : {}),
    };
  });
}
export type RecordView = ReturnType<typeof historyView>[number];

export const receiptSchema = z.strictObject({
  campaignId: z.string().regex(/^[a-f0-9]{56}$/),
  address: z.string().regex(ADDRESS),
  txId: z.string().regex(HASH),
  amount: lovelace,
});
export type Receipt = z.infer<typeof receiptSchema>;
export function bundle(c: Campaign, receipt?: Receipt) {
  return {
    format: 'dreptalk-cosponsor-1',
    snapshot: c.s,
    campaignId: c.id,
    address: c.address,
    returnAccount: c.reward,
    script: c.code,
    templateHash: c.templateHash,
    procedureHex: c.procedureHex,
    receipt,
    instructions:
      'Match campaignId to the script on your confirmed Preprod pledge. With the verified recovery tool, run node recover.mjs inspect --bundle receipt.json then node recover.mjs recover --bundle receipt.json --wallet wallet.json --out unsigned.tx. Set --kupo and --ogmios to independent chain sources and --socket to a Preprod node socket if required. Without a receipt use --address with the original raw payment address in hex. Wallet JSON contains change (address hex), funds and collateral (each ref txid#index, address hex and amount in decimal lovelace as strings). Use separate pure ADA inputs. Check the fee, change, fixed payouts and script before signing externally. If recovery collects a ledger return, wait for confirmation, refresh fee inputs and run again for a claim. This public file conveys no payment rights. The recorded payment address receives the whole outstanding balance for its key.',
  };
}
// Only the disposable local ledger passes another snapshot reader.
export function restore(input: unknown, open: (snapshot: unknown) => Campaign = campaign) {
  // Strict: `verify` vouches for the whole file, so an added field must not pass.
  const b = z
    .strictObject({
      format: z.literal('dreptalk-cosponsor-1'),
      snapshot: z.unknown(),
      campaignId: z.string(),
      address: z.string(),
      returnAccount: z.string(),
      script: z.string(),
      templateHash: z.string(),
      procedureHex: z.string(),
      receipt: receiptSchema.optional(),
      instructions: z.string(),
    })
    .parse(input);
  const c = open(b.snapshot);
  check(
    c.id === b.campaignId &&
      c.address === b.address &&
      c.reward === b.returnAccount &&
      c.code === b.script &&
      c.templateHash === b.templateHash &&
      c.procedureHex === b.procedureHex &&
      (!b.receipt || b.receipt.campaignId === c.id) &&
      b.instructions === bundle(c).instructions,
    'Recovery script or snapshot mismatch.',
  );
  return { c, receipt: b.receipt };
}

const tipSchema = z.object({
  abs_slot: z.number().int(),
  epoch_no: z.number().int(),
  hash: z.string().regex(HASH),
  block_height: z.number().int(),
});
const refSchema = z.object({
  tx_hash: z.string().regex(HASH),
  tx_index: z.number().int().nonnegative(),
});
export const coinSchema = z.strictObject({
  ref: z.string().regex(REF),
  address: z.string().regex(ADDRESS),
  amount: lovelace.transform(BigInt),
  // Policy ID and name in hex, and how many. They come back in the change.
  tokens: z
    .record(z.string().refine(isToken), z.string().regex(/^[1-9][0-9]{0,19}$/).transform(BigInt))
    .optional(),
});
export const walletSchema = z.strictObject({
  change: z.string().regex(ADDRESS),
  funds: coinSchema,
  collateral: coinSchema,
});
// The lag is the device clock minus the chain time, so a wrong clock fails
// here too. Say so, or users keep refreshing a source that is fine.
export function assertFresh(slot: number, now = Date.now()) {
  const lag = now - preprodMs(slot);
  check(
    lag >= -30000 && lag <= 180000,
    'Preprod index is stale, the network is wrong or this device’s clock is off. Check the clock, then refresh.',
  );
}
export type Koios = (path: string, body?: unknown) => Promise<unknown>;
export function koios(base: string, token?: string): Koios {
  const server = new URL(base);
  check(
    (server.origin === 'https://preprod.koios.rest' && server.pathname === '/api/v1') ||
      ['localhost', '127.0.0.1'].includes(server.hostname),
    'Preprod only.',
  );
  return async (path, body) => {
    const res = await fetch(`${base}/${path}`, {
      method: body ? 'POST' : 'GET',
      body: body ? json(body) : undefined,
      // Workers support manual redirects. A 3xx fails the res.ok check below.
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      signal: AbortSignal.timeout(15000),
    });
    check(res.ok, `Preprod chain data unavailable (${res.status}).`);
    return res.json();
  };
}
export async function head(api: Koios) {
  const [tips, params] = await Promise.all([api('tip'), api('epoch_params?limit=1')]);
  const [tip] = z.array(tipSchema).length(1).parse(tips);
  const [p] = z.array(paramsSchema).length(1).parse(params);
  check(
    p.epoch_no === tip.epoch_no &&
      tip.abs_slot >= epochStart(p.epoch_no) &&
      tip.abs_slot < epochStart(p.epoch_no + 1),
    'Inconsistent epoch data.',
  );
  assertFresh(tip.abs_slot);
  return { slot: tip.abs_slot, params: p, tip };
}

// The addresses of a wallet are asked for in groups. The body of a question to
// Koios may have 5,120 bytes, and an address takes 111 of them. The server takes
// as many: see MAX_ADDRESSES in server/proxy.ts.
export const ADDRESSES = 40;
const PAGE = 1000;
const PAGES = 5;
export const UNSPENT = 'address_utxos?select=tx_hash,tx_index,address,value,datum_hash,is_spent&order=tx_hash,tx_index&limit=1000&offset=';
// What the chain has at these addresses, each output with its ADA and nothing
// else. Those with a datum are left out: spending one would destroy the datum.
// `all`: false when there is more than a few pages. Anyone can send dust there.
export async function unspentAt(api: Koios, addresses: string[]) {
  const names = new Map(addresses.map(a => [encodeBech32('addr_test', bytes(a)), a]));
  const asked = [...names.keys()];
  const groups = Array.from({ length: Math.ceil(asked.length / ADDRESSES) }, (_, i) => asked.slice(i * ADDRESSES, (i + 1) * ADDRESSES));
  const found = new Map<string, Coin>();
  let all = true;
  await Promise.all(
    groups.map(async group => {
      for (let page = 0; ; page++) {
        if (page === PAGES) {
          all = false;
          return;
        }
        const rows = z.array(z.unknown()).parse(await api(`${UNSPENT}${page * PAGE}`, { _addresses: group, _extended: false }));
        for (const raw of rows) {
          const row = lightSchema.safeParse(raw).data;
          const address = row && names.get(row.address);
          if (!address || row.is_spent || row.datum_hash || row.value === '0') continue;
          const ref = `${row.tx_hash}#${row.tx_index}`;
          found.set(ref, { ref, address, amount: BigInt(row.value) });
        }
        if (rows.length < PAGE) return;
      }
    }),
  );
  return { coins: [...found.values()], all };
}
const lightSchema = refSchema.extend({
  address: z.string(),
  value: lovelace,
  datum_hash: z.string().nullable(),
  is_spent: z.boolean(),
});
const outputSchema = lightSchema.extend({
  inline_datum: z.unknown().optional(),
  reference_script: z.unknown().nullable(),
  asset_list: z
    .array(
      z.object({
        policy_id: z.string().regex(/^[0-9a-f]{56}$/),
        // Koios writes a missing name in both ways.
        asset_name: z.string().regex(/^([0-9a-f]{2}){0,32}$/).nullable(),
        quantity: z.string().regex(/^[1-9][0-9]{0,19}$/),
      }),
    )
    .nullable(),
});
// How many of them one question to this site's server names. See server/proxy.ts.
export const OUTPUTS = 17;
// All that the chain says about some outputs. `gone`: spent, or not known. Some
// wallets go on offering such ones: real Lace 2.5.3 did for more than 25 minutes
// after a transaction had expired. `other`: not for us, because of a datum or a
// script, or because it cannot be read.
export async function readCoins(api: Koios, refs: string[]) {
  const answer = new Map<string, Coin | 'gone' | 'other'>(refs.map(ref => [ref, 'gone']));
  if (!refs.length) return answer;
  const rows = z.array(z.unknown()).parse(await api('utxo_info', { _utxo_refs: refs, _extended: true }));
  for (const raw of rows) {
    const id = refSchema.safeParse(raw).data;
    const ref = id && `${id.tx_hash}#${id.tx_index}`;
    if (!ref || !answer.has(ref)) continue;
    const row = outputSchema.safeParse(raw).data;
    if (row?.is_spent) continue;
    const address = row && rawKeyAddress(row.address);
    if (!address || row.datum_hash || row.inline_datum || row.reference_script || row.value === '0') {
      answer.set(ref, 'other');
      continue;
    }
    const tokens: Tokens = {};
    for (const x of row.asset_list ?? []) {
      const unit = x.policy_id + (x.asset_name ?? '');
      tokens[unit] = (tokens[unit] ?? 0n) + BigInt(x.quantity);
    }
    answer.set(ref, { ref, address, amount: BigInt(row.value), ...(Object.keys(tokens).length ? { tokens } : {}) });
  }
  return answer;
}
function rawKeyAddress(text: string) {
  try {
    const { prefix, data } = decodeBech32(text);
    const raw = hex(data);
    return prefix === 'addr_test' && ADDRESS.test(raw) ? raw : undefined;
  } catch {
    return undefined;
  }
}
// An output as CBOR has it. Null for one with a datum or a script: it has a
// purpose, so it is left alone. Anyone can send an output here, in any form.
export function readOutput(ref: string, out: unknown): Coin | null {
  const fields =
    Array.isArray(out) && out.length === 2
      ? out
      : out instanceof Map && out.size === 2
        ? [out.get(0n), out.get(1n)]
        : [];
  const [address, held] = fields;
  const [amount, bag] = Array.isArray(held) && held.length === 2 ? held : [held, new Map()];
  if (
    !(address instanceof Uint8Array) ||
    !ADDRESS.test(hex(address)) ||
    typeof amount !== 'bigint' ||
    amount <= 0n ||
    !(bag instanceof Map)
  )
    return null;
  const tokens: Tokens = {};
  for (const [policy, names] of bag) {
    if (!(policy instanceof Uint8Array) || policy.length !== 28 || !(names instanceof Map)) return null;
    for (const [name, n] of names) {
      const unit = name instanceof Uint8Array ? hex(policy) + hex(name) : '';
      if (!isToken(unit) || typeof n !== 'bigint' || n <= 0n) return null;
      tokens[unit] = (tokens[unit] ?? 0n) + n;
    }
  }
  return { ref, address: hex(address), amount, ...(Object.keys(tokens).length ? { tokens } : {}) };
}
// The outputs that are what their transaction says. The hash in the name of an
// output proves it. For those that the wallet doesn't show, nobody else would
// notice a datum that the service forgot to mention.
export async function proven(api: Koios, coins: Coin[]) {
  const hashes = [...new Set(coins.map(x => x.ref.slice(0, 64)))];
  const made = new Map<string, unknown>();
  await Promise.all(
    Array.from({ length: Math.ceil(hashes.length / 25) }, async (_, i) => {
      const rows = z.array(z.unknown()).parse(await api('tx_cbor', { _tx_hashes: hashes.slice(i * 25, i * 25 + 25) }));
      for (const raw of rows) {
        const row = z.object({ tx_hash: z.string(), cbor: z.string() }).safeParse(raw).data;
        if (row && genuine(row.tx_hash, row.cbor)) made.set(row.tx_hash, decode(bodyOf(bytes(row.cbor))));
      }
    }),
  );
  return coins.filter(x => {
    const body = made.get(x.ref.slice(0, 64));
    const outs = body instanceof Map ? body.get(1n) : undefined;
    if (!Array.isArray(outs)) return false;
    const i = Number(x.ref.slice(65));
    // Behind the last one is what a failed contract gave back.
    const out = readOutput(x.ref, i === outs.length ? (body as Map<bigint, unknown>).get(16n) : outs[i]);
    return !!out && same(out, x);
  });
}
// Right before a signature, everything has to be there, and be what was reviewed.
export async function verifyCoins(api: Koios, coins: Coin[]) {
  const answer = await readCoins(api, coins.map(x => x.ref));
  const found = coins.map(x => answer.get(x.ref)!);
  check(
    !found.includes('gone'),
    'Your wallet is still catching up with the blockchain. Nothing was signed. Wait one to three minutes, then try again.',
  );
  check(
    found.every((x, i) => typeof x === 'object' && same(x, coins[i])),
    'A wallet output is not what the chain says. Nothing was signed. Review again.',
  );
}
// A missing projection or token alone is never permission to retry. An
// opening must consume its unique seed. Check that seed *after* reading a
// fresh tip and an empty token set to distinguish an expired opening from
// an indexer outage. The browser also compares the observed slot to its TTL.
export class UnconfirmedOpening extends Error {
  constructor(public readonly slot: number) {
    super('Opening transaction has not been confirmed.');
  }
}
export async function unspentSeed(c: Campaign, api: Koios) {
  const [row] = z
    .array(refSchema.extend({ is_spent: z.boolean() }))
    .length(1)
    .parse(await api('utxo_info', { _utxo_refs: [c.s.seed], _extended: true }));
  return !row.is_spent && `${row.tx_hash}#${row.tx_index}` === c.s.seed;
}
export async function readChain(c: Campaign, api: Koios) {
  const [h, utxos, accounts] = await Promise.all([
    head(api),
    api('asset_utxos', { _asset_list: [[c.id, '']], _extended: true }),
    api('account_info', { _stake_addresses: [c.reward] }),
  ]);
  const [u] = z
    .array(refSchema.extend({ address: z.string(), value: lovelace, is_spent: z.boolean() }))
    .max(1)
    .parse(utxos);
  const hashes: string[] = [];
  for (;;) {
    const rows = z
      .array(z.object({ tx_hash: z.string().regex(HASH) }))
      .parse(
        await api(
          'asset_txs?_asset_policy=' +
            c.id +
            '&_asset_name=&_history=true&limit=1000&offset=' +
            hashes.length,
        ),
      );
    hashes.push(...rows.map(r => r.tx_hash));
    if (rows.length < 1000) break;
    check(hashes.length < 10000, 'History exceeds hosted limit. Use standalone recovery.');
  }
  // Never opened, or closed for good. Only the history can tell.
  if (!u && !hashes.length) throw new UnconfirmedOpening(h.slot);
  const events: Event[] = [];
  let ended: ReturnType<typeof ending> = null;
  let submissionCbor: string | null = null;
  for (let i = 0; i < hashes.length; i += 25) {
    const batch = hashes.slice(i, i + 25);
    const raw = z
      .array(z.object({ tx_hash: z.string().regex(HASH), cbor: z.string() }))
      .parse(await api('tx_cbor', { _tx_hashes: batch }));
    // Seen on Preview right after its change of era: no error, only no data.
    check(
      raw.length === batch.length,
      'The public chain service is missing some transactions of this campaign. This does not affect the pledges. Try again later.',
    );
    for (const r of raw) {
      check(batch.includes(r.tx_hash), 'Unexpected indexed transaction.');
      const end = u || !c.s.opener ? null : ending(c, r.tx_hash, r.cbor);
      if (end) {
        check(!ended, 'Ambiguous end of the campaign.');
        ended = end;
        continue;
      }
      const observed = event(c, r.tx_hash, r.cbor);
      if (observed.state.stage === 'Submitted') submissionCbor = r.cbor;
      events.push(observed);
    }
  }
  const spent = ended?.refs.find(r => events.some(e => e.ref === r));
  const latest = u ? `${u.tx_hash}#${u.tx_index}` : spent;
  check(latest, 'The Preprod index is catching up. Refresh in a moment.');
  const ordered = reconcile(c, events, latest);
  const current = ordered.at(-1)!;
  let rewards = 0n;
  if (u) {
    check(!u.is_spent && u.address === c.address, 'Current script mismatch.');
    check(BigInt(u.value) === locked(c.s, current.state), 'UTxO value mismatch.');
    const [account] = z
      .array(
        z.object({
          status: z.literal('registered'),
          stake_address: z.literal(c.reward),
          rewards_available: lovelace,
        }),
      )
      .length(1)
      .parse(accounts);
    rewards = BigInt(account.rewards_available);
  } else {
    check(
      !current.state.credits.length &&
        BigInt(ended!.returned) >= BigInt(c.s.reserve) + current.state.excess,
      'The campaign was closed with something missing.',
    );
  }
  return {
    tip: h.tip,
    params: h.params,
    slot: h.slot,
    rewards: rewards.toString(),
    current: { ref: latest, datum: hex(datum(current.state)) },
    history: historyView(ordered),
    submissionCbor,
    deposit: ordered[0].deposit === undefined ? null : String(ordered[0].deposit),
    ended: ended && { hash: ended.hash, fee: ended.fee, returned: ended.returned },
  };
}
export type View = Awaited<ReturnType<typeof readChain>>;
export function context(c: Campaign, v: View): Context {
  assertFresh(v.slot);
  return {
    params: paramsSchema.parse(v.params),
    slot: v.slot,
    current: { ref: v.current.ref, state: readDatum(bytes(v.current.datum), c.s) },
    registered: !v.ended,
    rewards: BigInt(v.rewards),
    ...(v.deposit ? { deposit: BigInt(v.deposit) } : {}),
  };
}
