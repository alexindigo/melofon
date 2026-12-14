import { assert, assertEquals, assertRejects } from '@std/assert';
import { createMedia } from '../src/media.ts';
import { createStream, type StreamFile } from '../src/stream.ts';
import { createPodcastFiles } from '../src/podcast-files.ts';

for (
  const outcome of [
    'head',
    'cancel',
    'abort',
    'token',
    'preflight',
    'null',
    'decision',
    'session',
  ] as const
) {
  Deno.test(`stream generation release on ${outcome}`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'melofon-stream-lease-' });
    const files = createPodcastFiles(dir);
    const media = createMedia();
    const channel = `podcast-${crypto.randomUUID()}`;
    const episode = `episode-${crypto.randomUUID()}`;
    let lease: StreamFile | undefined;
    try {
      const path = await files.publicationPath(channel, episode, 'mp3');
      await Deno.copyFile(
        'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3',
        path,
      );
      const acquired = await files.acquire(channel, episode, path);
      assert(acquired);
      lease = { ...acquired, isVideo: false };
      await files.deleteEpisode(channel, episode, path);
      const abort = new AbortController();
      const request = new Request('http://melofon.home/stream', {
        method: outcome === 'head' ? 'HEAD' : 'GET',
        signal: abort.signal,
      });
      const stream = createStream(
        outcome === 'preflight'
          ? { ...media, probe: () => Promise.reject(new Error('probe failed')) }
          : outcome === 'null'
          ? { ...media, audioProfiles: () => Promise.resolve([]) }
          : media,
      );
      if (outcome === 'preflight') {
        await assertRejects(
          () => stream.play(request, lease!, 'raw'),
          Error,
          'probe failed',
        );
      } else if (outcome === 'null') {
        assertEquals(await stream.play(request, lease, 'opus'), null);
      } else if (outcome === 'decision') {
        await stream.decision(
          lease,
          { name: 'test', platform: 'test' },
          'admin',
        );
      } else if (outcome === 'session') {
        await assertRejects(
          () => stream.session(request, lease!, 'admin', 'session'),
          Error,
          'Session streaming is not configured',
        );
      } else if (outcome === 'token') {
        const result = await stream.negotiated(
          request,
          lease,
          'invalid',
          'admin',
        );
        assertEquals(result.status, 410);
        await result.body?.cancel();
      } else {
        const result = await stream.play(request, lease, 'raw');
        assert(result);
        if (outcome === 'cancel') await result.body!.cancel();
        if (outcome === 'abort') {
          abort.abort();
          await assertRejects(() => result.arrayBuffer());
        }
      }
      await assertRejects(() => Deno.stat(path), Deno.errors.NotFound);
    } finally {
      await lease?.release?.();
      await media.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
