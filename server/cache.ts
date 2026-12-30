// What visitors share, so that a full front page doesn't use up the daily limit
// of the public data service. Answers are kept in Cloudflare's cache, which only
// works on a custom domain. On workers.dev nothing is ever found in it, and
// every read goes out as before.
//
// Nothing here decides what is true. The page verifies every answer, and asks
// past this cache for everything around a signature: see `fresh` in proxy.ts.

export interface Store {
  match(key: string): Promise<Response | undefined>;
  put(key: string, answer: Response): Promise<unknown>;
}

const MINUTE = 60;
const DAY = 86_400;
// Seconds. A read that is not listed is never kept: wallet outputs, evaluations.
export const LIVES: Record<string, number> = {
  tip: 15,
  states: 15,
  listed: 15,
  history: 15,
  account: 15,
  params: 10 * MINUTE,
  // Named by their own hash, so they cannot change.
  transactions: 7 * DAY,
  document: 7 * DAY,
  // A transaction that nobody has compared with its hash yet.
  unchecked: MINUTE,
};
// How long an answer stays after its time, in case the service gives no new one.
const LATE = 100;
// An epoch of Preprod, and the start of one, in seconds.
const EPOCH = 432_000;
const ORIGIN = 1_655_769_600;
// The parameters and the tip have to be of the same epoch, or the page refuses
// both. So nothing outlives its epoch, and in the first hour of a new one, while
// the data service catches up, the parameters are asked for often.
export function lifeOf(kind: string, now: number) {
  const life = LIVES[kind] ?? 0;
  if (life >= DAY || kind === 'unchecked') return life;
  const since = (Math.floor(now / 1000) - ORIGIN) % EPOCH;
  return Math.min(kind === 'params' && since < 3600 ? LIVES.tip : life, EPOCH - since);
}

// A list with something in it, and all of it. Koios answers "not found" with an
// empty list, which may be wrong a second later.
export function worthKeeping(answer: Uint8Array) {
  let end = answer.length;
  while (end && answer[end - 1] <= 0x20) end--;
  return end > 2 && answer[0] === 0x5b && answer[end - 1] === 0x5d;
}

const hex = (bytes: ArrayBuffer) => Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('');
export class Shelf {
  constructor(
    private readonly store: Store,
    private readonly origin: string,
    // Lets the answer leave first. In the Worker this is waitUntil().
    private readonly later: (work: Promise<unknown>) => void,
  ) {}
  // The whole question that goes out decides the name, after proxy.ts has
  // rebuilt it from checked parts. So two questions never share an answer, and
  // nothing a visitor writes reaches the name as it was sent. Hashed, because
  // Cloudflare normalises addresses.
  private async name(kind: string, question: string) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(question));
    return `${this.origin}/api/preprod/shared/1/${kind}/${hex(digest)}`;
  }
  // `late` also takes one that is past its time, for when nothing newer comes.
  async find(kind: string, question: string, late = false) {
    try {
      const found = await this.store.match(await this.name(kind, question));
      // Our own clock decides, not the settings of the zone.
      const until = Number(found?.headers.get('x-until')) + (late ? LATE * 1000 : 0);
      return found?.body && until > Date.now() ? found : undefined;
    } catch {
      return undefined;
    }
  }
  // `as`: the kind whose life counts, when it is not the same.
  keep(kind: string, question: string, answer: Uint8Array<ArrayBuffer> | string, type = 'application/json', as = kind) {
    const life = lifeOf(as, Date.now());
    if (life < 1) return;
    const headers = {
      'content-type': type,
      'cache-control': `public, max-age=${life + LATE}`,
      'x-until': String(Date.now() + life * 1000),
    };
    this.later(
      this.name(kind, question)
        .then(name => this.store.put(name, new Response(answer, { headers })))
        // A full or missing cache costs a request, nothing else.
        .catch(() => undefined),
    );
  }
}
