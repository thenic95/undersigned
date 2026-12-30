import { CBOR, Transaction } from '@evolution-sdk/evolution';
import { bytesToHex as hex, hexToBytes as bytes } from '../crypto/hex.js';
import { blake2b224 } from '../crypto/blake.js';
import { verifyEd25519 } from '../crypto/ed25519.js';
import { ADDRESS, HASH, REF, ada, check, digest, encode, keyOf, preprodMs } from './campaign.js';
import { decode } from './cbor.js';
import { MORE, checkCosts, coinsOf, set, type Coin, type WalletInputs, type Preview } from './builder.js';
import { assertFresh, json, type sortCoins } from './chain.js';

export const wallets = ['eternl', 'lace'] as const;
export type WalletName = (typeof wallets)[number];
export interface Bridge {
  getNetworkId(): Promise<number>;
  cip142?: { getNetworkMagic(): Promise<number> };
  getUtxos(): Promise<string[] | null>;
  getChangeAddress(): Promise<string>;
  getRewardAddresses(): Promise<string[]>;
  signData(address: string, hash: string): Promise<{ key: string; signature: string }>;
  signTx(tx: string, partial: boolean): Promise<string>;
  submitTx(tx: string): Promise<string>;
}
interface Extension {
  supportedExtensions?: { cip: number }[];
  enable(opts?: { extensions: { cip: number }[] }): Promise<Bridge>;
}
// `spare`: further plain outputs, largest first. See gather().
// `left`: how much is under another staking key, and not used. See inspect().
// `gone`: how much the wallet offers that the chain doesn't have.
export type Session = { api: Bridge; wallet: WalletInputs; name: WalletName; spare?: Coin[]; left?: bigint; gone?: bigint };

