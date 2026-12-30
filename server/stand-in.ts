// For tests: a cache and a data service that count, in a time the test moves.
import { blake2b256 } from '../src/lib/crypto/blake';
import type { Store } from './cache';
import { bytesOf } from './genuine';

// Like Cloudflare's cache in one place. What is put in shows up a moment later,
// so visitors who come at the same time all go out themselves.
export function shelfStore(slow = 1000) {
  const kept = new Map<string, { answer: Response; from: number }>();
  const counted = { match: 0, put: 0 };
  const store: Store = {
    async match(key) {
      counted.match++;
      const x = kept.get(key);
      return x && Date.now() >= x.from ? x.answer.clone() : undefined;
    },
    async put(key, answer) {
      counted.put++;
      // A later answer does not hide the earlier one before it has arrived.
      const old = kept.get(key);
      const from = old && Date.now() >= old.from ? Date.now() : Date.now() + slow;
      kept.set(key, { answer, from });
    },
  };
  return { store, kept, counted };
}

export const ID = 'ab'.repeat(28);
// Small ones, each with its real hash. `size` fills the body with that many bytes.
const made = new Map<string, string>();
export function transaction(n: number, size = 0) {
  const text = size ? `59${size.toString(16).padStart(4, '0')}${'ab'.repeat(size)}` : '40';
  const body = `a20019${n.toString(16).padStart(4, '0')}01${text}`;
  const hash = Array.from(blake2b256(bytesOf(body)), b => b.toString(16).padStart(2, '0')).join('');
  made.set(hash, `84${body}a0f5f6`);
  return hash;
}
export const HASHES = [1, 2, 3].map(n => transaction(n));
export const REWARD = `stake_test1${'q'.repeat(48)}`;
export const DOCUMENT = '{"body":{"title":"A stand-in"}}';
// Answers with something in them, by the path that is asked for.
export function dataService() {
  const calls: string[] = [];
  const state = { status: 200, version: 1, hashes: HASHES, empty: false, damaged: [] as string[] };
  const send = (async (url: string, init?: RequestInit) => {
    const { hostname, pathname } = new URL(url);
    calls.push(hostname.endsWith('koios.rest') ? pathname.slice(8) : 'document');
    if (state.status !== 200) return new Response('busy', { status: state.status });
    if (!hostname.endsWith('koios.rest')) return new Response(DOCUMENT);
    if (state.empty) return new Response('[]');
    if (pathname.endsWith('tx_cbor')) {
      const asked = JSON.parse(String(init?.body))._tx_hashes as string[];
      return Response.json(asked.filter(x => state.hashes.includes(x)).map(tx_hash => ({ tx_hash, block_height: 5, cbor: state.damaged.includes(tx_hash) ? `84a1${tx_hash}a0f5f6` : made.get(tx_hash) })));
    }
    return Response.json([{ version: state.version }]);
  }) as typeof fetch;
  return { calls, state, send, koios: () => calls.filter(x => x !== 'document').length };
}
