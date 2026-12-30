import { afterEach, describe, expect, it, vi } from 'vitest';
import { Shelf } from './cache';
import { MAX_TOGETHER, proxy } from './proxy';
import { HASHES, ID, REWARD, dataService, shelfStore, transaction } from './stand-in';

const ORIGIN = 'https://site.invalid';
const env = { CARDANO_NETWORK: 'preprod', COSPONSOR_PILOT: 'rehearsal', COSPONSOR_PAUSE_FUNDING: 'true' };
afterEach(() => vi.restoreAllMocks());

function site(outside = async (_: string) => true) {
  const service = dataService();
  const cache = shelfStore(0);
  const work: Promise<unknown>[] = [];
  const shelf = new Shelf(cache.store, ORIGIN, x => void work.push(x));
  const ask = async (input: object, from: Shelf | undefined = shelf) => {
    const headers = { origin: ORIGIN, 'content-type': 'application/json', 'cf-connecting-ip': '192.0.2.1' };
    const req = new Request(`${ORIGIN}/api/preprod`, { method: 'POST', headers, body: JSON.stringify(input) });
    const res = await proxy(req, env, async () => true, service.send, from, { outside });
    await Promise.all(work.splice(0));
    return res;
  };
  return { ...service, ...cache, ask };
}
const OPEN_CIRCLE = [
  { read: 'status' }, { read: 'tip' }, { read: 'params' }, { read: 'states', ids: [ID] }, { read: 'account', reward: REWARD },
  { read: 'history', id: ID, offset: 0, follow: true },
];

