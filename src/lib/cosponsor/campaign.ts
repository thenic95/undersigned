import { CBOR, Data, UPLC } from '@evolution-sdk/evolution';
import { z } from 'zod';
import { blake2b224, blake2b256 } from '../crypto/blake.js';
import { bytesToHex as hex, hexToBytes as bytes } from '../crypto/hex.js';
import { encodeBech32 } from '../crypto/bech32.js';
import { shortest } from './cbor.js';
import current from './script.json';
import previous from './script-0.2.0.json';

export function check(value: unknown, reason: string): asserts value {
  if (!value) throw new Error(reason);
}

export const digest = (data: Uint8Array) => hex(blake2b256(data));
export const utf8 = (s: string) => new TextEncoder().encode(s);
export const encode = (c: CBOR.CBOR) => CBOR.toCBORBytes(c, CBOR.CANONICAL_OPTIONS);
export const tag = (tag: number, value: CBOR.CBOR): CBOR.CBOR => ({ _tag: 'Tag', tag, value });
export const constr = (i: number, ...fields: Data.Data[]) => Data.constr(BigInt(i), fields);
export const REF = /^[a-f0-9]{64}#(0|[1-9][0-9]{0,4})$/;
export const HASH = /^[a-f0-9]{64}$/;
export const KEY = /^[a-f0-9]{56}$/;
export const ADDRESS = /^(60[a-f0-9]{56}|00[a-f0-9]{112})$/;
export const lovelace = z.string().regex(/^(0|[1-9][0-9]{0,16})$/);
// Contributors per campaign. Mirrors pool.cap in pool.ak.
export const CAP = 100;
// Funding may stay open for the epoch of the opening and the next two.
export const FUNDING_EPOCHS = 3;
// Every pledge and top-up is at least this share of the deposit: 1,000 ADA for
// 100,000 ADA. The contract enforces the frozen amount.
export const minimumPledge = (deposit: bigint | string) => BigInt(deposit) / BigInt(CAP);
// Minimum ADA of the state output while it lists every contributor and the
// ledger holds the deposit. Stays locked for good. See minReserve().
export const RESERVE = 33_000_000n;
export function amount(text: string) {
  check(
    /^(0|[1-9]\d{0,10})(\.\d{1,6})?$/.test(text),
    'Enter a positive ADA amount with up to six decimal places.',
  );
  const [whole, fraction = ''] = text.split('.');
  const n = BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, '0'));
  check(n > 0n, 'Amount must be positive.');
  return n;
}
export function ada(n: bigint) {
  return (
    (n / 1_000_000n).toString() +
    `.${(n % 1_000_000n).toString().padStart(6, '0')}`.replace(/\.?0+$/, '')
  );
}

export function reference(ref: string): [Uint8Array, bigint] {
  check(REF.test(ref) && Number(ref.slice(65)) <= 65535, 'Invalid output reference');
  return [bytes(ref.slice(0, 64)), BigInt(ref.slice(65))];
}

// Campaigns keep the contract they were opened with. 0.2.0 cannot be opened any
// more, but every existing campaign of it can be read, submitted and repaid.
export const VERSION = '0.3.0';
const SCRIPTS = { '0.2.0': previous, '0.3.0': current } as const;

const slot = z.number().int().positive();
export const snapshotSchema = z.strictObject({
  version: z.enum(['0.2.0', '0.3.0']),
  network: z.literal('preprod'),
  magic: z.literal(1),
  action: z.literal('InfoAction'),
  draft: z.string().regex(/^[a-z0-9-]{1,160}$/),
  seed: z.string().regex(REF),
  anchorUrl: z
    .string()
    .min(24)
    .max(128)
    .regex(/^ipfs:\/\/[a-zA-Z0-9]+$/),
  anchorHash: z.string().regex(HASH),
  epoch: slot,
  lifetime: slot,
  cutoffSlot: slot,
  cutoffMs: slot,
  earliestReturnMs: slot,
  target: lovelace,
  reserve: z.literal(String(RESERVE)),
  // instantiate() ties it to the target.
  minimum: lovelace,
  // Random, so nobody can work out the script hash before the opening is sent.
  // Campaigns from before this field keep their IDs.
  nonce: z
    .string()
    .regex(/^[a-f0-9]{32}$/)
    .optional(),
  // Since 0.3.0: gets the reserve back when the campaign is closed.
  opener: z.string().regex(ADDRESS).optional(),
});
export type Snapshot = z.infer<typeof snapshotSchema>;
export const preprodMs = (s: number) => 1655769600000 + (s - 86400) * 1000;
export const epochStart = (epoch: number) => 86400 + (epoch - 4) * 432000;

