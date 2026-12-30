// A link carries the frozen snapshot and the proposal, never a balance. Reading
// one checks its form only. readLive() then checks everything against the chain.
import { base64urlnopad } from '@scure/base';
import { z } from 'zod';
import { check, utf8, type Campaign } from './campaign.js';
import { json } from './chain.js';
import { proposal, type Proposal } from './proposal.js';

export const encodeLink = (obj: unknown) => base64urlnopad.encode(utf8(json(obj)));
export function decodeLink(data: string) {
  check(data.length < 32768, 'Campaign link too large.');
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(base64urlnopad.decode(data)));
}
export const liveLink = (s: Campaign['s'], p?: Proposal) => `#preprod/${encodeLink(p ? { s, p } : { s })}`;
export function readLiveLink(data: string) {
  const x = z.strictObject({ s: z.unknown(), p: proposal.optional() }).parse(decodeLink(data));
  return { snapshot: x.s, linked: x.p };
}
