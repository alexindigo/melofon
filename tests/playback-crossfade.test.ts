// Natural-boundary crossfade through real plain HTTP, file decoder, core
// timeline mixer, shipping FFI and the scheduled receiver model.
import { assert, assertEquals, assertThrows } from '@std/assert';
import { nativeHttpFixture } from './helpers/playback-native-http.ts';
import { fixturePcm, stageDecodedPcm } from './helpers/decoded-pcm.ts';
import { gateSuccessorHeads } from './helpers/crossfade-readiness.ts';
import { captureLogs } from './helpers/logging.ts';
import { appLogger, installLogger } from '../src/logging.ts';
import {
  assertExactPcm,
  captureStopSnapshot,
} from './helpers/terminal-audio-proof.ts';
import {
  concatenate,
  timelineControl,
  timelinePcm,
  timelineUntil,
} from './helpers/timeline-proof.ts';
import { crossfadeFrames, type CrossfadeRecord } from '../src/playback-mix.ts';
import { createPlayer } from '../src/player.ts';

type Sample = (i: number) => [number, number];

function pcm(frames: number, sample: Sample) {
  const bytes = new Uint8Array(frames * 4), view = new DataView(bytes.buffer);
  for (let i = 0; i < frames; i++) {
    const [l, r] = sample(i);
    view.setInt16(i * 4, l, true);
    view.setInt16(i * 4 + 2, r, true);
  }
  return bytes;
}
// Independent reference: exact rational ramp weights, rounded half up once.
function mixed(a: number, b: number, i: number, frames: number) {
  const d = BigInt(frames - 1);
  const n = BigInt(a) * (d - BigInt(i)) + BigInt(b) * BigInt(i);
  const twice = 2n * n + d, den = 2n * d;
  let q = twice / den;
  if (twice % den !== 0n && twice < 0n) q -= 1n;
  return Number(q);
}
/** Expected rendered stream: each boundary overlaps at most the outgoing
 * source's own remaining frames and leaves the incoming one >= 1 frame. */
