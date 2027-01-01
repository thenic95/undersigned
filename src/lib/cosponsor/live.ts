// Real Preprod campaigns, read through the pass-through API. What is checked
// here: that the data fits together, from the hash of every transaction to the
// balances and the wallet's own outputs, and that the contract accepts what is
// about to be signed. What cannot be checked here: that the data is on the chain.
// A service that lies can show a campaign that does not exist, or leave out the
// latest step. It cannot send a payment elsewhere, because address and payouts
// are computed here, and the ledger refuses to spend a state that is not there.
import {
  FUNDING_EPOCHS, RESERVE, campaign, check, closable, digest, epochOf, epochStart, openable, preprodMs, toSlot, utf8, type Action, type Campaign,
} from './campaign.js';
import {
  OUTPUTS, UNSPENT, UnconfirmedOpening, assertFresh, context, freeze, genuine, head, json, newNonce, proven, readChain, readCoins, unspentAt, unspentSeed,
  verifyCoins,
  type Koios, type RecordView,
} from './chain.js';
import { build, checkCosts, coinsOf, verifyEvaluation, type Coin, type Context, type Preview, type WalletInputs } from './builder.js';
import { prepare, verifyView } from './client.js';
import { pay, type Purse } from './coins.js';
import type { Evaluation } from './evaluate.js';
import { findOpening, listOpen, readListing } from './listing.js';
import { together } from './questions.js';
import { UNREAD, metadataOf, names, type Proposal } from './proposal.js';
import {
  WATCHED, connect, getPending, overtaken, signAndRelay, taken, type Look, type Pending, type Session, type WalletName,
} from './wallet.js';
import { mapOgmiosEvaluation } from '../governance/evaluateContract.js';

export const CID_URL = /^ipfs:\/\/(Qm[1-9A-HJ-NP-Za-km-z]{44}|b[a-z2-7]{50,110})$/;
const MAX_DOCUMENT = 32_768;
export type Model = {
  c: Campaign;
  metadata: string;
  ctx: Context;
  history: RecordView[];
  paused?: boolean;
  // Set by a simulation. Nothing that has it can reach a wallet.
  demo?: never;
  ended?: { hash: string; fee: string; returned: string };
};
export type Review = { model: Model; tx: Preview; wallet: WalletInputs; action: Action };
// Whether a gateway has the document at the address that the chain will name.
// `missing`: nobody answered in time. Tell people before they sign.
export type Found = 'found' | 'missing';
// `document` is set when a review opens, funds or submits a campaign.
export type LiveReview = Review & { session: Session; document?: Found };
type Seen = Pick<Model, 'c' | 'ctx' | 'history' | 'ended'>;
// Everything that confirmed, with the closing, which leaves no state behind.
export const confirmed = (m: Seen) =>
  m.ended ? [...m.history, { hash: m.ended.hash, ref: `${m.ended.hash}#0` }] : m.history;
// Everyone was repaid, or nobody pledged in time. Anyone can then return the
// reserve to the opener. Campaigns of version 0.2.0 cannot do this.
export const canClose = (m: Seen) =>
  !m.ended && !!m.ctx.current && closable(m.c.s, m.ctx.current.state, preprodMs(m.ctx.slot));
// The page quotes this error. Everything else is a refusal of unverified data.
export class Unopened extends Error {
  constructor(
    readonly c: Campaign,
    readonly slot?: number,
  ) {
    super(
      slot
        ? 'This campaign was never opened, and its opening transaction can no longer confirm unless it already did.'
        : 'The opening is not confirmed on Preprod yet. This usually takes a minute or two.',
    );
  }
}

// The service did not answer, or not with data. Nothing is wrong with the data then.
export class ServiceError extends Error {}
const LATE = [
  'Incomplete or rolled-back campaign history.',
  'The Preprod index is catching up. Refresh in a moment.',
  'Inconsistent epoch data.',
];
const REASONS: Record<number, string> = {
  404: 'Real campaigns are switched off on this site.',
  424: 'No public IPFS gateway has this file yet. Check its address, wait a minute, then try again.',
  429: 'Too many requests from this connection. Wait a minute, then refresh.',
  503: 'The public Preprod service is busy. Wait a minute, then refresh.',
};

