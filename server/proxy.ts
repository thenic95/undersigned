// The only server code. It passes a short list of Preprod reads to Koios and one
// document read to an IPFS gateway, because browsers cannot call Koios directly.
// It checks no balances and cannot sign or relay. The browser checks that the
// answers fit together, and computes itself where a payment goes, so they cannot
// misdirect one. It cannot know whether they are on the chain: a data service
// that lies could show a circle that does not exist. See
// src/lib/cosponsor/live.ts. Visitors share answers for a few seconds, see
// cache.ts. Keep this free of the Cardano libraries, so a request stays within
// the free plan's 10 ms of CPU.
import { LIVES, worthKeeping, type Shelf } from './cache';
import { belongs, upTo } from './document';
import { bodyOf, isNamed } from './genuine';
import { network } from './visitor';

export interface ProxyEnv {
  CARDANO_NETWORK?: string;
  COSPONSOR_PILOT?: string;
  COSPONSOR_PAUSE_FUNDING?: string;
  KOIOS_API_KEY?: string;
}
export type Limit = (key: string) => Promise<boolean>;

const KOIOS = 'https://preprod.koios.rest/api/v1';
// Public gateways, tried in order. The browser checks the document against its
// frozen hash, so none of them is trusted. On 30 December 2026 ipfs.io, dweb.link
// and w3s.link answered every request with 429, and Blockfrost is closing its own.
const GATEWAYS = [
  'https://ipfs.filebase.io/ipfs',
  'https://gateway.pinata.cloud/ipfs',
];
const MAX_REQUEST = 40_000;
export const MAX_DOCUMENT = 32_768;
// Wallet outputs in one question. The page asks several for a wallet with more.
export const MAX_OUTPUTS = 17;
// Addresses of one wallet. Koios takes 5,120 bytes, and one has 111 of them here.
export const MAX_ADDRESSES = 40;
// Pages of 1,000 outputs each, in case somebody sends dust to an address.
const UNSPENT_FROM = [0, 1000, 2000, 3000, 4000];
// A full page has about 330 KB.
const MAX_UNSPENT = 500_000;
// Openings with the public label in one overview. See listing.ts.
export const MAX_LISTED = 50;
// The first page, and four more in case someone floods the label.
export const LISTED_FROM = [undefined, 50, 100, 150, 200];
const ID = /^[0-9a-f]{56}$/;
const HASH = /^[0-9a-f]{64}$/;
const REF = /^[0-9a-f]{64}#(0|[1-9][0-9]{0,4})$/;
const REWARD = /^stake_test1[02-9ac-hj-np-z]{40,60}$/;
// Addresses of a payment key on a test network, with a staking key or without
// any. Nobody can ask for contracts, for mainnet or for the oldest addresses.
const ADDRESS = /^addr_test1(q[02-9ac-hj-np-z]{97}|v[02-9ac-hj-np-z]{52})$/;
// A transaction has at most 16,384 bytes.
const CBOR = /^([0-9a-f]{2}){1,16384}$/;
export const CID = /^(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,110})$/;

const is = (value: unknown, pattern: RegExp): value is string =>
  typeof value === 'string' && pattern.test(value);
const list = (value: unknown, pattern: RegExp, max: number): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.length <= max && value.every(x => is(x, pattern));

type Read = { path: string; body?: unknown };
// Builds the upstream request from checked parts. Nothing is forwarded as sent.
export function read(x: Record<string, unknown>): Read | null {
  switch (x.read) {
    case 'tip':
      return { path: 'tip' };
    case 'params':
      return { path: 'epoch_params?limit=1' };
    case 'states':
      return list(x.ids, ID, MAX_LISTED)
        ? { path: 'asset_utxos', body: { _asset_list: x.ids.map(id => [id, '']), _extended: true } }
        : null;
    case 'listed':
      return Number.isSafeInteger(x.since) && Number(x.since) >= 0 && LISTED_FROM.includes(x.offset as number | undefined)
        ? {
            path:
              `tx_by_metalabel?_label=100101&absolute_slot=gte.${x.since}&order=absolute_slot.desc&limit=${MAX_LISTED}` +
              (x.offset ? `&offset=${x.offset}` : ''),
          }
        : null;
    case 'account':
      return is(x.reward, REWARD)
        ? { path: 'account_info', body: { _stake_addresses: [x.reward] } }
        : null;
    case 'history':
      return is(x.id, ID) && Number.isInteger(x.offset) && Number(x.offset) >= 0 && Number(x.offset) < 10_000
        ? { path: `asset_txs?_asset_policy=${x.id}&_asset_name=&_history=true&limit=1000&offset=${x.offset}` }
        : null;
    case 'transactions':
      return list(x.hashes, HASH, 25) ? { path: 'tx_cbor', body: { _tx_hashes: x.hashes } } : null;
    case 'outputs':
      return list(x.refs, REF, MAX_OUTPUTS)
        ? { path: 'utxo_info', body: { _utxo_refs: x.refs, _extended: true } }
        : null;
    // Without what lies next to the ADA. The page asks for that by output.
    case 'unspent':
      return list(x.addresses, ADDRESS, MAX_ADDRESSES) && UNSPENT_FROM.includes(x.offset as number)
        ? {
            path: `address_utxos?select=tx_hash,tx_index,address,value,datum_hash,is_spent&order=tx_hash,tx_index&limit=1000&offset=${x.offset}`,
            body: { _addresses: x.addresses, _extended: false },
          }
        : null;
    case 'evaluate':
      return is(x.cbor, CBOR)
        ? {
            path: 'ogmios',
            body: {
              jsonrpc: '2.0',
              method: 'evaluateTransaction',
              params: { transaction: { cbor: x.cbor }, additionalUtxo: [] },
              id: null,
            },
          }
        : null;
    default:
      return null;
  }
}

