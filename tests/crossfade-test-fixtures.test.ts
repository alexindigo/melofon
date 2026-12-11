import { assertEquals, assertThrows } from '@std/assert';
import { createNotify } from '../src/notify.ts';
import { gateSuccessorHeads } from './helpers/crossfade-readiness.ts';
import {
  assertExactPcm,
  captureStopSnapshot,
} from './helpers/terminal-audio-proof.ts';

Deno.test('both outgoing appends require their own ready successor head', async () => {
  const { hooks, release } = gateSuccessorHeads([
    { outgoing: 1n, incomingPath: '/b.wav' },
    { outgoing: 2n, incomingPath: '/c.wav' },
  ], 441n);
  const forwarded: bigint[] = [];
  const write = (source: bigint) =>
    hooks.append!(
      { epoch: 1n, source, segment: 1n, pcm: new Uint8Array(4) },
      (request) => {
        forwarded.push(request.source);
        return Promise.resolve({
          status: 'accepted',
          streamId: 1n,
          epoch: request.epoch,
          segment: request.segment,
          source: request.source,
          acceptedFrames: 1n,
          inputOffset: 0n,
          sourceOffset: 0n,
        });
      },
    );
  const a = write(1n), b = write(2n);
  try {
    await hooks.afterDecodedChunk!('/media/b.wav', 441n);
    assertEquals(forwarded, []);
    await hooks.afterDecodedChunk!('/media/b.wav', 1n);
    assertEquals(forwarded, [1n]);
    await hooks.afterDecodedChunk!('/media/c.wav', 442n);
    assertEquals(forwarded, [1n, 2n]);
  } finally {
    release();
    await Promise.all([a, b]);
  }
});

Deno.test('terminal audio proof freezes the wire on the stop notification', async () => {
  const notify = createNotify();
  const session = {
    sdp: '',
    endpoints: null,
    requests: [],
    wire: [{ kind: 'close' as const, atMs: 11 }],
  };
  let state = 'play', now = 12, clockReads = 0;
  const snapshot = captureStopSnapshot(notify, () => state, {
    sessions: [session],
    nowMs() {
      clockReads++;
      return now;
    },
  });
  try {
    notify.emit(['player'], undefined, 'all');
    state = 'stop';
    notify.emit(['player'], undefined, 'all');
    now = 15;
    session.wire.push({ kind: 'close', atMs: 15 });
    notify.emit(['player'], undefined, 'all');
    assertEquals(await snapshot.wait(1000), {
      atMs: 12,
      sessions: [{ ...session, wire: [{ kind: 'close', atMs: 11 }] }],
    });
    assertEquals(clockReads, 1);
  } finally {
    snapshot.close();
  }
});

Deno.test('exact PCM reports length before data, then the first differing frame', () => {
  const expected = new Uint8Array(400_000);
  const actual = expected.slice();
  actual.fill(255, 9);
  assertExactPcm(expected.slice(), expected, 'PCM');
  assertThrows(
    () => assertExactPcm(actual.subarray(0, -4), expected, 'PCM'),
    Error,
    'PCM: byte length',
  );
  assertThrows(
    () => assertExactPcm(actual, expected, 'PCM'),
    Error,
    'PCM: first differing stereo frame 2',
  );
});