function model(parts: Uint8Array[], requested: number) {
  const applied: number[] = [];
  const own = parts.map((p) => p.length / 4);
  for (let k = 0; k + 1 < parts.length; k++) {
    let f = Math.min(requested, own[k], parts[k + 1].length / 4 - 1);
    if (f < 2) f = 0;
    applied.push(f);
    own[k + 1] -= f;
  }
  const total = parts.reduce((n, p) => n + p.length / 4, 0) -
    applied.reduce((n, f) => n + f, 0);
  const out = new Uint8Array(total * 4), view = new DataView(out.buffer);
  let at = 0;
  for (const [k, part] of parts.entries()) {
    const head = k ? applied[k - 1] : 0;
    const p = new DataView(part.buffer);
    const frames = part.length / 4;
    // Frames [0, head) were already mixed into the previous source's tail.
    for (let i = head; i < frames; i++) {
      for (let c = 0; c < 2; c++) {
        view.setInt16(at * 4 + c * 2, p.getInt16(i * 4 + c * 2, true), true);
      }
      at++;
    }
    const next = parts[k + 1];
    const f = applied[k] ?? 0;
    if (!f) continue;
    const n = new DataView(next.buffer);
    at -= f;
    for (let i = 0; i < f; i++) {
      for (let c = 0; c < 2; c++) {
        const a = p.getInt16((frames - f + i) * 4 + c * 2, true);
        const b = n.getInt16(i * 4 + c * 2, true);
        view.setInt16(at * 4 + c * 2, mixed(a, b, i, f), true);
      }
      at++;
    }
  }
  assertEquals(at, total);
  return { pcm: out, applied };
}
async function libraryProof() {
  const path = await Deno.realPath(
    new URL('../helper/raop/libmelofon_raop.so', import.meta.url),
  );
  assertEquals(await Deno.realPath(Deno.env.get('MELOFON_RAOP_LIB')!), path);
  assert(
    (await Deno.readTextFile('/proc/self/maps')).split('\n').some((line) =>
      line.endsWith(` ${path}`)
    ),
  );
}
async function render(
  parts: Uint8Array[],
  crossfadeMs: number,
  readiness?: ReturnType<typeof gateSuccessorHeads>,
) {
  const records: CrossfadeRecord[] = [];
  const f = await nativeHttpFixture({
    pcm: parts[0],
    additionalPcm: parts.slice(1),
    crossfadeMs: () => crossfadeMs,
    crossfadeObserved: (record) => records.push(record),
    // A ready successor alone does not keep the outgoing tail if its decoder
    // still owes EOF. The exact mixer cases that gate successors stage EOF too.
    bufferDecodedPcm: readiness !== undefined,
    ...readiness?.hooks,
  });
  let stop: ReturnType<typeof captureStopSnapshot> | undefined;
  try {
    const { credential } = await f.fixture.login('bearer');
    const added = await f.fixture.json(
      '/api/v1/players/1/queue/items',
      'POST',
      { references: f.songIds.map((id) => ({ kind: 'song', id })) },
      credential,
    );
    assertEquals(added.status, 201, await added.text());
    const entries = f.playback.queueView().items.map((e) => e.id);
    stop = captureStopSnapshot(
      f.fixture.notify!,
      () => f.playback.playerView().state,
      f.receiver,
    );
    const played = await f.fixture.json(
      '/api/v1/players/1/play',
      'POST',
      {},
      credential,
    );
    assertEquals(played.status, 204, await played.text());
    const { atMs, sessions } = await stop.wait(20000);
    assertEquals(sessions.length, 1, 'one receiver session');
    const session = sessions[0];
    assertEquals(
      session.requests.filter((r) => r.method === 'FLUSH').length,
      0,
      'natural boundaries never flush',
    );
    assertEquals(f.audio.epochs.length, 1, 'one transport epoch');
    const real = f.audio.epochs[0].ranges.filter((r) => r.kind === 'real');
    let boundary = 0n;
    for (const range of real) {
      assertEquals(range.transportStart, boundary, 'no gap between sources');
      boundary += range.frames;
    }
    const scheduled = f.audio.scheduledAudio(session, atMs);
    const replay = scheduled.replay;
    assertEquals(replay.issues, []);
    await libraryProof();
    return {
      records,
      entries,
      audio: f.audio.realAudio(session),
      scheduled: scheduled.real,
      rendered: replay.pcm,
      // Native frames per source, in transport order.
      realFrames: [...Map.groupBy(real, (r) => r.source).values()].map((
        ranges,
      ) => ranges.reduce((n, r) => n + Number(r.frames), 0)),
    };
  } finally {
    stop?.close();
    readiness?.release();
    await f.close();
  }
}
function test(name: string, fn: () => Promise<void>) {
  Deno.test({
    name: `playback crossfade: ${name}`,
    sanitizeOps: false,
    sanitizeResources: false,
    fn,
  });
}
async function exact(
  parts: Uint8Array[],
  crossfadeMs: number,
  readiness?: ReturnType<typeof gateSuccessorHeads>,
) {
  const requested = Math.floor(crossfadeMs * 44100 / 1000);
  const expected = model(parts, requested);
  const out = await render(parts, crossfadeMs, readiness);
  assertExactPcm(out.audio, expected.pcm, 'arrival A+B-F');
  assertExactPcm(out.scheduled, expected.pcm, 'scheduled real A+B-F');
  assertExactPcm(
    out.rendered.subarray(0, expected.pcm.length),
    expected.pcm,
    'the mixed final tail renders before terminal stop',
  );
  assertEquals(
    out.records.map((r) => Number(r.appliedFrames)),
    expected.applied,
  );
  for (const [k, record] of out.records.entries()) {
    assertEquals(record.requestedFrames, BigInt(requested));
    assertEquals(record.outgoingEntryId, out.entries[k]);
    assertEquals(record.incomingEntryId, out.entries[k + 1]);
  }
  // A owns its mixed tail; B's native range starts after its overlapped head.
  assertEquals(
    out.realFrames,
    parts.map((p, k) => p.length / 4 - (k ? expected.applied[k - 1] : 0)),
  );
  return { ...out, expected };
}

Deno.test('staged decoder preserves copied chunk boundaries, origin and EOF', async () => {
  const samples = new Uint8Array([1, 2, 3, 4]);
  let closed = false;
  const original = fixturePcm(
    (async function* () {
      try {
        yield samples;
        samples.fill(5);
        yield samples;
      } finally {
        closed = true;
      }
    })(),
    undefined,
    { startFrame: 123n },
  );
  Object.assign(original, { durationMs: 20 });
  const staged = await stageDecodedPcm(original);
  assert(closed && original.eof);
  assertEquals(staged.originFrame, 123n);
  assertEquals(staged.durationMs, 20);
  assertEquals(staged.eof, false);
  assertEquals((await staged.next()).value, new Uint8Array([1, 2, 3, 4]));
  assertEquals((await staged.next()).value, new Uint8Array([5, 5, 5, 5]));
  const last = staged.next();
  assert(staged.eof, 'EOF is known before the final receipt is awaited');
  assert((await last).done);
  await staged.completion;
});