const reply = (data: unknown, status = 200) =>
  Response.json(data, { status, headers: { 'cache-control': 'no-store' } });

const send200 = (body: BodyInit, type: string, shared: 'hit' | 'miss' | 'old' | 'no' = 'no') =>
  new Response(body, {
    headers: {
      'content-type': type,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      // Only to see from outside whether sharing works.
      'x-shared': shared,
    },
  });
const JSON_TYPE = 'application/json';
const TEXT_TYPE = 'text/plain; charset=utf-8';

async function pinned(cid: string, fresh: boolean, send: typeof fetch, shelf?: Shelf) {
  const known = fresh ? undefined : await shelf?.find('document', cid);
  if (known) return send200(known.body!, TEXT_TYPE, 'hit');
  // Older addresses can come from a way of wrapping that is not known here. Then
  // nobody can tell whether an answer is right. It is passed on, but never kept.
  let doubtful: Uint8Array<ArrayBuffer> | undefined;
  for (const gateway of GATEWAYS) {
    const res = await send(`${gateway}/${cid}`, {
      redirect: 'manual',
      signal: AbortSignal.timeout(7_000),
    }).catch(() => null);
    if (!res?.ok || !res.body) continue;
    // Too large, broken off, or something else than the name says: that is about
    // this gateway, not about the document. The next one may have it.
    if (Number(res.headers.get('content-length') ?? 0) > MAX_DOCUMENT) {
      await res.body.cancel().catch(() => undefined);
      continue;
    }
    const text = await upTo(MAX_DOCUMENT, res.body).catch(() => null);
    if (!text?.length) continue;
    if (!(await belongs(cid, text))) {
      if (!cid.startsWith('bafkrei')) doubtful ??= text;
      continue;
    }
    shelf?.keep('document', cid, text, TEXT_TYPE);
    return send200(text, TEXT_TYPE, 'miss');
  }
  if (doubtful) return send200(doubtful, TEXT_TYPE);
  return reply({ error: 'document' }, 424);
}
// Each one is kept by itself, so that a new pledge only costs its own. The free
// plan allows 50 requests and cache operations for one start of the Worker. Here
// that is at most 25 looks, one question and 20 answers to keep.
const MAX_CHECKED = 24_000;
async function transactions(hashes: string[], fresh: boolean, ask: Ask, shelf: Shelf, keep = 20) {
  const wanted = [...new Set(hashes)];
  const known = await Promise.all(wanted.map(h => (fresh ? undefined : shelf.find('transactions', h).then(x => x?.text()))));
  const rows = known.filter(x => x !== undefined);
  const missing = wanted.filter((_, i) => known[i] === undefined);
  if (missing.length) {
    const res = await ask(read({ read: 'transactions', hashes: missing })!, 'transactions', fresh);
    if (!res.ok) return refused(res);
    const found = await res.json();
    if (!Array.isArray(found)) throw Error('Unexpected answer.');
    let kept = 0;
    let checked = 0;
    for (const x of found) {
      if (!missing.includes(x?.tx_hash) || typeof x.cbor !== 'string') continue;
      // Where it stands in the chain can change. What it says cannot.
      const row = JSON.stringify({ tx_hash: x.tx_hash, cbor: x.cbor });
      rows.push(row);
      if (kept++ >= keep) continue;
      // For a week only if it is what its hash says. That costs about 1 ms for
      // 16 KB. What is too much for one start of the Worker stays a minute, and
      // its turn comes with a later visitor.
      if (checked >= MAX_CHECKED) shelf.keep('transactions', x.tx_hash, row, JSON_TYPE, 'unchecked');
      else {
        const body = bodyOf(x.cbor);
        checked += body?.length ?? 0;
        if (isNamed(body, x.tx_hash)) shelf.keep('transactions', x.tx_hash, row);
      }
    }
  }
  return send200(`[${rows.join(',')}]`, JSON_TYPE, missing.length ? 'miss' : 'hit');
}

