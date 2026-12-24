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
  // Preserve the decoder's chunks and origin. A staged read discovers EOF
  // synchronously; its promise only delivers the already determined result.
  let index = 0, eof = false, closed = false;
  const eofReached = new AbortController();
  const completion = Promise.withResolvers<void>();
  const done = Promise.resolve({ done: true, value: undefined } as const);
  const staged: InputPcm & { eofReached: AbortSignal } = {
    originFrame: source.originFrame,
    durationMs: source.durationMs,
    completion: completion.promise,
    eofReached: eofReached.signal,
    get eof() {
      return eof;
    },
    [Symbol.asyncIterator]() {
      return this;
    },
    next() {
      if (index < chunks.length) {
        return Promise.resolve({ done: false, value: chunks[index++] });
      }
      if (!closed && !eof) {
        eof = true;
        eofReached.abort();
      }
      completion.resolve();
      return done;
    },
    return() {
      closed = true;
      index = chunks.length;
      completion.resolve();
      return done;
    },
  };
  return staged;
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
