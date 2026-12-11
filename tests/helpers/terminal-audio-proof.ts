import { assertEquals } from '@std/assert';
import type { Notify } from '../../src/notify.ts';
import type { FakeRaop, FakeRaopSession } from './fake-raop.ts';

type AudioSnapshot = Pick<
  FakeRaopSession,
  'sdp' | 'endpoints' | 'requests' | 'wire'
>;

/** Arm before play. Copy the wire and sample its clock in the synchronous
 * player notification; later receiver I/O must not extend this proof. */
export function captureStopSnapshot(
  notify: Notify,
  state: () => string,
  receiver: Pick<FakeRaop, 'nowMs'> & { sessions: readonly AudioSnapshot[] },
) {
  const stopped = Promise.withResolvers<{
    atMs: number;
    sessions: AudioSnapshot[];
  }>();
  const close = notify.subscribe(function capture(types) {
    if (!types.includes('player') || state() !== 'stop') return;
    const atMs = receiver.nowMs();
    const sessions = receiver.sessions.map((session) => ({
      sdp: session.sdp,
      endpoints: session.endpoints && { ...session.endpoints },
      requests: session.requests.slice(),
      wire: session.wire.slice(),
    }));
    close();
    stopped.resolve({ atMs, sessions });
  });
  return {
    close,
    async wait(timeoutMs: number) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          stopped.promise,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error('terminal player notification timed out')),
              timeoutMs,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

export function assertExactPcm(
  actual: Uint8Array,
  expected: Uint8Array,
  label: string,
) {
  assertEquals(actual.byteLength, expected.byteLength, `${label}: byte length`);
  for (let i = 0; i < expected.byteLength; i++) {
    if (actual[i] === expected[i]) continue;
    const frame = Math.floor(i / 4), start = frame * 4;
    assertEquals(
      actual.subarray(start, start + 4),
      expected.subarray(start, start + 4),
      `${label}: first differing stereo frame ${frame}`,
    );
  }
}
