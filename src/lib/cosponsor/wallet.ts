import { CBOR, Transaction } from '@evolution-sdk/evolution';
import { bytesToHex as hex, hexToBytes as bytes } from '../crypto/hex.js';
import { blake2b224 } from '../crypto/blake.js';
import { verifyEd25519 } from '../crypto/ed25519.js';
import { ADDRESS, HASH, REF, ada, check, digest, encode, keyOf, preprodMs } from './campaign.js';
import { decode } from './cbor.js';
import { checkCosts, coinsOf, same, set, spends, type Coin, type WalletInputs, type Preview } from './builder.js';
import { ADDRESSES, OUTPUTS, assertFresh, json, readOutput, type proven, type readCoins, type unspentAt } from './chain.js';
import { APART, byAmount, later, messages, usual, type Purse } from './coins.js';

// The name under which a wallet has put itself into the page, such as 'vespr'.
export type WalletName = string;
// Tried with real transactions on public Preprod. Every other wallet goes through
// the same checks, but nobody knows yet whether it gets that far.
export const TESTED: readonly WalletName[] = ['eternl', 'lace', 'vespr'];
// These may be asked every few seconds: that opens no window. Of all others nobody
// knows it, so they are only asked after a click.
export const WATCHED: readonly WalletName[] = ['eternl', 'lace'];
// Not offered here, on purpose. Decided by Nicolas Cerny on 1 January 2027.
const LEFT_OUT = /^(secondfi|yoroi)/i;
export interface Bridge {
  getNetworkId(): Promise<number>;
  cip142?: { getNetworkMagic(): Promise<number> };
  getUtxos(): Promise<string[] | null>;
  // Every wallet should have both. Without them the other calls have to do.
  getUsedAddresses?(): Promise<string[]>;
  getUnusedAddresses?(): Promise<string[]>;
  getChangeAddress(): Promise<string>;
  getRewardAddresses(): Promise<string[]>;
  signData(address: string, hash: string): Promise<{ key: string; signature: string }>;
  signTx(tx: string, partial: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
}
export interface Extension {
  name?: unknown;
  icon?: unknown;
  supportedExtensions?: { cip: number }[];
  isEnabled?(): Promise<boolean>;
  enable(opts?: { extensions: { cip: number }[] }): Promise<Bridge>;
}
// `wallet`: what one transaction spends. `purse`: all there is. See coins.ts.
export type Session = { api: Bridge; wallet: WalletInputs; name: WalletName; purse: Purse };

// The name of an output that the wallet lists, and what is in it if it can be used.
// `amount`: its ADA in any case, only for a message.
export function listing(raw: string): { ref: string; coin: Coin | null; amount: bigint } | null {
  // Anyone can send an output here. One that cannot be read is only left out.
  let pair: unknown;
  try {
    pair = decode(bytes(raw));
  } catch {
    return null;
  }
  if (!Array.isArray(pair) || pair.length !== 2) return null;
  const [id, out] = pair;
  if (
    !Array.isArray(id) ||
    !(id[0] instanceof Uint8Array) ||
    id[0].length !== 32 ||
    typeof id[1] !== 'bigint' ||
    id[1] < 0n ||
    id[1] > 65535n
  )
    return null;
  const ref = `${hex(id[0])}#${id[1]}`;
  const held: unknown = Array.isArray(out) ? out[1] : out instanceof Map ? out.get(1n) : undefined;
  const ada = Array.isArray(held) ? held[0] : held;
  return { ref, coin: readOutput(ref, out), amount: typeof ada === 'bigint' ? ada : 0n };
}
// CIP-30 errors are { code, info } without a message, and one code means
// something else in each call. So every call names its own step.
export type Step = 'connect' | 'read' | 'sign';
export function walletProblem(step: Step, e: unknown) {
  const code = (e as { code?: unknown } | null)?.code;
  const said = walletText(e);
  // Only Eternl says this, and only when nothing is there on the chosen network. It
  // is not locked then. Seen with 2.4.3.3.
  if (step === 'connect' && said.endsWith(' no account set'))
    return 'Eternl has no wallet on the network that is chosen there. At the top right of Eternl, choose “Pre-Production testnet”, add your wallet there, then try again.';
  if (step === 'sign' && code === 2) return 'You declined in the wallet. Nothing was sent.';
  if (step === 'sign' && code === 1)
    return 'This wallet account cannot sign this transaction. Check that you did not switch accounts. Nothing was sent.';
  if (code === -4) return 'You switched accounts in the wallet. Nothing was sent. Review again.';
  // Typhon 3.2.38 has one code for a no and for a site that it doesn't know.
  if (step === 'sign' && code === -3)
    return 'The wallet did not sign. Either you declined, or it is no longer connected to this site. Nothing was sent.';
  if (code === -3)
    return step === 'connect'
      ? 'The wallet did not allow this site. Allow it in the wallet, then try again.'
      : 'The wallet is no longer connected to this site. Try again to reconnect.';
  return {
    connect: `The wallet did not connect. Unlock it and select Preprod, then try again.${said}`,
    read: `The wallet did not answer. Unlock it, then try again.${said}`,
    sign: `The wallet did not sign. Nothing was sent.${said}`,
  }[step];
}
// Some wallets never answer a question that they can't answer. A review is too old
// to sign after three minutes anyway, see assertFresh().
const SIGNING = 180_000;
// Two minutes for a question: somebody may have to unlock the wallet first.
const LIMIT: Record<Step, number | undefined> = { connect: undefined, read: 120_000, sign: SIGNING };
const within = <T>(answer: Promise<T>, ms?: number) =>
  new Promise<T>((yes, no) => {
    const timer = ms === undefined ? undefined : setTimeout(() => no(new Error()), ms);
    Promise.resolve(answer).then(yes, no).finally(() => clearTimeout(timer));
  });
async function ask<T>(step: Step, call: () => Promise<T>, ms = LIMIT[step]): Promise<T> {
  try {
    return await within(call(), ms);
  } catch (e) {
    throw new Error(walletProblem(step, e), { cause: e });
  }
}
const sum = (list: Coin[]) => list.reduce((n, x) => n + x.amount, 0n);
// Asks the chain, past every cache. The wallet's own list is a hint: it can be
// behind for a long time, and leaves out what is set aside as collateral.
export interface Look {
  unspent(addresses: string[]): ReturnType<typeof unspentAt>;
  read(refs: string[]): ReturnType<typeof readCoins>;
  prove(coins: Coin[]): ReturnType<typeof proven>;
  // Outputs in other transactions of this browser that may still confirm, with
  // the last slot in which they can. And those of lost ones. See taken().
  busy: Map<string, number>;
  again?: Set<string>;
  // About how much is needed, so as not to ask for more outputs than that takes.
  wanted: bigint;
  // Do not wait for the wallet to show the output of a lost transaction.
  hurry?: boolean;
  // Hears what was found, also when it is not enough. `listed`: what the wallet
  // itself shows. For the balance that a page shows.
  tell?(purse: Purse, listed: Coin[]): void;
}
// One question names up to 17 outputs. Few wallets have more. Then three more
// questions travel together.
const LOOKED_AT = 4 * OUTPUTS;
// And three groups of addresses. Those with something the wallet shows come first.
const NAMED = 3 * ADDRESSES;
type Seen = Awaited<ReturnType<typeof inspect>>;
// `certain`: the wallet itself has said that it is on Preprod.
async function fill({ change, own, listed, left, odd, refs }: Seen, keep: string | undefined, look: Look, certain: boolean): Promise<Purse> {
  const { coins: found, all } = await look.unspent(own.slice(0, NAMED));
  const there = new Set(found.map(x => x.ref));
  // A testnet wallet may be set to Preview. Then nothing in it is known here. Its
  // addresses are the same there, so they can still have something on Preprod. What
  // it shows has to be on Preprod then, or what this browser has spent there before:
  // after a lost race, a wallet can show the wrong output for a long time.
  const before = [keep, ...(look.again ?? []), ...look.busy.keys()];
  const sure = certain || !all || !found.length || [...refs, ...before].some(x => x && there.has(x));
  check(
    sure || refs.length,
    'Your wallet shows no test ADA, but there is some at its address on Preprod. If you just received it, wait a minute. Otherwise check that the wallet is set to Preprod, not to Preview, reload it, then try again.',
  );
  check(
    sure && (found.length || !listed.length),
    'Preprod knows none of the test ADA in your wallet. If you just received it, wait a minute. Otherwise check that the wallet is set to Preprod, not to Preview, reload it, then try again.',
  );
  const shown = new Map(listed.map(x => [x.ref, x]));
  const extra = listed.filter(x => !there.has(x.ref));
  // With thousands of outputs, not all of them were in the answer.
  const free = [...found, ...(all ? [] : extra)].filter(x => !look.busy.has(x.ref) && !odd.has(x.ref)).sort(byAmount);
  // The largest ones can be spent, and the smallest one that is enough becomes
  // the collateral. Between them nothing is missed that would be chosen.
  const small = free.findLast(x => x.amount >= APART);
  const first = free.filter(x => x.ref === keep || x === small);
  const order = [...first, ...free.filter(x => !first.includes(x))];
  let coins: Coin[] = [];
  let bound = [...odd.values()].reduce((n, x) => n + x, 0n);
  for (const [from, to] of [[0, OUTPUTS], [OUTPUTS, LOOKED_AT]]) {
    const part = order.slice(from, to);
    const parts = Array.from({ length: Math.ceil(part.length / OUTPUTS) }, (_, i) => part.slice(i * OUTPUTS, i * OUTPUTS + OUTPUTS));
    const answers = await Promise.all(parts.map(x => look.read(x.map(y => y.ref))));
    for (const [i, x] of part.entries()) {
      const coin = answers[Math.floor(i / OUTPUTS)].get(x.ref);
      if (coin === 'other') bound += x.amount;
      if (typeof coin !== 'object' || coin.address !== x.address || coin.amount !== x.amount) continue;
      // Where the wallet knows an output as well, both have to say the same.
      if (!shown.has(x.ref) || same(coin, shown.get(x.ref)!)) coins.push(coin);
    }
    if (sum(coins.filter(x => !x.tokens)) >= look.wanted + 2n * APART) break;
  }
  // What only the service knows needs a proof.
  const silent = coins.filter(x => !shown.has(x.ref));
  if (silent.length) {
    const good = new Set(await look.prove(silent));
    coins = coins.filter(x => shown.has(x.ref) || good.has(x));
  }
  return {
    change, own, left, keep, coins: coins.sort(byAmount),
    hidden: new Set(coins.filter(x => !shown.has(x.ref)).map(x => x.ref)),
    gone: all ? sum(extra) : 0n,
    busy: sum(found.filter(x => look.busy.has(x.ref))),
    until: Math.max(0, ...look.busy.values()),
    again: look.again,
    rest: sum(order.slice(LOOKED_AT)),
    bound,
  };
}
// `everywhere`: also the addresses that are empty by what the wallet shows.
async function inspect(api: Bridge, everywhere = true) {
  check((await ask('read', () => api.getNetworkId())) === 0, 'Select Preprod in your wallet. Mainnet is disabled.');
  if (api.cip142)
    check(
      (await ask('read', () => api.cip142!.getNetworkMagic())) === 1,
      'Select Preprod in your wallet.',
    );
  const given: unknown = await ask('read', () => api.getChangeAddress());
  const change = typeof given === 'string' ? given.toLowerCase() : '';
  check(ADDRESS.test(change), 'A Preprod payment key address is required.');
  // Do not request automatic collateral creation. The preview always shows which
  // output is the collateral, its return and the most that can be lost.
  const outputs: unknown = (await ask('read', () => api.getUtxos())) ?? [];
  check(Array.isArray(outputs), walletProblem('read', null));
  const read = outputs.map(listing).filter(x => x !== null);
  const all = [...new Map(read.flatMap(x => (x.coin ? [[x.ref, x.coin] as const] : []))).values()].sort(byAmount);
  // With a datum or a script, says the wallet. Then nobody else can deny it.
  const odd = new Map(read.filter(x => !x.coin).map(x => [x.ref, x.amount]));
  const named = async (call?: () => Promise<string[]>) => {
    const list = call && (await within(call.call(api), 30_000).catch(() => null));
    return (Array.isArray(list) ? list : []).filter(x => typeof x === 'string').map(x => x.toLowerCase());
  };
  const used = everywhere ? await named(api.getUsedAddresses) : [];
  const more = used.length || !everywhere ? used : await named(api.getUnusedAddresses);
  // Leave out what belongs to another staking key. Anyone can send an output to
  // an address with this person's payment key and a stranger's staking key. A
  // pledge from there would be paid back to that address, where a wallet may not
  // show it. An address without a staking part is only this person's.
  const mine = (address: string) => ADDRESS.test(address) && ['', change.slice(58)].includes(address.slice(58));
  const listed = all.filter(x => mine(x.address));
  const own = [...new Set([change, ...listed.map(x => x.address), ...more])].filter(mine);
  // `refs`: everything that the wallet shows, also what can't be used here.
  return { change, own, listed, odd, refs: read.map(x => x.ref), left: sum(all) - sum(listed) };
}
export type Extensions = Record<string, Extension | undefined>;
export const injected = () => (window as unknown as { cardano?: Extensions }).cardano;
// One wallet of the page. VESPR 300.4.4.1 answers to every name that somebody asks
// for, also to 'eternl'. So only a name that is really there counts.
export function entry(name: WalletName, extensions: Extensions | undefined = injected()): Extension | undefined {
  try {
    if (LEFT_OUT.test(name)) return undefined;
    const found: unknown = extensions && Object.hasOwn(extensions, name) ? extensions[name] : undefined;
    return typeof found === 'object' && typeof (found as Extension | null)?.enable === 'function' ? (found as Extension) : undefined;
  } catch {
    return undefined;
  }
}
// `label` and `icon` come from the wallet. Short, without characters that nobody
// sees, and only a picture that loads nothing.
export type Installed = { name: WalletName; label: string; icon?: string };
const short = (x: unknown) =>
  typeof x === 'string' ? [...x.replace(/\s+/g, ' ').replace(/\p{C}/gu, '').trim()].slice(0, 24).join('').trim() : '';
// A wallet can be odd enough to throw when somebody reads these. That must not stop
// the page.
const say = (name: WalletName, what: 'name' | 'icon', extensions?: Extensions): unknown => {
  try {
    return entry(name, extensions)?.[what];
  } catch {
    return undefined;
  }
};
export const labelOf = (name: WalletName, extensions?: Extensions) => short(say(name, 'name', extensions)) || short(name) || '?';
// Wallets put themselves under these names as well: Begin 2.6.3 under 'nami', NuFi
// 37.0.2 under 'eternl' if somebody wants that.
const BORROWED = ['eternl', 'nami'];
// Every wallet in this page, once. Begin is there twice, with the same function
// behind both names. Which networks a wallet knows, it says to nobody
// before it is connected.
export function installed(extensions: Extensions | undefined = injected()): Installed[] {
  const found = new Map<Extension['enable'], WalletName>();
  let names: WalletName[] = [];
  try {
    names = Object.keys(extensions ?? {});
  } catch {
    // Nobody can look into it.
  }
  for (const name of names) {
    const enable = entry(name, extensions)?.enable;
    if (!enable || LEFT_OUT.test(short(say(name, 'name', extensions)))) continue;
    const other = found.get(enable);
    if (other === undefined || BORROWED.includes(other)) found.set(enable, name);
  }
  return [...found.values()].map(name => {
    const icon = say(name, 'icon', extensions);
    const picture = typeof icon === 'string' && icon.length < 500_000 && /^data:image\/(png|svg\+xml|webp|jpeg|gif)[;,]/i.test(icon);
    return { name, label: labelOf(name, extensions), ...(picture ? { icon } : {}) };
  });
}
// Asks the wallet for permission. It opens its window, unless it knows this site.
// `ms`: how long to wait for an answer. Without it, as long as the person needs.
export async function enable(name: WalletName, extensions: Extensions | undefined = injected(), ms?: number) {
  const ext = entry(name, extensions);
  check(ext, 'Install or unlock the selected wallet.');
  const supports = Array.isArray(ext.supportedExtensions) && ext.supportedExtensions.some(x => x?.cip === 142);
  const api = await ask('connect', () =>
    ext.enable(supports ? { extensions: [{ cip: 142 }] } : undefined),
    ms,
  );
  // Not every wallet throws after a no. Begin 2.6.3 gives an empty object then, and
  // GeroWallet 2.8.5 null.
  if (typeof (api as Bridge | null | undefined)?.getNetworkId !== 'function') {
    const no = { code: -3 };
    throw new Error(walletProblem('connect', no), { cause: no });
  }
  // Better now than after the signature.
  check(
    (['getChangeAddress', 'getUtxos', 'signTx', 'submitTx'] as const).every(x => typeof api[x] === 'function'),
    'This wallet can’t do everything that this page needs. Try it with Eternl or Lace.',
  );
  check(!supports || api.cip142, 'Wallet did not enable network verification.');
  return api;
}
// What stands at the top of a page: whose wallet this is, and what it can spend
// as far as the wallet itself shows it. The same outputs count as in connect(),
// but nobody asks the chain. No signature relies on it.
export async function glance(api: Bridge) {
  const { change, listed } = await inspect(api, false);
  return { address: change, coins: listed };
}
export async function connect(
  name: WalletName,
  extensions?: Extensions,
  // The wallet output of a lost transaction. See mayReplace().
  keep?: string,
  // Eternl offers it again after up to a minute.
  tries = 45,
  look?: Look,
): Promise<Session> {
  const api = await enable(name, extensions, SIGNING);
  let seen = await inspect(api);
  const holds = () => !keep || seen.listed.some(x => x.ref === keep);
  for (let i = 1; i < tries && !holds() && !look?.hurry; i++) {
    await new Promise(done => setTimeout(done, 2000));
    seen = await inspect(api);
  }
  // Whether the wallet shows it or not, the chain decides. Without the chain,
  // nobody knows.
  check(
    look || holds(),
    'Your wallet still holds the test ADA of your last transaction. Wait one to three minutes, then try again.',
  );
  const { change, own, listed, left } = seen;
  const purse = look
    ? await fill(seen, keep, look, !!api.cip142)
    : { change, own, left, keep, coins: listed, hidden: new Set<string>(), gone: 0n, busy: 0n, until: 0, rest: 0n };
  look?.tell?.(purse, listed);
  // A second try has to spend the same output as the first one, or both could
  // count. If that one is spent, nobody here can tell by what. So never take
  // another one in its place: the first try has to expire before.
  check(!keep || purse.coins.some(x => x.ref === keep), messages.spent);
  if (!purse.coins.length) {
    // Say what would help.
    check(!purse.busy, later(purse.until));
    check(!purse.gone, messages.outdated);
    check(
      !left,
      `Your wallet can spend 0 tADA here. Its ${ada(left)} tADA is under another staking key than your wallet’s current address. Send it to your current address, wait a minute, then try again.`,
    );
    check(
      !purse.bound,
      `Your wallet can spend 0 tADA here. Its ${ada(purse.bound ?? 0n)} tADA does not count, because it lies in outputs with a datum or a script. Those belong to other applications, and spending them here could break something there. Take it out in the application that it belongs to, or use other test ADA.`,
    );
    check(false, 'There is no test ADA in this wallet that can be spent here. If you just sent a transaction, wait one to three minutes. Otherwise get some from the faucet first.');
  }
  return { api, name, purse, wallet: usual(purse) };
}
export async function sameWallet({ api, wallet, purse }: Session) {
  const { change, listed, own } = await inspect(api);
  check(
    change === wallet.change &&
      coinsOf(wallet).every(x =>
        // One that the wallet didn't show at the review was checked on the chain.
        purse.hidden.has(x.ref) ? own.includes(x.address) : listed.some(c => same(c, x)),
      ),
    'Your account or wallet inputs changed. Review a new transaction.',
  );
}
export async function withWitnesses(tx: Preview, witnessHex: string) {
  const decoded = CBOR.fromCBORHex(tx.unsigned);
  check(
    Array.isArray(decoded) && decoded[1] instanceof Map && decoded[2] === true,
    'Invalid transaction preview.',
  );
  const walletSet = decode(bytes(witnessHex));
  check(walletSet instanceof Map && walletSet.size === 1, 'A payment-key witness set is required.');
  const v = walletSet.get(0n);
  const keys = Array.isArray(v) ? v : v?.tag === 258 ? v.value : null;
  const required = new Set(tx.requiredKeys);
  check(
    Array.isArray(keys) && keys.length === required.size,
    'Unexpected or missing payment signatures.',
  );
  for (const entry of keys) {
    check(Array.isArray(entry) && entry.length === 2, 'Invalid witness.');
    const [pub, sig] = entry;
    check(
      pub instanceof Uint8Array &&
        pub.length === 32 &&
        sig instanceof Uint8Array &&
        sig.length === 64 &&
        required.delete(hex(blake2b224(pub))) &&
        (await verifyEd25519(sig, bytes(tx.txId), pub)).ok,
      'The wallet did not sign the preview with the expected keys.',
    );
  }
  decoded[1].set(0n, set(keys));
  const signed = encode(decoded);
  check(
    !required.size &&
      digest(Transaction.extractBodyBytes(signed)) === tx.txId &&
      signed.length <= tx.signedSize,
    'Signed body or size changed.',
  );
  return hex(signed);
}
// `spends` is the campaign state output the transaction spends. An opening
// spends none.
// `funds` is the wallet output it spends, `more` are the others.
// `sent` is when, by the clock of this device.
// `lost`: the page has seen on the chain that somebody else went first.
export type Pending = { txId: string; ttl: number; spends?: string; funds?: string; more?: string[]; sent?: number; lost?: true };
// Someone else changed the campaign first. The lost transaction and a retry that
// spends the same wallet output exclude each other on the ledger, also after a
// rollback and also when the chain data is wrong. So nobody can pledge twice.
export const mayReplace = (p: Pending, spends: string | undefined, funds: string) =>
  !!p.spends && !!p.funds && !!spends && p.funds === funds && p.spends !== spends;
// Only one transaction can change a campaign at a time, so with several people
// around, someone else often goes first. Seen with real wallets on 29 December 2026.
// It takes a history that has the state this transaction spends, and a step after
// it. A history without that state is older than the review: somebody pledged after
// the page was loaded, and the page has not read it yet. That decides nothing.
export function overtaken(p: Pending, history: { ref: string; hash: string }[]) {
  const from = history.findIndex(x => x.ref === p.spends);
  return from >= 0 && from < history.length - 1 && !history.some(x => x.hash === p.txId);
}
// A retry is safe at once, because it spends the same wallet output.
export const blocked = (p: Pending | null, history: { ref: string; hash: string }[]) =>
  !!p && !(p.funds && overtaken(p, history));
// Whether this history would decide that a transaction from this browser is lost.
// Shared answers are up to 15 seconds old and may miss it. If they decided, a
// second pledge could follow the first. Only a fresh read may.
export function doubtful(storage: Storage, id: string, history: { ref: string; hash: string }[], slot: number) {
  const known = (p: Pending | null) => !p || history.some(x => x.hash === p.txId);
  const p = getPending(storage, id);
  const behind = !!p?.spends && !history.some(x => x.ref === p.spends);
  return p ? !known(p) && (slot >= p.ttl || behind || overtaken(p, history)) : !known(getPending(storage, `${id}.observed`));
}
export function pendingStatus(
  p: Pending,
  history: { hash: string }[],
  slot: number,
  stale: boolean,
) {
  if (stale) return 'pending';
  if (history.some(x => x.hash === p.txId)) return 'confirmed';
  return slot >= p.ttl ? 'expired' : 'pending';
}
export const pendingKey = (id: string) => `cosponsor.preprod.${id}`;
export function getPending(storage: Storage, id: string): Pending | null {
  const raw = storage.getItem(pendingKey(id));
  if (!raw) return null;
  const p = JSON.parse(raw);
  check(
    HASH.test(p?.txId) &&
      Number.isSafeInteger(p.ttl) &&
      p.ttl > 0 &&
      (p.spends === undefined || REF.test(p.spends)) &&
      (p.funds === undefined || REF.test(p.funds)) &&
      (p.more === undefined || (Array.isArray(p.more) && p.more.every((x: unknown) => typeof x === 'string' && REF.test(x)))) &&
      (p.sent === undefined || Number.isSafeInteger(p.sent)),
    'Unreadable pending record. Check your wallet history first.',
  );
  return {
    txId: p.txId,
    ttl: p.ttl,
    ...(p.spends ? { spends: p.spends as string } : {}),
    ...(p.funds ? { funds: p.funds as string } : {}),
    ...(p.more ? { more: p.more as string[] } : {}),
    ...(p.sent ? { sent: p.sent as number } : {}),
    ...(p.lost === true ? { lost: true as const } : {}),
  };
}
// Outputs in transactions of this browser to other circles. Those that may still
// confirm are `busy` until their last slot. Two circles could otherwise be
// promised the same output, and only one of them would get it. One that lost a
// race is free `again`: whoever spends its output excludes it for good.
export function taken(storage: Storage, id: string, slot: number) {
  const [busy, again] = [new Map<string, number>(), new Set<string>()];
  for (let i = 0; i < storage.length; i++) {
    const other = storage.key(i)?.slice(pendingKey('').length);
    if (!other || storage.key(i) !== pendingKey(other) || other === id) continue;
    let p: Pending | null = null;
    try {
      p = getPending(storage, other);
    } catch {
      // Unreadable. It only counts in its own campaign.
    }
    if (!p?.funds || p.ttl <= slot) continue;
    if (p.lost) again.add(p.funds);
    else for (const ref of [p.funds, ...(p.more ?? [])]) busy.set(ref, Math.max(p.ttl, busy.get(ref) ?? 0));
  }
  return { busy, again };
}
// A transaction can disappear after the first block in which we see it.
// Retain the last observation through its validity interval so a rollback
// restores the pending lock even after a page reload.
export function reconcilePending(
  storage: Storage,
  id: string,
  history: { hash: string; ref: string }[],
  slot: number,
  stale: boolean,
) {
  const key = pendingKey(id);
  const observed = `${id}.observed`;
  const last = getPending(storage, observed);
  let pending = getPending(storage, id);
  if (stale) return { pending, notice: '' };
  let notice = '';
  if (!pending && last && pendingStatus(last, history, slot, false) !== 'confirmed') {
    pending = last;
    notice = 'A previously confirmed transaction disappeared. Checking for a rollback.';
    storage.setItem(key, json(last));
    storage.removeItem(pendingKey(observed));
  }
  if (pending) {
    const outcome = pendingStatus(pending, history, slot, false);
    if (outcome === 'confirmed') {
      storage.setItem(pendingKey(observed), json(pending));
      notice = 'Confirmed on Preprod.';
    } else if (outcome === 'expired') {
      // Only one transaction can spend the state output. If another one did,
      // the history may lack this one only because the data source lies.
      notice =
        !pending.spends || history.at(-1)?.ref === pending.spends
          ? 'The transaction expired without a confirmed payment. Check the history below before making a new attempt.'
          : 'According to the chain data, someone else’s transaction went first and yours did not go through. Your test ADA should still be in your wallet. Check the balance there before you try again.';
    }
    if (outcome !== 'pending') {
      storage.removeItem(key);
      pending = null;
    } else if (!!pending.lost !== overtaken(pending, history)) {
      // Another circle may use its output now, see taken(). Or no longer, after
      // a rollback.
      const { lost, ...rest } = pending;
      pending = lost ? rest : { ...rest, lost: true };
      storage.setItem(key, json(pending));
    }
  }
  return { pending, notice };
}
export function lockOnce() {
  let busy = false;
  return async (fn: () => Promise<void>) => {
    if (busy) return;
    busy = true;
    try {
      await fn();
    } finally {
      busy = false;
    }
  };
}
// What the wallet said about a failed relay, as short plain text. It may help
// the user, but it never proves that the transaction was not relayed.
function walletText(e: unknown) {
  // CIP-30 wallets throw { code, info }. Others throw an Error or a string.
  const x = e as { info?: unknown; message?: unknown } | null | undefined;
  const text = typeof e === 'string' ? e : (x?.info ?? x?.message);
  if (typeof text !== 'string') return '';
  const plain = text.replace(/[\p{C}\s]+/gu, ' ').trim();
  return plain && ` Wallet message: ${[...plain].slice(0, 200).join('')}`;
}
export async function signAndRelay(
  session: Session,
  id: string,
  tx: Preview,
  slot: number,
  evaluate: () => Promise<string>,
  store: Storage,
  onPending: (p: Pending) => void,
) {
  const { api, wallet } = session;
  // Every opening gets a new campaign ID, and a wallet may offer another
  // output for a retry while the first opening is still valid. Lock every
  // opening from this browser until the chain passes the last one's TTL.
  const seed = tx.setup ? 'opening' : '';
  const inputs = (tx.body.get(0n) as { value: [Uint8Array, bigint][] }).value;
  const own = new Set(coinsOf(wallet).map(x => x.ref));
  const refs = inputs.map(([h, i]) => `${hex(h)}#${i}`);
  const state = refs.find(r => !own.has(r));
  const checkPreview = () => {
    assertFresh(slot);
    check(preprodMs(tx.ttl) > Date.now(), 'Transaction expired. Refresh the campaign.');
    checkCosts(tx);
    const earlier = getPending(store, id);
    check(
      !earlier || mayReplace(earlier, state, wallet.funds.ref),
      'A previous transaction is still pending. Check its status before retrying.',
    );
    // Compare with the reviewed chain slot. A device clock that passes
    // assertFresh() can still be up to 180 s fast.
    const opening = seed && getPending(store, seed);
    check(
      !opening || opening.ttl <= slot,
      'An earlier opening is still pending. Wait up to 15 minutes before retrying.',
    );
    check(
      tx.body.get(15n) === 0n &&
        coinsOf(wallet).every(x => tx.requiredKeys.includes(keyOf(x.address))) &&
        // As the collateral alone it would not exclude an earlier try.
        spends(wallet).every(x => refs.includes(x.ref)) &&
        digest(Transaction.extractBodyBytes(bytes(tx.unsigned))) === tx.txId &&
        digest(encode(tx.body)) === tx.txId,
      'Preview changed.',
    );
  };
  checkPreview();
  // The evaluator also matches every wallet output to the live Preprod UTxO
  // set. A testnet network ID alone cannot distinguish Preview from Preprod.
  check((await evaluate()) === tx.txId, 'Preprod evaluation did not match this transaction.');
  await sameWallet(session);
  checkPreview();
  // Partial, although this wallet holds every key that is needed. Lace 2.5.3
  // refuses a full signature when an input belongs to a script. The check in
  // withWitnesses() makes sure that no signature is missing.
  const witness = await ask('sign', () => api.signTx(tx.unsigned, true));
  const signed = await withWitnesses(tx, witness).catch(e => {
    if (TESTED.includes(session.name)) throw e;
    // What exactly is wrong stays in the cause.
    throw new Error('This page can’t use the signature of this wallet, so nothing was sent. Try it with Eternl or Lace, and please tell us which wallet this was.', { cause: e });
  });
  await sameWallet(session);
  checkPreview();
  const p = {
    txId: tx.txId,
    ttl: tx.ttl,
    ...(state ? { spends: state } : {}),
    funds: wallet.funds.ref,
    ...(wallet.more ? { more: wallet.more.map(x => x.ref) } : {}),
    sent: Date.now(),
  };
  // If the relay response is lost, preserve this exact ID across reloads.
  store.setItem(pendingKey(id), json(p));
  if (seed) store.setItem(pendingKey(seed), json(p));
  onPending(p);
  let relayed: unknown;
  let said = '';
  try {
    // It may have been sent all the same. The record above stays, and the chain decides.
    relayed = await within(api.submitTx(signed), 60_000);
  } catch (e) {
    said = walletText(e);
  }
  check(
    String(relayed).toLowerCase() === tx.txId,
    `Relay confirmation unavailable. Check this transaction on Preprod before retrying.${said}`,
  );
}