export const epochOf = (slot: number) => 4 + Math.floor((slot - 86400) / 432000);
export const toSlot = (ms: number) => Math.floor((ms - preprodMs(0)) / 1000);
// The latest deadline of a campaign that opens at this slot.
export const maxCutoff = (slot: number) => epochStart(epochOf(slot) + FUNDING_EPOCHS);
// When the ledger returns the deposit of an action submitted at this slot.
export const returnMs = (s: Snapshot, slot: number) =>
  preprodMs(epochStart(epochOf(slot) + s.lifetime + 2));

// The earliest return is that of a submission in the opening epoch. A later
// submission returns later. The contract also waits for the full deposit, so
// this date is only a lower bound.
export function verifySchedule(s: Snapshot) {
  check(
    s.cutoffSlot > epochStart(s.epoch) &&
      s.cutoffSlot <= epochStart(s.epoch + FUNDING_EPOCHS) &&
      s.earliestReturnMs > s.cutoffMs &&
      s.cutoffMs === preprodMs(s.cutoffSlot) &&
      s.earliestReturnMs === preprodMs(epochStart(s.epoch + s.lifetime + 2)),
    'Campaign must open and submit within three Preprod epochs.',
  );
}

export function procedure(s: Snapshot, id: string): CBOR.CBOR {
  return [BigInt(s.target), bytes(`f0${id}`), [6n], [s.anchorUrl, bytes(s.anchorHash)]];
}

export function campaign(input: unknown) {
  const s = snapshotSchema.parse(input);
  verifySchedule(s);
  return instantiate(s);
}

// Parameter application parses the full script. Cache only the resulting
// public, immutable bytes. Never cache a balance, UTxO or source response.
const scriptCache = new Map<string, string>();

// The checked settings of a campaign, as the parameter of its script.
function settings(s: Snapshot) {
  const artifact = SCRIPTS[s.version];
  check(
    artifact.version === s.version &&
      (s.version === '0.2.0') === (s.opener === undefined) &&
      BigInt(s.minimum) === minimumPledge(s.target) &&
      BigInt(s.minimum) >= 2_000_000n &&
      BigInt(s.reserve) >= RESERVE,
    'Invalid campaign version or amounts',
  );
  // Schema order fixes the commitment independently of the caller's JSON order.
  const commitment = digest(
    encode(Object.values(s).map(v => (typeof v === 'number' ? BigInt(v) : v))),
  );
  const param = constr(
    0,
    constr(0, ...reference(s.seed)),
    bytes(commitment),
    BigInt(s.cutoffMs),
    BigInt(s.earliestReturnMs),
    BigInt(s.target),
    BigInt(s.reserve),
    BigInt(s.minimum),
    utf8(s.anchorUrl),
    bytes(s.anchorHash),
    ...(s.opener ? [bytes(keyOf(s.opener)), bytes(s.opener.slice(58))] : []),
  );
  return { artifact, commitment, param };
}
const scriptHash = (code: string) => hex(blake2b224(bytes(`03${code}`)));
const apply = (compiled: string, param: Data.Data) =>
  CBOR.fromCBORHex(UPLC.applyParamsToScript(hex(encode(bytes(compiled))), [param]));

// Plutus data as scripts carry it: open lists, and byte strings above 64 bytes
// in pieces. The settings hold nothing but numbers, byte strings and records.
function packed(d: Data.Data): string {
  if (typeof d === 'bigint') return hex(encode(d));
  if (d instanceof Uint8Array) {
    if (d.length <= 64) return hex(encode(d));
    let out = '5f';
    for (let i = 0; i < d.length; i += 64) out += hex(encode(d.subarray(i, i + 64)));
    return `${out}ff`;
  }
  const { index, fields } = d as Data.Constr;
  return `d8${(121 + Number(index)).toString(16)}9f${fields.map(packed).join('')}ff`;
}

