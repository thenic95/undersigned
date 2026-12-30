// Documents from IPFS gateways: how much to read, and whether it is the right one.
import { base32nopad, base58 } from '@scure/base';

// Reads at most `max` bytes. Null if there are more.
export async function upTo(max: number, body: ReadableStream<Uint8Array>) {
  const parts: Uint8Array[] = [];
  let size = 0;
  for (const reader = body.getReader(); ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const x of parts) {
    all.set(x, at);
    at += x.length;
  }
  return all;
}
const sha256 = async (data: Uint8Array<ArrayBuffer>) => new Uint8Array(await crypto.subtle.digest('SHA-256', data));
const base32 = (kind: number, hash: Uint8Array) => `b${base32nopad.encode(Uint8Array.from([1, kind, 0x12, 0x20, ...hash])).toLowerCase()}`;
// The name of a small file on IPFS is its own SHA-256.
export const nameOf = async (document: Uint8Array<ArrayBuffer>) => base32(0x55, await sha256(document));
// Older names, Qm… and bafybei…, are those of a small record around the file. The
// page does the same with names() in src/lib/cosponsor/proposal.ts, but that file
// needs the Cardano libraries.
export async function belongs(cid: string, document: Uint8Array<ArrayBuffer>) {
  if (cid.startsWith('bafkrei')) return cid === (await nameOf(document));
  const length = (n: number): number[] => (n < 128 ? [n] : [(n & 127) | 128, ...length(n >>> 7)]);
  const size = length(document.length);
  const file = [8, 2, 18, ...size, ...document, 24, ...size];
  const hash = await sha256(Uint8Array.from([10, ...length(file.length), ...file]));
  return cid === base58.encode(Uint8Array.from([0x12, 0x20, ...hash])) || cid === base32(0x70, hash);
}
