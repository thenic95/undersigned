import { CBOR, Data, Transaction } from '@evolution-sdk/evolution';
import { z } from 'zod';
import { bytesToHex as hex, hexToBytes as bytes } from '../crypto/hex.js';
import {
  ADDRESS,
  CAP,
  VERSION,
  check,
  constr,
  creditData,
  datum,
  digest,
  encode,
  fundable,
  initial,
  keyOf,
  locked,
  lovelace,
  preprodMs,
  procedure,
  reference,
  tag,
  transition,
  type Action,
  type Campaign,
  type State,
} from './campaign.js';
import { listingData } from './listing.js';
import { cleanName, nameData } from './name.js';

type C = CBOR.CBOR;
const positive = z.number().int().positive();
// Opening and closing do not depend on the number of contributors.
const BUDGETS = {
  spend: { mem: 300_000, steps: 120_000_000 },
  mint: { mem: 300_000, steps: 120_000_000 },
  cert: { mem: 200_000, steps: 80_000_000 },
  reward: { mem: 200_000, steps: 80_000_000 },
};
export const paramsSchema = z.object({
  epoch_no: z.number().int().nonnegative(),
  gov_action_deposit: lovelace,
  gov_action_lifetime: positive,
  key_deposit: lovelace,
  min_fee_a: positive,
  min_fee_b: positive,
  max_tx_size: positive,
  coins_per_utxo_size: lovelace,
  price_mem: z.number().positive(),
  price_step: z.number().positive(),
  collateral_percent: positive,
  max_tx_ex_mem: positive,
  max_tx_ex_steps: positive,
  cost_models: z.object({ PlutusV3: z.array(z.number().int()).min(1) }),
  // The longest value that one output can carry. Missing in older recordings.
  max_val_size: positive.optional(),
});
export type Parameters = z.infer<typeof paramsSchema>;
// How many of each token: policy ID and name together, in hex.
export type Tokens = Record<string, bigint>;
export interface Coin {
  ref: string;
  address: string;
  amount: bigint;
  // What else is in the output. All of it comes back in the change.
  tokens?: Tokens;
}
export interface Current {
  ref: string;
  state: State;
}
export interface Context {
  slot: number;
  params: Parameters;
  current?: Current;
  registered: boolean;
  rewards: bigint;
  // What the opening paid for the registration. Refunded on closing.
  deposit?: bigint;
}
export interface WalletInputs {
  // Always spent. A retry after a lost race has to spend it again.
  funds: Coin;
  // Further outputs to spend, for someone whose test ADA is in small pieces. Not
  // for a submission: the contract knows its exact layout, with one wallet input.
  more?: Coin[];
  // May be one of the outputs above. The ledger only ever uses one of the two:
  // the inputs when the contract agrees, the collateral when it doesn't.
  collateral: Coin;
  change: string;
}
// How long a transaction can still get into a block, in slots of one second. It
// counts from the moment of the review, and signing may take up to three minutes
// of it. When blocks are full, as on 30 December 2026, five minutes were not
// enough. A longer time risks nothing: whatever changes in between makes the
// transaction invalid before any fee. Its price is the wait for somebody whose
// transaction got lost without another one going first, see blocked().
export const VALIDITY = 900;
// Further outputs in one transaction. The size decides before that when there are
// many people, tokens or addresses. See contract/pieces.test.ts.
export const MORE = 59;
export const spends = (w: WalletInputs) => [w.funds, ...(w.more ?? [])];
// Every output the transaction names, each once.
export const coinsOf = (w: WalletInputs) =>
  spends(w).some(x => x.ref === w.collateral.ref) ? spends(w) : [...spends(w), w.collateral];
