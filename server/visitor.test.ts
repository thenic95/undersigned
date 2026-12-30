import { describe, expect, it, vi } from 'vitest';
import { proxy } from './proxy';
import { network } from './visitor';

const ORIGIN = 'https://site.invalid';
const env = { CARDANO_NETWORK: 'preprod', COSPONSOR_PILOT: 'rehearsal' };
const send = async () => new Response('[1]');
const post = (body: BodyInit, ip = '192.0.2.1') =>
  new Request(`${ORIGIN}/api/preprod`, { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', 'cf-connecting-ip': ip }, body, duplex: 'half' } as RequestInit);

describe('whom a limit counts', () => {
  it('is one address of the old kind, and one network of the new', () => {
    expect(network('192.0.2.1')).toBe('192.0.2.1');
    expect(network('::ffff:192.0.2.1')).toBe('192.0.2.1');
    expect(network(null)).toBe('unknown');
    const same = ['2001:db8:1:2:3:4:5:6', '2001:0db8:0001:0002::1', '2001:DB8:1:2:ffff:ffff:ffff:ffff', '2001:db8:1:2::'];
    expect(new Set(same.map(x => network(x)))).toEqual(new Set(['2001:db8:1:2::/64']));
    expect(network('2001:db8:1:3::1')).toBe('2001:db8:1:3::/64');
    expect(network('2001:db8::1')).toBe('2001:db8:0:0::/64');
    expect(network('::1')).toBe('0:0:0:0::/64');
    expect(network('2001:db8:1:2:3:4:5:6', 3)).toBe('2001:db8:1::/48');
  });
  it('is asked once for each request, and again for what goes out', async () => {
    const [requests, outside, rare, wide, fresh] = Array.from({ length: 5 }, () => vi.fn(async (_: string) => true));
    const ask = (x: object) => proxy(post(JSON.stringify(x), '2001:db8:1:2:3:4:5:6'), env, requests, send, undefined, { outside, rare, wide, fresh });
    await ask({ read: 'tip' });
    await ask({ read: 'status' });
    expect([requests, outside, rare].map(x => x.mock.calls.length)).toEqual([2, 1, 0]);
    for (const x of [{ read: 'transactions', hashes: ['ab'.repeat(32)] }, { read: 'history', id: 'ab'.repeat(28), offset: 0 }, { read: 'outputs', refs: [`${'ab'.repeat(32)}#0`] }, { read: 'evaluate', cbor: '84a0' }]) await ask(x);
    expect([requests, outside, rare].map(x => x.mock.calls.length)).toEqual([6, 5, 4]);
    expect(rare).toHaveBeenLastCalledWith('2001:db8:1:2::/64');
    // The whole /48 counts as well, and what everybody asks past the cache.
    expect(wide).toHaveBeenCalledTimes(5);
    expect(wide).toHaveBeenLastCalledWith('2001:db8:1::/48');
    expect(fresh).not.toHaveBeenCalled();
    await ask({ read: 'tip', fresh: true });
    expect(fresh).toHaveBeenCalledTimes(1);
    for (const one of [outside, wide, fresh]) {
      one.mockResolvedValueOnce(false);
      expect((await ask({ read: 'tip', fresh: true })).status).toBe(429);
    }
    // Who is over the own limit uses up nothing of what all share.
    const before = fresh.mock.calls.length;
    outside.mockResolvedValueOnce(false);
    await ask({ read: 'tip', fresh: true });
    expect(fresh).toHaveBeenCalledTimes(before);
    rare.mockResolvedValue(false);
    expect((await ask({ read: 'evaluate', cbor: '84a0' })).status).toBe(429);
  });
});

describe('a request without a declared length', () => {
  it('is read up to the limit and no further', async () => {
    let sent = 0;
    const endless = new ReadableStream<Uint8Array>({
      pull(c) {
        sent += 10_000;
        c.enqueue(new Uint8Array(10_000).fill(0x20));
      },
    });
    expect((await proxy(post(endless), env, undefined, send as typeof fetch)).status).toBe(413);
    expect(sent).toBeLessThan(100_000);
    expect((await proxy(post(new Uint8Array([0x7b, 0xff])), env, undefined, send as typeof fetch)).status).toBe(400);
  });
});
