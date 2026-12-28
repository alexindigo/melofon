// The household samples actual receiver presentation, not packet arrival.
import type { FakeRaopSession, RaopWireEvent } from '../helpers/fake-raop.ts';
import { renderScheduledAudio } from '../helpers/raop-scheduled-consumer.ts';
import { type Heard, readMark } from './checks.ts';

/** Keep the active wire epoch, its clock evidence, sparse unwrap anchors and
 * recent marked packets. This is sampled playout, not a lossless audio capture. */
export function receiverWindow(wire: RaopWireEvent[], throughMs: number) {
  const record = wire.findLast((event) => event.kind === 'record');
  const flush = wire.findLast((event) => event.kind === 'flush');
  const start = Math.max(record?.atMs ?? 0, flush?.atMs ?? 0);
  const syncs = wire.filter((event) =>
    event.kind === 'control' &&
    (event.data[1] & 0x7f) === 0x54 && event.atMs >= start
  );
  const anchors = new Set<number>();
  return wire.filter((event) => {
    if (event.kind === 'timing-request' || event.kind === 'timing-reply') {
      return true;
    }
    if (event === record || event === flush) return true;
    if (event.atMs < start) return false;
    if (event.kind === 'control') {
      return event === syncs[0] || event === syncs.at(-1);
    }
    if (event.kind !== 'audio') return true;
    const bucket = Math.floor(event.atMs / 120000);
    if (!anchors.has(bucket)) {
      anchors.add(bucket);
      return true;
    }
    const bytes = event.data;
    const sequence = bytes[2] * 256 + bytes[3];
    return event.atMs >= throughMs - 4000 && sequence % 40 === 0;
  });
}

export function heardAt(
  session: FakeRaopSession,
  throughMs: number,
  wallMs: number,
): { heard: Heard | null; uncertaintyMs: number | null; issues: string[] } {
  session.wire = receiverWindow(session.wire, throughMs);
  const replay = renderScheduledAudio(session, throughMs);
  const range = replay.ranges.at(-1);
  const mark = range && readMark(range.pcm.subarray(-4));
  return {
    heard: mark && range
      ? { ...mark, atMs: wallMs - (throughMs - range.endMs) }
      : null,
    uncertaintyMs: replay.clockUncertaintyMs,
    issues: replay.issues,
  };
}