type Ask = (target: Read, kind: string, fresh: boolean) => Promise<Response>;
const refused = (res: Response) =>
  reply({ error: 'upstream', status: res.status }, res.status === 429 ? (res.headers.has('x-ours') ? 429 : 503) : 502);

// One question. The input is what a visitor sent, so everything is checked.
async function answer(input: Record<string, unknown>, env: ProxyEnv, ask: Ask, shelf?: Shelf, keep?: number) {
  if (input.read === 'status') return reply({ paused: env.COSPONSOR_PAUSE_FUNDING === 'true' });
  // Someone is about to sign. Nothing may come from the cache then, but the
  // answer may go into it.
  const fresh = input.fresh === true;
  const target = read(input);
  if (!target) return reply({ error: 'invalid' }, 400);
  try {
    const kind = String(input.read);
    if (kind === 'transactions' && shelf) return await transactions(input.hashes as string[], fresh, ask, shelf, keep);
    const kept = kind in LIVES ? shelf : undefined;
    const question = `${target.path}\n${JSON.stringify(target.body ?? null)}`;
    const known = fresh ? undefined : await kept?.find(kind, question);
    if (known) return send200(known.body!, JSON_TYPE, 'hit');
    const res = await ask(target, kind, fresh).catch(() => new Response(null, { status: 502 }));
    // No answer. For a glance, one from the last two minutes is better than none.
    // The page refuses a tip that is three minutes old.
    const old = res.ok || fresh ? undefined : await kept?.find(kind, question, true);
    if (old) return send200(old.body!, JSON_TYPE, 'old');
    // Koios reports a failed script evaluation with a 4xx status and a reason.
    // Only the browser's own transaction is in it.
    const evaluation = kind === 'evaluate' && res.status === 400;
    if ((!res.ok && !evaluation) || !res.body) return refused(res);
    if (kind === 'unspent') {
      const bytes = await upTo(MAX_UNSPENT, res.body);
      return bytes ? send200(bytes, JSON_TYPE) : reply({ error: 'size' }, 502);
    }
    // Pass the bytes on without reading what they say. Parsing a history here
    // would cost more CPU than the plan allows.
    if (!kept) return send200(res.body, JSON_TYPE);
    const bytes = await upTo(kind === 'listed' ? 65_536 : 2_000_000, res.body);
    // More than any honest answer has. The page would work on it for seconds.
    if (!bytes) return reply({ error: 'size' }, 502);
    // Damaged, although it begins and ends well? For all but long ones that is
    // quick to find out, and it would make the others in one request unreadable.
    if (bytes.length < 65_536) JSON.parse(new TextDecoder().decode(bytes));
    if (worthKeeping(bytes)) kept.keep(kind, question, bytes);
    return send200(bytes, JSON_TYPE, 'miss');
  } catch {
    return reply({ error: 'upstream' }, 502);
  }
}

// Questions that come up at the same moment travel together, because every
// request starts the Worker, and that may happen 100,000 times a day on the free
// plan. The others can be large or slow and travel alone.
export const MAX_TOGETHER = 6;
const ALONE = ['document', 'transactions', 'evaluate', 'unspent', 'many'];
const RARE = ['transactions', 'outputs', 'unspent', 'history', 'evaluate'];
// The transactions a list names can come along, so nobody has to ask again. As
// many as fit: 6 questions with 3 operations each, 16 looks, 1 question, 12 kept.
const FOLLOWED = 16;
async function many(asked: Record<string, unknown>[], one: (x: Record<string, unknown>, keep?: number) => Promise<Response>) {
  let shared: 'hit' | 'miss' | 'old' = 'hit';
  const note = (res: Response) => {
    const x = res.headers.get('x-shared');
    if (x === 'old' || (x === 'miss' && shared === 'hit')) shared = x;
  };
  const parts = await Promise.all(
    asked.map(async x => {
      const res = await one(x);
      note(res);
      if (!res.ok) return `{"status":${res.status}}`;
      const text = (await res.text()).trim();
      // One broken answer must not make the others unreadable.
      if (!/^\[.*\]$|^\{.*\}$/s.test(text)) return '{"status":502}';
      if (x.follow !== true) return `{"status":200,"body":${text}}`;
      let hashes: unknown[] = [];
      try {
        hashes = JSON.parse(text).map((row: { tx_hash?: unknown }) => row?.tx_hash);
      } catch {
        return '{"status":502}';
      }
      const next = hashes.filter(h => is(h, HASH)).slice(0, FOLLOWED);
      const more = next.length ? await one({ read: 'transactions', hashes: next, fresh: x.fresh }, 12) : undefined;
      if (more) note(more);
      return `{"status":200,"body":${text}${more?.ok ? `,"more":${await more.text()}` : ''}}`;
    }),
  );
  return send200(`[${parts.join(',')}]`, JSON_TYPE, shared);
}

