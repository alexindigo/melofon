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
  return {
    ms,
    /** The limit for one transfer; a later change applies to the next one. */
    async limit(): Promise<IdleLimit> {
      const idle = await ms();
      return (expire) => deadline(idle, expire);
    },
  };
}
