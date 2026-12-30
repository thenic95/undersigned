// The text of an Info Action. The chain only keeps the hash of the document and
// its address, so the exact bytes are rebuilt here and compared with that hash.
import { base32nopad, base58 } from '@scure/base';
import { z } from 'zod';
import { utf8 } from './campaign.js';
import { buildInfoActionMetadata } from '../governance/infoActionMetadata.js';

// Characters that show nothing, or change the direction of what follows.
export const visible = (s: string) =>
  s.replace(
    /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g,
    ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`,
  );
const field = (max: number) =>
  z.string().trim().min(1).max(max).refine(t => visible(t) === t, 'Remove hidden characters from the proposal.');
export const proposal = z.strictObject({
  title: field(80),
  abstract: field(500),
  motivation: field(1000),
  rationale: field(1000),
});
export type Proposal = z.infer<typeof proposal>;
// The CIP-108 document that is pinned and hashed.
export const metadataOf = (p: Proposal) => buildInfoActionMetadata({ body: proposal.parse(p), authors: [] }).body;
const sha256 = async (data: Uint8Array) =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', data as Uint8Array<ArrayBuffer>));
const base32 = (kind: number, hash: Uint8Array) =>
  `b${base32nopad.encode(Uint8Array.from([1, kind, 0x12, 0x20, ...hash])).toLowerCase()}`;
// The IPFS address of a small file is its own hash: version 1, plain bytes,
// SHA-256, 32 bytes long. This is what to expect from a pinning service.
export const cidOf = async (text: string) => base32(0x55, await sha256(utf8(text)));
// Whether an address belongs to this text, without asking anyone. Other services
// first wrap a file into a small record of its kind and length. Its hash makes
// the older addresses, Qm… and bafybei…. False can also mean a way of wrapping
// that is not known here.
export async function names(cid: string, text: string) {
  if (cid.startsWith('bafkrei')) return cid === (await cidOf(text));
  const length = (n: number): number[] => (n < 128 ? [n] : [(n & 127) | 128, ...length(n >>> 7)]);
  const data = utf8(text);
  const size = length(data.length);
  const file = [8, 2, 18, ...size, ...data, 24, ...size];
  const hash = await sha256(Uint8Array.from([10, ...length(file.length), ...file]));
  return cid === base58.encode(Uint8Array.from([0x12, 0x20, ...hash])) || cid === base32(0x70, hash);
}
// Stands in for a document that nobody has any more. Repayments go on without it.
export const UNREAD: Proposal = {
  title: 'The text of this proposal could not be loaded',
  abstract: 'No public service has its document right now.',
  motivation: 'Repayments do not need it.',
  rationale: 'Open the link of the campaign to see the text. It carries a copy.',
};
export const proposalOf = (metadata: string): Proposal => {
  const { title, abstract, motivation, rationale } = JSON.parse(metadata).body;
  return { title, abstract, motivation, rationale };
};
