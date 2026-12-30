import { assert, assertEquals, assertRejects } from '@std/assert';
import { createMedia, type InputPcm } from '../src/media.ts';
import { createNetwork } from '../src/lookups/net.ts';
import { createRadioSource } from '../src/radio-source.ts';
import { createPlaybackSource } from '../src/playback-source.ts';
import { catalogMedia, createQueueResolver } from '../src/queue-source.ts';
import type { SongRow } from '../src/library.ts';
import { httpRadio, icyBlock, type RadioReply } from './helpers/http-radio.ts';
import { until } from './helpers/speaker-consumer.ts';
import { fixturePcm } from './helpers/decoded-pcm.ts';

const encode = (text: string) => new TextEncoder().encode(text);
const resolve = createQueueResolver({
  getSong: () => Promise.resolve(null),
  getStation: () => Promise.resolve(null),
});
async function urlMedia(url: string) {
  const result = await resolve({ kind: 'url', url });
  assert(result);
  return result;
}
async function collect(pcm: AsyncIterable<Uint8Array> | null) {
  assert(pcm);
  const parts = [];
  for await (const part of pcm) parts.push(part);
  const bytes = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}
const signal = () => new AbortController().signal;

Deno.test('an empty finite decoder attempt is retryable, not a disposal failure', async () => {
  const server = httpRadio(() => ({ body: [encode('fixture')] }));
  const samples = new Uint8Array([1, 2, 3, 4]);
  let attempts = 0, released = 0;
  const retries: string[] = [];
  try {
    const media = await urlMedia(`${server.origin}/finite`);
    assert(media.facts.kind === 'web');
    media.facts.mode = 'finite';
    const sources = createPlaybackSource({
      media: {
        decodePcm: () => Promise.resolve(null),
        decodeInputPcm(input) {
          const attempt = ++attempts;
          return Promise.resolve(fixturePcm((async function* () {
            try {
              if (attempt === 2) yield samples;
            } finally {
              await input.body.cancel();
              await input.close();
              released++;
            }
          })()));
        },
      },
      radio: createRadioSource({ network: createNetwork() }),
    });
    const pcm = await sources.open(media, {
      signal: signal(),
      retry(reason) {
        retries.push(reason);
        assertEquals(released, 1, 'release the empty attempt before retry');
        return Promise.resolve(true);
      },
    });
    assert(pcm);
    try {
      const head = await pcm.next();
      assert(!head.done);
      assertEquals(head.value, samples);
      pcm.accept(head.value, 1n);
      assert((await pcm.next()).done && pcm.eof);
      assertEquals(retries, ['decode-error']);
      assertEquals([attempts, released], [2, 2]);
    } finally {
      await pcm.return();
      await pcm.completion;
    }
  } finally {
    await server.close();
  }
});

Deno.test('finite playback PCM exposes decoder EOF while the read still owns cleanup', async () => {
  const reading = Promise.withResolvers<void>();
  const finishDecode = Promise.withResolvers<void>();
  const reachedEof = Promise.withResolvers<void>();
  const finishCleanup = Promise.withResolvers<void>();
  let eof = false, offered = false;
  const done = { done: true, value: undefined } as const;
  const input: InputPcm = {
    originFrame: 0n,
    durationMs: 1,
    get eof() {
      return eof;
    },
    completion: finishCleanup.promise,
    [Symbol.asyncIterator]() {
      return this;
    },
    async next() {
      if (!offered) {
        offered = true;
        return { done: false, value: new Uint8Array(4) };
      }
      reading.resolve();
      await finishDecode.promise;
      eof = true;
      reachedEof.resolve();
      await finishCleanup.promise;
      return done;
    },
    return: () => Promise.resolve(done),
  };
  const source = await createPlaybackSource({
    media: {
      decodePcm: () => Promise.resolve(input),
      decodeInputPcm: () =>
        Promise.reject(new Error('expected a catalog read')),
    },
  }).open(
    catalogMedia({
      id: 'fixture',
      path: 'fixture.wav',
      fileName: 'fixture',
      title: null,
      artistName: null,
      durationMs: 1,
      libraryId: null,
      libraryPath: null,
      albumId: null,
      albumName: null,
      albumFolderName: null,
      artistId: null,
      track: null,
      disc: null,
      size: null,
      genre: null,
      year: null,
      firstSeenMs: null,
      isVideo: false,
      suffix: 'wav',
      contentType: 'audio/wav',
    }),
    { signal: signal() },
  );
  assert(source);
  let last: ReturnType<typeof source.next> | undefined;
  try {
    const head = await source.next();
    assert(!head.done);
    source.accept(head.value, 1n);
    last = source.next();
    await reading.promise;
    assertEquals(source.eof, false, 'genuinely pending decoder input');
    finishDecode.resolve();
    await reachedEof.promise;
    assertEquals(source.eof, true, 'known EOF before the read has settled');
    finishCleanup.resolve();
    assert((await last).done && source.eof);
  } finally {
    finishDecode.resolve();
    finishCleanup.resolve();
    await last;
    await source.return();
    await source.completion;
  }
});

