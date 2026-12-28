import { estimateClockOffset } from '../../web/src/client/session.ts';

export interface ProgressClockSample {
  sentLower: number;
  sent: number;
  received: number;
  serverAt: number;
}

/** Bound capture using its later PUT entry and the preceding discovery bracket. */
export function failedProgressFloorUpperBound(
  samples: readonly ProgressClockSample[],
  failedRequestAt: number,
): number {
  const sample = samples.findLast(({ received }) =>
    received <= failedRequestAt
  );
  if (!sample) throw new Error('Failed progress save has no discovery sample');
  // discover timestamps its send before fetch entry and its receive after JSON
  // consumption. The auth/hello boundary bounds send from below; using both
  // lower endpoints makes the estimated offset an upper bound.
  return failedRequestAt +
    estimateClockOffset(sample.serverAt, sample.sentLower, sample.received);
}
