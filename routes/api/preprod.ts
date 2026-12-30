import { defineHandler } from 'void';
import { Shelf, type Store } from '../../server/cache';
import { proxy, type ProxyEnv } from '../../server/proxy';

export const POST = defineHandler(c => {
  const { default: store } = caches as unknown as { default: Store };
  return proxy(
    c.req.raw,
    c.env as ProxyEnv,
    async key => (await c.env.READ_LIMITER.limit({ key })).success,
    undefined,
    new Shelf(store, new URL(c.req.url).origin, work => c.executionCtx.waitUntil(work)),
    {
      outside: async key => (await c.env.KOIOS_LIMITER.limit({ key })).success,
      wide: async key => (await c.env.WIDE_LIMITER.limit({ key })).success,
      rare: async key => (await c.env.RARE_LIMITER.limit({ key })).success,
      fresh: async key => (await c.env.FRESH_LIMITER.limit({ key })).success,
    },
  );
});