Deno.test('playback source composes direct MP3/AAC and nested playlist ICY into exact PCM', async () => {
  const media = createMedia();
  const dir = await Deno.makeTempDir({ prefix: 'playback-source-' });
  try {
    for (const format of ['mp3', 'aac']) {
      const encoded = await media.transcodeAudio(
        'tests/fixtures/media/clip.flac',
        format,
      );
      assert(encoded);
      const audio = new Uint8Array(
        await new Response(encoded.stream).arrayBuffer(),
      );
      await encoded.completion;
      const file = `${dir}/stream.${format}`;
      await Deno.writeFile(file, audio);
      const expected = await collect(await media.decodePcm(file));
      const server = httpRadio((request): RadioReply => {
        const path = new URL(request.url).pathname;
        if (path === '/station.pls') {
          return { body: [encode('[playlist]\nFile1=/redirect\n')] };
        }
        if (path === '/redirect') {
          return {
            statusLine: 'HTTP/1.1 302 Found',
            headers: { location: '/nested/list.m3u' },
          };
        }
        if (path === '/nested/list.m3u') return { body: [encode('../audio')] };
        return {
          headers: { 'content-type': 'text/html', 'icy-metaint': '997' },
          body: (function* () {
            for (let at = 0; at < audio.length; at += 997) {
              yield audio.subarray(at, at + 997);
              if (at + 997 <= audio.length) {
                yield icyBlock("StreamTitle='Never audio';");
              }
            }
          })(),
        };
      });
      try {
        const sources = createPlaybackSource({
          media,
          radio: createRadioSource({ network: createNetwork() }),
        });
        for (const path of ['/audio', '/station.pls']) {
          const input = await urlMedia(`${server.origin}${path}`);
          assertEquals(
            await collect(
              await sources.open(input, { signal: signal(), startMs: 5000 }),
            ),
            expected,
          );
        }
        assertEquals(server.requests.map((r) => new URL(r.url).pathname), [
          '/audio',
          '/station.pls',
          '/redirect',
          '/nested/list.m3u',
          '/audio',
        ]);
        await until(() => server.closed === 5);
      } finally {
        await server.close();
      }
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('playback source abort cancels parked resolution and media probing without a replacement request', async () => {
  for (const prefix of [new Uint8Array(), encode('ID3')]) {
    let parked = false;
    const server = httpRadio((_request, disconnected) => ({
      body: (async function* () {
        if (prefix.length) yield prefix;
        parked = true;
        await new Promise<void>((done) =>
          disconnected.addEventListener('abort', () => done(), { once: true })
        );
      })(),
    }));
    const controller = new AbortController();
    try {
      const sources = createPlaybackSource({
        media: createMedia(),
        radio: createRadioSource({ network: createNetwork() }),
      });
      const opening = sources.open(await urlMedia(`${server.origin}/parked`), {
        signal: controller.signal,
        startMs: 0,
      });
      const failed = assertRejects(
        () => opening,
        Error,
        'Cancelled activation',
      );
      await until(() => parked);
      controller.abort(new Error('Cancelled activation'));
      await failed;
      await until(() => server.closed === 1);
      assertEquals(server.requests.length, 1);
    } finally {
      controller.abort();
      await server.close();
    }
  }
});

Deno.test('playback source rejects HLS, legacy ICY, bad ICY and non-audio, releasing every connection', async () => {
  let forbidden = 0;
  const server = httpRadio((request) => {
    const path = new URL(request.url).pathname;
    if (path === '/legacy') {
      return { statusLine: 'ICY 200 OK', body: [encode('not HTTP')] };
    }
    if (path === '/bad-icy') {
      return { headers: { 'icy-metaint': '0' }, body: [encode('bad framing')] };
    }
    if (path === '/child') forbidden++;
    return {
      body: [encode(
        path === '/hls.m3u'
          ? '#EXTM3U\n#EXT-X-TARGETDURATION:1\n/child\n'
          : '<html>not audio</html>',
      )],
    };
  });
  try {
    const sources = createPlaybackSource({
      media: createMedia(),
      radio: createRadioSource({ network: createNetwork() }),
    });
    for (const path of ['/hls.m3u', '/legacy', '/bad-icy', '/page']) {
      const input = await urlMedia(`${server.origin}${path}`);
      await assertRejects(() =>
        sources.open(input, { signal: signal(), startMs: 0 })
      );
    }
    await until(() => server.closed === 4);
    assertEquals(forbidden, 0);
    assertEquals(server.requests.length, 4);
  } finally {
    await server.close();
  }
});

Deno.test('playback source retains original host trust across playlist composition', async () => {
  const target = httpRadio(() => ({ body: [encode('must never be read')] }));
  const server = httpRadio(() => ({
    body: [
      encode(target.origin.replace('melofon.home', '127.0.0.1') + '/audio'),
    ],
  }));
  try {
    const sources = createPlaybackSource({
      media: createMedia(),
      radio: createRadioSource({ network: createNetwork() }),
    });
    const input = await urlMedia(`${server.origin}/station.m3u`);
    assert(input.facts.kind === 'web');
    // Derived runtime facts can never promote an external host to entered trust.
    input.facts.url = target.origin.replace('melofon.home', '127.0.0.1') +
      '/audio';
    await assertRejects(() =>
      sources.open(input, { signal: signal(), startMs: 0 })
    );
    assertEquals(target.requests.length, 0);
    await until(() => server.closed === 1);
  } finally {
    await server.close();
    await target.close();
  }
});

Deno.test('an episode read leases the current copy per open and releases it after the decoder', async () => {
  const log: string[] = [];
  let copy: string | null = 'first.wav';
  let decode: (path: string) => Promise<InputPcm | null> = () =>
    Promise.resolve(null);
  const sources = createPlaybackSource({
    media: {
      decodePcm: (path) => {
        log.push(`decode ${path}`);
        return decode(path);
      },
      decodeInputPcm: () => Promise.reject(new Error('expected a file read')),
    },
    acquireEpisode(id) {
      const path = copy;
      log.push(`lease ${id}`);
      return Promise.resolve(
        path === null ? null : {
          path,
          release() {
            log.push(`release ${path}`);
            return Promise.resolve();
          },
        },
      );
    },
  });
  const open = () =>
    sources.open({
      reference: { kind: 'episode', id: 'e' },
      facts: {
        kind: 'episode',
        channelId: 'p',
        title: null,
        artistName: null,
        durationMs: null,
      },
    }, { signal: new AbortController().signal });
  const taken = () => log.splice(0);

  assertEquals(await open(), null);
  assertEquals(taken(), ['lease e', 'decode first.wav', 'release first.wav']);

  decode = () => Promise.reject(new Error('unreadable'));
  await assertRejects(open, Error, 'unreadable');
  assertEquals(taken(), ['lease e', 'decode first.wav', 'release first.wav']);

  copy = 'second.wav';
  decode = () => {
    async function* chunks() {
      try {
        yield new Uint8Array(8);
        yield new Uint8Array(8);
      } finally {
        log.push('close decoder');
      }
    }
    return Promise.resolve(fixturePcm(chunks()));
  };
  const pcm = await open();
  assert(pcm);
  assertEquals((await pcm.next()).done, false);
  assertEquals(taken(), ['lease e', 'decode second.wav']);
  await pcm.return();
  assertEquals(taken(), ['close decoder', 'release second.wav']);

  copy = null;
  assertEquals(await open(), null);
  assertEquals(taken(), ['lease e']);
});

Deno.test('a queued song that got another name plays from there', async () => {
  const decoded: string[] = [];
  const sources = createPlaybackSource({
    media: {
      decodePcm(path) {
        decoded.push(path);
        if (path !== 'second.wav') return Promise.reject(new Error('missing'));
        return Promise.resolve(fixturePcm((async function* () {
          yield new Uint8Array(8);
        })()));
      },
      decodeInputPcm: () => Promise.reject(new Error('expected a file read')),
    },
    songPlaces: {
      renamed: (_id, path) => path,
      songPath: (id) => Promise.resolve(id === 's' ? 'second.wav' : null),
    },
  });
  const queued = catalogMedia({ id: 's', path: 'queued.wav' } as SongRow);
  const pcm = await sources.open(queued, { signal: signal() });
  assertEquals((await collect(pcm)).length, 8);
  assertEquals(decoded, ['queued.wav', 'second.wav']);
});
