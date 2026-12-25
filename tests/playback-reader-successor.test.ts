// The reader's own decision: when it may ask for the next source again.
import { assertEquals } from '@std/assert';
import { createPlaybackReader } from '../src/playback-reader.ts';
import type { NextSource, Playback, PlaybackRead } from '../src/playback.ts';
import { PlaybackError } from '../src/playback-errors.ts';
import type { PlaybackSource } from '../src/player.ts';
import type { PlaybackPcm } from '../src/playback-source.ts';
import type {
  TimelineCompletion,
  TimelineSource,
  TimelineWriter,
} from '../src/playback-timeline.ts';

function pcm(): PlaybackPcm {
  let emitted = false;
  return {
    originFrame: 0n,
    acceptedFrames: 0n,
    eof: true,
    completion: Promise.resolve(),
    accept() {},
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      if (emitted) return Promise.resolve({ done: true, value: undefined });
      emitted = true;
      return Promise.resolve({ done: false, value: new Uint8Array(4) });
    },
    return: () => Promise.resolve({ done: true, value: undefined }),
  };
}

/** One playing source, A. Core's answers about its successor are scripted. */
function setup(
  answer: (
    context: {
      attempt: number;
      a: AbortController;
      change(): void;
      /** A successor, withdrawn while the reader opens it if asked to be. */
      read(withdraw?: (controller: AbortController) => void): NextSource;
    },
  ) => NextSource | Promise<NextSource>,
  admitSource = true,
) {
  const mappings = new Map<PlaybackSource, TimelineSource>();
  const controllers = new Map<PlaybackSource, AbortController>();
  const read = (id: number) => {
    const controller = new AbortController();
    const source = {
      entryId: id,
      generation: 1,
      startMs: 0,
      signal: controller.signal,
    };
    controllers.set(source, controller);
    const value: PlaybackRead = {
      source,
      entry: {
        id,
        reference: { kind: 'url', url: 'http://media.home/source' },
        facts: {
          kind: 'web',
          url: 'http://media.home/source',
          title: null,
          artistName: null,
          mode: 'finite',
          durationMs: 1,
          seekable: true,
          streamTitle: null,
          streamUrl: null,
        },
      },
    };
    return { read: value, controller };
  };
  const initial = read(1);
  let attempts = 0, generation = 1, ended = 0;
  let opening = () => {};
  const refusals: string[] = [];
  const playback = {
    bindSource(source: PlaybackSource) {
      const mapping: TimelineSource = {
        streamId: 1n,
        epoch: 1n,
        source: BigInt(source.entryId),
        entryId: source.entryId,
        generation: 1,
        originMs: 0,
        originFrame: 0n,
      };
      mappings.set(source, mapping);
      return mapping;
    },
    sourcePlanView: () => ({ playing: initial.read.source, reading: null }),
    preparationState: () => ({ command: undefined, generation, plan: null }),
    prepareNextSource: () =>
      answer({
        attempt: ++attempts,
        a: initial.controller,
        change: () => generation++,
        read(withdraw) {
          const next = read(attempts + 1);
          opening = () => withdraw?.(next.controller);
          return { status: 'read', read: next.read };
        },
      }),
    admitSource: () => admitSource,
    // A successor always exists, so input never ends by exhaustion.
    finishSources: () => false,
    stopAfterSource: (_after: PlaybackSource, reason: string) => {
      refusals.push(reason);
      return true;
    },
    beginSourceInput: () => () => {},
    sourceAccepted: () => true,
    sourceAudio() {},
    sourceProgress: () => true,
    completeSource(source: PlaybackSource) {
      // As in the core, the completed source's transition releases its lease.
      controllers.get(source)?.abort();
      return Promise.resolve(true);
    },
    reportSourceOutcome: () => true,
    sealSource: () => true,
    cancelSource: (source: PlaybackSource) => controllers.get(source)?.abort(),
  } as unknown as Playback;
  const sink: TimelineWriter = {
    metadata: () => Promise.resolve('accepted'),
    appendSource: () =>
      Promise.resolve({ acceptedFrames: 1n, status: 'accepted' }),
    seal: () => Promise.resolve({ status: 'accepted', inputEnd: 1n }),
    endStream() {
      ended++;
      return Promise.resolve({ status: 'accepted' });
    },
    waitDrain: () => Promise.resolve(),
    compatibilitySilence: () => Promise.resolve(),
    progress: () => Promise.resolve(null),
    waitCompletion: (key) =>
      Promise.resolve(
        {
          ...mappings.get(initial.read.source)!,
          ...key,
          status: 'complete',
        } satisfies TimelineCompletion,
      ),
    reviseCompletion: (key) => Promise.resolve(key),
    ackCompletion: () => Promise.resolve(),
  };
  const fail = (error: unknown) => {
    throw error;
  };
  const reader = createPlaybackReader({
    playback,
    sources: {
      open(entry) {
        if ('id' in entry && entry.id !== initial.read.entry.id) opening();
        return Promise.resolve(pcm());
      },
    },
    sink,
    streamId: 1n,
    epoch: 1n,
    initial: initial.read,
    current: () => true,
    segment: () => 1n,
    mapping() {},
    admitted() {},
    transportFailed: fail,
    contentFailed: (_entry, error) => fail(error),
    retirementFailed: fail,
    sourceCleanupFailed: (_entry, error) => fail(error),
  });
  return {
    reader,
    outcome: () => ({ attempts, refusals, ended }),
  };
}
const superseded = () =>
  new PlaybackError('playback_cancelled', 'Read source superseded');