export interface Budget {
  mem: number;
  steps: number;
}
// The choice of outputs doesn't work, another one may. See coins.ts.
// `lacking`: how much more the inputs would have to hold, `aside`: the collateral.
export class ShortError extends Error {
  constructor(message: string, readonly lacking: bigint, readonly aside: bigint) {
    super(message);
  }
}
export class LargeError extends Error {
  // `loss`: what the collateral has to cover, when it is known.
  constructor(message: string, readonly loss?: bigint) {
    super(message);
  }
}
export const set = (items: C[]) => tag(258, items);
export const isToken = (unit: string) => /^([0-9a-f]{2}){28,60}$/.test(unit);
// An output's value. Plain ADA stays a number, as the contract writes it.
export function value(amount: bigint, tokens?: Tokens): C {
  const units = Object.entries(tokens ?? {});
  if (!units.length) return amount;
  const policies = new Map<string, [Uint8Array, bigint][]>();
  for (const [unit, n] of units) {
    check(isToken(unit) && n > 0n, 'Unreadable tokens in a wallet output.');
    policies.set(unit.slice(0, 56), [...(policies.get(unit.slice(0, 56)) ?? []), [bytes(unit.slice(56)), n]]);
  }
  return [amount, new Map([...policies].map(([id, names]) => [bytes(id), new Map(names)]))];
}
export const coinOutput = (x: Coin): C => [bytes(x.address), value(x.amount, x.tokens)];
export function tokensIn(coins: Coin[]) {
  const all: Tokens = {};
  for (const x of coins) for (const [unit, n] of Object.entries(x.tokens ?? {})) all[unit] = (all[unit] ?? 0n) + n;
  return all;
}
const MAX_QUANTITY = (1n << 64n) - 1n;
// Whether one output can carry these tokens.
export const carries = (tokens: Tokens, p: Parameters) =>
  Object.values(tokens).every(n => n <= MAX_QUANTITY) &&
  encode(value(MAX_QUANTITY, tokens)).length <= (p.max_val_size ?? 5000);
export const assets = (id: string, n = 1n) =>
  new Map([[bytes(id), new Map([[new Uint8Array(), n]])]]);
export function stateOutput(c: Campaign, state: State) {
  return new Map<bigint, C>([
    [0n, bytes(`70${c.id}`)],
    [1n, [locked(c.s, state), assets(c.id)]],
    [2n, [1n, tag(24, datum(state))]],
  ]);
}

export function asData(d: Data.Data) {
  return CBOR.fromCBORBytes(Data.toCBORBytes(d));
}
function redeemer(action: Action, ttl: number, collateral: string, loss: bigint, back: bigint) {
  switch (action.kind) {
    case 'create':
      return constr(0);
    case 'pledge':
      return constr(0, creditData(action.credit));
    case 'submit':
      return constr(1, BigInt(ttl), constr(0, ...reference(collateral)), loss, back);
    case 'collect-return':
      return constr(2);
    case 'claim':
    case 'refund':
      return constr(3, action.keys.map(bytes));
    case 'close':
      return constr(4);
  }
}
function compare(a: string, b: string) {
  if (a.slice(0, 64) === b.slice(0, 64)) return Number(a.slice(65)) - Number(b.slice(65));
  return a < b ? -1 : 1;
}

export const same = (a: Coin, b: Coin) =>
  a.ref === b.ref && a.address === b.address && a.amount === b.amount &&
  hex(encode(value(0n, a.tokens))) === hex(encode(value(0n, b.tokens)));

export const minimum = (out: C, p: Parameters) =>
  BigInt(encode(out).length + 160) * BigInt(p.coins_per_utxo_size);
export function minReserve(c: Campaign, p: Parameters) {
  // Price a worst-case state before inviting a pledge. Keep all setup ADA
  // separate from the protocol deposit even when only one claim remains.
  const credits = Array.from({ length: CAP }, () => ({
    address: `00${'ab'.repeat(56)}`,
    amount: BigInt(c.s.target),
  }));
  return minimum(
    stateOutput(c, {
      credits,
      stage: 'Returned',
      integrity: 'ff'.repeat(32),
      excess: 45000000000000000n,
    }),
    p,
  );
}