// Applying the parameter takes most of a second, too long for a list. A script
// with its parameter is the same bytes for every campaign, then the parameter in
// pieces of up to 255 bytes, then an end mark. So one slow run gives the ID of
// all others. For lists only: campaign() decides wherever money moves.
const heads = new Map<string, string>();
export function campaignId(input: unknown) {
  const s = snapshotSchema.parse(input);
  verifySchedule(s);
  const { artifact, param } = settings(s);
  const data = bytes(packed(param));
  let tail = '';
  for (let i = 0; i < data.length; i += 255) {
    const piece = data.subarray(i, i + 255);
    tail += piece.length.toString(16).padStart(2, '0') + hex(piece);
  }
  tail += '0001';
  let head = heads.get(artifact.hash);
  if (!head) {
    const script = apply(artifact.compiledCode, param);
    check(script instanceof Uint8Array, 'Bad script encoding');
    const flat = hex(CBOR.fromCBORBytes(script) as Uint8Array);
    check(flat.endsWith(tail), 'Unexpected script layout.');
    head = flat.slice(0, -tail.length);
    heads.set(artifact.hash, head);
  }
  return scriptHash(hex(encode(bytes(head + tail))));
}

// Local ledger tests have a different genesis and slot length. Network-facing
// callers always use campaign(), which also checks Preprod epoch boundaries.
export function instantiate(s: Snapshot) {
  const { artifact, commitment, param } = settings(s);
  check(scriptHash(artifact.compiledCode) === artifact.hash, 'Invalid campaign blueprint');
  const cacheKey = artifact.hash + commitment;
  let code = scriptCache.get(cacheKey);
  if (!code) {
    const script = apply(artifact.compiledCode, param);
    check(script instanceof Uint8Array, 'Bad script encoding');
    code = hex(script);
    if (scriptCache.size >= 16) scriptCache.delete(scriptCache.keys().next().value!);
    scriptCache.set(cacheKey, code);
  }
  const id = scriptHash(code);
  const reward = encodeBech32('stake_test', bytes(`f0${id}`));
  const address = encodeBech32('addr_test', bytes(`70${id}`));
  return {
    s,
    commitment,
    id,
    code,
    address,
    reward,
    procedureHex: hex(encode(procedure(s, id))),
    templateHash: artifact.hash,
  };
}
export type Campaign = ReturnType<typeof campaign>;
// Funding needs the frozen deposit and lifetime in one of its three epochs.
// Otherwise the ledger or the frozen dates no longer match. Wait for refunds.
export function fundable(
  s: Snapshot,
  p: { epoch_no: number; gov_action_deposit: string; gov_action_lifetime: number },
) {
  return (
    p.gov_action_deposit === s.target &&
    p.gov_action_lifetime === s.lifetime &&
    p.epoch_no >= s.epoch &&
    p.epoch_no < s.epoch + FUNDING_EPOCHS
  );
}
// Plutus cannot read protocol parameters, so the collection date is frozen
// from the lifetime the chain data source reports at opening. Refuse a value
// outside 1 to 15 epochs before anyone locks principal behind it. Repayment
// and the standalone recovery tool never call this.
export function plausible(s: Snapshot) {
  check(
    s.lifetime >= 1 && s.lifetime <= 15,
    'Unexpected Preprod governance parameters. Do not open or fund this campaign.',
  );
}
// How long Preprod keeps an Info Action open. The opening freezes it, and nobody
// can collect the deposit earlier. So a wrong answer from the data source could
// delay every repayment by weeks. Existing campaigns are not measured by this.
export const LIFETIME = 6;
export function openable(s: Snapshot) {
  plausible(s);
  check(
    s.lifetime === LIFETIME,
    `Preprod keeps an action open for ${LIFETIME} epochs, but the data service says ${s.lifetime}. Do not open a campaign now.`,
  );
}
// Someone who funds a campaign has to know when the money can come back.
export const fundableAt = (s: Snapshot) =>
  check(
    s.lifetime === LIFETIME,
    `This campaign was opened for a vote of ${s.lifetime} epochs. Preprod has ${LIFETIME}, so the deposit could come back at another time than usual. Do not pledge to it here.`,
  );
