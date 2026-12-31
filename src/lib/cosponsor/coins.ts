// Which outputs of a wallet pay for a transaction. Whoever has enough can go on,
// in one output or in many, next to tokens or alone. The builder decides whether
// a choice works, down to the last lovelace. Here is only what to try, and what
// to tell people when nothing works.
import { hexToBytes as bytes } from '../crypto/hex.js';
import {
  LargeError, MORE, ShortError, minimum, spends, value, type Coin, type Parameters, type Preview, type WalletInputs,
} from './builder.js';
import { ada, check, encode, keyOf, preprodMs, type Action, type PledgeRange, type State } from './campaign.js';

export interface Purse {
  // The wallet's address for change. All that is not paid goes there.
  change: string;
  // The addresses that the wallet named, without those of another staking key.
  own: string[];
  // What can be spent, as the chain has it.
  coins: Coin[];
  // The ones the wallet itself doesn't show: set aside as collateral, or part of
  // a transaction that it still waits for. Usable, but only if the others are not
  // enough.
  hidden: Set<string>;
  // The output that a lost transaction spent. It has to be spent again.
  keep?: string;
  // Not usable, in lovelace. It only decides what a message says.
  // Shown by the wallet, but not on the chain.
  gone: bigint;
  // Under another staking key than `change`.
  left: bigint;
  // In a transaction of this browser that may still confirm, and until when.
  busy: bigint;
  until?: number;
  // Outputs of lost pledges to other circles. If one of them is there, a new
  // pledge spends it, so that the lost one can never count as well.
  again?: Set<string>;
  // Not looked at, because there are so many.
  rest: bigint;
  // In outputs with a datum or a script. They belong to other applications.
  bound?: bigint;
}
const TADA = 1_000_000n;
// A separate output of at least this much stays the collateral, as before, when
// there is one and the rest is enough.
export const APART = 5n * TADA;
// More than any collateral costs, see checkCosts().
const COSTS = 2_500_000n;
// What gets a pledge back without anybody's help, in one output and above its
// minimum: at most a collection and a claim. 0.95 for the first, and the
// collateral of 1.61 for the second, both with 100 people. In coins.test.ts.
export const STAYS = 3n * TADA;
// The same with the minimum, for people.
export const WAY_BACK = 4n * TADA;
// Building takes up to 50 ms. Enough to try every sensible choice in each group.
const TRIES = 24;

const inputs = (w: WalletInputs) => spends(w).length;
const sum = (list: Coin[]) => list.reduce((n, x) => n + x.amount, 0n);
// Encoding many tokens takes a while, and sorting asks again and again. An output
// never changes, so once is enough.
const once = <T>(measure: (x: Coin) => T) => {
  const known = new WeakMap<Coin, T>();
  return (x: Coin) => {
    if (!known.has(x)) known.set(x, measure(x));
    return known.get(x)!;
  };
};
const plain = once(x => !Object.keys(x.tokens ?? {}).length);
const weight = once(x => (plain(x) ? 0 : encode(value(0n, x.tokens)).length));
// What an output adds: its ADA without what its tokens hold back in the change,
// and without its part of the fee.
const worth = (x: Coin, p: Parameters) =>
  x.amount - BigInt(weight(x)) * (BigInt(p.coins_per_utxo_size) + BigInt(p.min_fee_a)) - (plain(x) ? 0n : 5_000n);
// How much of an output its owner can part with, so that the rest can stand.
const rooms = new WeakMap<Parameters, (x: Coin) => bigint>();
const room = (x: Coin, p: Parameters) => {
  const measure = rooms.get(p) ?? once(y => y.amount - minimum([bytes(y.address), value(y.amount, y.tokens)], p));
  rooms.set(p, measure);
  return measure(x);
};

// Whether the wallet can get the pledge back by itself afterwards. Nobody is
// refused because of this: anyone else can start a repayment, and ada can be
// added. But people have to know before they sign. `low`: not enough is left.
// `crowded`: enough, but next to so many tokens that a repayment from a full
// circle may not fit. 2,100 bytes are free then, and tokens may need them twice.
// `range`: what this circle takes now. Nobody should read about an amount that it
// refuses, and close to the goal there may be no smaller one.
export function afterwards(
  { coins, hidden }: Pick<Purse, 'coins' | 'hidden'>, w: WalletInputs, tx: Preview, p: Parameters, range?: PledgeRange,
) {
  const change: Coin = { ref: '', address: w.change, amount: tx.changeAmount, tokens: tx.tokens };
  const left = [change, ...coins.filter(x => !hidden.has(x.ref) && !spends(w).includes(x))];
  const enough = left.filter(x => room(x, p) >= STAYS);
  const state = !enough.length ? 'low' : enough.every(x => weight(x) > 1_000) ? 'crowded' : 'fine';
  // The largest whole amount with which enough would be left.
  const most = tx.contribution - (STAYS - room(change, p));
  const less = (range && (range.to ?? 0n) < most ? (range.to ?? 0n) : most) / TADA * TADA;
  const helps = state === 'low' && less > 0n && (!range || less >= range.from);
  return { state, left: spendable({ coins: left }, p), less: helps ? less : 0n } as const;
}

