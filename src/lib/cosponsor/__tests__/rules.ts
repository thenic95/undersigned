// What a Conway node checks about inputs, change and collateral, before it runs a
// contract. Written from the ledger's rules and apart from the builder: it reads
// nothing but the bytes and the outputs they name. Returns the rules it breaks.
import { CBOR } from '@evolution-sdk/evolution';
import { bytesToHex as hex } from '../../crypto/hex.js';
import { coinOutput, set, stateOutput, type Coin, type Context, type Preview } from '../builder.js';
import { encode, type Campaign } from '../campaign.js';

// biome-ignore lint/suspicious/noExplicitAny: decoded CBOR
type Any = any;
const parts = (out: Any) => (out instanceof Map ? [out.get(0n), out.get(1n)] : out) as [Uint8Array, Any];
const adaOf = (held: Any): bigint => (Array.isArray(held) ? held[0] : held);
export function bagOf(held: Any) {
  const bag = new Map<string, bigint>();
  if (Array.isArray(held))
    for (const [policy, names] of held[1]) for (const [name, n] of names) bag.set(`${hex(policy)}.${hex(name)}`, (bag.get(`${hex(policy)}.${hex(name)}`) ?? 0n) + n);
  return bag;
}
function total(list: Any[]) {
  const all = new Map<string, bigint>();
  let ada = 0n;
  for (const held of list) {
    ada += adaOf(held);
    for (const [unit, n] of bagOf(held)) all.set(unit, (all.get(unit) ?? 0n) + n);
  }
  return { ada, all };
}
const equal = (a: Map<string, bigint>, b: Map<string, bigint>) =>
  [...a].every(([k, n]) => (b.get(k) ?? 0n) === n) && [...b].every(([k, n]) => (a.get(k) ?? 0n) === n);

export function broken(tx: Preview, c: Campaign, { params: p, current }: Context, coins: Coin[]) {
  const wrong: string[] = [];
  const say = (ok: boolean, rule: string) => void (ok || wrong.push(rule));
  const [body, witness] = CBOR.fromCBORHex(tx.unsigned) as Any;
  const refs = (field: bigint) => (body.get(field)?.value ?? []).map(([h, i]: [Uint8Array, bigint]) => `${hex(h)}#${i}`) as string[];
  const there = new Map<string, Any>(coins.map(x => [x.ref, coinOutput(x)]));
  if (current) there.set(current.ref, stateOutput(c, current.state));
  const at = (ref: string) => parts(there.get(ref) ?? [new Uint8Array(), 0n]);
  const inputs = refs(0n);
  const collateral = refs(13n);
  say([...inputs, ...collateral].every(r => there.has(r)), 'BadInputsUTxO');
  say(new Set(inputs).size === inputs.length && inputs.length > 0, 'inputs named once');
  const outputs = body.get(1n) as Any[];
  const fee = body.get(2n) as bigint;
  // Balance. Certificate 7 pays a deposit, 8 returns one, an action locks one.
  const [consumed, produced] = [total(inputs.map(r => at(r)[1])), total(outputs.map(o => parts(o)[1]))];
  for (const [kind, , coin] of body.get(4n)?.value ?? []) (kind === 7n ? produced : consumed).ada += coin;
  for (const [deposit] of body.get(20n)?.value ?? []) produced.ada += deposit;
  for (const [, n] of body.get(5n) ?? []) consumed.ada += n;
  for (const [policy, names] of body.get(9n) ?? []) for (const [name, n] of names) consumed.all.set(`${hex(policy)}.${hex(name)}`, (consumed.all.get(`${hex(policy)}.${hex(name)}`) ?? 0n) + n);
  say(consumed.ada === produced.ada + fee && equal(consumed.all, produced.all), 'ValueNotConservedUTxO');
  const back = body.get(16n);
  for (const o of [...outputs, back]) {
    const [, held] = parts(o);
    say(adaOf(held) >= BigInt(encode(o).length + 160) * BigInt(p.coins_per_utxo_size), 'BabbageOutputTooSmallUTxO');
    say(encode(held).length <= 5000, 'OutputTooBigUTxO');
    say(!Array.isArray(held) || (held[1].size > 0 && [...held[1].values()].every((x: Any) => x.size > 0 && [...x.values()].every((n: bigint) => n > 0n && n < 1n << 64n))), 'empty or impossible tokens');
  }
  // Collateral: of a key, at most three, all tokens returned, and enough.
  say(collateral.length > 0 && collateral.length <= 3, 'NoCollateralInputs');
  say(collateral.every(r => at(r)[0][0] >> 4 === 0 || at(r)[0][0] >> 4 === 6), 'ScriptsNotPaidUTxO');
  const [given, returned] = [total(collateral.map(r => at(r)[1])), total([parts(back)[1]])];
  say(equal(given.all, returned.all), 'CollateralContainsNonADA');
  say((given.ada - returned.ada) * 100n >= fee * BigInt(p.collateral_percent), 'InsufficientCollateral');
  say(given.ada - returned.ada === body.get(17n), 'IncorrectTotalCollateralField');
  // Size and fee with every signature, encoded like real ones.
  const keys = new Set([...inputs, ...collateral].map(r => at(r)[0]).filter(a => a[0] >> 4 !== 7).map(a => hex(a.slice(1, 29))));
  for (const key of body.get(14n)?.value ?? []) keys.add(hex(key));
  const signed = CBOR.fromCBORHex(tx.unsigned) as Any;
  signed[1].set(0n, set([...keys].map(() => [new Uint8Array(32), new Uint8Array(64)])));
  const size = encode(signed).length;
  const units = [...witness.get(5n).values()].map((x: Any) => x[1] as [bigint, bigint]);
  const run = units.reduce((n, [mem, steps]) => n + p.price_mem * Number(mem) + p.price_step * Number(steps), 0);
  say(size <= p.max_tx_size, 'MaxTxSizeUTxO');
  say(Number(fee) >= p.min_fee_a * size + p.min_fee_b + run, 'FeeTooSmallUTxO');
  say(keys.size === tx.requiredKeys.length && tx.requiredKeys.every(k => keys.has(k)), 'MissingVKeyWitnessesUTXOW');
  return wrong;
}
// Where every token that the wallet put in ends up.
export function holders(tx: Preview, id: string) {
  const outs = (tx.body.get(1n) as Any[]).map(parts);
  return new Set(outs.filter(([, held]) => [...bagOf(held).keys()].some(unit => !unit.startsWith(id))).map(([a]) => hex(a)));
}
export const inputsOf = (tx: Preview) => (tx.body.get(0n) as { value: [Uint8Array, bigint][] }).value.map(([h, i]) => `${hex(h)}#${i}`);
