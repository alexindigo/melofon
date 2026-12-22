// Typed lifecycle-only wrappers for decoder instrumentation/synthetic fixtures.
// Real origin/PCM evidence uses createMedia, never this fixture producer.
import type { InputPcm, PcmOptions } from '../../src/media.ts';
import { pcmOrigin } from '../../src/pcm-origin.ts';
import type { PlaybackPcm } from '../../src/playback-source.ts';

/** Move real decode and cleanup before playback for tiny finite PCM fixtures. */
export async function stageDecodedPcm(source: InputPcm): Promise<InputPcm> {
  const chunks: Uint8Array[] = [];
  try {
    for await (const chunk of source) chunks.push(chunk.slice());
    if (!source.eof) throw new Error('Staged decoder closed before EOF');
  } finally {
    try {
      await source.return();
    } finally {
      await source.completion;
    }
  }
  // Keep the real decoder's chunk boundaries and origin. Reads and EOF from
  // the staged stream do not wait on asynchronous file I/O or decoder close.
  const staged = fixturePcm(
    (async function* () {
      yield* chunks;
    })(),
    undefined,
    { startFrame: source.originFrame },
  );
  return Object.assign(staged, { durationMs: source.durationMs });
}

/** Lifecycle-only source fixture; not evidence for decoded origins or retries. */
export function fixturePlaybackPcm(
  iterable: AsyncIterable<Uint8Array>,
): PlaybackPcm {
  const pcm = fixturePcm(iterable);
  let accepted = 0n;
  return {
    ...pcm,
    get eof() {
      return pcm.eof;
    },
    get acceptedFrames() {
      return accepted;
    },
    accept(_chunk, frames) {
      accepted += frames;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
  };
}

export function fixturePcm(
  iterable: AsyncIterable<Uint8Array>,
  source?: InputPcm,
  options: PcmOptions = {},
): InputPcm {
  const iterator = iterable[Symbol.asyncIterator]();
  const completed = Promise.withResolvers<void>();
  let eof = false;
  let closing: Promise<void> | undefined;
  const close = () =>
    closing ??= (async () => {
      try {
        await source?.return();
        await source?.completion;
      } finally {
        completed.resolve();
      }
    })();
  return {
    originFrame: source?.originFrame ?? pcmOrigin(options),
    durationMs: source?.durationMs ?? null,
    completion: completed.promise,
    get eof() {
      return eof;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      try {
        const result = await iterator.next();
        if (result.done) {
          eof = true;
          await close();
        }
        return result;
      } catch (error) {
        await close();
        throw error;
      }
    },
    async return() {
      const stopping = source?.return();
      try {
        return await iterator.return?.() ?? { done: true, value: undefined };
      } finally {
        await stopping;
        await close();
      }
    },
  };
}
