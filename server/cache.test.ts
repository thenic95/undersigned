import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LIVES, Shelf, lifeOf, worthKeeping } from './cache';
import { belongs, nameOf } from './document';
import { proxy } from './proxy';
import { DOCUMENT, HASHES, ID, REWARD, dataService, shelfStore, transaction } from './stand-in';

const ORIGIN = 'https://site.invalid';
const env = { CARDANO_NETWORK: 'preprod', COSPONSOR_PILOT: 'rehearsal' };
// Noon on a day in the middle of an epoch.
const NOON = Date.UTC(2027, 0, 2, 12);
const utf8 = (text: string) => new TextEncoder().encode(text);
let now = NOON;
beforeEach(() => {
  now = NOON;
  vi.spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => vi.restoreAllMocks());

function site(slow = 0, send?: () => Promise<Response>) {
  const service = { ...dataService(), ...(send ? { send: send as typeof fetch } : {}) };
  const cache = shelfStore(slow);
  const pending: Promise<unknown>[] = [];
  const shelf = new Shelf(cache.store, ORIGIN, x => void pending.push(x));
  const ask = async (input: object, from: Shelf | undefined = shelf) => {
    const req = new Request(`${ORIGIN}/api/preprod`, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    });
    const res = await proxy(req, env, async () => true, service.send, from);
    await Promise.all(pending.splice(0));
    return res;
  };
  return { ...service, ...cache, ask };
}

