// Reads CBOR that strangers wrote. The ledger takes every length, tag and
// number in any width: 5 may be one byte or nine. The SDK refuses some of them.
// A campaign has to stay readable however a contributor writes a pledge, so
// everything from the chain gets its shortest form first. A hash always covers
// the original bytes.
import { CBOR } from '@evolution-sdk/evolution';

const refuse = (): never => {
  throw new Error('Invalid CBOR.');
};
const BREAK = 0xff;
// What an open container waits for: this many items, or a break. Pieces of an
// open byte or text string have to be plain strings of the same kind.
const OPEN = -1;
const PIECES = { 2: -2, 3: -3 } as const;

// Walks over one item without recursion, so depth does not matter. Returns the
// position behind it, and writes the shortest form to `out` if there is one.
function walk(b: Uint8Array, start: number, out?: Uint8Array) {
  const waiting = [1];
  let at = start;
  let size = 0;
  const put = (from: number, to: number) => {
    out?.set(b.subarray(from, to), size);
    size += to - from;
  };
  while (waiting.length) {
    const left = waiting[waiting.length - 1];
    if (left === 0) {
      waiting.pop();
      continue;
    }
    if (at >= b.length) refuse();
    const first = b[at];
    if (left < 0 && first === BREAK) {
      put(at, ++at);
      waiting.pop();
      continue;
    }
    const major = first >> 5;
    const info = first & 31;
    if (left < OPEN && (-left !== major || info === 31)) refuse();
    // A tag belongs to the item behind it, so it does not count.
    if (left > 0 && major !== 6) waiting[waiting.length - 1]--;
    if (info === 31) {
      if (major < 2 || major > 5) refuse();
      put(at, ++at);
      waiting.push(major === 2 || major === 3 ? PIECES[major] : OPEN);
      continue;
    }
    if (info > 27) refuse();
    const width = info < 24 ? 0 : 1 << (info - 24);
    const from = at;
    at += 1 + width;
    if (at > b.length) refuse();
    if (major === 7) {
      // True, false, null and fractions. Their width is part of the value.
      put(from, at);
      continue;
    }
    let n = width ? 0n : BigInt(info);
    for (let i = from + 1; i < at; i++) n = (n << 8n) | BigInt(b[i]);
    const short = n < 24n ? 0 : n < 0x100n ? 1 : n < 0x10000n ? 2 : n < 0x100000000n ? 4 : 8;
    if (short === width) put(from, at);
    else {
      if (out) out[size] = (major << 5) | (short ? 24 + Math.log2(short) : Number(n));
      size++;
      put(at - short, at);
    }
    if (major < 2 || major === 6) continue;
    // Every item takes at least one byte.
    if (n > BigInt(b.length - at)) refuse();
    const count = Number(n);
    if (major > 3) waiting.push(major === 4 ? count : 2 * count);
    else {
      put(at, at + count);
      at += count;
    }
  }
  return { at, size };
}
export function shortest(b: Uint8Array) {
  const out = new Uint8Array(b.length);
  const { at, size } = walk(b, 0, out);
  if (at !== b.length) refuse();
  return out.subarray(0, size);
}
export const decode = (b: Uint8Array) => CBOR.fromCBORBytes(shortest(b));

// The first part of a transaction, exactly as it was signed.
export function bodyOf(tx: Uint8Array) {
  const info = tx[0] & 31;
  if (tx[0] >> 5 !== 4 || (info > 27 && info < 31)) refuse();
  const start = 1 + (info < 24 || info === 31 ? 0 : 1 << (info - 24));
  return tx.subarray(start, walk(tx, start).at);
}
