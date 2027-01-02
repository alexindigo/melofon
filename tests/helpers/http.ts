import { assert, assertEquals, AssertionError } from '@std/assert';
import { setTimeout as delay } from 'node:timers/promises';
import { abortable } from '../../src/net-address.ts';

/** How long a test may wait for an outcome before it counts as hanging. A disk
 * that does not answer has held every process on a busy host for 28 s. */
export const HANG_GUARD_MS = 120_000;

const TICK_MS = 50;
const expired = (ms: number, request?: string) =>
  new DOMException(
    `No complete answer in ${ms} ms${request ? `: ${request}` : ''}`,
    'TimeoutError',
  );

/** Every guard which has time left. One interval for all of them: it belongs to
 * no test, and it keeps no process alive. A stalled interval fires once, not
 * once for every period it missed. */
const guards = new Map<
  AbortController,
  { ms: number; ticks: number; request?: string }
>();
Deno.unrefTimer(setInterval(() => {
  for (const [controller, guard] of guards) {
    if (--guard.ticks > 0) continue;
    guards.delete(controller);
    controller.abort(expired(guard.ms, guard.request));
  }
}, TICK_MS));

/** The limit for a request of a test, or for a process it starts. It only ends
 * waiting for ever and counts the time that this process has run: while the
 * host stands still, a wall clock runs out before the answer can come.
 * Headers do not end it: it also limits reading the body. */
export function hangGuard(ms = HANG_GUARD_MS, request?: string): AbortSignal {
  const controller = new AbortController();
  guards.set(controller, { ms, ticks: Math.ceil(ms / TICK_MS), request });
  return controller.signal;
}

/** Do `work` within such a limit. Unlike a guard alone, this also keeps the
 * process waiting. It ends with `work`: read a body inside, or use the guard. */
export async function withinRunningTime<T>(
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let ticks = Math.ceil(ms / TICK_MS);
  const timer = setInterval(() => {
    if (--ticks <= 0) controller.abort(expired(ms));
  }, TICK_MS);
  try {
    return await work(controller.signal);
  } finally {
    clearInterval(timer);
  }
}

/** Asks until the answer is right. This also ends a check which itself never
 * gets its answer. */
export async function askUntil(
  check: () => boolean | Promise<boolean>,
  failure: string,
  ms = HANG_GUARD_MS,
  pauseMs = 10,
): Promise<void> {
  let guard: AbortSignal | undefined;
  try {
    await withinRunningTime(ms, async (signal) => {
      guard = signal;
      while (!await abortable(Promise.resolve(check()), signal)) {
        await delay(pauseMs);
        signal.throwIfAborted();
      }
    });
  } catch (error) {
    if (!guard?.aborted || error !== guard.reason) throw error;
    throw new AssertionError(failure, { cause: error });
  }
}

/** Functional HTTP tests wait for responses/state, not a latency SLA. Never
 * replay a request: a timed-out mutation may already have committed. The outer
 * bound is only a hang guard and must also cancel readiness checks in flight.
 */
export function createTestHttp(
  origin: string,
  options: { client?: Deno.HttpClient; safetyMs?: number } = {},
) {
  const safetyMs = options.safetyMs ?? HANG_GUARD_MS;
  const request = async (path: string, init: RequestInit = {}) => {
    const url = new URL(path, origin);
    const bound = hangGuard(
      safetyMs,
      `${init.method ?? 'GET'} ${url.pathname}`,
    );
    const signal = init.signal ? AbortSignal.any([init.signal, bound]) : bound;
    try {
      return await fetch(url, {
        ...init,
        signal,
        ...(options.client ? { client: options.client } : {}),
      });
    } catch (cause) {
      // No query strings, headers or bodies: these can contain credentials.
      throw new Error(
        `${init.method ?? 'GET'} ${url.pathname}: ${
          bound.aborted
            ? `HTTP response did not arrive within ${safetyMs}ms hang bound`
            : 'HTTP request failed'
        }`,
        { cause },
      );
    }
  };
  const until = async (
    check: (signal: AbortSignal) => boolean | Promise<boolean>,
    description: string,
  ) => {
    const controller = new AbortController();
    const { signal } = controller;
    const timeout = new Error(
      `Timed out after ${safetyMs}ms waiting for ${description}`,
    );
    const bound = hangGuard(safetyMs);
    const expire = () => controller.abort(timeout);
    bound.addEventListener('abort', expire, { once: true });
    const aborted = Promise.withResolvers<never>();
    const abort = () => aborted.reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    const poll = async () => {
      while (true) {
        signal.throwIfAborted();
        const ready = await check(signal);
        signal.throwIfAborted();
        if (ready) return;
        await delay(50, undefined, { signal });
      }
    };
    try {
      await Promise.race([poll(), aborted.promise]);
    } finally {
      bound.removeEventListener('abort', expire);
      signal.removeEventListener('abort', abort);
    }
  };
  return {
    request,
    until,
    ready: () =>
      until(async (signal) => {
        let response: Response;
        try {
          response = await request('/_/health', { signal });
        } catch (error) {
          signal.throwIfAborted();
          // A cold child may not have opened its listener yet. Do not hide
          // HTTP errors, broken JSON or a failed readiness assertion.
          if (error instanceof Error && error.cause instanceof TypeError) {
            return false;
          }
          throw error;
        }
        if (response.status === 503) {
          await response.body?.cancel();
          return false;
        }
        if (response.status !== 200) await response.body?.cancel();
        assertEquals(response.status, 200, 'health probe');
        const body = await response.json();
        assert(typeof body.ok === 'boolean', 'invalid health response');
        return body.ok === true;
      }, 'GET /_/health to report ok=true'),
  };
}