const SHARED = [
  { read: 'tip' },
  { read: 'params' },
  { read: 'states', ids: [ID] },
  { read: 'listed', since: 5 },
  { read: 'account', reward: REWARD },
  { read: 'history', id: ID, offset: 0 },
];
describe('answers that visitors share', () => {
  it.each(SHARED)('asks once, and again when it is too old: $read', async input => {
    const { ask, calls } = site();
    const first = await (await ask(input)).text();
    now += LIVES[input.read] * 1000 - 1;
    const second = await ask(input);
    expect(await second.text()).toBe(first);
    expect(second.headers.get('x-shared')).toBe('hit');
    // The browser never keeps its own copy.
    expect(second.headers.get('cache-control')).toBe('no-store');
    expect(calls).toHaveLength(1);
    now += 1;
    expect((await ask(input)).headers.get('x-shared')).toBe('miss');
    expect(calls).toHaveLength(2);
  });
  it('goes past the cache for a signature, and everyone gets that answer afterwards', async () => {
    const { ask, calls, state } = site();
    for (const input of SHARED) {
      state.version = 1;
      await ask(input);
      state.version = 2;
      expect(await (await ask(input)).json()).toEqual([{ version: 1 }]);
      expect(await (await ask({ ...input, fresh: true })).json()).toEqual([{ version: 2 }]);
      expect(await (await ask(input)).json()).toEqual([{ version: 2 }]);
    }
    expect(calls).toHaveLength(SHARED.length * 2);
    // Only the word itself. Anything else is a normal read.
    expect((await ask({ read: 'tip', fresh: 'true' })).headers.get('x-shared')).toBe('hit');
  });
  it('never keeps wallet outputs or evaluations', async () => {
    const { ask, calls, kept } = site();
    for (const input of [{ read: 'outputs', refs: [`${HASHES[0]}#1`] }, { read: 'unspent', addresses: [`addr_test1q${'q'.repeat(97)}`], offset: 0 }, { read: 'evaluate', cbor: '84a0' }]) {
      await ask(input);
      expect((await ask(input)).headers.get('x-shared')).toBe('no');
    }
    expect(calls).toHaveLength(6);
    expect(kept.size).toBe(0);
  });
  it('never keeps errors, refusals or “not found”', async () => {
    const { ask, calls, kept, state } = site();
    const everything = [...SHARED, { read: 'transactions', hashes: HASHES }, { read: 'document', cid: await nameOf(utf8(DOCUMENT)) }];
    for (const status of [429, 500, 302, 400]) {
      state.status = status;
      for (const input of everything) expect((await ask(input)).status).toBeGreaterThanOrEqual(400);
    }
    state.status = 200;
    state.empty = true;
    for (const input of everything.slice(0, -1)) expect(await (await ask(input)).json()).toEqual([]);
    expect(kept.size).toBe(0);
    calls.length = 0;
    state.empty = false;
    for (const input of everything) expect((await ask(input)).status).toBe(200);
    expect(calls).toHaveLength(everything.length);
  });
  it('does not keep half an answer or something else than a list', () => {
    for (const bad of ['', '[]', '[ ', ' []', '[{"a":1}', '<html>]', '{"error":1}', '[]\n']) expect(worthKeeping(utf8(bad)), bad).toBe(false);
    for (const good of ['[1]', '[{"a":1}]\n']) expect(worthKeeping(utf8(good)), good).toBe(true);
  });
  it('refuses an answer that no honest service gives', async () => {
    const flood = (rows: number) => async () => Response.json(Array.from({ length: rows }, () => ({ tx_hash: 'ab'.repeat(32), absolute_slot: 142_000_000 })));
    const honest = site(0, flood(50));
    expect((await honest.ask({ read: 'listed', since: 1 })).status).toBe(200);
    const { ask, kept } = site(0, flood(6000));
    expect((await ask({ read: 'listed', since: 1 })).status).toBe(502);
    expect(kept.size).toBe(0);
  });
  it('refuses a damaged one that begins and ends well', async () => {
    const { ask, kept } = site(0, async () => new Response('[{"abs_slot":14,]'));
    for (const read of ['tip', 'params']) expect((await ask({ read })).status).toBe(502);
    expect(kept.size).toBe(0);
  });
  it('gives every question its own name, and never uses what was sent', async () => {
    const { ask, calls, kept } = site();
    const other = 'cd'.repeat(28);
    const questions = [
      { read: 'states', ids: [ID] }, { read: 'states', ids: [other] }, { read: 'states', ids: [ID, other] },
      { read: 'history', id: ID, offset: 0 }, { read: 'history', id: ID, offset: 1000 }, { read: 'history', id: other, offset: 0 },
      { read: 'listed', since: 1 }, { read: 'listed', since: 11 }, { read: 'account', reward: REWARD }, { read: 'account', reward: `${REWARD.slice(0, -1)}p` },
    ];
    for (const input of questions) await ask(input);
    expect(calls).toHaveLength(questions.length);
    expect(kept.size).toBe(questions.length);
    // Whatever else a visitor adds changes neither the question nor its name.
    expect((await ask({ ...questions[0], extra: 'x', path: 'tip', key: 'a' })).headers.get('x-shared')).toBe('hit');
    for (const key of kept.keys()) expect(key).toMatch(/^https:\/\/site\.invalid\/api\/preprod\/shared\/1\/[a-z]+\/[0-9a-f]{64}$/);
    // Refused questions leave nothing behind.
    for (const input of [{ read: 'states', ids: ['../tip'] }, { read: 'constructor' }, { read: '__proto__' }, { read: 'unproven' }]) expect((await ask(input)).status).toBe(400);
    expect(kept.size).toBe(questions.length);
  });
  it('are handed out a little late when the service gives nothing newer, but never for a signature', async () => {
    const { ask, state } = site();
    for (const input of SHARED) await ask(input);
    state.status = 429;
    now += 90_000;
    for (const input of SHARED.filter(x => x.read !== 'params')) {
      const late = await ask(input);
      expect([late.status, late.headers.get('x-shared'), await late.json()]).toEqual([200, 'old', [{ version: 1 }]]);
      expect((await ask({ ...input, fresh: true })).status).toBe(503);
    }
    // The page would refuse a tip of three minutes.
    now += 30_000;
    expect((await ask({ read: 'tip' })).status).toBe(503);
    state.status = 200;
    expect((await ask({ read: 'tip' })).headers.get('x-shared')).toBe('miss');
  });
  it('works without a cache, and with one that fails', async () => {
    const { ask, calls } = site();
    const broken = new Shelf({ match: async () => { throw Error('off'); }, put: async () => { throw Error('off'); } }, ORIGIN, () => {});
    // On workers.dev nothing is ever found.
    const empty = new Shelf({ match: async () => undefined, put: async () => undefined }, ORIGIN, () => {});
    for (const shelf of [broken, empty])
      for (const input of [...SHARED, { read: 'transactions', hashes: HASHES }]) {
        calls.length = 0;
        for (let i = 0; i < 2; i++) {
          const res = await ask(input, shelf);
          expect(res.status).toBe(200);
          expect(((await res.json()) as unknown[]).length).toBeGreaterThan(0);
        }
        expect(calls).toHaveLength(2);
      }
  });
});

