import { abortable } from '../../src/net-address.ts';
import { withinRunningTime } from './http.ts';

const expired = (description: string) =>
  new DOMException(
    `Browser timeout waiting for ${description}`,
    'TimeoutError',
  );

/** Bound a fixture wait that has no built-in deadline. */
export async function waitForBrowser<T>(
  description: string,
  pending: Promise<T>,
  ms = 20_000,
): Promise<T> {
  let guard: AbortSignal | undefined;
  try {
    return await withinRunningTime(
      ms,
      (signal) => abortable(pending, guard = signal),
    );
  } catch (error) {
    throw guard?.aborted && error === guard.reason
      ? expired(description)
      : error;
  }
}

// The injected fixtures wait in the renderer, by its own clock. A held response
// can span several CDP commands, so give it a longer deadline than an observation.
export const browserHold = `async (description, pending) => {
  let timer;
  try {
    return await Promise.race([
      pending,
      new Promise((_, reject) => {
        timer = setTimeout(
          () => reject((${expired.toString()})(description)), 60_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}`;
