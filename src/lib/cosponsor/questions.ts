// Questions to this site's server that come up at the same moment travel in one
// request, see many() in server/proxy.ts. Who asks doesn't notice.
import { check } from './campaign.js';

type Question = { read: string; follow?: boolean; [key: string]: unknown };
type Answer = { status: number; body?: unknown; more?: unknown };
// These can be large or slow. The others should not wait for them.
const ALONE = ['document', 'transactions', 'evaluate', 'unspent'];
const MOST = 6;

// `post` sends one request and throws if it is refused. `refusal` makes the same
// error for a part of an answer. `came` takes transactions that nobody asked for
// yet, but will.
export function together(
  post: (data: object) => Promise<Response>,
  refusal: (status: number) => Error,
  came: (rows: unknown) => void,
) {
  type Waiting = { data: Question; done: (x: unknown) => void; fail: (e: unknown) => void };
  let waiting: Waiting[] = [];
  const alone = async (data: object) => (await post(data)).json();
  async function send(group: Waiting[]) {
    try {
      if (group.length === 1 && !group[0].data.follow) return group[0].done(await alone(group[0].data));
      const answers = (await alone({ read: 'many', ask: group.map(x => x.data) })) as Answer[];
      check(Array.isArray(answers) && answers.length === group.length, 'Unexpected answer from the Preprod service.');
      for (const [i, { status, body, more }] of answers.entries()) {
        if (status !== 200) group[i].fail(refusal(status));
        else {
          if (more) came(more);
          group[i].done(body);
        }
      }
    } catch (e) {
      for (const x of group) x.fail(e);
    }
  }
  return (data: object): Promise<unknown> => {
    const question = data as Question;
    if (ALONE.includes(question.read)) return alone(question);
    return new Promise((done, fail) => {
      waiting.push({ data: question, done, fail });
      // Everything that is asked before the browser gets to breathe.
      if (waiting.length === 1)
        queueMicrotask(() => {
          const all = waiting;
          waiting = [];
          for (let i = 0; i < all.length; i += MOST) void send(all.slice(i, i + MOST));
        });
    });
  };
}