describe('transactions', () => {
  it('are kept one by one, and only those that were found', async () => {
    const { ask, calls, state, kept } = site();
    const [a, b, c] = HASHES;
    state.hashes = [a, b];
    expect(await (await ask({ read: 'transactions', hashes: HASHES })).json()).toHaveLength(2);
    expect(kept.size).toBe(2);
    // Then it confirms. Nobody has to wait for an old "not found" to pass.
    state.hashes = HASHES;
    now += 1000;
    const all = (await (await ask({ read: 'transactions', hashes: [c, a, b, a] })).json()) as { tx_hash: string }[];
    expect(all.map((x: { tx_hash: string }) => x.tx_hash).sort()).toEqual([...HASHES].sort());
    // Where a transaction stands can change after a rollback, so it is left out.
    expect(all[0]).toEqual({ tx_hash: expect.any(String), cbor: expect.any(String) });
    now += 6 * 86_400_000;
    expect((await ask({ read: 'transactions', hashes: HASHES })).headers.get('x-shared')).toBe('hit');
    expect(calls).toHaveLength(2);
  });
  it('ignores what nobody asked for', async () => {
    const { ask, kept } = site(0, async () => Response.json([{ tx_hash: HASHES[1], cbor: '84' }, { tx_hash: HASHES[0] }, null]));
    expect(await (await ask({ read: 'transactions', hashes: [HASHES[0]] })).json()).toEqual([]);
    expect(kept.size).toBe(0);
    expect((await ask({ read: 'transactions', hashes: Array(26).fill(HASHES[0]) })).status).toBe(400);
  });
  it('are never kept when they are not what their hash says', async () => {
    const { ask, state, kept } = site();
    state.damaged = [HASHES[1]];
    expect(await (await ask({ read: 'transactions', hashes: HASHES })).json()).toHaveLength(3);
    expect(kept.size).toBe(2);
    state.damaged = [];
    expect((await ask({ read: 'transactions', hashes: HASHES })).headers.get('x-shared')).toBe('miss');
    expect((await ask({ read: 'transactions', hashes: HASHES })).headers.get('x-shared')).toBe('hit');
  });
  it('are kept for a minute when checking them all would take too long, and checked later', async () => {
    const { ask, state, calls } = site();
    // Two are checked each time. The others stay, but only for a minute.
    const large = Array.from({ length: 6 }, (_, i) => transaction(i + 300, 12_000));
    state.hashes = large;
    for (const left of [6, 4, 2, 0]) {
      calls.length = 0;
      const res = await ask({ read: 'transactions', hashes: large });
      expect([((await res.json()) as unknown[]).length, calls.length]).toEqual([6, left ? 1 : 0]);
      calls.length = 0;
      expect((await ask({ read: 'transactions', hashes: large })).headers.get('x-shared')).toBe('hit');
      now += 61_000;
    }
  });
  it('stay within the 50 requests and cache operations of the free plan', async () => {
    const { ask, calls, state, counted } = site();
    const many = Array.from({ length: 25 }, (_, i) => transaction(i + 200));
    state.hashes = many;
    for (const fresh of [false, true]) {
      counted.match = counted.put = calls.length = 0;
      expect(await (await ask({ read: 'transactions', hashes: many, fresh })).json()).toHaveLength(25);
      expect(counted.match + counted.put + calls.length).toBeLessThan(48);
    }
    // What did not fit is kept the next time.
    calls.length = 0;
    await ask({ read: 'transactions', hashes: many });
    expect((await ask({ read: 'transactions', hashes: many })).headers.get('x-shared')).toBe('hit');
    expect(calls).toHaveLength(1);
  });
});

describe('documents', () => {
  const cid = 'bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy';
  it('are recognised by their name', async () => {
    // Computed with hashlib and base64 in Python. The site's own tests compare it with a real one.
    expect(await nameOf(utf8('hello world'))).toBe('bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e');
  });
  it('are kept when they are what their name says', async () => {
    const { ask, calls } = site();
    const right = await nameOf(utf8(DOCUMENT));
    expect(await (await ask({ read: 'document', cid: right })).text()).toBe(DOCUMENT);
    now += 86_400_000;
    const second = await ask({ read: 'document', cid: right });
    expect([await second.text(), second.headers.get('x-shared'), second.headers.get('content-type')]).toEqual([DOCUMENT, 'hit', 'text/plain; charset=utf-8']);
    expect(calls).toHaveLength(1);
    // Both gateways answer something else, such as a notice. That is no document.
    expect((await ask({ read: 'document', cid })).status).toBe(424);
    expect(calls).toHaveLength(3);
  });
  it('under an older name are recognised as well, and never kept when they are not', async () => {
    // The same bytes in a record around them: `ipfs add` without options.
    const hello = 'QmT78zSuBmuS4z925WZfrqQ1qHaJ56DQaTfyMUF7F8ff5o';
    expect(await belongs(hello, utf8('hello world\n'))).toBe(true);
    expect(await belongs(hello, utf8('hello world'))).toBe(false);
    let page = 'We have moved.';
    const { ask, kept } = site(0, async () => new Response(page));
    // Nobody can say here whether it is right, so nobody else gets it.
    const doubt = await ask({ read: 'document', cid: hello });
    expect([await doubt.text(), doubt.headers.get('x-shared'), kept.size]).toEqual(['We have moved.', 'no', 0]);
    page = 'hello world\n';
    await ask({ read: 'document', cid: hello });
    expect((await ask({ read: 'document', cid: hello })).headers.get('x-shared')).toBe('hit');
  });
  it.each([['a notice', '<html>We have moved.</html>'], ['a large page', 'x'.repeat(40_000)]])('come from the next gateway when one has %s of its own', async (_what, wrong) => {
    const right = await nameOf(utf8(DOCUMENT));
    const pages = [wrong, DOCUMENT];
    let asked = 0;
    const { ask, kept } = site(0, async () => {
      const page = pages[asked++];
      // The large one says so at once. Nobody has to read it.
      return new Response(page, { headers: page.length > 32_768 ? { 'content-length': String(page.length) } : {} });
    });
    expect(await (await ask({ read: 'document', cid: right })).text()).toBe(DOCUMENT);
    expect([asked, kept.size]).toEqual([2, 1]);
  });
  it('that are too large, empty or break off are neither passed on nor kept', async () => {
    const broken = () => new ReadableStream({ start(c) { c.enqueue(utf8('{"half')); c.error(Error('gone')); } });
    for (const body of [() => 'x'.repeat(32_769), () => '', broken]) {
      const { ask, kept } = site(0, async () => new Response(body()));
      expect((await ask({ read: 'document', cid: `Qm${'a'.repeat(44)}` })).status).toBe(424);
      expect(kept.size).toBe(0);
    }
  });
});

