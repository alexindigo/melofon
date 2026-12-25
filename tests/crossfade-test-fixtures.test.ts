import { assertEquals, assertThrows } from '@std/assert';
import { createNotify } from '../src/notify.ts';
import { holdDecodedTails } from './helpers/concurrent-playback.ts';
import { gateSuccessorHeads } from './helpers/crossfade-readiness.ts';
import { fixturePcm } from './helpers/decoded-pcm.ts';
import {
  assertExactPcm,
  captureStopSnapshot,
  evidenceText,
  nativeTerminal,
  scheduledCoverage,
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

Deno.test('a held player decodes only its head until release or cancellation', async () => {
  const chunks = [new Uint8Array(8).fill(1), new Uint8Array(8).fill(2)];
  const decode = () => Promise.resolve(fixturePcm(ReadableStream.from(chunks)));
  for (const end of ['release', 'cancel'] as const) {
    const tails = holdDecodedTails({ 1: 3 });
    const abort = new AbortController();
    const open = (id: number) =>
      tails.decodePcm(id, '/a.wav', { signal: abort.signal }, decode);
    assertEquals(await Array.fromAsync((await open(2))!), chunks);
    const held = (await open(1))!;
    assertEquals((await held.next()).value, chunks[0]);
    assertEquals((await held.next()).value, chunks[1].subarray(0, 4));
    let settled = false;
    const tail = held.next().finally(() => settled = true);
    await new Promise((resolve) => setTimeout(resolve));
    assertEquals([settled, held.eof], [false, false]);
    if (end === 'release') tails.release();
    else abort.abort();
    assertEquals((await tail).value, chunks[1].subarray(4));
    await held.return();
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

Deno.test('scheduled coverage reports the last presented range, queue and clock', () => {
  const discarded = Array.from({ length: 10 }, (_, i) => ({
    reason: 'late',
    epoch: 0,
    timestamp: i * 352,
    frames: 352,
  }));
  const coverage = scheduledCoverage({
    pcm: new Uint8Array(704 * 4),
    ranges: [0, 352].map((timestamp) => ({
      epoch: 0,
      sequence: timestamp / 352,
      ssrc: 1,
      timestamp,
      frames: 352,
      atMs: timestamp / 44.1,
      endMs: (timestamp + 352) / 44.1,
      pcm: new Uint8Array(352 * 4),
    })),
    discarded,
    pendingFrames: 17,
    duplicates: 1,
    issues: [],
    clockUncertaintyMs: 0.5,
    lastPresentationAtMs: 16,
  }, 20);
  assertEquals(coverage, {
    throughMs: 20,
    presentedFrames: 704,
    ranges: 2,
    lastRange: {
      epoch: 0,
      timestamp: 352,
      frames: 352,
      atMs: 352 / 44.1,
      endMs: 704 / 44.1,
    },
    lastPresentationAtMs: 16,
    pendingFrames: 17,
    discarded: discarded.slice(0, 8),
    discardedRanges: 10,
    duplicates: 1,
    clockUncertaintyMs: 0.5,
    issues: [],
  });
  assertEquals(
    evidenceText({ frames: 44100n, nested: [1n] }),
    '{"frames":"44100","nested":["1"]}',
  );
});

Deno.test('native terminal reports completions and the last traced ranges', () => {
  const attachment = {
    attachment: 1n,
    session: 1n,
    outcome: 'complete' as const,
    excluded: false,
    error: 'none' as const,
    coverageStart: 0n,
    submittedFrames: 44453n,
    scheduledFrames: 44453n,
  };
  const completion = {
    epoch: 1n,
    source: 1n,
    target: 1n,
    revision: 1n,
    streamId: 1n,
    inputEnd: 44453n,
    status: 'complete' as const,
    error: 'none' as const,
    transportEnd: 44453n,
    capturedNs: 5n,
    required: 1n,
    attachments: [attachment],
  };
  const ranges = Array.from({ length: 10 }, (_, i) => ({
    streamId: 1n,
    epoch: 1n,
    index: BigInt(i),
    kind: 'real' as const,
    source: 1n,
    segment: 0n,
    sourceOffset: BigInt(i * 352),
    transportStart: BigInt(i * 352),
    frames: 352n,
  }));
  const terminal = nativeTerminal(
    Array.from({ length: 5 }, (_, i) => ({ ...completion, source: BigInt(i) })),
    [{ id: 1n, completedThrough: 3520n, ranges }],
  );
  assertEquals(terminal.completions.map((c) => c.source), [1n, 2n, 3n, 4n]);
  assertEquals(terminal.completions[0], {
    epoch: 1n,
    source: 1n,
    status: 'complete',
    inputEnd: 44453n,
    transportEnd: 44453n,
    required: 1n,
    attachments: [{
      outcome: 'complete',
      coverageStart: 0n,
      submittedFrames: 44453n,
      scheduledFrames: 44453n,
    }],
  });
  assertEquals(terminal.epochs, [{
    id: 1n,
    completedThrough: 3520n,
    ranges: ranges.slice(2).map((r) => ({
      kind: 'real',
      source: 1n,
      transportStart: r.transportStart,
      frames: 352n,
    })),
  }]);
});