// For what goes out to Koios. A visitor who finds everything in the cache doesn't
// count against the others on the same network.
export interface Limits {
  // For each network.
  outside?: Limit;
  // The same for a /48 of IPv6.
  wide?: Limit;
  // Lower, for questions that somebody can invent without end, because each is
  // new to the cache.
  rare?: Limit;
  // For everybody together: what goes past the cache on purpose.
  fresh?: Limit;
}
export async function proxy(
  req: Request,
  env: ProxyEnv,
  limit: Limit = async () => true,
  send: typeof fetch = fetch,
  shelf?: Shelf,
  limits: Limits = {},
) {
  // No mainnet fallback. Both settings are needed.
  if (env.CARDANO_NETWORK !== 'preprod' || env.COSPONSOR_PILOT !== 'rehearsal')
    return reply({ error: 'disabled' }, 404);
  if (
    req.method !== 'POST' ||
    req.headers.get('origin') !== new URL(req.url).origin ||
    req.headers.get('content-type') !== 'application/json'
  )
    return reply({ error: 'forbidden' }, 403);
  const address = req.headers.get('cf-connecting-ip');
  const visitor = network(address);
  if (!(await limit(visitor))) return reply({ error: 'rate' }, 429);
  if (Number(req.headers.get('content-length') ?? 0) > MAX_REQUEST) return reply({ error: 'size' }, 413);
  let input: Record<string, unknown>;
  try {
    // Not every sender says how much is coming. Stop reading at the limit.
    const bytes = req.body ? await upTo(MAX_REQUEST, req.body) : new Uint8Array();
    if (!bytes) return reply({ error: 'size' }, 413);
    input = JSON.parse(new TextDecoder().decode(bytes));
    if (!input || typeof input !== 'object') throw Error();
  } catch {
    return reply({ error: 'invalid' }, 400);
  }
  if (input.read === 'document')
    return is(input.cid, CID) ? pinned(input.cid, input.fresh === true, send, shelf) : reply({ error: 'invalid' }, 400);
  const { outside, wide, rare, fresh } = limits;
  // The narrow ones first, so that one visitor over the limit doesn't use up
  // what everybody shares.
  const allowed = async (kind: string, past: boolean) =>
    (await outside?.(visitor)) !== false &&
    (!RARE.includes(kind) || (await rare?.(visitor)) !== false) &&
    (!address?.includes(':') || (await wide?.(network(address, 3))) !== false) &&
    (!past || (await fresh?.('everybody')) !== false);
  const ask: Ask = async ({ path, body }, kind, past) => {
    if (!(await allowed(kind, past))) return new Response(null, { status: 429, headers: { 'x-ours': '1' } });
    return send(`${KOIOS}/${path}`, {
      method: body ? 'POST' : 'GET',
      body: body ? JSON.stringify(body) : undefined,
      // Workers do not support 'error'. A redirect fails the ok check below.
      redirect: 'manual',
      headers: {
        'content-type': 'application/json',
        ...(env.KOIOS_API_KEY ? { authorization: `Bearer ${env.KOIOS_API_KEY}` } : {}),
      },
      signal: AbortSignal.timeout(15_000),
    });
  };
  const one = (x: Record<string, unknown>, keep?: number) => answer(x, env, ask, shelf, keep);
  if (input.read !== 'many') return one(input);
  const asked = input.ask;
  if (
    !Array.isArray(asked) || !asked.length || asked.length > MAX_TOGETHER ||
    !asked.every(x => x && typeof x === 'object' && !ALONE.includes(x.read)) ||
    asked.filter(x => x.follow === true).length > 1
  )
    return reply({ error: 'invalid' }, 400);
  return many(asked, one);
}
