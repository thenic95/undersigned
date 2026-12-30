// readDatum and verifyStep used to encode every state again to compare it. They
// now compare fields. The first version is kept here as the reference: both must
// accept and refuse the same data.
import { Data } from '@evolution-sdk/evolution';
import { expect, it } from 'vitest';
import { addr, s, target } from './__tests__/example.js';
import { bytesToHex as hex } from '../crypto/hex.js';
import {
  CAP, check, datum, keyOf, readDatum, sameState, stages, total, type State,
} from './campaign.js';

function reference(raw: Uint8Array): State {
  const d = Data.fromCBORBytes(raw);
  check(d instanceof Data.Constr, 'Missing campaign datum');
  const [stage, entries, extra, hash] = d.fields;
  check(
    stage instanceof Data.Constr &&
      stages[Number(stage.index)] &&
      Array.isArray(entries) &&
      entries.length <= CAP &&
      typeof extra === 'bigint' &&
      extra >= 0n &&
      hash instanceof Uint8Array,
    'Unknown campaign state',
  );
  const credits = entries.map((c: Data.Data) => {
    check(c instanceof Data.Constr, 'Invalid credit');
    const [key, stake, n] = c.fields;
    check(
      key instanceof Uint8Array &&
        stake instanceof Uint8Array &&
        typeof n === 'bigint' &&
        n >= BigInt(s.minimum),
      'Invalid credit value',
    );
    return { address: (stake.length ? '00' : '60') + hex(key) + hex(stake), amount: n };
  });
  const state = { stage: stages[Number(stage.index)], credits, excess: extra, integrity: hex(hash) };
  check(
    hex(datum(state)) === hex(Data.toCBORBytes(d)) &&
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
const outcome = (read: (raw: Uint8Array) => State, raw: Uint8Array) => {
  try {
    return read(raw);
  } catch {
    return 'refused';
  }
};
let seed = 7;
const random = (n: number) => {
  seed = (Math.imul(seed, 48271) >>> 0) % 2147483647;
  return seed % n;
};
const bytes = (n: number) => new Uint8Array(n).fill(random(250) + 1);
const junk = (): Data.Data =>
  [() => bytes([0, 1, 27, 28, 29, 32][random(6)]), () => BigInt(random(3)) - 1n, () => [], () => Data.constr(BigInt(random(6)), []), () => 10_000_000n][random(5)]();

function states(): State[] {
  const share = target / BigInt(CAP);
  const some = (n: number, base = true) =>
    Array.from({ length: n }, (_, i) => ({ address: base ? addr(i + 1) : `60${addr(i + 1).slice(2, 58)}`, amount: share }));
  const full = [{ address: addr(1), amount: target - share }, { address: `60${addr(2).slice(2, 58)}`, amount: share }];
  return [
    { stage: 'Funding', credits: [], excess: 0n, integrity: '' },
    { stage: 'Funding', credits: some(3), excess: 0n, integrity: '' },
    { stage: 'Funding', credits: some(2, false), excess: 0n, integrity: '' },
    { stage: 'Funding', credits: some(CAP), excess: 0n, integrity: '' },
    { stage: 'Submitted', credits: full, excess: 0n, integrity: 'ab'.repeat(32) },
    { stage: 'Returned', credits: full, excess: 5n, integrity: 'ab'.repeat(32) },
    { stage: 'Refunding', credits: some(2), excess: 7n, integrity: '' },
    { stage: 'Closed', credits: [], excess: 0n, integrity: '' },
    { stage: 'Closed', credits: [], excess: 9n, integrity: 'cd'.repeat(32) },
  ];
}
// Change one place: an index, a field, or the number of fields, at any depth.
function mutate(d: Data.Data): Data.Data {
  if (d instanceof Data.Constr) {
    const fields = [...d.fields];
    const i = random(fields.length || 1);
    switch (random(6)) {
      case 0: return Data.constr(BigInt(random(6)), fields);
      case 1: return Data.constr(d.index, [...fields, junk()]);
      case 2: return Data.constr(d.index, fields.filter((_, j) => j !== i));
      case 3: return Data.constr(d.index, fields.toSpliced(i, 1, junk()));
      default: return fields.length ? Data.constr(d.index, fields.toSpliced(i, 1, mutate(fields[i]))) : junk();
    }
  }
  if (Array.isArray(d)) {
    if (!d.length) return [junk()];
    const i = random(d.length);
    return [d.toSpliced(i, 1, mutate(d[i])), [...d, d[i]], d.toSpliced(i, 1), d.toReversed()][random(4)];
  }
  if (typeof d === 'bigint') return d + BigInt(random(3) - 1) * 10_000_000n;
  return junk();
}

it('reads the same states as a full comparison of the encoding, and refuses the same data', () => {
  const seen = { read: 0, refused: 0 };
  for (const state of states()) {
    const raw = datum(state);
    expect(readDatum(raw, s)).toEqual(state);
    const data = Data.fromCBORBytes(raw);
    for (let i = 0; i < (state.credits.length > 10 ? 40 : 400); i++) {
      const changed = Data.toCBORBytes(random(4) ? mutate(data) : mutate(mutate(data)));
      const expected = outcome(reference, changed);
      expect(outcome(r => readDatum(r, s), changed), hex(changed)).toEqual(expected);
      seen[expected === 'refused' ? 'refused' : 'read']++;
    }
  }
  // Both answers have to occur, or the comparison shows nothing.
  expect(seen.read).toBeGreaterThan(50);
  expect(seen.refused).toBeGreaterThan(1000);
}, 60000);

it('calls two states equal exactly when their datums are', () => {
  const all = states();
  const more = all.flatMap(x => [
    { ...x, excess: x.excess + 1n },
    { ...x, credits: x.credits.toReversed() },
    { ...x, credits: x.credits.map((c, i) => (i ? c : { ...c, amount: c.amount + 1n })) },
    { ...x, integrity: x.integrity ? 'ef'.repeat(32) : '' },
  ]);
  const encoded = [...all, ...more].map(x => ({ x, raw: hex(datum(x)) }));
  for (const a of encoded) for (const b of encoded) expect(sameState(a.x, b.x)).toBe(a.raw === b.raw);
});