export type Credit = { address: string; amount: bigint };
export const keyOf = (addr: string) => addr.slice(2, 58);
export const stages = ['Funding', 'Submitted', 'Returned', 'Refunding', 'Closed'] as const;
export type State = {
  stage: (typeof stages)[number];
  credits: Credit[];
  excess: bigint;
  integrity: string;
};
export function initial(): State {
  return { stage: 'Funding', credits: [], excess: 0n, integrity: '' };
}
// Equal exactly when both states encode to the same datum.
export const sameState = (a: State, b: State) =>
  a.stage === b.stage &&
  a.excess === b.excess &&
  a.integrity === b.integrity &&
  a.credits.length === b.credits.length &&
  a.credits.every((x, i) => x.address === b.credits[i].address && x.amount === b.credits[i].amount);
export const total = (state: State) => state.credits.reduce((sum, c) => sum + c.amount, 0n);
export const locked = (s: Snapshot, state: State) =>
  BigInt(s.reserve) + state.excess + (state.stage === 'Submitted' ? 0n : total(state));
export function creditData(c: Credit) {
  check(ADDRESS.test(c.address), 'Choose a testnet key address.');
  return constr(0, bytes(keyOf(c.address)), bytes(c.address.slice(58)), c.amount);
}
export function datum(state: State) {
  return Data.toCBORBytes(
    constr(
      0,
      constr(stages.indexOf(state.stage)),
      state.credits.map(creditData),
      state.excess,
      bytes(state.integrity),
    ),
  );
}
export function readDatum(raw: Uint8Array, s: Snapshot): State {
  const d = Data.fromCBORBytes(shortest(raw));
  check(d instanceof Data.Constr, 'Missing campaign datum');
  const [stage, entries, extra, hash] = d.fields;
  check(
    d.index === 0n &&
      d.fields.length === 4 &&
      stage instanceof Data.Constr &&
      stage.fields.length === 0 &&
      stages[Number(stage.index)] &&
      Array.isArray(entries) &&
      entries.length <= CAP &&
      typeof extra === 'bigint' &&
      extra >= 0n &&
      hash instanceof Uint8Array,
    'Unknown campaign state',
  );
  const credits = entries.map((c: Data.Data) => {
    check(c instanceof Data.Constr && c.index === 0n && c.fields.length === 3, 'Invalid credit');
    const [key, stake, n] = c.fields;
    check(
      key instanceof Uint8Array &&
        stake instanceof Uint8Array &&
        typeof n === 'bigint' &&
        n >= BigInt(s.minimum),
      'Invalid credit value',
    );
    const address = (stake.length ? '00' : '60') + hex(key) + hex(stake);
    check(ADDRESS.test(address), 'Choose a testnet key address.');
    return { address, amount: n };
  });
  const state = {
    stage: stages[Number(stage.index)],
    credits,
    excess: extra,
    integrity: hex(hash),
  };
  check(
    // A ledger-valid datum may use definite or indefinite CBOR containers, so
    // the decoded data is checked field by field above. Encoding it again gave
    // the same answer but took most of the time of a long history. See
    // reads.test.ts, which compares both.
    new Set(credits.map(c => keyOf(c.address))).size === credits.length &&
      total(state) <= BigInt(s.target) &&
      (state.stage !== 'Submitted' || total(state) === BigInt(s.target)) &&
      (state.stage === 'Closed'
        ? credits.length === 0
        : state.stage === 'Funding' || credits.length > 0) &&
      ((state.stage !== 'Funding' && state.stage !== 'Submitted') || extra === 0n) &&
      (state.stage !== 'Funding' || credits.length < CAP || total(state) === BigInt(s.target)) &&
      (state.stage === 'Closed'
        ? hash.length === 0 || hash.length === 32
        : hash.length === (state.stage === 'Submitted' || state.stage === 'Returned' ? 32 : 0)),
    'Invalid campaign accounting',
  );
  return state;
}

export type Action =
  // With a title, the opening carries the public label. See listing.ts.
  | { kind: 'create'; title?: string }
  | { kind: 'submit' | 'collect-return' | 'close' }
  | { kind: 'pledge'; credit: Credit; name?: string }
  | { kind: 'claim' | 'refund'; keys: string[] };
// The smallest first pledge for a new key. Mirrors pool.pledge in pool.ak.
export function firstPledge(s: Snapshot, state: State) {
  const free = BigInt(CAP - state.credits.length);
  if (free <= 0n) return 0n;
  const share = (BigInt(s.target) - total(state) + free - 1n) / free;
  return share > BigInt(s.minimum) ? share : BigInt(s.minimum);
}