test('settings enter core only within the approved 0 to 13 second range', () => {
  assertEquals(crossfadeFrames(0), 0n);
  assertEquals(crossfadeFrames(13_000), 573300n);
  const player = createPlayer({ crossfadeMs: 13_000 });
  for (const ms of [-1, 13_001, 1_000_000_000, 1.5, NaN, Infinity]) {
    assertThrows(() => crossfadeFrames(ms), RangeError, '0 to 13000');
    assertThrows(
      () => createPlayer({ crossfadeMs: ms }),
      RangeError,
      '0 to 13000',
    );
    assertThrows(() => player.setCrossfade(ms), RangeError, '0 to 13000');
    assertEquals(player.status().crossfadeMs, 13_000);
  }
  player.setCrossfade(0);
  assertEquals(player.status().crossfadeMs, 0);
  return Promise.resolve();
});

test('constants mix with exact pure prefix, suffix and endpoints', async () => {
  const a = pcm(44100 + 137, () => [12000, -12000]);
  const b = pcm(22050 + 19, () => [-30000, 30000]);
  const out = await exact([a, b], 100);
  assertEquals(out.records[0].reason, 'applied');
  const f = 4410, start = 44100 + 137 - f;
  const view = new DataView(out.audio.buffer);
  assertEquals(view.getInt16((start - 1) * 4, true), 12000);
  assertEquals(view.getInt16(start * 4, true), 12000, 'mix starts at A gain 1');
  assertEquals(
    view.getInt16((start + f - 1) * 4, true),
    -30000,
    'mix ends at B gain 1',
  );
  assertEquals(view.getInt16((start + f) * 4 + 2, true), 30000);
});

test('full-scale opposite signals never wrap or clip incorrectly', async () => {
  const a = pcm(30000, () => [32767, -32768]);
  const b = pcm(30000, () => [-32768, 32767]);
  const out = await exact([a, b], 50);
  const view = new DataView(out.audio.buffer);
  const f = 2205, start = 30000 - f;
  for (let i = 0; i < f; i++) {
    const l = view.getInt16((start + i) * 4, true);
    const r = view.getInt16((start + i) * 4 + 2, true);
    assert(l + r >= -1 && l + r <= 1, `symmetric ramp at ${i}`);
    if (i) assert(l <= view.getInt16((start + i - 1) * 4, true), 'monotone');
  }
});

test('correlated full-scale samples keep unity gain throughout the overlap', async () => {
  await exact([
    pcm(44100 + 137, () => [32767, -32768]),
    pcm(22050 + 19, () => [32767, -32768]),
  ], 100);
});

test('antiphase overlap cancels to the rounded ramp', async () => {
  const f = 441, a = pcm(5000, (i) => [(i * 37) % 20000 - 10000, 0]);
  const tail = new DataView(a.buffer, (5000 - f) * 4);
  const b = pcm(3000, (i) => [i < f ? -tail.getInt16(i * 4, true) : 777, 1]);
  const out = await exact([a, b], 10);
  const view = new DataView(out.audio.buffer);
  assertEquals(view.getInt16((5000 - f + 220) * 4, true), 0, 'center cancels');
});

test('ramps across nonaligned packet boundaries', async () => {
  const readiness = gateSuccessorHeads([
    { outgoing: 1n, incomingPath: '/next-0.wav' },
    { outgoing: 2n, incomingPath: '/next-1.wav' },
  ], 441n);
  const out = await exact(
    [
      pcm(3 * 352 + 17, (i) => [i * 7 - 4000, 3000 - i * 5]),
      pcm(1000 + 351, (i) => [(i * 13) % 9000, -((i * 11) % 7000)]),
      pcm(2 * 352 + 1, (i) => [-i, i]),
    ],
    10,
    readiness,
  );
  assertEquals(out.expected.applied, [441, 441]);
});

