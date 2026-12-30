// The name a contributor may put next to a pledge. It travels as transaction
// metadata: signed with the pledge, public, and there for good. The contract
// never sees it, and nobody checks that it is true.
import { digest, encode, utf8 } from './campaign.js';
import { bytesToHex as hex } from '../crypto/hex.js';

// From the range CIP-10 leaves for private use. Register one before mainnet.
export const NAME_LABEL = 100_100n;
export const NAME_MAX = 24;
const BYTES_MAX = 192;

// Invisible joiners shape Persian, Urdu and Indic letters. Elsewhere they only
// make two names look the same.
const JOINED = ['Arabic', 'Devanagari', 'Bengali', 'Gurmukhi', 'Gujarati', 'Oriya', 'Tamil', 'Telugu', 'Kannada', 'Malayalam', 'Sinhala']
  .map(s => `\\p{Script=${s}}`)
  .join('');
const STRAY_JOINER = new RegExp(`(?<![${JOINED}])(?:\\u200c|\\u200d)`, 'u');

// Other characters that show nothing. Some of them count as letters: U+3164.
// Japanese names may pick the variant of a Han character with one.
const INVISIBLE = /(?![\u200c\u200d])(?<!\p{Script=Han}(?=[\ufe00-\ufe0f\u{e0100}-\u{e01ef}]))\p{Default_Ignorable_Code_Point}/u;
// Letters that look the same in two alphabets. Only one of them at a time.
const ALPHABETS = [/\p{Script=Latin}/u, /\p{Script=Cyrillic}/u, /\p{Script=Greek}/u];
// Bold, raised and similar versions of plain letters, and what wide keyboards
// type. Not everything, because Thai and Lao vowels would change as well.
const STYLED = /[\u02b0-\u02b8\u1d2c-\u1d6a\u2070-\u209c\u2100-\u214f\ufb00-\ufb06\uff01-\uff5e\uff61-\uff9f\u{1d400}-\u{1d7ff}]+/gu;

// Letters of any script, but nothing that works as a link, looks like an address
// or hides text. Marks that belong to a letter, like vowels in Hindi or Thai,
// count with it. A false but ordinary name stays possible. The page says so.
export function cleanName(text: string): string | null {
  const name = text
    .normalize('NFC')
    .replace(/\u3000/g, ' ')
    .replace(STYLED, x => x.normalize('NFKC'))
    .normalize('NFC')
    .trim()
    .replace(/ +/g, ' ');
  return [...name.replace(/\p{M}|\u200c|\u200d/gu, '')].length <= NAME_MAX &&
    utf8(name).length <= BYTES_MAX &&
    /^[\p{L}\p{N}](?:[\p{L}\p{M}\p{N} .'’&·・׳״-]|\u200c|\u200d)*$/u.test(name) &&
    !STRAY_JOINER.test(name) &&
    !INVISIBLE.test(name) &&
    !/^(addr|stake|pool|drep)\d/i.test(name) &&
    ALPHABETS.filter(x => x.test(name)).length <= 1 &&
    // No link, no tower of accents.
    !/\.[\p{L}\p{N}]{2}|(?:(?=\p{M})\p{Script=Inherited}){3}|\p{M}{6}/u.test(name)
    ? name
    : null;
}
// A metadata string holds at most 64 bytes. Longer names are a list of pieces.
export function pieces(name: string) {
  const out = [''];
  for (const sign of name) {
    if (utf8(out.at(-1)! + sign).length > 64) out.push('');
    out[out.length - 1] += sign;
  }
  return out.length > 1 ? out : out[0];
}
export const nameData = (name: string) => new Map([[NAME_LABEL, new Map([['name', pieces(name)]])]]);

// Anyone can write anything into metadata. A broken note is no name, and never
// a reason to refuse a valid pledge.
export function readName(aux: unknown, hash: unknown): string | undefined {
  try {
    if (!(aux instanceof Map) || !(hash instanceof Uint8Array) || digest(encode(aux)) !== hex(hash)) return;
    const value = aux.get(NAME_LABEL)?.get('name');
    const name = Array.isArray(value) && value.length < 9 && value.every(x => typeof x === 'string') ? value.join('') : value;
    return typeof name === 'string' && cleanName(name) === name ? name : undefined;
  } catch {
    return;
  }
}