// The amounts a pledge may take now: the exact remainder, and a range when
// one exists. Mirrors pool.pledge: at least the minimum, at least an even
// share for a new key, and a remainder of zero or of at least the minimum
// while a slot stays open. Null when no pledge of this kind is possible.
export function pledgeRange(s: Snapshot, state: State, newKey: boolean) {
  const exact = BigInt(s.target) - total(state);
  const count = state.credits.length + (newKey ? 1 : 0);
  if (exact <= 0n || count === 0 || count > CAP) return null;
  const from = newKey ? firstPledge(s, state) : BigInt(s.minimum);
  const to = count < CAP ? exact - BigInt(s.minimum) : -1n;
  return { exact, from, to: to >= from ? to : null };
}
export type PledgeRange = ReturnType<typeof pledgeRange>;
// The same for an address, which may be in the circle already.
export const rangeFor = (s: Snapshot, state: State, address: string) =>
  pledgeRange(s, state, !state.credits.some(x => keyOf(x.address) === keyOf(address)));
export const allows = (r: PledgeRange, n: bigint) =>
  !!r && (n === r.exact || (r.to !== null && n >= r.from && n <= r.to));

// Nobody is owed anything: everyone was repaid, or nobody pledged in time.
export const closable = (s: Snapshot, state: State, now: number) =>
  !!s.opener &&
  !state.credits.length &&
  (state.stage === 'Closed' || (state.stage === 'Funding' && now >= s.cutoffMs));

export function transition(
  s: Snapshot,
  state: State,
  action: Action,
  now: number,
  rewards: bigint,
): State {
  const open = now < s.cutoffMs && state.stage === 'Funding';
  const need = BigInt(s.target) - total(state);
  switch (action.kind) {
    case 'create':
      check(open && state.credits.length === 0, 'Campaign already opened or past cutoff');
      return initial();
    case 'pledge': {
      const c = action.credit;
      creditData(c);
      check(
        open && c.amount >= BigInt(s.minimum) && c.amount <= need,
        'Pledge outside funding window or amount bounds.',
      );
      const current = state.credits.find(x => keyOf(x.address) === keyOf(c.address));
      check(!current || current.address === c.address, 'Top up using the original payout address.');
      const credits = current
        ? state.credits.map(x => (x === current ? { ...x, amount: x.amount + c.amount } : x))
        : [...state.credits, c];
      check(
        credits.length <= CAP,
        `All ${CAP} payout keys are used. Only a credited address can top up.`,
      );
      check(
        need === c.amount || credits.length < CAP,
        `The last payout key must contribute the exact remainder of ${ada(need)} tADA.`,
      );
      check(
        need === c.amount || need - c.amount >= BigInt(s.minimum),
        `A pledge must leave at least ${ada(BigInt(s.minimum))} tADA for later pledges, or be the exact remainder of ${ada(need)} tADA.`,
      );
      check(
        current || c.amount >= firstPledge(s, state),
        `A first pledge must be at least ${ada(firstPledge(s, state))} tADA, an even share of the open slots.`,
      );
      return { ...state, credits };
    }
    case 'submit':
      check(open && need === 0n, 'Only a fully funded campaign may submit before cutoff.');
      return { ...state, stage: 'Submitted' };
    case 'collect-return':
      check(
        state.stage === 'Submitted' && now >= s.earliestReturnMs && rewards >= BigInt(s.target),
        'Waiting for the ledger return.',
      );
      return { ...state, stage: 'Returned', excess: rewards - BigInt(s.target) };
    case 'close':
      // The state ends here. Callers build no output for it.
      check(closable(s, state, now), 'Only a fully repaid campaign can be closed.');
      return state;
    case 'refund':
    case 'claim': {
      check(
        action.kind === 'refund'
          ? now >= s.cutoffMs && (state.stage === 'Funding' || state.stage === 'Refunding')
          : state.stage === 'Returned',
        'No payment available.',
      );
      const credits = state.credits.filter(c => !action.keys.includes(keyOf(c.address)));
      check(
        action.keys.length && credits.length + action.keys.length === state.credits.length,
        'Unknown, repeated or settled receipt.',
      );
      return {
        ...state,
        credits,
        stage:
          credits.length === 0 ? 'Closed' : action.kind === 'refund' ? 'Refunding' : 'Returned',
      };
    }
  }
}