async function outcome(t: ReturnType<typeof setup>) {
  try {
    await t.reader.settled;
    return t.outcome();
  } finally {
    await t.reader.close();
  }
}

Deno.test('a superseded read is not retried while nothing changed', async () => {
  assertEquals(
    await outcome(setup(() => {
      throw superseded();
    })),
    { attempts: 1, refusals: ['superseded'], ended: 1 },
  );
});

Deno.test('a superseded read is retried once per change', async () => {
  assertEquals(
    await outcome(setup(({ attempt, change }) => {
      if (attempt <= 3) change();
      throw superseded();
    })),
    { attempts: 4, refusals: ['superseded'], ended: 1 },
  );
});

Deno.test('a read which cannot be admitted is not prepared again unchanged', async () => {
  assertEquals(
    await outcome(setup(({ read }) => read(), false)),
    { attempts: 1, refusals: ['superseded'], ended: 1 },
  );
});

for (const changed of [false, true]) {
  Deno.test(`a withdrawn successor is ${changed ? '' : 'not '}prepared again when the plan ${changed ? 'changed' : 'did not change'}`, async () => {
    assertEquals(
      await outcome(setup(({ attempt, change, read }) => {
        if (attempt > 1) {
          return { status: 'unavailable', reason: 'unauthorized' };
        }
        return read((controller) => {
          if (changed) change();
          controller.abort();
        });
      })),
      changed
        ? { attempts: 2, refusals: ['unauthorized'], ended: 1 }
        : { attempts: 1, refusals: ['superseded'], ended: 1 },
    );
  });
}

Deno.test('a refused successor ends the input after the playing source', async () => {
  assertEquals(
    await outcome(
      setup(() => ({ status: 'unavailable', reason: 'unauthorized' })),
    ),
    { attempts: 1, refusals: ['unauthorized'], ended: 1 },
  );
});

Deno.test('a reader whose source was withdrawn stops asking', async () => {
  assertEquals(
    await outcome(setup(async ({ a }) => {
      // The outgoing decoder has ended by now; only this answer is awaited.
      await new Promise((resolve) => setTimeout(resolve, 20));
      a.abort();
      throw superseded();
    })),
    { attempts: 1, refusals: [], ended: 0 },
  );
});