for (
  const phase of [
    'known EOF',
    'stalled read',
    'slow cleanup',
    'failed cleanup',
    'shutdown during cleanup',
    'late head during cleanup',
  ] as const
) {
  const stalled = phase === 'stalled read';
  const cleanupHeld = phase.endsWith('cleanup');
  const lateHead = phase === 'late head during cleanup';
  test(
    `ready fade boundary: ${phase}`,
    async () => {
      const aFrames = cleanupHeld ? 352 * 30 + 17 : 1073;
      const parts = [
        timelinePcm(aFrames),
        timelinePcm(1351, 2),
        timelinePcm(705, 3),
      ];
      const successor = [
        Promise.withResolvers<void>(),
        Promise.withResolvers<void>(),
      ];
      const resume = Promise.withResolvers<void>();
      const cleanup = Promise.withResolvers<void>();
      let cleanupStarted = false, mixAccepted = false, shutdownSettled = false;
      let shutdown: Promise<void> | undefined;
      const records: CrossfadeRecord[] = [];
      let outgoingAppends = 0, waitingForRead = false, tailReleased = false;
      let outgoingAccepted = 0n;
      const f = await nativeHttpFixture({
        pcm: parts[0],
        additionalPcm: parts.slice(1),
        crossfadeMs: () => 10,
        bufferDecodedPcm: (path) =>
          phase === 'known EOF' ||
          !path.endsWith('/source.wav'),
        crossfadeObserved: (record) => records.push(record),
        ...(cleanupHeld && {
          async beforeDecode(path: string) {
            if (lateHead && path.endsWith('/next-0.wav')) await resume.promise;
          },
          async decoderReturn(path: string) {
            if (!path.endsWith('/source.wav')) return;
            cleanupStarted = true;
            await cleanup.promise;
            if (phase === 'failed cleanup') throw new Error('late A cleanup');
          },
        }),
        decoderHead(path, frames) {
          const index = path.endsWith('/next-0.wav')
            ? 0
            : path.endsWith('/next-1.wav')
            ? 1
            : -1;
          if (index === -1) return;
          assert(
            frames > 441n,
            'the first incoming chunk contains a full fade and a solo frame',
          );
          successor[index].resolve();
        },
        ...(stalled && {
          async afterDecodedChunk(path) {
            if (!path.endsWith('/source.wav')) return;
            waitingForRead = true;
            // Hold the next decoder read, not the EOF result or cleanup.
            await resume.promise;
          },
        }),
        async append(request, append) {
          if (request.source === 2n || request.source === 1n && !lateHead) {
            await successor[Number(request.source) - 1].promise;
          }
          const receipt = await append(request);
          if (request.source !== 1n) return receipt;
          outgoingAccepted += receipt.acceptedFrames;
          if (cleanupHeld) {
            if (outgoingAccepted === BigInt(aFrames)) mixAccepted = true;
            return receipt;
          }
          if (++outgoingAppends === 1) {
            // Withhold only the receipt, not the PCM. Native drains the
            // accepted prefix before A requests its final decoder result.
            assertEquals(receipt.acceptedFrames, BigInt(aFrames - 441));
            await timelineUntil(
              'native has used the outgoing input reserve',
              async () => {
                const snapshot = await f.native.source(
                  request.epoch,
                  request.source,
                );
                return !!snapshot &&
                  snapshot.acceptedFrames - snapshot.fedFrames <= 352n;
              },
            );
          } else if (stalled) {
            assert(
              waitingForRead,
              'A tail is accepted while its read is still blocked',
            );
            assertEquals(receipt.acceptedFrames, 441n);
            tailReleased = true;
            resume.resolve();
          }
          return receipt;
        },
      });
      const stop = captureStopSnapshot(
        f.fixture.notify!,
        () => f.playback.playerView().state,
        f.receiver,
      );
      const previousLogger = appLogger();
      const logs = captureLogs();
      if (cleanupHeld) installLogger(logs.log);
      try {
        const c = await timelineControl(f);
        await c.add();
        const [outgoing] = f.playback.queueView().items;
        await c.command('play');
        if (cleanupHeld) {
          let underrun = false;
          await timelineUntil(
            'accept tail before outgoing cleanup or native underrun',
            async () => {
              if (!cleanupStarted) return false;
              if (mixAccepted) return true;
              for (let i = 0n;; i++) {
                const range = await f.native.range(f.native.epoch, i);
                if (!range) return false;
                if (range.kind === 'underrun') return underrun = true;
              }
            },
          );
          assert(
            !underrun && mixAccepted,
            'native must accept the tail before cleanup is released',
          );
          if (lateHead) {
            cleanup.resolve();
            resume.resolve();
          }
          if (phase === 'shutdown during cleanup') {
            // Wait for B to become the playing source: A's decoder is now
            // retired from playback but still owned by this player.
            await timelineUntil(
              'B owns public playback',
              () =>
                f.playback.playerView().current?.id ===
                  f.playback.queueView().items[1].id,
            );
            const signal = f.token!.signal;
            shutdown = f.close().finally(() => shutdownSettled = true);
            void shutdown.catch(() => {});
            await timelineUntil('shutdown revoked B', () => signal.aborted);
            assert(!shutdownSettled, 'shutdown cannot abandon retiring A');
            cleanup.resolve();
            await shutdown;
            return;
          }
          // Fail disposal as soon as native has accepted the mix. In the slow
          // case, keep disposal blocked until all three tracks have played.
          if (phase === 'failed cleanup') cleanup.resolve();
        }
        const { sessions } = await stop.wait(20000);
        assertEquals(sessions.length, 1);
        const expected = stalled || lateHead
          ? concatenate([parts[0], model(parts.slice(1), 441).pcm])
          : model(parts, 441).pcm;
        assertExactPcm(
          f.audio.realAudio(sessions[0]),
          expected,
          'arrival with depleted reserve',
        );
        assertEquals(records.map((r) => [r.appliedFrames, r.reason]), [
          stalled || lateHead ? [0n, 'short-outgoing'] : [441n, 'applied'],
          [441n, 'applied'],
        ]);
        assertEquals(tailReleased, stalled);
        if (cleanupHeld) {
          // No silence before A's tail ends. A deliberately late B may insert
          // silence after A; arrival must still include every expected frame.
          const through = lateHead ? aFrames : expected.length / 4;
          assertEquals(
            f.audio.epochs[0].ranges.filter((r) =>
              r.kind === 'underrun' &&
              r.transportStart < BigInt(through)
            ),
            [],
          );
          cleanup.resolve();
          if (phase === 'failed cleanup') {
            const failures = () =>
              logs.log.records({ component: 'media', limit: 100 }).records
                .filter((
                  event,
                ) =>
                  event.event === 'media_failed' &&
                  event.fields.operation === 'source-cleanup'
                );
            await timelineUntil(
              'A cleanup rejection reported',
              () => failures().length > 0,
            );
            shutdown = f.close();
            await shutdown;
            assertEquals(failures().map((event) => event.fields.path), [
              String(outgoing.id),
            ]);
          }
        }
      } finally {
        stop.close();
        resume.resolve();
        cleanup.resolve();
        for (const ready of successor) ready.resolve();
        try {
          await (shutdown ?? f.close());
        } finally {
          if (cleanupHeld) installLogger(previousLogger);
        }
      }
    },
  );
}

