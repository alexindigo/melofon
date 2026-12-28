import { assert, assertEquals, assertThrows } from '@std/assert';
import { estimateClockOffset } from '../web/src/client/session.ts';
import { failedProgressFloorUpperBound } from './helpers/podcast-progress-clock.ts';

Deno.test('browser progress clock: positive offset and capture upper bound', () => {
  const sample = { sentLower: 100, sent: 102, received: 120, serverAt: 130 };
  assertEquals(failedProgressFloorUpperBound([sample], 200), 220);
  const actualFloor = 198 + estimateClockOffset(130, 101, 124);
  assert(failedProgressFloorUpperBound([sample], 200) >= actualFloor);
  assert(
    estimateClockOffset(130, sample.sentLower, sample.received) >
      estimateClockOffset(130, sample.sent, sample.received),
    'Fetch entry alone can underestimate the actual discovery offset',
  );
});

Deno.test('browser progress clock: negative offset remains signed', () => {
  assertEquals(
    failedProgressFloorUpperBound([
      { sentLower: 100, sent: 102, received: 120, serverAt: 70 },
    ], 200),
    160,
  );
});

Deno.test('browser progress clock: latest preceding sample, not reconnect', () => {
  assertEquals(
    failedProgressFloorUpperBound([
      { sentLower: 0, sent: 2, received: 20, serverAt: 100 },
      { sentLower: 100, sent: 102, received: 120, serverAt: 130 },
      { sentLower: 210, sent: 212, received: 250, serverAt: 500 },
    ], 200),
    220,
  );
});

Deno.test('browser progress clock: missing preceding discovery fails setup', () => {
  assertThrows(
    () =>
      failedProgressFloorUpperBound([
        { sentLower: 210, sent: 212, received: 250, serverAt: 500 },
      ], 200),
    Error,
    'no discovery sample',
  );
});