export function build(
  c: Campaign,
  ctx: Context,
  wallet: WalletInputs,
  action: Action,
  budgets?: Budget[],
) {
  return buildAt(c, ctx, wallet, action, preprodMs(ctx.slot), budgets);
}
export function buildAt(
  c: Campaign,
  ctx: Context,
  wallet: WalletInputs,
  action: Action,
  now: number,
  budgets?: Budget[],
  validitySlots = VALIDITY,
) {
  const { s } = c;
  const { current, params: p, slot, rewards } = ctx;
  const { funds, collateral, change } = wallet;
  const inputs = spends(wallet);
  check(Number.isSafeInteger(slot) && slot >= 0 && rewards >= 0n, 'Invalid chain context.');
  const create = action.kind === 'create',
    submit = action.kind === 'submit',
    collect = action.kind === 'collect-return',
    close = action.kind === 'close';
  const funding = create || submit || action.kind === 'pledge';
  check(
    create ? !current && !ctx.registered && s.seed === funds.ref : current && ctx.registered,
    'Registration or campaign state mismatch.',
  );
  const shared = inputs.find(x => x.ref === collateral.ref);
  check(
    ADDRESS.test(change) &&
      coinsOf(wallet).every(x => ADDRESS.test(x.address)) &&
      new Set([...coinsOf(wallet).map(x => x.ref), current?.ref]).size === inputs.length + (shared ? 1 : 2) &&
      // Named twice, but one output.
      (!shared || same(shared, collateral)),
    'Invalid fee inputs or collateral.',
  );
  check(coinsOf(wallet).every(x => x.amount > 0n), 'Expected ADA in every wallet input.');
  check(inputs.length === 1 || (!submit && inputs.length <= MORE + 1), 'Too many wallet inputs.');
  // The contract rebuilds a submission byte by byte, without room for tokens.
  const tokens = tokensIn(inputs);
  check(
    !submit || !Object.keys({ ...tokens, ...collateral.tokens }).length,
    'A submission cannot carry tokens, neither in its input nor in its collateral.',
  );
  if (!carries(tokens, p) || !carries(collateral.tokens ?? {}, p))
    throw new LargeError('Too many tokens for one output.');
  check(!create || s.version === VERSION, 'New campaigns need the current contract version.');
  if (funding) {
    check(
      // An opening freezes its dates from the epoch it is built in.
      fundable(s, p) && (!create || p.epoch_no === s.epoch),
      'Governance parameters changed. Do not retry funding. Refunds open at cutoff.',
    );
    check(
      BigInt(s.reserve) >= minReserve(c, p) &&
        BigInt(s.minimum) >= minimum([bytes('00'.repeat(57)), BigInt(s.minimum)], p),
      'Campaign reserve or minimum pledge too small.',
    );
  }
  const old = current?.state ?? initial();
  const next = transition(s, old, action, now, rewards);
  const signer = action.kind === 'pledge' ? action.name : undefined;
  check(!signer || cleanName(signer) === signer, 'This name cannot be used.');
  const note = signer
    ? nameData(signer)
    : action.kind === 'create' && action.title
      ? listingData(s, action.title)
      : null;
  const ttl = funding ? Math.min(slot + validitySlots, s.cutoffSlot) : slot + validitySlots;
  const refs = [...inputs.map(x => x.ref), ...(current ? [current.ref] : [])].sort(compare);
  const purposes = [
    { tag: create ? 'mint' : 'spend', index: create ? 0 : refs.indexOf(current!.ref) },
    ...(close ? [{ tag: 'mint', index: 0 }] : []),
    ...(create || close ? [{ tag: 'cert', index: 0 }] : []),
    ...(collect || (close && rewards > 0n) ? [{ tag: 'reward', index: 0 }] : []),
  ];
  // If minimum ADA rises during a campaign the caller supplies the difference.
  // Reprice after each CBOR width change. All prior reserve stays locked.
  let stateTopUp = 0n;
  for (let pass = 0; !funding && !close && pass < 5; pass++) {
    const gap = minimum(stateOutput(c, next), p) - locked(s, next);
    if (gap <= 0n) break;
    stateTopUp += gap;
    next.excess += gap;
  }
  const payouts = (
    action.kind === 'claim' || action.kind === 'refund'
      ? old.credits.filter(x => action.keys.includes(keyOf(x.address)))
      : close
        ? [{ address: s.opener!, amount: BigInt(s.reserve) + old.excess + rewards }]
        : []
  ).map(x => {
    let value = x.amount;
    for (let pass = 0; pass < 5; pass++) {
      const required = minimum([bytes(x.address), value], p);
      if (value >= required) break;
      value = required;
    }
    return { ...x, topUp: value - x.amount };
  });
  const topUp = stateTopUp + payouts.reduce((sum, x) => sum + x.topUp, 0n);
  const requiredKeys = [
    ...new Set(
      [
        ...coinsOf(wallet).map(x => x.address),
        ...(action.kind === 'pledge' ? [action.credit.address] : []),
      ].map(keyOf),
    ),
  ];
  // The script walks the whole contributor list, and a repayment walks it once
  // per payout while it shrinks. Fitted to cosponsor/evidence/bounds.json with
  // about 10% to spare. Check the exact built transaction against the node as
  // well, including both purposes on a withdrawal.
  const n = Math.max(old.credits.length, next.credits.length);
  const extra = Math.max(0, payouts.length - 1);
  const walked = n - extra / 2;
  // Measured: 7,400 and 2.8 million each. See contract/pieces.test.ts.
  const pieces = inputs.length - 1;
  const budget =
    budgets ??
    (create || close
      ? purposes.map(x => BUDGETS[x.tag as keyof typeof BUDGETS])
      : collect
      ? [
          { mem: 260_000 + n * 15_000, steps: 100_000_000 + n * 5_600_000 },
          { mem: 200_000, steps: 100_000_000 },
        ]
      : [
          {
            mem: 380_000 + n * 30_000 + extra * (60_000 + walked * 3_500) + pieces * 9_000,
            steps: 195_000_000 + n * 11_500_000 + extra * (25_000_000 + walked * 1_000_000) + pieces * 3_500_000,
          },
        ]);
  check(
    budget.length === purposes.length &&
      budget.every(
        b =>
          Number.isSafeInteger(b.mem) && Number.isSafeInteger(b.steps) && b.mem > 0 && b.steps > 0,
      ),
    'Invalid budgets',
  );
  const mem = budget.reduce((a, b) => a + b.mem, 0),
    steps = budget.reduce((a, b) => a + b.steps, 0);
  check(mem <= p.max_tx_ex_mem && steps <= p.max_tx_ex_steps, 'Execution budget exceeded.');
  const execution = BigInt(Math.ceil(p.price_mem * mem + p.price_step * steps));
  const setup = create ? BigInt(s.reserve) + BigInt(p.key_deposit) : 0n;
  const contribution = action.kind === 'pledge' ? action.credit.amount : 0n;
  const refund = close ? (ctx.deposit ?? BigInt(p.key_deposit)) : 0n;
  let fee = BigInt(p.min_fee_b) + execution;
  for (let pass = 0; pass < 8; pass++) {
    const loss = (fee * BigInt(p.collateral_percent) + 99n) / 100n;
    const back = collateral.amount - loss;
    const changeAmount = inputs.reduce((n, x) => n + x.amount, 0n) - contribution - setup - fee - topUp + refund;
    const data = redeemer(action, ttl, collateral.ref, loss, back);
    const redeemers = new Map<C, C>();
    const units = (i: number) => [BigInt(budget[i].mem), BigInt(budget[i].steps)];
    // Spend 0, mint 1, certificate 2, reward 3. Only the state needs an action.
    for (const [i, x] of purposes.entries())
      redeemers.set(
        [BigInt(['spend', 'mint', 'cert', 'reward'].indexOf(x.tag)), BigInt(x.index)],
        [asData(i ? constr(0) : data), units(i)],
      );
    const views = new Map([[2n, p.cost_models.PlutusV3.map(BigInt)]]);
    // No witness datums. Only the V3 language view is permitted.
    const integrity = digest(Uint8Array.from([...encode(redeemers), ...encode(views)]));
    if (submit) next.integrity = integrity;
    const outputs: C[] = [
      ...(close ? [] : [stateOutput(c, next)]),
      ...payouts.map(x => [bytes(x.address), x.amount + x.topUp]),
      [bytes(change), value(changeAmount, tokens)],
    ];
    // A failed contract costs `loss`, never the whole output. The rest comes back.
    const returned = [bytes(change), value(back, collateral.tokens)];
    check(
      (close || locked(s, next) >= minimum(outputs[0], p)) &&
        payouts.every((x, i) => x.amount + x.topUp >= minimum(outputs[close ? i : i + 1], p)),
      'State or payout below minimum ADA.',
    );
    const body = new Map<bigint, C>([
      [0n, set(refs.map(reference))],
      [1n, outputs],
      [2n, fee],
      [3n, BigInt(ttl)],
      [11n, bytes(integrity)],
      [13n, set([reference(collateral.ref)])],
      [15n, 0n],
      [16n, returned],
      [17n, loss],
    ]);
    if (!funding) body.set(8n, BigInt(slot));
    if (create) {
      // The older certificate without a script ends with the Conway era.
      body.set(4n, set([[7n, [1n, bytes(c.id)], BigInt(p.key_deposit)]]));
      body.set(9n, assets(c.id));
    }
    if (close) {
      body.set(4n, set([[8n, [1n, bytes(c.id)], refund]]));
      body.set(9n, assets(c.id, -1n));
    }
    if (action.kind === 'pledge') body.set(14n, set([bytes(keyOf(action.credit.address))]));
    if (note) body.set(7n, bytes(digest(encode(note))));
    if (collect || (close && rewards > 0n)) body.set(5n, new Map([[bytes(`f0${c.id}`), rewards]]));
    if (submit) body.set(20n, set([procedure(s, c.id)]));
    const witness = new Map<bigint, C>([
      [5n, redeemers],
      [7n, set([bytes(c.code)])],
    ]);
    const unsigned = hex(encode([body, witness, true, note]));
    // Include key witnesses, including collateral. The map header stays one byte,
    // the header of the list takes a second one from 24 signatures on.
    const signedSize = unsigned.length / 2 + (requiredKeys.length < 24 ? 5 : 6) + 101 * requiredKeys.length;
    const needed = BigInt(p.min_fee_a * signedSize + p.min_fee_b) + execution;
    if (needed > fee) {
      fee = needed;
      continue;
    }
    // Only now is the fee known, and with it what is missing.
    const below = (out: C, has: bigint) => {
      const least = minimum(out, p);
      return has < least ? least - has : 0n;
    };
    const lacking = below(outputs.at(-1)!, changeAmount);
    const aside = below(returned, back);
    if (back <= 0n || changeAmount <= 0n)
      throw new ShortError('Insufficient ADA for fees, change or collateral return.', lacking, aside);
    if (lacking || aside)
      throw new ShortError('Change or collateral return below minimum ADA.', lacking, aside);
    if (signedSize > p.max_tx_size)
      throw new LargeError('Transaction exceeds ledger limit. Use an individual claim.', loss);
    Transaction.fromCBORHex(unsigned);
    return {
      unsigned,
      txId: digest(encode(body)),
      body,
      next,
      fee,
      execution,
      ttl,
      setup,
      contribution,
      payouts,
      topUp,
      stateTopUp,
      refund,
      collateral: loss,
      collateralInput: collateral.amount,
      changeAmount,
      // All of them are in the change.
      tokens,
      requiredKeys,
      signedSize,
      budget,
      purposes,
    };
  }
  throw Error('Fee calculation did not converge.');
}
export type Preview = ReturnType<typeof build>;

// Prices come from the chain data provider. The most expensive step of a site is
// a pledge as number 100. With as many inputs as fit it stays under 1.3 tADA. Well
// above that, assume a wrong price. See hostile.test.ts.
export function checkCosts(tx: Preview) {
  check(
    tx.fee <= 1_500_000n && tx.collateral <= 2_500_000n && tx.topUp <= 3_000_000n,
    'Unusually high network charges. Do not sign. Try again later or use the recovery tool.',
  );
}

export function verifyEvaluation(
  tx: Preview,
  items: { tag: string; index: number; mem: number; steps: number }[],
) {
  check(items.length === tx.purposes.length, 'Incomplete evaluation.');
  tx.purposes.forEach(({ tag, index }, i) => {
    const execution = items.find(r => r.tag === tag && r.index === index);
    check(
      execution &&
        Number.isSafeInteger(execution.mem) &&
        Number.isSafeInteger(execution.steps) &&
        execution.mem > 0 &&
        execution.steps > 0 &&
        execution.mem <= tx.budget[i].mem &&
        execution.steps <= tx.budget[i].steps,
      'Script purpose or execution budget mismatch.',
    );
  });
}