test('zero crossfade is byte-identical to gapless and records nothing', async () => {
  const parts = [
    pcm(353, (i) => [1000 + i, -2000 - i]),
    pcm(351, (i) => [7000 - i, i]),
  ];
  const out = await render(parts, 0);
  const expected = new Uint8Array(parts[0].length + parts[1].length);
  expected.set(parts[0]);
  expected.set(parts[1], parts[0].length);
  assertExactPcm(out.audio, expected, 'gapless arrival');
  assertEquals(out.records, []);
  assertEquals(out.realFrames, [353, 351]);
});

test('short chained sources never triple-mix or reuse an incoming head', async () => {
  const parts = [
    pcm(8000, () => [10000, 10000]),
    pcm(6000, (i) => [i % 2 ? 20000 : -20000, i]),
    pcm(8000, () => [-10000, -10000]),
  ];
  const out = await exact(parts, 100);
  assertEquals(out.expected.applied, [4410, 1590]);
  assertEquals(out.records.map((r) => r.reason), [
    'applied',
    'short-outgoing',
  ]);
});

test('incoming source shorter than the window keeps one frame of its own', async () => {
  const parts = [
    pcm(8000, () => [5000, 5000]),
    pcm(900, (i) => [i, -i]),
    pcm(2000, () => [-5000, 5000]),
  ];
  const out = await exact(parts, 100);
  assertEquals(out.expected.applied, [899, 0]);
  assertEquals(out.records.map((r) => r.reason), [
    'short-incoming',
    'short-outgoing',
  ]);
});