export const byAmount = (a: Coin, b: Coin) =>
  a.amount > b.amount ? -1 : a.amount < b.amount ? 1 : a.ref < b.ref ? -1 : 1;

// The largest pays, the smallest one of 5 or more is the collateral. Alone, one
// output is both.
export function usual({ change, coins, keep }: Purse): WalletInputs {
  const sorted = coins.toSorted(byAmount);
  const apart = sorted.findLast(x => plain(x) && x.amount >= APART && x.ref !== keep);
  const funds = sorted.find(x => (keep ? x.ref === keep : x !== apart)) ?? sorted[0];
  return { change, funds, collateral: apart ?? funds };
}

// `aside`: the inputs are enough, but nothing is large enough as the collateral.
// `piece`: how large one output would have to be for that.
type Problem = { lacking: bigint; aside: bigint; piece: bigint } | 'large';
// `amount`: what the wallet gives, without the fee. `make` builds the transaction
// from a choice, and is called for each one that is tried.
export function pay<T extends { tx: Preview }>(
  purse: Purse, p: Parameters, kind: Action['kind'], amount: bigint, make: (w: WalletInputs) => T,
) {
  const { change, coins, hidden, keep, again } = purse;
  // One input and no tokens, because the contract knows every byte. See body.ak.
  const submit = kind === 'submit';
  const stays = kind === 'pledge' || kind === 'create';
  const first = coins.find(x => (keep ? x.ref === keep : stays && again?.has(x.ref)));
  check(!keep || (first && (!submit || plain(first))), messages.spent);
  const usable = submit ? coins.filter(plain) : coins;
  const shown = (x: Coin) => !hidden.has(x.ref);
  // Probably what the person has set aside as collateral: Eternl 2.4.3.3 and Lace
  // 2.5.3 leave that out of their list. It is small. A larger one that is missing
  // there is rather on its way in another transaction.
  const reserve = coins.filter(x => !shown(x) && plain(x) && x !== first && x.amount <= 2n * APART && room(x, p) >= COSTS).sort(byAmount).at(-1);
  let tries = TRIES;
  let problem: Problem | undefined;

  // `aside`: the output that stays the collateral. Without one, any of `pool`.
  function build(spend: Coin[], pool: Coin[], aside?: Coin): { wallet: WalletInputs; made: T } | Problem {
    const [funds, ...more] = spend;
    // The return has to carry the tokens of the collateral, so a plain one first.
    const simple = pool.filter(plain).sort(byAmount);
    const others = submit ? [] : pool.filter(x => !plain(x)).sort((a, b) => weight(a) - weight(b));
    const tried = new Set<Coin>();
    let costs = COSTS;
    // When there is no room, the one that takes the least: its tokens, and 101
    // bytes for the signature of another address.
    let tight = false;
    const bytesOf = (x: Coin) => weight(x) + (spend.some(y => y.address === x.address) ? 0 : 101);
    let found: Problem = 'large';
    const choose = () => {
      const fits = (x: Coin) => !tried.has(x) && room(x, p) >= costs;
      if (tight) return [...simple, ...others].filter(fits).sort((a, b) => bytesOf(a) - bytesOf(b))[0];
      const guess = (list: Coin[]) => (costs === COSTS ? list.filter(x => !tried.has(x)).sort((a, b) => Number(room(b, p) - room(a, p)))[0] : undefined);
      return simple.findLast(x => fits(x) && spend.includes(x)) ?? simple.findLast(fits) ?? guess(simple) ?? others.find(fits) ?? guess(others);
    };
    while (tries-- > 0) {
      const collateral = aside && !tried.size ? aside : aside ? undefined : choose();
      if (!collateral) return found;
      tried.add(collateral);
      const wallet = { change, funds, ...(more.length ? { more } : {}), collateral };
      try {
        const made = make(wallet);
        return { wallet, made };
      } catch (e) {
        if (e instanceof LargeError) {
          if (tight) return 'large';
          tight = true;
          costs = e.loss ?? costs;
          continue;
        }
        if (!(e instanceof ShortError)) throw e;
        const piece = collateral.amount + e.aside;
        found = { lacking: e.lacking, aside: e.aside, piece: found !== 'large' && found.piece < piece ? found.piece : piece };
        // Another collateral would not help.
        if (e.lacking) return found;
        // Now it is known what the collateral has to cover.
        costs = room(collateral, p) + e.aside;
      }
    }
    return found;
  }
  // `dropped`: too heavy to be spent, but maybe the collateral. `only`: the output
  // that has to be the collateral.
  function attempt(pool: Coin[], only?: Coin, dropped: Coin[] = []): { wallet: WalletInputs; made: T } | undefined {
    let apartly: { wallet: WalletInputs; made: T } | undefined;
    const sorted = pool.map(x => ({ x, worth: worth(x, p) })).sort((a, b) => Number(b.worth - a.worth) || byAmount(a.x, b.x)).map(y => y.x);
    const apart = sorted.findLast(x => plain(x) && x.amount >= APART && x !== first);
    for (const aside of only ? [only] : apart ? [apart, undefined] : [undefined]) {
      const rest = sorted.filter(x => x !== aside && x !== first);
      const spend = first ? [first] : rest.splice(0, 1);
      if (!spend.length) continue;
      let lacking = amount - spend.reduce((n, x) => n + worth(x, p), 0n);
      for (;;) {
        // The fewest, largest first.
        while (lacking > 0n && rest.length && !submit && spend.length <= MORE) {
          const x = rest.shift()!;
          spend.push(x);
          lacking -= worth(x, p);
        }
        const result = build(spend, [...pool, ...dropped], aside);
        if (result !== 'large' && 'made' in result) {
          // Several small ones, only to keep a larger one apart? Then compare.
          if (aside && !only && spend.length > 1 && spend.some(x => worth(x, p) < worth(aside, p))) {
            apartly = result;
            break;
          }
          return apartly && inputs(apartly.wallet) <= inputs(result.wallet) ? apartly : result;
        }
        // What people read is about all they have, not about a smaller choice.
        const full = result !== 'large' && result.lacking > 0n && spend.length > MORE;
        if (!dropped.length) problem = full ? 'large' : result;
        // Every try counts, also those of the choices below.
        if (tries <= 0) return apartly;
        if (result === 'large' || !result.lacking) {
          // One output less that carries much, if a lighter one can stand in.
          const lightest = Math.min(...rest.map(weight), aside ? weight(aside) : Number.POSITIVE_INFINITY);
          const heavy = spend.filter(x => x !== first && weight(x) > lightest).sort((a, b) => weight(b) - weight(a));
          for (const x of heavy.slice(0, 4)) {
            const other = attempt(pool.filter(y => y !== x), only, [...dropped, x]);
            if (other) return other;
          }
          break;
        }
        lacking = result.lacking;
        if (!rest.length || submit || spend.length > MORE) break;
      }
    }
    return apartly;
  }
  // First only what the wallet shows, without tokens before with tokens. What it
  // hides may be on its way in another transaction, and then this one fails. So it
  // is touched only if the rest is not enough: first as the collateral, then spent.
  const from = (f: (x: Coin) => boolean) => usable.filter(x => x === first || f(x));
  const visible = [from(x => shown(x) && plain(x)), from(shown)];
  const steps: { groups: Coin[][]; only?: Coin }[] = [{ groups: visible }, ...(reserve ? [{ groups: visible, only: reserve }] : []), { groups: [from(plain), usable] }];
  const done = new Set<string>();
  for (const { groups, only } of steps)
    for (const group of groups) {
      const name = [only?.ref, ...group.map(x => x.ref)].join();
      if (!group.length || done.has(name)) continue;
      done.add(name);
      // Not even close. All together are tried in any case, to say what is missing.
      if (group.length < usable.length && sum(group) < amount) continue;
      tries = TRIES;
      const found = attempt(group, only);
      if (found) return found;
    }
  throw new Error(explain(purse, p, problem, kind, amount));
}

