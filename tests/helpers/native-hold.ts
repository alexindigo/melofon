import { assert } from '@std/assert';
import type { startFakeRaop } from './fake-raop.ts';

type Receiver = Pick<
  Awaited<ReturnType<typeof startFakeRaop>>,
  'nowMs' | 'sessions'
>;

/** What the native library keeps for a speaker which is behind: 1,000 packets
 * of 352 frames. A clock held for longer than that is an output failure. */
export const LIBRARY_KEEPS_MS = 1000 * 352 * 1000 / 44100;

/** Call before releasing a held native clock. It runs from the moment when the
 * speaker is connected; needs `captureWire`. */
export function assertHoldFits(receiver: Receiver) {
  const connected = receiver.sessions[0]?.wire.find((event) =>
    event.kind === 'record'
  );
  assert(connected, 'the speaker was never connected');
  const heldMs = receiver.nowMs() - connected.atMs;
  assert(
    heldMs <= LIBRARY_KEEPS_MS,
    `held for ${(heldMs / 1000).toFixed(1)} s, the library keeps ${
      Math.round(LIBRARY_KEEPS_MS / 1000)
    } s`,
  );
}