describe('the end of an epoch', () => {
  // Preprod begins a new one at midnight UTC on 1 and 6 January 2027.
  const END = Date.UTC(2027, 0, 6);
  it('nothing outlives it, or the tip and the parameters would not fit together', () => {
    expect(lifeOf('params', END - 60_000)).toBe(60);
    expect(lifeOf('tip', END - 5000)).toBe(5);
    expect(lifeOf('params', END)).toBe(15);
    expect(lifeOf('params', END + 3_599_000)).toBe(15);
    expect(lifeOf('params', END + 3_600_000)).toBe(600);
    expect(lifeOf('transactions', END - 5000)).toBe(LIVES.transactions);
    expect(lifeOf('outputs', NOON)).toBe(0);
  });
});

// What the front page asks for, measured on the live site on 30 December 2026.
// The site's own tests check that the page still does.
const ARRIVAL = [
  { read: 'tip' }, { read: 'params' }, { read: 'listed', since: 5 }, { read: 'transactions', hashes: HASHES.slice(0, 1) }, { read: 'states', ids: [ID] },
  { read: 'document', cid: '' }, { read: 'status' }, { read: 'tip' }, { read: 'params' }, { read: 'states', ids: [ID] },
  { read: 'account', reward: REWARD }, { read: 'history', id: ID, offset: 0 }, { read: 'transactions', hashes: HASHES.slice(1) },
];
const LATER = [{ read: 'status' }, { read: 'tip' }, { read: 'params' }, { read: 'states', ids: [ID] }, { read: 'account', reward: REWARD }, { read: 'history', id: ID, offset: 0 }];
// Pseudo-random, but the same every time.
const dice = (seed: number) => () => {
  seed = (seed * 48271) % 2147483647;
  return seed / 2147483647;
};
async function hour(visits: number, arrival: (roll: number) => number, places = 1, shared = true) {
  const roll = dice(42);
  const events: { at: number; place: number; input: object }[] = [];
  const cid = await nameOf(utf8(DOCUMENT));
  for (let v = 0; v < visits; v++) {
    const at = arrival(roll()) * 3_600_000;
    const place = Math.floor(roll() * places);
    // One after the other while the page loads, then every minute for five.
    for (const [i, input] of ARRIVAL.entries()) events.push({ at: at + i * 120, place, input: 'cid' in input ? { ...input, cid } : input });
    for (let minute = 1; minute <= 4; minute++) for (const input of LATER) events.push({ at: at + minute * 60_000, place, input });
  }
  events.sort((a, b) => a.at - b.at);
  const sites = Array.from({ length: places }, () => site(1000));
  const nothing = new Shelf({ match: async () => undefined, put: async () => undefined }, ORIGIN, () => {});
  for (const { at, place, input } of events) {
    now = NOON + at;
    expect((await sites[place].ask(input, shared ? undefined : nothing)).status).toBe(200);
  }
  return { asked: events.length, upstream: sites.reduce((n, x) => n + x.koios(), 0) };
}
describe('500 visits of five minutes in one hour', () => {
  it('ask Koios fewer than 5,000 times', async () => {
    const without = await hour(500, x => x, 1, false);
    // 500 visits with 13 requests on arrival and 6 more in each of 4 minutes.
    expect(without.asked).toBe(18_500);
    expect(without.upstream).toBe(15_500);
    const spread = await hour(500, x => x);
    // Half of them in the first six minutes, as after a post.
    const rush = await hour(500, x => x ** 3.3);
    console.info('Requests to Koios:', { without: without.upstream, spread: spread.upstream, rush: rush.upstream });
    for (const { asked, upstream } of [spread, rush]) {
      expect(asked).toBe(18_500);
      expect(upstream).toBeLessThan(5000);
    }
  });
});