export const messages = {
  spent: 'The test ADA of your last transaction is spent, so that one may still count. Wait up to 15 minutes until it has expired, then look at the pledges again.',
  outdated: 'Your wallet still shows test ADA that is spent, or that comes from a transaction that didn’t go through. Reload the wallet or restart the browser, then try again.',
};
// One minute more, so the page has seen a block after the last valid slot.
export function later(slot = 0) {
  const until = `${new Date(preprodMs(slot) + 60_000).toISOString().slice(11, 16)} UTC`;
  return `Your last transaction is still on its way and uses this test ADA. Try again when it is confirmed. That usually takes one to three minutes, at most until ${until}.`;
}
// What a wallet can spend, without what its tokens hold back.
export const spendable = ({ coins }: Pick<Purse, 'coins'>, p: Parameters) =>
  coins.reduce((n, x) => n + (plain(x) ? x.amount : worth(x, p)), 0n);
// In steps of 0.01, never too little. The fee of a larger change can be a few
// bytes higher.
const about = (n: bigint) => ada(((n + 10_199n) / 10_000n) * 10_000n);
function explain(purse: Purse, p: Parameters, problem: Problem | undefined, kind: Action['kind'], amount: bigint) {
  const { coins, gone, left, busy, until, rest, bound = 0n } = purse;
  const submit = kind === 'submit';
  // A submission takes one output, so only the largest plain one counts there.
  const have = submit ? (coins.filter(plain).sort(byAmount)[0]?.amount ?? 0n) : spendable(purse, p);
  // Without a plain output nothing was tried for a submission. With several, the
  // last try had all of them in it, unless there are too many.
  const alone = submit || coins.length === 1;
  const lacking = typeof problem !== 'object' ? 0n : alone && problem.aside > problem.lacking ? problem.aside : problem.lacking;
  // Put together into one output, which costs about 0.2, it may still be too little.
  const joined = typeof problem === 'object' && !alone && !problem.lacking && problem.aside ? problem.piece + 200_000n : 0n;
  const need = joined > have ? joined : problem === 'large' ? amount : problem ? have + lacking : APART;
  const missing = need - have;
  if (missing > 0n) {
    if (busy >= missing) return later(until);
    if (gone >= missing) return messages.outdated;
    if (submit)
      return sum(coins) - have >= missing && coins.some(x => !plain(x))
        ? 'A submission can’t carry tokens, and your test ADA lies next to some. Send 5 tADA without tokens to your own address, wait a minute, then try again. Anyone else can submit as well.'
        : `A submission needs about ${about(need)} tADA in one piece. The largest one in your wallet has ${ada(have)} tADA. Anyone else can submit as well.`;
    if (left >= missing)
      return `This needs about ${about(need)} tADA, and your wallet can spend ${ada(have)} tADA here. Another ${ada(left)} tADA is under another staking key than your wallet’s current address. Send it to your current address, wait a minute, then try again.`;
    if (left >= APART)
      return `This needs about ${about(need)} tADA, and your wallet can spend ${ada(have)} tADA here. Another ${ada(left)} tADA is under another staking key than your wallet’s current address and can’t be used here. Together that is not enough.`;
    if (bound >= APART)
      return `This needs about ${about(need)} tADA, and your wallet can spend ${ada(have)} tADA here. Another ${ada(bound)} tADA does not count, because it lies in outputs with a datum or a script. Those belong to other applications, and spending them here could break something there. Take it out in the application that it belongs to, or use other test ADA.`;
    const tokens = coins.some(x => !plain(x));
    if (rest < missing && (kind === 'pledge' || kind === 'create'))
      return tokens
        ? `This needs about ${about(need)} tADA: the amount, the network fee, and what has to stay in an output. Your wallet can spend ${ada(have)} tADA, not counting what its tokens need for themselves.`
        : `This needs about ${about(need)} tADA: the amount, the network fee, and what has to stay in an output. Your wallet can spend ${ada(have)} tADA.`;
    if (rest < missing)
      return tokens
        ? `This needs about ${about(need)} tADA, for the network fee and what has to stay in an output. Your wallet can spend ${ada(have)} tADA, not counting what its tokens need for themselves.`
        : `This needs about ${about(need)} tADA, for the network fee and what has to stay in an output. Your wallet can spend ${ada(have)} tADA.`;
  }
  if (typeof problem === 'object' && joined)
    return `This needs one output of about ${about(problem.piece)} tADA without tokens, and your wallet has none. Send that much, or everything you have, to your own address, wait a minute, then try again.`;
  // No advice to pledge a part: often that doesn't work either, for example when
  // no piece can be the collateral.
  return 'Your wallet has enough test ADA, but in too many pieces or next to too many tokens for one transaction. Use your wallet to send your test ADA to your own address, without tokens, in one or more transfers, so that it becomes a few large amounts. Wait a minute, then try again.';
}

// Where a pledge is paid back to. The contract keeps one entry for each payment
// key and refuses another staking part for it. So whoever is in the circle with
// an address of this wallet stays there with that one. Otherwise it is the address
// of the first output that is spent: the wallet proves in the same transaction
// that it can sign for it.
export function creditedTo({ own }: Purse, { funds, change }: WalletInputs, credits: State['credits'] = []) {
  const keys = new Set(own.map(keyOf));
  const mine = credits.filter(x => keys.has(keyOf(x.address)));
  return (mine.find(x => x.address === change) ?? mine[0])?.address ?? funds.address;
}