export interface Host {
  // Off unless the build of the site says otherwise. See gate.ts.
  enabled: boolean;
  // Runs the contract on this machine. See evaluate.ts.
  evaluate: (r: Evaluation) => Promise<void>;
  // Where server/proxy.ts answers.
  endpoint?: string;
  send?: typeof fetch;
  // Keeps unconfirmed transactions, so it has to survive a reload.
  storage?: () => Storage;
  // How long to look for a document before a signature, in milliseconds.
  wait?: number;
  // Hears what a wallet has, each time the chain was asked for it: before every
  // review, also one that is refused. For a page that shows the balance.
  told?: (name: WalletName, purse: Purse, listed: Coin[]) => void;
}
// Everything one website needs to read and change campaigns on Preprod.
export function site({
  enabled,
  evaluate,
  endpoint = '/api/preprod',
  send = (url, init) => fetch(url, init),
  storage = () => localStorage,
  wait = 10_000,
  told,
}: Host) {
  async function post(data: unknown, ms = 30_000) {
    check(enabled, 'This build has no wallet access.');
    const res = await send(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      cache: 'no-store',
      redirect: 'error',
      body: json(data),
      signal: AbortSignal.timeout(ms),
    }).catch(() => null);
    if (!res) throw new ServiceError('Cannot reach this site’s Preprod service. Check your connection, then refresh.');
    if (!res.ok) throw refusal(res.status);
    return res;
  }
  const refusal = (status: number) =>
    new ServiceError(REASONS[status] ?? `Preprod data is unavailable (${status}). Refresh in a moment.`);
  const read = together(post, refusal, rows => keep(rows));

  // A transaction never changes, and readChain() checks its bytes against its
  // hash. Keep the ones already read, so a refresh only fetches new ones. Which
  // transactions count is read from the chain every time.
  const seen = new Map<string, unknown>();
  // Only those that are what their hash says. A damaged one must not stay.
  function keep(rows: unknown, only?: string[]) {
    check(Array.isArray(rows), 'Unexpected answer from the Preprod service.');
    if (seen.size > 5000) seen.clear();
    for (const row of rows) if (genuine(row?.tx_hash, row?.cbor) && (!only || only.includes(row.tx_hash))) seen.set(row.tx_hash, row);
  }
  async function transactions(hashes: string[], ask: (data: object) => Promise<unknown>) {
    const missing = () => hashes.filter(h => !seen.has(h));
    let left = missing();
    if (left.length) keep(await ask({ read: 'transactions', hashes: left }), left);
    // The server may have kept a damaged one. Once more, past its cache.
    left = missing();
    if (left.length) keep(await read({ read: 'transactions', hashes: left, fresh: true }), left);
    return hashes.flatMap(h => seen.get(h) ?? []);
  }
  // Visitors share answers for up to 15 seconds: see server/cache.ts. A fresh read
  // goes past that. Everything around a signature is read this way.
  // For a moment a page also uses its own answers again, because the list and the
  // circle on the front page need the same ones, and the parameters longer.
  const recent = new Map<string, { until: number; rows: Promise<unknown> }>();
  const MOMENT = 5000;
  function once(key: string, ms: number, fresh: boolean, ask: () => Promise<unknown>) {
    const known = recent.get(key);
    if (!fresh && known && Date.now() < known.until) return known.rows;
    const rows = ask();
    if (recent.size > 200) recent.clear();
    // The moment begins with the answer. Otherwise a slow service would be asked
    // again for what it has just said.
    const entry = { until: Number.POSITIVE_INFINITY, rows };
    recent.set(key, entry);
    // Never an error or a "not found".
    const forget = () => void (recent.get(key)?.rows === rows && recent.delete(key));
    rows.then(x => {
      entry.until = Date.now() + ms;
      if (Array.isArray(x) && !x.length) forget();
    }, forget);
    return rows;
  }
  // A history stays the same for as long as the campaign's output does: the name of
  // an output covers everything that led to it.
  const last = new Map<string, string>();
  const past = new Map<string, { at: string; rows: unknown }>();
  // chain.ts asks in Koios terms. The API takes only these questions.
  const chain = (fresh: boolean): Koios => async (path, body) => {
    // biome-ignore lint/suspicious/noExplicitAny: shapes come from chain.ts and the API checks them again
    const x = body as any;
    const ask = (data: object) => read(fresh ? { ...data, fresh } : data);
    if (path === 'tip') return once('tip', MOMENT, fresh, () => ask({ read: 'tip' }));
    if (path === 'epoch_params?limit=1') return once('params', 600_000, fresh, () => ask({ read: 'params' }));
    if (path === 'asset_utxos') {
      const ids: string[] = x._asset_list.map((a: string[]) => a[0]);
      // biome-ignore lint/suspicious/noExplicitAny: checked in chain.ts and listing.ts
      const rows = (await once(`states ${ids}`, MOMENT, fresh, () => ask({ read: 'states', ids }))) as any[];
      const of = (id: string) => rows.filter(u => u?.asset_list?.some((a: { policy_id: string }) => a.policy_id === id));
      if (ids.length > 1) for (const id of ids) if (of(id).length) void once(`states ${id}`, MOMENT, true, async () => of(id));
      if (ids.length === 1) last.set(ids[0], rows[0] ? `${rows[0].tx_hash}#${rows[0].tx_index}` : '');
      return rows;
    }
    if (path === 'account_info') return ask({ read: 'account', reward: x._stake_addresses[0] });
    if (path === 'tx_cbor') return transactions(x._tx_hashes, ask);
    if (path === 'utxo_info') {
      const refs: string[] = x._utxo_refs;
      const parts = Array.from({ length: Math.ceil(refs.length / OUTPUTS) }, (_, i) => refs.slice(i * OUTPUTS, (i + 1) * OUTPUTS));
      return (await Promise.all(parts.map(part => ask({ read: 'outputs', refs: part })))).flat();
    }
    if (path.startsWith(UNSPENT)) return ask({ read: 'unspent', addresses: x._addresses, offset: Number(path.slice(UNSPENT.length)) });
    if (path === 'ogmios') return ask({ read: 'evaluate', cbor: x.cbor });
    const listed = /^tx_by_metalabel\?.*&absolute_slot=gte\.(\d+)&.*?(?:&offset=(\d+))?$/.exec(path);
    if (listed) return openings(Number(listed[1]), Number(listed[2] ?? 0), fresh, ask);
    const history = /^asset_txs\?_asset_policy=([0-9a-f]{56})&.*&offset=(\d+)$/.exec(path);
    check(history, 'Unexpected chain request.');
    const [, id, offset] = history;
    const at = last.get(id);
    const old = past.get(id);
    if (!fresh && at && offset === '0' && old?.at === at) return old.rows;
    const rows = await story(id, Number(offset), fresh, ask);
    // Only if it is all there, up to that output.
    if (at && offset === '0' && Array.isArray(rows) && rows.length < 1000 && rows.some(r => at.startsWith(`${r?.tx_hash}#`))) past.set(id, { at, rows });
    return rows;
  };
  // Their transactions come along, unless this page already has some.
  type Ask = (data: object) => Promise<unknown>;
  const openings = (since: number, offset: number, fresh: boolean, ask: Ask) =>
    once(`listed ${since} ${offset}`, MOMENT, fresh, () =>
      ask({ read: 'listed', since, ...(offset ? { offset } : seen.size ? {} : { follow: true }) }));
  const story = (id: string, offset: number, fresh: boolean, ask: Ask) =>
    once(`history ${id} ${offset}`, MOMENT, fresh, () => ask({ read: 'history', id, offset, ...(offset || past.has(id) ? {} : { follow: true }) }));
  const api = chain(false);
  const live = chain(true);

  const paused = async () => ((await read({ read: 'status' })) as { paused?: boolean }).paused === true;
  // A link carries the proposal text, so opening one needs no gateway. Neither the
  // link nor a gateway is trusted: the bytes must match the frozen hash.
  const unread = metadataOf(UNREAD);
  async function document(c: Campaign, linked?: Proposal, fresh = false) {
    if (linked && metadataOf(linked) !== unread) {
      const text = metadataOf(linked);
      check(digest(utf8(text)) === c.s.anchorHash, 'The proposal in this link is not the one that was funded.');
      return text;
    }
    real(c);
    const text = await fetched(c, fresh);
    check(
      text !== null && digest(utf8(text)) === c.s.anchorHash,
      'The document on IPFS is not the one this campaign was opened with.',
    );
    check(metadataOf(JSON.parse(text).body) === text, 'This proposal was not made with this tool.');
    return text;
  }
  function real(c: Campaign) {
    check(!c.s.anchorUrl.startsWith('ipfs://demo'), 'Demo campaigns are not accepted on Preprod.');
    check(CID_URL.test(c.s.anchorUrl), 'The chain names an address for this proposal that cannot exist. Do not pledge to this campaign.');
  }
  // What a gateway has at the address. Null if it is too long to be a proposal.
  async function fetched(c: Campaign, fresh: boolean, ms?: number) {
    const { body } = await post({ read: 'document', cid: c.s.anchorUrl.slice(7), ...(fresh ? { fresh } : {}) }, ms);
    const reader = body?.getReader();
    const text = new TextDecoder();
    let out = '';
    for (let size = 0; reader; ) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.length;
      if (size > MAX_DOCUMENT) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      out += text.decode(value, { stream: true });
    }
    return out + text.decode();
  }
  // The chain keeps a hash and an address. The hash belongs to the text that
  // people see here. Whether the address leads to it is another question, and an
  // opener with a tool of their own can name any. So ask before people sign.
  async function locate(c: Campaign, text: string): Promise<Found> {
    real(c);
    check(text !== unread, 'Nobody can load the text of this proposal right now. Do not sign before you can read it.');
    const cid = c.s.anchorUrl.slice(7);
    const right = await names(cid, text);
    const other = (yes: boolean) =>
      check(!yes, 'The address on the chain leads to another document than the text shown here. Nothing was signed.');
    // This kind of address is always known here.
    other(!right && cid.startsWith('bafkrei'));
    const found = await Promise.race([
      fetched(c, true, wait).catch(() => null),
      new Promise<null>(done => setTimeout(() => done(null), wait)),
    ]);
    if (found === text) return 'found';
    // The address is right, so the gateway is at fault, or nobody has it now.
    if (right) return 'missing';
    // An error page is no proof. A document that belongs to the address is one.
    other(found !== null && (await names(cid, found)));
    check(false, 'Nobody has the document of this proposal right now, and its address does not show whether it is the text above. Nothing was signed. Try again later.');
  }

  // Shared answers are not all equally old, so for a few seconds after a pledge
  // they may not fit together, and one of them may be wrong. Then ask once more,
  // past the cache. That also replaces what the next visitor gets. If it didn't
  // help, the campaign itself can't be read. Then don't ask that way every minute.
  const failed = new Map<string, number>();
  async function readLive(input: unknown, linked?: Proposal, fresh = false): Promise<Model> {
    try {
      return await readOnce(input, linked, fresh);
    } catch (first) {
      if (fresh) throw late(first);
      const key = json(input);
      const lately = (failed.get(key) ?? 0) + 300_000 > Date.now();
      if (lately || first instanceof ServiceError || first instanceof Unopened) throw first;
      seen.clear();
      recent.clear();
      try {
        const model = await readOnce(input, linked, true);
        failed.delete(key);
        return model;
      } catch (again) {
        const e = late(again);
        if (!(e instanceof ServiceError)) failed.set(key, Date.now());
        throw e;
      }
    }
  }
  // Right after a pledge or at the change of an epoch, the service may know one
  // half of the news and not yet the other. That passes by itself, like no answer.
  const late = (e: unknown) => (e instanceof Error && LATE.includes(e.message) ? new ServiceError(e.message) : e);
  async function readOnce(input: unknown, linked: Proposal | undefined, fresh: boolean): Promise<Model> {
    const c = campaign(input);
    const from = fresh ? live : api;
    // chain.ts will ask for it next. This way it travels with the first questions.
    if (!fresh && !past.has(c.id)) void story(c.id, 0, false, read).catch(() => undefined);
    const [text, stopped, view] = await Promise.all([
      document(c, linked, fresh).catch(e => {
        // A link with another text is a mistake in any case.
        if (linked && metadataOf(linked) !== unread) throw e;
        return { problem: e };
      }),
      paused(),
      readChain(c, from).catch(async e => {
        if (!(e instanceof UnconfirmedOpening)) throw e;
        // Only an unspent seed proves that the opening did not confirm.
        throw new Unopened(c, (await unspentSeed(c, from).catch(() => false)) ? e.slot : undefined);
      }),
    ]);
    const state = verifyView(c, view);
    // Who wants to pledge has to read the proposal. Who wants their money back
    // does not, and a document can disappear in the meantime.
    const pledges = !view.ended && state.stage === 'Funding' && preprodMs(view.slot) < c.s.cutoffMs;
    const lost = typeof text !== 'string';
    if (lost && pledges) throw text.problem;
    const metadata = lost ? unread : text;
    return {
      c, ctx: context(c, view), metadata, history: view.history, paused: stopped,
      ...(view.ended ? { ended: view.ended } : {}),
    };
  }

  // Open campaigns on Preprod for the front page. Titles are what openers wrote.
  const list = async (from: Koios) => listOpen(from, (await head(from)).slot);
  const listCampaigns = () => {
    // The same here: ask by this device's clock. If that is wrong, listOpen() asks
    // again by the chain's.
    const slot = toSlot(Date.now());
    void openings(epochStart(epochOf(slot) - FUNDING_EPOCHS + 1), 0, false, read).catch(() => undefined);
    return list(api).catch(e => {
      if (e instanceof ServiceError) throw e;
      return list(live);
    });
  };

  // The campaign with this ID, or null. Then readLive() checks it like any other.
  // `fresh` goes past what visitors share, for somebody who tries again.
  const findCampaign = (id: string, fresh = false) => findOpening(fresh ? live : api, id);
  // Whether its ID alone leads to a campaign. Its opening was read with the rest.
  const findable = (m: { c: Campaign; history: { hash: string }[] }) => {
    const hash = m.history[0]?.hash;
    const row = seen.get(hash) as { cbor: string } | undefined;
    return !!row && readListing(hash, row.cbor)?.id === m.c.id;
  };

  // What a wallet has, by the chain and past every cache. Wallets can be behind
  // for a long time, and hide outputs. A clock here may be up to three minutes
  // fast, see assertFresh().
  const look = (id: string, name: WalletName, wanted = 0n, hurry = false): Look => ({
    unspent: addresses => unspentAt(live, addresses),
    read: refs => readCoins(live, refs),
    prove: coins => proven(live, coins),
    ...taken(storage(), id, toSlot(Date.now()) - 180),
    wanted,
    // Waiting means asking the wallet every two seconds.
    hurry: hurry || !WATCHED.includes(name),
    tell: (purse, listed) => told?.(name, purse, listed),
  });
  async function openLive(p: Proposal, cutoff: number, url: string, name: WalletName): Promise<LiveReview> {
    check(CID_URL.test(url), 'Enter the ipfs:// address of the file.');
    check(!(await paused()), 'New funding is paused.');
    const connected = await connect(name, undefined, undefined, undefined, look('', name, RESERVE));
    // Only now, because the wallet may have asked for permission first.
    const { slot, params } = await head(live);
    check(cutoff > slot, 'Select a future cutoff.');
    const ctx = { params, slot, registered: false, rewards: 0n };
    const metadata = metadataOf(p);
    const action = { kind: 'create', title: JSON.parse(metadata).body.title as string } as const;
    // The campaign's ID comes from the first output that is spent. One nonce, so
    // that the script is computed once for every try with the same one.
    const nonce = newNonce();
    const { wallet, made } = pay(connected.purse, params, 'create', RESERVE + BigInt(params.key_deposit), w => {
      const c = freeze(params, w.funds.ref, 'standalone', url, metadata, cutoff, w.change, nonce);
      openable(c.s);
      return { c, tx: build(c, ctx, w, action) };
    });
    const { c, tx } = made;
    await document(c, undefined, true);
    const cid = url.slice(7);
    check((await names(cid, metadata)) || !cid.startsWith('bafkrei'), 'This address belongs to another document. Check the pin and its address.');
    checkCosts(tx);
    // document() has just read it from there, and compared it with this text.
    return { model: { c, ctx, metadata, history: [] }, action, session: { ...connected, wallet }, wallet, tx, document: 'found' };
  }

  async function reviewLive(
    c: Campaign,
    kind: Exclude<Action['kind'], 'create'>,
    name: WalletName,
    pledge?: bigint,
    payee?: string,
    linked?: Proposal,
    signer?: string,
    hurry = false,
  ): Promise<LiveReview> {
    const from = Date.now();
    const model = await readLive(c.s, linked, true);
    if (kind === 'pledge') check(!model.paused, 'New funding is paused.');
    if (kind === 'claim' || kind === 'refund')
      check(
        payee && model.ctx.current?.state.credits.some(x => x.address === payee),
        'No outstanding balance for this address.',
      );
    // Repayments never wait for this.
    const found = kind === 'pledge' || kind === 'submit' ? await locate(c, model.metadata) : undefined;
    // After losing a race, spend the same wallet output again. See mayReplace().
    const last = getPending(storage(), c.id);
    const keep = last && overtaken(last, model.history) ? last.funds : undefined;
    const { session, tx, action } = await prepare(c, model.metadata, model.ctx, name, kind, pledge, payee, keep, signer, look(c.id, name, pledge, hurry));
    // The wallet may have taken long to show the output again, or never does. A
    // preview has to be signed within 90 seconds, so make a new one.
    if (keep && !hurry && Date.now() - from > 20_000) return reviewLive(c, kind, name, pledge, payee, linked, signer, true);
    checkCosts(tx);
    return { model, session, tx, action, wallet: session.wallet, ...(found ? { document: found } : {}) };
  }

  // Runs right before the wallet prompt. Read the chain again, build the same
  // transaction again, and let a public node run the contract on it.
  async function evaluateLive(review: LiveReview, chain: Koios = live, local: Host['evaluate'] = evaluate) {
    const { model, wallet, action, tx } = review;
    const { c, ctx } = model;
    const now: Context =
      action.kind === 'create'
        ? { ...(await head(chain)), registered: false, rewards: 0n }
        : context(c, await readChain(c, chain));
    check(
      now.slot >= ctx.slot && now.slot - ctx.slot <= 90,
      'This preview is too old. Review the transaction again.',
    );
    check(
      now.current?.ref === ctx.current?.ref,
      'Someone else changed the campaign first. Nothing was signed. Review again.',
    );
    await verifyCoins(chain, coinsOf(wallet));
    const again = build(c, { ...now, slot: ctx.slot }, wallet, action);
    check(again.txId === tx.txId, 'The campaign changed. Review the transaction again.');
    // Deterministic, so a failure here is one the network would have as well. It
    // also means that no single service decides whether a transaction is safe.
    await local(review).catch(() => check(false, 'The contract refused this transaction. Nothing was signed.'));
    const result = mapOgmiosEvaluation(await chain('ogmios', { cbor: tx.unsigned }));
    check(result && 'redeemers' in result, 'The contract refused this transaction. Nothing was signed.');
    verifyEvaluation(
      tx,
      result.redeemers.map(e => ({
        tag: e.redeemer_tag,
        index: e.redeemer_index,
        mem: Number(e.ex_units.mem),
        steps: Number(e.ex_units.steps),
      })),
    );
    return tx.txId;
  }

  async function approveLive(r: LiveReview, onPending: (p: Pending) => void) {
    const { session, tx, action, model } = r;
    check(enabled && !model.demo, 'Preprod wallet access is disabled.');
    if (action.kind === 'create' || action.kind === 'pledge')
      check(!(await paused()), 'New funding is paused.');
    assertFresh(model.ctx.slot);
    await signAndRelay(session, model.c.id, tx, model.ctx.slot, () => evaluateLive(r), storage(), onPending);
  }

  return { api, live, readLive, listCampaigns, findCampaign, findable, openLive, reviewLive, evaluateLive, approveLive };
}