describe('questions that travel together', () => {
  it('are answered in their order, each as if it had come alone', async () => {
    const { ask } = site();
    const alone = await Promise.all(OPEN_CIRCLE.map(async x => (await ask(x)).json()));
    const together = (await (await ask({ read: 'many', ask: OPEN_CIRCLE })).json()) as { status: number; body: unknown }[];
    expect(together.map((x: { status: number }) => x.status)).toEqual(OPEN_CIRCLE.map(() => 200));
    expect(together.map((x: { body: unknown }) => x.body)).toEqual(alone);
    expect(together[0].body).toEqual({ paused: true });
  });
  it('share the cache, and go past it one by one', async () => {
    const { ask, calls } = site();
    expect((await ask({ read: 'many', ask: OPEN_CIRCLE })).headers.get('x-shared')).toBe('miss');
    calls.length = 0;
    expect((await ask({ read: 'many', ask: OPEN_CIRCLE })).headers.get('x-shared')).toBe('hit');
    expect(calls).toEqual([]);
    await ask({ read: 'many', ask: [{ read: 'tip', fresh: true }, { read: 'params' }] });
    expect(calls).toEqual(['tip']);
  });
  it('bring the transactions that a list names', async () => {
    const { ask, send } = site();
    void send;
    const named = vi.fn(async (url: string, init?: RequestInit) =>
      url.includes('asset_txs') ? Response.json([...HASHES.map(tx_hash => ({ tx_hash })), { tx_hash: '../x' }, null]) : send(url, init),
    ) as unknown as typeof fetch;
    const req = new Request(`${ORIGIN}/api/preprod`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ read: 'many', ask: [OPEN_CIRCLE[5]] }) });
    const [{ more }] = (await (await proxy(req, env, async () => true, named, new Shelf(shelfStore(0).store, ORIGIN, () => {}))).json()) as { more: { tx_hash: string }[] }[];
    expect(more.map((x: { tx_hash: string }) => x.tx_hash)).toEqual(HASHES);
    // Nothing named, nothing brought. That is no error.
    const [{ status, more: none }] = (await (await ask({ read: 'many', ask: [{ read: 'listed', since: 1, follow: true }] })).json()) as { status: number; more?: unknown }[];
    expect([status, none]).toEqual([200, undefined]);
  });
  it('stay within the 50 requests and cache operations of the free plan', async () => {
    const { send, calls, state, counted, store } = site();
    const many = Array.from({ length: 60 }, (_, i) => transaction(i + 100));
    state.hashes = many;
    const named = (async (url: string, init?: RequestInit) => {
      if (!url.includes('asset_txs')) return send(url, init);
      calls.push('history');
      return Response.json(many.map(tx_hash => ({ tx_hash })));
    }) as typeof fetch;
    const work: Promise<unknown>[] = [];
    for (const fresh of [false, true]) {
      counted.match = counted.put = calls.length = 0;
      const req = new Request(`${ORIGIN}/api/preprod`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ read: 'many', ask: [...OPEN_CIRCLE.slice(1), { read: 'listed', since: 1 }].map(x => ({ ...x, fresh })) }) });
      const res = await proxy(req, env, async () => true, named, new Shelf(store, ORIGIN, x => void work.push(x)));
      await Promise.all(work.splice(0));
      expect(((await res.json()) as { more: unknown[] }[])[4].more).toHaveLength(16);
      expect(counted.match + counted.put + calls.length).toBeLessThanOrEqual(48);
    }
  });
  it('do not drag each other down', async () => {
    const { ask, state } = site();
    state.status = 429;
    const parts = await (await ask({ read: 'many', ask: [{ read: 'status' }, { read: 'tip' }] })).json();
    expect(parts).toEqual([{ status: 200, body: { paused: true } }, { status: 503 }]);
    // Something that is not data must not spoil the whole answer.
    const req = new Request(`${ORIGIN}/api/preprod`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json' }, body: JSON.stringify({ read: 'many', ask: [{ read: 'tip' }, { read: 'params' }] }) });
    const odd = (async (url: string) => new Response(url.endsWith('tip') ? '<html>' : '[1]')) as typeof fetch;
    expect(await (await proxy(req, env, async () => true, odd)).json()).toEqual([{ status: 502 }, { status: 200, body: [1] }]);
  });
  it('are refused when they are too many, too large or nested', async () => {
    const { ask, calls } = site();
    const tip = { read: 'tip' };
    for (const list of [undefined, [], {}, 'tip', [null], ['tip'], Array(MAX_TOGETHER + 1).fill(tip), [{ read: 'many', ask: [tip] }], [{ read: 'document', cid: 'x' }], [{ read: 'transactions', hashes: HASHES }], [{ read: 'evaluate', cbor: '84a0' }], [OPEN_CIRCLE[5], OPEN_CIRCLE[5]]])
      expect((await ask({ read: 'many', ask: list })).status, JSON.stringify(list)).toBe(400);
    expect(calls).toEqual([]);
    // One bad question among good ones only spoils itself.
    expect(await (await ask({ read: 'many', ask: [{ read: 'states', ids: ['../tip'] }, { read: 'status' }] })).json()).toEqual([{ status: 400 }, { status: 200, body: { paused: true } }]);
    expect(calls).toEqual([]);
  });
});

describe('the limit for each address', () => {
  it('counts what goes out to Koios, not what the cache answers', async () => {
    let left = 5;
    const seen: string[] = [];
    const { ask, calls } = site(async key => {
      seen.push(key);
      return left-- > 0;
    });
    expect(await (await ask({ read: 'many', ask: OPEN_CIRCLE.slice(0, 5) })).json()).toHaveLength(5);
    expect(left).toBe(1);
    for (let i = 0; i < 20; i++) expect((await ask({ read: 'tip' })).status).toBe(200);
    expect(left).toBe(1);
    // Used up. That is said with its own number, not as an outage of Koios.
    await ask({ read: 'tip', fresh: true });
    calls.length = 0;
    expect((await ask({ read: 'tip', fresh: true })).status).toBe(429);
    expect(await (await ask({ read: 'many', ask: [{ read: 'tip', fresh: true }, { read: 'status' }] })).json()).toEqual([{ status: 429 }, { status: 200, body: { paused: true } }]);
    expect(calls).toEqual([]);
    expect(new Set(seen)).toEqual(new Set(['192.0.2.1']));
  });
});