export function coin(raw: string): Coin | null {
  // Anyone can send an output here. One that cannot be read is only left out.
  let pair: unknown;
  try {
    pair = decode(bytes(raw));
  } catch {
    return null;
  }
  if (!Array.isArray(pair) || pair.length !== 2) return null;
  const [ref, out] = pair;
  if (
    !Array.isArray(ref) ||
    !(ref[0] instanceof Uint8Array) ||
    ref[0].length !== 32 ||
    typeof ref[1] !== 'bigint' ||
    ref[1] < 0n ||
    ref[1] > 65535n
  )
    return null;
  const fields =
    Array.isArray(out) && out.length === 2
      ? out
      : out instanceof Map && out.size === 2
        ? [out.get(0n), out.get(1n)]
        : [];
  const [address, amount] = fields;
  if (
    !(address instanceof Uint8Array) ||
    !ADDRESS.test(hex(address)) ||
    typeof amount !== 'bigint' ||
    amount <= 0n
  )
    return null;
  return { ref: `${hex(ref[0])}#${ref[1]}`, address: hex(address), amount };
}
// CIP-30 errors are { code, info } without a message, and one code means
// something else in each call. So every call names its own step.
export type Step = 'connect' | 'read' | 'sign';
export function walletProblem(step: Step, e: unknown) {
  const code = (e as { code?: unknown } | null)?.code;
  const said = walletText(e);
  if (step === 'sign' && code === 2) return 'You declined in the wallet. Nothing was sent.';
  if (step === 'sign' && code === 1)
    return 'This wallet account cannot sign this transaction. Check that you did not switch accounts. Nothing was sent.';
  if (code === -4) return 'You switched accounts in the wallet. Nothing was sent. Review again.';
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
async function ask<T>(step: Step, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (e) {
    throw new Error(walletProblem(step, e), { cause: e });
  }
}
function elsewhere() {
  return 'Part of your test ADA is under another staking key than your wallet’s current address, and can’t be used here. Send it to your current address in two separate amounts, wait a minute, then try again.';
}
function outdated() {
  return 'Your wallet still shows test ADA that is spent, or that comes from a transaction that didn’t go through. Reload the wallet or restart the browser, then try again.';
}
const sum = (list: Coin[]) => list.reduce((n, x) => n + x.amount, 0n);
// One question to the chain names up to 17 outputs, see MAX_OUTPUTS in
// server/proxy.ts. Few wallets have more. Then up to three travel together.
const ASKED = 17;
const LOOKED_AT = 3 * ASKED;
// Asks the chain about outputs. Leaves out what doesn't exist there.
export type Probe = (coins: Coin[]) => ReturnType<typeof sortCoins>;
async function present(coins: Coin[], keep: string | undefined, probe: Probe) {
  // The largest ones can be spent, and the smallest one that is enough becomes
  // the collateral. Between them nothing is missed that would be chosen.
  const small = coins.findLast(x => x.amount >= 5_000_000n);
  const first = coins.filter(x => x.ref === keep || x === small);
  const asked = [...first, ...coins.filter(x => !first.includes(x)).slice(0, LOOKED_AT - first.length)];
  const parts = Array.from({ length: Math.ceil(asked.length / ASKED) }, (_, i) => asked.slice(i * ASKED, i * ASKED + ASKED));
  const answers = await Promise.all(parts.map(probe));
  const usable = new Set(answers.flatMap(x => x.usable));
  // A testnet wallet may be set to Preview. Then nothing in it is known here.
  check(
    !asked.length || answers.some(x => x.known),
    'Preprod knows none of the test ADA in your wallet. Check that the wallet is set to Preprod, not to Preview. If it is, reload it or restart the browser, then try again.',
  );
  return { coins: coins.filter(x => usable.has(x)), gone: sum(answers.flatMap(x => x.gone)) };
}
async function inspect(api: Bridge) {
  check((await ask('read', () => api.getNetworkId())) === 0, 'Select Preprod in your wallet. Mainnet is disabled.');
  if (api.cip142)
    check(
      (await ask('read', () => api.cip142!.getNetworkMagic())) === 1,
      'Select Preprod in your wallet.',
    );
  const change = (await ask('read', () => api.getChangeAddress())).toLowerCase();
  check(ADDRESS.test(change), 'A Preprod payment key address is required.');
  // Do not request automatic collateral creation. The preview always uses two
  // existing plain outputs and shows the return and maximum collateral loss.
  // Leave out what belongs to another staking key. Anyone can send an output to
  // an address with this person's payment key and a stranger's staking key. A
  // pledge from there would be paid back to that address, where a wallet may not
  // show it. An address without a staking part is only this person's.
  const all = ((await ask('read', () => api.getUtxos())) ?? []).map(coin).filter((x): x is Coin => !!x);
  const coins = all.filter(x => ['', change.slice(58)].includes(x.address.slice(58)));
  return { change, coins, left: sum(all) - sum(coins) };
}
export async function connect(
  name: WalletName,
  extensions: Record<string, Extension | undefined> = (
    window as unknown as { cardano: Record<string, Extension> }
  ).cardano,
  // The wallet output of a lost transaction. See mayReplace().
  keep?: string,
  // Eternl offers it again after up to a minute.
  tries = 45,
  probe?: Probe,
) {
  const ext = extensions?.[name];
  check(wallets.includes(name) && ext, 'Install or unlock the selected wallet.');
  const supports = ext.supportedExtensions?.some(x => x.cip === 142);
  const api = await ask('connect', () =>
    ext.enable(supports ? { extensions: [{ cip: 142 }] } : undefined),
  );
  check(!supports || api.cip142, 'Wallet did not enable network verification.');
  let { change, coins, left } = await inspect(api);
  for (let i = 1; keep && i < tries && !coins.some(x => x.ref === keep); i++) {
    await new Promise(done => setTimeout(done, 2000));
    ({ change, coins, left } = await inspect(api));
  }
  coins.sort((a, b) =>
    a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : a.ref.localeCompare(b.ref),
  );
  check(
    !keep || coins.some(x => x.ref === keep),
    'Your wallet still holds the test ADA of your last transaction. Wait one to three minutes, then try again.',
  );
  const offered = coins;
  let gone = 0n;
  if (probe) ({ coins, gone } = await present(coins, keep, probe));
  // A second try has to spend the same output as the first one, or both could
  // count. If that one is spent, nobody here can tell by what. So never take
  // another one in its place: the first try has to expire before.
  check(
    !keep || coins.some(x => x.ref === keep),
    'The test ADA of your last transaction is spent, so that one may still count. Wait up to 15 minutes until it has expired, then look at the pledges again.',
  );
  // Preserve the smallest usable collateral input, including when it is
  // the only large UTxO and a smaller one can cover a claim's network fee.
  const pair = (list: Coin[]) => {
    const collateral = list.findLast(x => x.amount >= 5_000_000n && x.ref !== keep);
    return { collateral, funds: list.find(x => (keep ? x.ref === keep : x.ref !== collateral?.ref)) };
  };
  const { funds, collateral } = pair(coins);
  if (!funds || !collateral) {
    // Say what would help. First: is it only what the chain doesn't have?
    const all = pair(offered);
    check(!all.funds || !all.collateral, outdated());
    // How a wallet looks after the faucet.
    check(
      coins.length !== 1 || coins[0].amount < 25_000_000n,
      'This needs two separate amounts. Send 20 tADA to your own address, wait a minute, then try again.',
    );
    check(left < 5_000_000n, elsewhere());
    check(false, 'Keep two plain ADA outputs in the wallet, including at least 5 tADA for separate collateral.');
  }
  const spare = coins.filter(x => x !== funds && x !== collateral);
  return { api, wallet: { change, funds, collateral } as WalletInputs, name, spare, left, gone };
}
// Room for the fee and the change. The builder has the exact check.
const MARGIN = 3_000_000n;
// Add outputs, largest first, until they cover the amount. All of them exist on
// the chain, if connect() could ask. The first one stays:
// it is what makes a retry and the lost transaction exclude each other.
export function gather<T extends Pick<Session, 'wallet' | 'spare' | 'left' | 'gone'>>(session: T, amount: bigint): T {
  const { funds, collateral } = session.wallet;
  const need = amount + MARGIN;
  const more: Coin[] = [];
  let have = funds.amount;
  for (const x of (session.spare ?? []).slice(0, MORE)) {
    if (have >= need) break;
    more.push(x);
    have += x.amount;
  }
  // Say what would help: only if it would be enough with that.
  check(have >= need || have + (session.gone ?? 0n) < need, outdated());
  check(have >= need || have + (session.left ?? 0n) < need, elsewhere());
  check(
    have >= need,
    `This needs about ${ada(need)} tADA. Your wallet can spend ${ada(have)} tADA, next to ${ada(collateral.amount)} tADA that it has to keep as collateral.`,
  );
  return more.length ? { ...session, wallet: { ...session.wallet, more } } : session;
}
export async function sameWallet({ api, wallet }: Session) {
  const { change, coins } = await inspect(api);
  check(
    change === wallet.change &&
      coinsOf(wallet).every(x =>
        coins.some(c => x.ref === c.ref && x.amount === c.amount && x.address === c.address),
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
// `funds` is the wallet output it spends.
// `sent` is when, by the clock of this device.
export type Pending = { txId: string; ttl: number; spends?: string; funds?: string; sent?: number };
// Someone else changed the campaign first. The lost transaction and a retry that
// spends the same wallet output exclude each other on the ledger, also after a
// rollback and also when the chain data is wrong. So nobody can pledge twice.
export const mayReplace = (p: Pending, spends: string | undefined, funds: string) =>
  !!p.spends && !!p.funds && !!spends && p.funds === funds && p.spends !== spends;
// Only one transaction can change a campaign at a time, so with several people
// around, someone else often goes first. Seen with real wallets on 29 December 2026.
export const overtaken = (p: Pending, history: { ref: string; hash: string }[]) =>
  !!p.spends && !history.some(x => x.hash === p.txId) && !!history.length && history.at(-1)!.ref !== p.spends;
// A retry is safe at once, because it spends the same wallet output.
export const blocked = (p: Pending | null, history: { ref: string; hash: string }[]) =>
  !!p && !(p.funds && overtaken(p, history));
// Whether this history would decide that a transaction from this browser is lost.
// Shared answers are up to 15 seconds old and may miss it. If they decided, a
// second pledge could follow the first. Only a fresh read may.
export function doubtful(storage: Storage, id: string, history: { ref: string; hash: string }[], slot: number) {
  const known = (p: Pending | null) => !p || history.some(x => x.hash === p.txId);
  const p = getPending(storage, id);
  return p ? !known(p) && (slot >= p.ttl || overtaken(p, history)) : !known(getPending(storage, `${id}.observed`));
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
      (p.sent === undefined || Number.isSafeInteger(p.sent)),
    'Unreadable pending record. Check your wallet history first.',
  );
  return {
    txId: p.txId,
    ttl: p.ttl,
    ...(p.spends ? { spends: p.spends as string } : {}),
    ...(p.funds ? { funds: p.funds as string } : {}),
    ...(p.sent ? { sent: p.sent as number } : {}),
  };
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
  const spends = inputs.map(([h, i]) => `${hex(h)}#${i}`).find(r => !own.has(r));
  const checkPreview = () => {
    assertFresh(slot);
    check(preprodMs(tx.ttl) > Date.now(), 'Transaction expired. Refresh the campaign.');
    checkCosts(tx);
    const earlier = getPending(store, id);
    check(
      !earlier || mayReplace(earlier, spends, wallet.funds.ref),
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
        digest(Transaction.extractBodyBytes(bytes(tx.unsigned))) === tx.txId &&
        digest(encode(tx.body)) === tx.txId,
      'Preview changed.',
    );
  };
  checkPreview();
  // The evaluator also matches both wallet outputs to the live Preprod UTxO
  // set. A testnet network ID alone cannot distinguish Preview from Preprod.
  check((await evaluate()) === tx.txId, 'Preprod evaluation did not match this transaction.');
  await sameWallet(session);
  checkPreview();
  const signed = await withWitnesses(
    tx,
    // Partial, although this wallet holds every key that is needed. Lace 2.5.3
    // refuses a full signature when an input belongs to a script. The check in
    // withWitnesses() makes sure that no signature is missing.
    await ask('sign', () => api.signTx(tx.unsigned, true)),
  );
  await sameWallet(session);
  checkPreview();
  const p = {
    txId: tx.txId,
    ttl: tx.ttl,
    ...(spends ? { spends } : {}),
    funds: wallet.funds.ref,
    sent: Date.now(),
  };
  // If the relay response is lost, preserve this exact ID across reloads.
  store.setItem(pendingKey(id), json(p));
  if (seed) store.setItem(pendingKey(seed), json(p));
  onPending(p);
  let relayed: unknown;
  let said = '';
  try {
    relayed = await api.submitTx(signed);
  } catch (e) {
    said = walletText(e);
  }
  check(
    String(relayed).toLowerCase() === tx.txId,
    `Relay confirmation unavailable. Check this transaction on Preprod before retrying.${said}`,
  );
}
