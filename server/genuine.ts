// Whether a transaction is what its hash says. The Worker keeps those for a
// week, so one damaged answer must not stay that long. Free of the Cardano
// libraries: it only has to find where the body ends.
import { blake2b256 } from '../src/lib/crypto/blake';

// The end of the item that starts at `at`, or -1. Every width that CBOR allows,
// also longer ones than needed, because the ledger accepts them.
function endOf(bytes: Uint8Array, at: number) {
  // How many items are still to come on each level. Infinity: until a break.
  const open = [1];
  while (open.length) {
    if (open.at(-1) === 0) {
      open.pop();
      continue;
    }
    if (at >= bytes.length || open.length > 64) return -1;
    const head = bytes[at++];
    if (head === 0xff) {
      if (open.pop() !== Number.POSITIVE_INFINITY) return -1;
      continue;
    }
    open[open.length - 1]--;
    const major = head >> 5;
    const info = head & 31;
    let value = info;
    if (info >= 24 && info < 28) {
      value = 0;
      for (let left = 1 << (info - 24); left > 0; left--) value = value * 256 + bytes[at++];
      if (!(value < 2 ** 31)) {
        // Only a number may be that large. Everything else would be too long.
        if (major > 1 && major < 6) return -1;
      }
    } else if (info === 31) {
      if (major < 2 || major > 5) return -1;
      value = Number.POSITIVE_INFINITY;
    } else if (info > 27) return -1;
    if (major === 2 || major === 3) {
      if (info === 31) open.push(value);
      else at += value;
    } else if (major === 4) open.push(value);
    else if (major === 5) open.push(value * 2);
    else if (major === 6) open.push(1);
  }
  return at > bytes.length ? -1 : at;
}

const digit = (code: number) => (code < 58 ? code - 48 : code - 87);
export function bytesOf(hex: string) {
  const bytes = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < bytes.length; i++) bytes[i] = (digit(hex.charCodeAt(i * 2)) << 4) | digit(hex.charCodeAt(i * 2 + 1));
  return bytes;
}
// A transaction is a list, and its body is the first thing in it.
export function bodyOf(cbor: string) {
  if (!/^([0-9a-f]{2})+$/.test(cbor)) return null;
  const bytes = bytesOf(cbor);
  const head = bytes[0];
  // 9f, 80 to 97, or a length of 1 to 8 bytes.
  if (head >> 5 !== 4) return null;
  const start = 1 + ((head & 31) >= 24 && (head & 31) < 28 ? 1 << ((head & 31) - 24) : 0);
  const end = endOf(bytes, start);
  return end < 0 ? null : bytes.subarray(start, end);
}
export const isNamed = (body: Uint8Array | null, hash: string) =>
  !!body && Array.from(blake2b256(body), b => b.toString(16).padStart(2, '0')).join('') === hash;
