import { assert, assertEquals } from '@std/assert';

type ClockedRow = { state: string; positionAtMs: number };

export function assertPositionAnchors(
  rows: ClockedRow[],
  observedAtMs: number,
) {
  for (const row of rows) {
    assert(Number.isSafeInteger(row.positionAtMs));
    if (row.state === 'paused' || row.state === 'stopped') {
      assertEquals(row.positionAtMs, observedAtMs);
    }
  }
}

/** Compare every playback fact after separately checking response-time anchors. */
export function assertSamePlaybackRows(
  actual: ClockedRow[],
  before: ClockedRow[],
  message?: string,
) {
  assertEquals(
    actual,
    before.map(function withFreshAnchor(row, index) {
      return row.state === 'paused' || row.state === 'stopped'
        ? { ...row, positionAtMs: actual[index]?.positionAtMs }
        : row;
    }),
    message,
  );
}
