import { assertEquals } from '@std/assert';
import type { Notify } from '../../src/notify.ts';
import type { FakeRaop, FakeRaopSession } from './fake-raop.ts';
import type { ScheduledAudio } from './raop-scheduled-consumer.ts';
import type {
  AirplayCompletionResult,
  AirplayRangeSnapshot,
} from '../../src/boots/airplay-profile.ts';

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

/** Bounded receiver-side coverage for a failure message: what the snapshot
 * presented, what was still queued or discarded, and its clock envelope. */
export function scheduledCoverage(replay: ScheduledAudio, throughMs: number) {
  const last = replay.ranges.at(-1);
  return {
    throughMs,
    presentedFrames: replay.pcm.length / 4,
    ranges: replay.ranges.length,
    lastRange: last && {
      epoch: last.epoch,
      timestamp: last.timestamp,
      frames: last.frames,
      atMs: last.atMs,
      endMs: last.endMs,
    },
    lastPresentationAtMs: replay.lastPresentationAtMs,
    pendingFrames: replay.pendingFrames,
    discarded: replay.discarded.slice(0, 8),
    discardedRanges: replay.discarded.length,
    duplicates: replay.duplicates,
    clockUncertaintyMs: replay.clockUncertaintyMs,
    issues: replay.issues,
  };
}

/** Bounded native-side terminal facts for a failure message: each completion
 * receipt and the traced epoch ranges up to the completed transport end. */
export function nativeTerminal(
  completions: readonly AirplayCompletionResult[],
  epochs: readonly {
    id: bigint;
    completedThrough: bigint;
    ranges: readonly AirplayRangeSnapshot[];
  }[],
) {
  return {
    completions: completions.slice(-4).map((c) => ({
      epoch: c.epoch,
      source: c.source,
      status: c.status,
      inputEnd: c.inputEnd,
      transportEnd: c.transportEnd,
      required: c.required,
      attachments: c.attachments.map((a) => ({
        outcome: a.outcome,
        coverageStart: a.coverageStart,
        submittedFrames: a.submittedFrames,
        scheduledFrames: a.scheduledFrames,
      })),
    })),
    epochs: epochs.map((e) => ({
      id: e.id,
      completedThrough: e.completedThrough,
      ranges: e.ranges.slice(-8).map((r) => ({
        kind: r.kind,
        source: r.source,
        transportStart: r.transportStart,
        frames: r.frames,
      })),
    })),
  };
}

/** JSON for assertion messages; bigint readings become decimal strings. */
export function evidenceText(value: unknown) {
  return JSON.stringify(
    value,
    (_key, v) => typeof v === 'bigint' ? v.toString() : v,
  );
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
