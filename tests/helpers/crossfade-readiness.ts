import type { nativeHttpFixture } from './playback-native-http.ts';

/** Establish ready incoming PCM without changing the real decoder or mixer. */
export function gateSuccessorHeads(
  pairs: readonly { outgoing: bigint; incomingPath: string }[],
  overlap: bigint,
) {
  const successors = pairs.map((pair) => ({
    ...pair,
    decoded: 0n,
    ready: Promise.withResolvers<void>(),
  }));
  const hooks: Pick<
    Parameters<typeof nativeHttpFixture>[0],
    'append' | 'afterDecodedChunk'
  > = {
    async append(request, append) {
      // The reader starts prefetch before writing each source's solo body.
      // Hold its first write, not the outgoing tail once it is due for playback.
      const head = successors.find((head) => head.outgoing === request.source);
      if (head) await head.ready.promise;
      return await append(request);
    },
    afterDecodedChunk(path, frames) {
      const head = successors.find((head) => path.endsWith(head.incomingPath));
      // Prefetch has accepted this chunk when it asks the decoder for more.
      // One extra frame leaves the incoming source a solo frame of its own.
      if (head && (head.decoded += frames) > overlap) head.ready.resolve();
      return Promise.resolve();
    },
  };
  return {
    hooks,
    release() {
      for (const head of successors) head.ready.resolve();
    },
  };
}
