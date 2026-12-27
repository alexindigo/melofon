// One limit for how long a transfer may go without any bytes, for downloads and
// for songs which clients send. Only silence counts, never the total time.
import type { State } from './state.ts';

const setting = 'lookups.bodyIdleSeconds';
const schema = {
  type: 'number',
  description:
    'Seconds a download, or a song being sent to the server, may go without any bytes',
  default: 10,
  minimum: 0.001,
  maximum: 600,
};

/**
 * One wait of `ms`. Starting it while it runs keeps the original expiry, so
 * everything done before stop() shares the same wait.
 */
export function createDeadline(ms: number, expire: () => void) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return {
    start() {
      timer ??= setTimeout(expire, ms);
    },
    stop() {
      clearTimeout(timer);
      timer = undefined;
    },
  };
}

/**
 * A client reading an answer gets this many times the limit. The system takes an
 * answer in large steps: with a steady reader at 20 KB/s, nothing was seen to
 * move for 42 s, at 100 KB/s for 10 s again and again.
 */
const answerTimes = 30;

/** A deadline whose length is already known. */
export type IdleLimit = (
  expire: () => void,
) => ReturnType<typeof createDeadline>;

export function createBodyIdle(
  state?: Pick<State, 'declare' | 'getTyped'>,
  deadline = createDeadline,
) {
  state?.declare(setting, schema);
  async function ms(): Promise<number> {
    return Number(await state?.getTyped(setting) ?? schema.default) * 1000;
  }
  /** The limit for one transfer; a later change applies to the next one. */
  async function limit(times = 1): Promise<IdleLimit> {
    const idle = await ms() * times;
    return (expire) => deadline(idle, expire);
  }
  return {
    ms,
    /** For a body which a client sends. */
    limit: () => limit(),
    /** For an answer which a client reads. */
    answerLimit: () => limit(answerTimes),
  };
}
