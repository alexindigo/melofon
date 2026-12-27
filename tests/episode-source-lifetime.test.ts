import { assert, assertEquals, assertRejects } from '@std/assert';
import { createPlaybackSource } from '../src/playback-source.ts';
import type { InputPcm } from '../src/media.ts';
import type { QueueMedia } from '../src/queue-source.ts';
import { fixturePcm } from './helpers/decoded-pcm.ts';

const episode: QueueMedia = {
  reference: { kind: 'episode', id: 'episode-one' },
  facts: {
    kind: 'episode',
    channelId: 'podcast-one',
    title: 'Episode',
    artistName: 'Show',
    durationMs: null,
  },
};

for (const failed of [false, true]) {
  Deno.test(`episode lease releases after ${failed ? 'a read error' : 'natural EOF'}`, async () => {
    let released = 0;
    async function* chunks() {
      yield new Uint8Array(8);
      if (failed) throw new Error('read failed');
    }
    const sources = createPlaybackSource({
      media: {
        decodePcm: () => Promise.resolve(fixturePcm(chunks())),
        decodeInputPcm: () => Promise.reject(new Error('not a URL')),
      },
      acquireEpisode: () =>
        Promise.resolve({
          path: 'episode.wav',
          release() {
            released++;
            return Promise.resolve();
          },
        }),
    });
    const pcm = await sources.open(episode, {
      signal: new AbortController().signal,
    });
    assert(pcm);
    assertEquals((await pcm.next()).done, false);
    assertEquals(released, 0);
    if (failed) await assertRejects(() => pcm.next(), Error, 'read failed');
    else assertEquals((await pcm.next()).done, true);
    await pcm.completion;
    await pcm.return();
    assertEquals(released, 1);
  });
}

Deno.test('cancellation while an episode lease is being acquired releases the late lease', async () => {
  const acquiring = Promise.withResolvers<void>();
  const acquired = Promise.withResolvers<void>();
  const cancel = new AbortController();
  let released = 0;
  const sources = createPlaybackSource({
    media: {
      decodePcm(_path, options) {
        options?.signal?.throwIfAborted();
        throw new Error('cancelled decode must not open');
      },
      decodeInputPcm: () => Promise.reject(new Error('not a URL')),
    },
    async acquireEpisode() {
      acquiring.resolve();
      await acquired.promise;
      return {
        path: 'episode.wav',
        release() {
          released++;
          return Promise.resolve();
        },
      };
    },
  });
  const opening = sources.open(episode, { signal: cancel.signal });
  await acquiring.promise;
  cancel.abort();
  acquired.resolve();
  await assertRejects(() => opening, DOMException, 'aborted');
  assertEquals(released, 1);
});

Deno.test('returning an episode holds the file until decoder disposal settles', async () => {
  const disposing = Promise.withResolvers<void>();
  const disposed = Promise.withResolvers<void>();
  let released = 0;
  const decoder: InputPcm = {
    originFrame: 0n,
    durationMs: null,
    eof: false,
    completion: disposed.promise,
    [Symbol.asyncIterator]() {
      return this;
    },
    next: () => Promise.resolve({ done: false, value: new Uint8Array(8) }),
    return() {
      disposing.resolve();
      return Promise.resolve({ done: true, value: undefined });
    },
  };
  const sources = createPlaybackSource({
    media: {
      decodePcm: () => Promise.resolve(decoder),
      decodeInputPcm: () => Promise.reject(new Error('not a URL')),
    },
    acquireEpisode: () =>
      Promise.resolve({
        path: 'episode.wav',
        release() {
          released++;
          return Promise.resolve();
        },
      }),
  });
  const pcm = await sources.open(episode, {
    signal: new AbortController().signal,
  });
  assert(pcm);
  const closing = pcm.return();
  await disposing.promise;
  assertEquals(released, 0);
  disposed.resolve();
  await closing;
  await pcm.completion;
  assertEquals(released, 1);
});
