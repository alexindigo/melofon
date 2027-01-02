import { assert, assertEquals, assertRejects } from '@std/assert';
import { Buffer } from 'node:buffer';
import { AV_CODEC_ID_AAC, AV_CODEC_ID_H264, Decoder, Demuxer } from 'node-av';
import { pathfinder } from '@pathfinder/pathfinder';
import { apiFixture, error } from './helpers/api.ts';
import { authFixture } from './helpers/authentication.ts';
import { restored } from './helpers/prepared.ts';
import { videoFixture } from './helpers/video-fixture.ts';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { createLibrary } from '../src/library.ts';
import { createMedia } from '../src/media.ts';
import { createHlsCache } from '../src/hls-cache.ts';
import { findHats, loadHat } from '../src/layers.ts';
import { facade } from '../src/facade.ts';
import { createPublicAddress } from '../src/public-address.ts';
import { hangGuard } from './helpers/http.ts';

function uris(text: string) {
  return text.split('\n').filter((line) =>
    line.length && !line.startsWith('#')
  );
}

async function setup(cache?: ReturnType<typeof createHlsCache>) {
  const dir = await restored('api-hls', async (dir) => {
    const f = await authFixture(undefined, dir);
    try {
      await createLibraries(f.store).add(
        'Music',
        await Deno.realPath('tests/fixtures/library'),
      );
      await scanLibrary(f.store);
      await f.auth.users.create(f.admin.id, {
        username: 'listener',
        password: 'password-listener',
        role: 'user',
      });
    } finally {
      await f.close();
    }
  }, 'melofon-api-hls-');
  let media!: ReturnType<typeof createMedia>;
  let calls = 0, views = 0;
  const f = await apiFixture({
    storeDir: dir,
    allLayers: cache !== undefined,
    services: (f) => {
      media = createMedia(undefined, f.state);
      if (cache) Object.assign(media, cache);
      const hls = media.hls.bind(media);
      const renditions = media.hlsRenditions.bind(media);
      const observe = (view: Awaited<ReturnType<typeof hls>>) => {
        if (!view) return null;
        views++;
        let released = false;
        return {
          ...view,
          async release() {
            await view.release();
            if (!released) {
              views--;
              released = true;
            }
          },
        };
      };
      media.hls = async (...args) => {
        calls++;
        return observe(await hls(...args));
      };
      media.hlsRenditions = async (...args) => {
        calls++;
        return (await renditions(...args))?.map((view) => observe(view)!) ??
          null;
      };
      return Promise.resolve({ library: createLibrary(f.store), media });
    },
  });
  await f.state.set('media.hls.segmentSeconds', '1');
  await f.state.set('media.hls.preset', 'ultrafast');
  assert(
    (await Deno.resolveDns('melofon.home', 'A')).every((ip) =>
      !ip.startsWith('127.')
    ),
  );
  const library = createLibrary(f.store);
  const songs = await library.listSongs({ size: 100, offset: 0 });
  const video = songs.find((song) => song.isVideo)!;
  const song = songs.find((song) => !song.isVideo)!;
  const cookie =
    (await f.login('cookie', 'listener', 'password-listener')).credential;
  const bearer =
    (await f.login('bearer', 'listener', 'password-listener')).credential;
  const route = (id = video.id) => `/api/v1/videos/${id}/hls.m3u8`;
  const read = (url: URL, credential: string) =>
    f.get(url.pathname + url.search, credential);
  async function playlist(url: URL, credential: string) {
    const response = await read(url, credential);
    assertEquals(response.status, 200, await response.clone().text());
    assertEquals(
      response.headers.get('content-type'),
      'application/vnd.apple.mpegurl',
    );
    assertEquals(response.headers.get('cache-control'), 'no-store');
    return response.text();
  }
  async function vod(url: URL, credential: string, initial?: string) {
    const text = initial ?? await playlist(url, credential);
    assert(text.includes('#EXT-X-PLAYLIST-TYPE:VOD'));
    assert(text.trimEnd().endsWith('#EXT-X-ENDLIST'));
    return text;
  }
  function resolve(uri: string, parent: URL) {
    assert(!uri.startsWith('/') && !/^[a-z][a-z0-9+.-]*:/i.test(uri));
    const child = new URL(uri, parent);
    assertEquals(child.origin, parent.origin);
    assert(
      child.pathname.startsWith(
        parent.pathname.slice(0, parent.pathname.lastIndexOf('/') + 1),
      ),
    );
    assert(
      [...child.searchParams.keys()].every((key) =>
        ['bitRateKbps', 'size', 'audioTrack', 'layout'].includes(key)
      ),
    );
    assert(!uri.includes(cookie) && !uri.includes(bearer));
    return child;
  }
  return {
    f,
    dir,
    library,
    media,
    video,
    song,
    cookie,
    bearer,
    route,
    read,
    playlist,
    vod,
    resolve,
    counts: () => ({ calls, views }),
    async close() {
      assertEquals(views, 0);
      await media.close();
      await f.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

Deno.test('both HLS APIs serve the same cold VOD plan and hold listed segments until finalized', async () => {
  const publishLast = Promise.withResolvers<void>();
  const readyToFinish = Promise.withResolvers<void>();
  const consumers = Promise.withResolvers<void>();
  const cancelled = Promise.withResolvers<void>();
  let producerCalls = 0, segmentCalls = 0;
  const cache = createHlsCache(
    async (_path, dir, _options, _settings, publish) => {
      producerCalls++;
      const facts = { width: 160, height: 120 };
      publish.plan(facts, [1, 0.75], 200_000);
      await Deno.writeTextFile(`${dir}/seg0.ts`, 'first segment');
      await Deno.writeTextFile(`${dir}/seg1.ts.tmp`, 'partial content');
      await publish.progress();
      readyToFinish.resolve();
      await publishLast.promise;
      await Deno.writeTextFile(`${dir}/seg1.ts.tmp`, 'final segment');
      await Deno.rename(`${dir}/seg1.ts.tmp`, `${dir}/seg1.ts`);
      await Deno.writeTextFile(
        `${dir}/index.m3u8`,
        '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nseg0.ts\n#EXTINF:0.75,\nseg1.ts\n#EXT-X-ENDLIST\n',
      );
      return facts;
    },
    () => Promise.resolve({ width: 160, height: 120 }),
  );
  const acquire = cache.hls;
  cache.hls = async (...args) => {
    const view = await acquire(...args);
    if (!view) return null;
    return {
      ...view,
      segment(index, signal, expectedLayout) {
        const result = view.segment(index, signal, expectedLayout);
        if (index === 1) {
          assert(signal instanceof AbortSignal);
          assertEquals(signal, args[3]?.signal, 'one deadline for both waits');
          if (++segmentCalls === 3) consumers.resolve();
          void result.catch(() => {
            if (signal.aborted) cancelled.resolve();
          });
        }
        return result;
      },
    };
  };
  const t = await setup(cache);
  const pending: Promise<Response>[] = [];
  try {
    const native = new URL(`${t.route()}?bitRateKbps=100`, t.f.origin);
    const rest = new URL('/rest/hls.m3u8', t.f.origin);
    rest.search = new URLSearchParams({
      id: t.video.id,
      bitRate: '100',
      u: 'admin',
      p: t.f.cfg.password!,
      v: '1.16.1',
      c: 'hls-test',
    }).toString();
    const nativeText = await t.vod(native, t.bearer);
    const restResponse = await fetch(rest);
    assertEquals(restResponse.status, 200);
    const restText = await restResponse.text();
    assert(restText.trimEnd().endsWith('#EXT-X-ENDLIST'));
    const tags = (text: string) =>
      text.trimEnd().split('\n').filter((line) => line.startsWith('#'));
    assertEquals(tags(nativeText), tags(restText));
    assertEquals(uris(nativeText).length, 2);
    await readyToFinish.promise;
    const nativeLast = t.resolve(uris(nativeText)[1], native);
    const restLast = new URL(uris(restText)[1], rest);
    const finished: number[] = [];
    pending.push(
      t.read(nativeLast, t.bearer).then((response) => {
        finished.push(response.status);
        return response;
      }),
      fetch(restLast).then((response) => {
        finished.push(response.status);
        return response;
      }),
    );
    const disconnect = new AbortController();
    const disconnected = assertRejects(
      () =>
        fetch(nativeLast, {
          headers: { Cookie: t.cookie },
          signal: disconnect.signal,
        }),
      DOMException,
    );
    await Promise.race([
      consumers.promise,
      ...pending.map(async (request) => {
        const response = await request;
        throw new Error(`Unfinished HLS segment returned ${response.status}`);
      }),
      disconnected,
    ]);
    disconnect.abort();
    await disconnected;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        cancelled.promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() =>
            reject(
              new Error(
                'HTTP disconnect did not cancel its pending HLS segment',
              ),
            ), 15_000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const invalidNative = new URL(nativeLast);
    invalidNative.pathname = invalidNative.pathname.replace('/1.ts', '/2.ts');
    await error(await t.read(invalidNative, t.bearer), 404, 'not_found');
    const invalidRest = new URL(restLast);
    invalidRest.searchParams.set('segmentIndex', '2');
    const missing = await fetch(invalidRest);
    assertEquals(missing.status, 404);
    await missing.body?.cancel();
    assertEquals(finished, []);
    assertEquals(producerCalls, 1);
    publishLast.resolve();
    for (const response of await Promise.all(pending)) {
      assertEquals(response.status, 200);
      assertEquals(response.headers.get('content-type'), 'video/MP2T');
      assertEquals(await response.text(), 'final segment');
    }
    assertEquals(await t.vod(native, t.cookie), nativeText);
    assertEquals(await (await fetch(rest)).text(), restText);
  } finally {
    publishLast.resolve();
    for (const result of await Promise.allSettled(pending)) {
      if (result.status === 'fulfilled' && !result.value.bodyUsed) {
        await result.value.body?.cancel();
      }
    }
    await t.close();
  }
});

Deno.test('both HLS APIs reject segment URLs from a replaced VOD layout', async () => {
  const finishMux = Promise.withResolvers<void>();
  const waiting = Promise.withResolvers<void>();
  const facts = { width: 160, height: 120 };
  const durations = [10, 10, 12.2];
  const cache = createHlsCache(
    async (_path, dir, _options, _settings, publish) => {
      publish.plan(facts, [16, 16], 200_000);
      await finishMux.promise;
      const manifest = ['#EXTM3U', '#EXT-X-TARGETDURATION:12'];
      for (const [index, duration] of durations.entries()) {
        await Deno.writeTextFile(`${dir}/seg${index}.ts`, `muxed ${index}`);
        manifest.push(`#EXTINF:${duration},`, `seg${index}.ts`);
      }
      await Deno.writeTextFile(
        `${dir}/index.m3u8`,
        [...manifest, '#EXT-X-ENDLIST', ''].join('\n'),
      );
      return facts;
    },
    () => Promise.resolve(facts),
  );
  const acquire = cache.hls;
  let waitingCount = 0;
  cache.hls = async (...args) => {
    const view = await acquire(...args);
    if (!view) return null;
    const segment: typeof view.segment = (...args) => {
      const result = view.segment(...args);
      if (++waitingCount === 2) waiting.resolve();
      return result;
    };
    return { ...view, segment };
  };

  const t = await setup(cache);
  const native = new URL(t.route(), t.f.origin);
  const rest = new URL('/rest/hls.m3u8', t.f.origin);
  rest.search = new URLSearchParams({
    id: t.video.id,
    u: 'admin',
    p: t.f.cfg.password!,
    v: '1.16.1',
    c: 'hls-test',
  }).toString();
  const clients = [
    { parent: native, read: (url: URL) => t.read(url, t.bearer) },
    { parent: rest, read: (url: URL) => fetch(url) },
  ];
  const pending: Promise<Response>[] = [];
  try {
    const stale = [];
    for (const { parent, read } of clients) {
      const response = await read(parent);
      assertEquals(response.status, 200);
      const text = await response.text();
      assertEquals(text.match(/^#EXTINF:.*$/gm), [
        '#EXTINF:16,',
        '#EXTINF:16,',
      ]);
      stale.push(new URL(uris(text)[1], parent));
    }
    for (const [index, client] of clients.entries()) {
      pending.push(client.read(stale[index]));
    }
    await Promise.race([
      waiting.promise,
      ...pending.map(async (request) => {
        const response = await request;
        throw new Error(`Unfinished HLS segment returned ${response.status}`);
      }),
    ]);
    finishMux.resolve();
    const inFlight = await Promise.all(pending);

    for (const [index, { parent, read }] of clients.entries()) {
      const expired = await read(stale[index]);
      const expiredStatus = expired.status;
      await expired.body?.cancel();
      assertEquals(expiredStatus, 404, 'old URL requested after replacement');
      assertEquals(inFlight[index].status, 404, 'old URL waiting during mux');

      const response = await read(parent);
      assertEquals(response.status, 200);
      const text = await response.text();
      assertEquals(
        text.match(/^#EXTINF:.*$/gm),
        durations.map((duration) => `#EXTINF:${duration},`),
      );
      const freshUrl = new URL(uris(text)[1], parent);
      const freshLayout = freshUrl.searchParams.get('layout');
      assert(freshLayout);
      assert(stale[index].searchParams.get('layout'));
      assert(freshLayout !== stale[index].searchParams.get('layout'));
      const fresh = await read(freshUrl);
      assertEquals(fresh.status, 200);
      assertEquals(await fresh.text(), 'muxed 1');

      for (const layouts of [[''], ['wrong'], [freshLayout, freshLayout]]) {
        const invalid = new URL(freshUrl);
        invalid.searchParams.delete('layout');
        for (const layout of layouts) {
          invalid.searchParams.append('layout', layout);
        }
        const response = await read(invalid);
        if (parent === native) {
          await error(response, 400, 'invalid_field', 'layout');
        } else {
          assertEquals(response.status, 200);
          assert((await response.text()).includes('Invalid HLS layout'));
        }
      }
    }
  } finally {
    finishMux.resolve();
    for (const result of await Promise.allSettled(pending)) {
      if (result.status === 'fulfilled' && !result.value.bodyUsed) {
        await result.value.body?.cancel();
      }
    }
    await t.close();
  }
});

for (const protocol of ['native', 'OpenSubsonic']) {
  Deno.test(`${protocol} HLS segment deadline covers cold acquisition without cancelling the mux`, async () => {
    const started = Promise.withResolvers<AbortSignal>();
    const finishMux = Promise.withResolvers<void>();
    const deadline = new AbortController();
    let deadlines = 0, producers = 0;
    const facts = { width: 160, height: 120 };
    const cache = createHlsCache(
      async (_path, dir, _options, _settings, _publish, signal) => {
        producers++;
        started.resolve(signal);
        await finishMux.promise;
        signal.throwIfAborted();
        await Deno.writeTextFile(`${dir}/seg0.ts`, 'complete segment');
        await Deno.writeTextFile(
          `${dir}/index.m3u8`,
          '#EXTM3U\n#EXT-X-TARGETDURATION:1\n#EXTINF:1,\nseg0.ts\n#EXT-X-ENDLIST\n',
        );
        return facts;
      },
      () => Promise.resolve(facts),
    );
    const t = await setup(cache);
    const timeout = AbortSignal.timeout;
    let pending: Promise<Response> | undefined;
    const native = protocol === 'native';
    const path = native
      ? t.route().replace('hls.m3u8', 'hls/segments/0.ts')
      : `/rest/hls/segment.ts?${new URLSearchParams({
        id: t.video.id,
        segmentIndex: '0',
        u: 'admin',
        p: t.f.cfg.password!,
        v: '1.16.1',
        c: 'hls-test',
      })}`;
    function request() {
      return fetch(new URL(path, t.f.origin), {
        headers: { Authorization: `Bearer ${t.bearer}` },
        signal: hangGuard(),
      });
    }
    try {
      AbortSignal.timeout = (ms) => {
        if (ms !== 30_000) return timeout(ms);
        deadlines++;
        return deadline.signal;
      };
      pending = request();
      const producerSignal = await Promise.race([
        started.promise,
        pending,
      ]);
      assert(
        !(producerSignal instanceof Response),
        'segment request reaches the cold producer before it responds',
      );
      assertEquals(deadlines, 1, 'deadline starts before an HLS view exists');
      deadline.abort(new DOMException('HLS deadline', 'TimeoutError'));
      const timedOut = await pending;
      if (native) {
        await error(timedOut, 500, 'internal_error');
      } else {
        assertEquals(timedOut.status, 200);
        assert((await timedOut.text()).includes('Unable to prepare HLS video'));
      }
      assertEquals(producerSignal.aborted, false);
      assertEquals(t.counts().views, 0);

      AbortSignal.timeout = timeout;
      finishMux.resolve();
      const retry = await request();
      assertEquals(retry.status, 200);
      assertEquals(await retry.text(), 'complete segment');
      assertEquals(producers, 1);
    } finally {
      AbortSignal.timeout = timeout;
      finishMux.resolve();
      const response = await pending?.catch(() => undefined);
      if (!response?.bodyUsed) await response?.body?.cancel();
      await t.close();
    }
  });
}

/** Decode the exact HTTP segment bytes, not an independently opened source. */
async function consume(
  t: Awaited<ReturnType<typeof setup>>,
  parent: URL,
  text: string,
  credential: string,
  dimensions: number[],
  decode: boolean,
) {
  const durations = text.split('\n').filter((line) =>
    line.startsWith('#EXTINF:')
  ).map((line) => Number(line.slice(8).replace(',', '')));
  const links = uris(text);
  assertEquals(links.length, durations.length);
  assert(links.length > 0);
  assert(
    text.includes(`#EXT-X-TARGETDURATION:${Math.ceil(Math.max(...durations))}`),
  );
  let videoFrames = 0, audioSamples = 0, bandwidth = 0;
  const timestamps: number[] = [];
  for (const [index, uri] of links.entries()) {
    const url = t.resolve(uri, parent);
    assertEquals(
      url.pathname,
      parent.pathname.replace('hls.m3u8', `hls/segments/${index}.ts`),
    );
    const response = await t.read(url, credential);
    assertEquals(response.status, 200);
    assertEquals(response.headers.get('content-type'), 'video/MP2T');
    const bytes = new Uint8Array(await response.arrayBuffer());
    bandwidth = Math.max(
      bandwidth,
      Math.ceil(bytes.length * 8 / durations[index]),
    );
    if (!decode) continue;
    await using input = await Demuxer.open(Buffer.from(bytes));
    const video = input.video()!, audio = input.audio()!;
    assertEquals(video.codecpar.codecId, AV_CODEC_ID_H264);
    assertEquals(audio.codecpar.codecId, AV_CODEC_ID_AAC);
    assertEquals([video.codecpar.width, video.codecpar.height], dimensions);
    using vd = await Decoder.create(video);
    using ad = await Decoder.create(audio);
    const frames = (
      decoded: Awaited<ReturnType<Decoder['decodeAll']>>,
      isVideo: boolean,
    ) => {
      for (const frame of decoded) {
        if (isVideo) {
          videoFrames++;
          timestamps.push(
            Number(frame.pts) * frame.timeBase.num / frame.timeBase.den,
          );
        } else audioSamples += frame.nbSamples;
        frame.free();
      }
    };
    for await (const packet of input.packets()) {
      if (!packet) continue;
      try {
        if (packet.streamIndex === video.index) {
          frames(await vd.decodeAll(packet), true);
        }
        if (packet.streamIndex === audio.index) {
          frames(await ad.decodeAll(packet), false);
        }
      } finally {
        packet.free();
      }
    }
    frames(await vd.decodeAll(null), true);
    frames(await ad.decodeAll(null), false);
  }
  const duration = durations.reduce((a, b) => a + b, 0);
  assert(Math.abs(duration - 2) < 0.12, `actual duration ${duration}`);
  if (decode) {
    assertEquals(videoFrames, 50);
    assert(
      audioSamples >= 48000 * 1.9 && audioSamples <= 48000 * 2.2,
      String(audioSamples),
    );
    assert(
      Math.abs(timestamps.at(-1)! - timestamps[0] - 1.96) < 0.05,
      JSON.stringify(timestamps),
    );
  }
  return bandwidth;
}

Deno.test('API HLS: authenticated relative mount chains, fixed VOD rungs and decoded H.264/AAC timing', async () => {
  const t = await setup();
  const music = await Deno.makeTempDir();
  try {
    await videoFixture(`${music}/encode.mkv`);
    await createLibraries(t.f.store).add('Synthetic', music);
    await scanLibrary(t.f.store);
    const video = (await t.library.videos()).find((song) =>
      song.path.endsWith('encode.mkv')
    )!;
    for (const prefix of ['', '/music']) {
      await t.f.state.set(
        'server.baseUrl',
        prefix ? `${t.f.origin}${prefix}` : '',
      );
      for (const forced of ['', '/_melofon']) {
        for (const credential of [t.cookie, t.bearer]) {
          const url = new URL(
            `${prefix}${forced}${t.route(video.id)}?bitRateKbps=100@160x90`,
            t.f.origin,
          );
          const single = await t.vod(url, credential);
          await consume(
            t,
            url,
            single,
            credential,
            [160, 90],
            prefix === '' && forced === '',
          );
          url.search = '?bitRateKbps=100@160x90&bitRateKbps=400@320x180';
          let master = await t.playlist(url, credential);
          const variants = uris(master).map((uri) => t.resolve(uri, url));
          assertEquals(variants.length, 2);
          assert(!master.includes('#EXT-X-ENDLIST'));
          const bandwidths = [];
          for (const [index, variant] of variants.entries()) {
            assertEquals(variant.pathname, url.pathname);
            assertEquals(variant.searchParams.getAll('bitRateKbps'), [
              index ? '400@320x180' : '100@160x90',
            ]);
            const text = await t.vod(variant, credential);
            bandwidths.push(
              await consume(
                t,
                variant,
                text,
                credential,
                index ? [320, 180] : [160, 90],
                prefix === '' && forced === '' && credential === t.cookie,
              ),
            );
          }
          master = await t.playlist(url, credential);
          assertEquals(
            master.split('\n').filter((line) =>
              line.startsWith('#EXT-X-STREAM-INF:')
            ),
            bandwidths.map((bandwidth, index) =>
              `#EXT-X-STREAM-INF:BANDWIDTH=${bandwidth},RESOLUTION=${
                index ? '320x180' : '160x90'
              }`
            ),
          );
        }
      }
    }
    assert(t.f.peers.every((peer) => peer !== '127.0.0.1' && peer !== '::1'));
  } finally {
    await t.close();
    await Deno.remove(music, { recursive: true });
  }
});

Deno.test('API HLS: every child authenticates, revocation and native validation precede media work', async () => {
  const t = await setup();
  try {
    for (const prefix of ['', '/music']) {
      await t.f.state.set(
        'server.baseUrl',
        prefix ? `${t.f.origin}${prefix}` : '',
      );
      for (const forced of ['', '/_melofon']) {
        const playlist = new URL(
          `${prefix}${forced}${t.route()}?bitRateKbps=100@160x120&bitRateKbps=200@160x120`,
          t.f.origin,
        );
        const master = await t.playlist(playlist, t.cookie);
        const variant = t.resolve(uris(master)[0], playlist);
        const text = await t.vod(variant, t.cookie);
        const segment = t.resolve(uris(text)[0], variant);
        for (const url of [playlist, variant, segment]) {
          await error(
            await t.f.get(url.pathname + url.search),
            401,
            'unauthenticated',
          );
          await error(
            await t.f.get(url.pathname + url.search, t.cookie, {
              Authorization: 'Bearer invalid',
            }),
            401,
            'unauthenticated',
          );
          const fresh = await t.f.login(
            'bearer',
            'listener',
            'password-listener',
          );
          await t.playlist(playlist, fresh.credential);
          const auth = await t.f.auth.sessions.authenticate(fresh.credential);
          await t.f.auth.sessions.revoke(auth!.user.id, auth!.sessionId);
          await error(
            await t.read(url, fresh.credential),
            401,
            'unauthenticated',
          );
        }
      }
    }
    await t.f.state.set('server.baseUrl', '');
    const track =
      (await t.library.getVideoSnapshot(t.video.id)).detail!.details!.audio[0]
        .index;
    const sized = new URL(
      `${t.route()}?size=160x120&audioTrack=${track}`,
      t.f.origin,
    );
    const sizedText = await t.vod(sized, t.cookie);
    const sizedSegment = t.resolve(uris(sizedText)[0], sized);
    assertEquals(sizedSegment.searchParams.get('size'), '160x120');
    assertEquals(sizedSegment.searchParams.get('audioTrack'), String(track));
    const sizedResponse = await t.read(sizedSegment, t.bearer);
    assertEquals(sizedResponse.status, 200);
    await sizedResponse.arrayBuffer();
    const before = t.counts().calls;
    for (const id of [t.song.id, 'missing']) {
      await error(await t.f.get(t.route(id), t.cookie), 404, 'not_found');
      await error(
        await t.f.get(
          t.route(id).replace('hls.m3u8', 'hls/segments/0.ts'),
          t.cookie,
        ),
        404,
        'not_found',
      );
    }
    for (
      const query of [
        'bitRateKbps=',
        'bitRateKbps=0',
        'bitRateKbps=-1',
        'bitRateKbps=1.2',
        'bitRateKbps=9007199254740992',
        'bitRateKbps=100@161x90',
        'size=1x2',
        'size=4x9007199254740992',
        'size=bad',
        'bitRateKbps=100@160x90&size=160x90',
        'size=2x2&size=4x4',
        'audioTrack=-1',
        'audioTrack=0',
        'audioTrack=999',
        'audioTrack=1&audioTrack=2',
        'token=secret',
        'u=listener',
        'offset=1',
        'bitRate=100',
      ]
    ) {
      await error(
        await t.f.get(`${t.route()}?${query}`, t.cookie),
        400,
        /^(token|u|offset|bitRate)=/.test(query)
          ? 'unknown_field'
          : 'invalid_field',
      );
    }
    const segmentPath = t.route().replace('hls.m3u8', 'hls/segments/');
    for (const index of ['-1', '1.5', 'x', '9007199254740992']) {
      await error(
        await t.f.get(`${segmentPath}${index}.ts`, t.cookie),
        404,
        'not_found',
      );
    }
    await error(
      await t.f.get(
        `${segmentPath}0.ts?bitRateKbps=100&bitRateKbps=200`,
        t.cookie,
      ),
      400,
      'invalid_field',
    );
    assertEquals(t.counts().calls, before);
    await error(
      await t.f.get(`${segmentPath}999.ts`, t.bearer),
      404,
      'not_found',
    );
    // Missing source is a generic native preparation failure, never a path leak.
    const path = t.video.path;
    // Use an owned scanned file to exercise the real failure instead of a mock.
    const owned = await Deno.makeTempDir();
    try {
      await Deno.copyFile(path, `${owned}/lost.mp4`);
      await createLibraries(t.f.store).add('Lost', owned);
      await scanLibrary(t.f.store);
      const video = (await t.library.videos()).find((song) =>
        song.path.endsWith('/lost.mp4')
      )!;
      assert((await t.library.getVideoSnapshot(video.id)).detail);
      await Deno.remove(`${owned}/lost.mp4`);
      const failure = await error(
        await t.f.get(t.route(video.id), t.cookie),
        500,
        'internal_error',
      );
      assert(!JSON.stringify(failure).includes(owned));
    } finally {
      await Deno.remove(owned, { recursive: true });
    }
  } finally {
    await t.close();
  }
});

Deno.test('API HLS: shared bounded cache releases playlist views and segment EOF/cancel leases', async () => {
  const t = await setup();
  try {
    const url = new URL(t.route(), t.f.origin);
    const text = await t.vod(url, t.cookie);
    const segment = t.resolve(uris(text)[0], url);
    const paths = async () => {
      const names = [];
      for await (const entry of Deno.readDir(`${t.dir}/hls`)) {
        if (entry.isDirectory) names.push(entry.name);
      }
      return names.sort();
    };
    const original = await paths();
    await t.vod(url, t.bearer);
    assertEquals(await paths(), original, 'shared output across sessions');
    const received = await t.read(segment, t.bearer);
    await received.arrayBuffer();
    assertEquals(t.counts().views, 0);
    // Deno's HTTP buffer can eagerly drain tiny segments. Hold the actual
    // facade response here so EOF/cancel, rather than network speed, owns lease.
    const bag = {
      ...t.f.auth,
      cfg: t.f.cfg,
      state: t.f.state,
      library: t.library,
      media: t.media,
      publicAddress: createPublicAddress(t.f.state),
    };
    const found = (await findHats({ app: bag })).find((hat) =>
      hat.name === 'melofon'
    )!;
    const app = facade(
      await pathfinder({ roots: ['core/'], app: { ...bag, store: t.f.store } }),
      [await loadHat(found, bag)],
    );
    for (const cancel of [false, true]) {
      await t.f.state.set('media.hlsCacheMegabytes', '2048');
      await t.vod(url, t.cookie);
      const held = await app(
        new Request(segment, { headers: { Cookie: t.cookie } }),
      );
      assertEquals(held.status, 200);
      assertEquals(t.counts().views, 0, 'route already released its view');
      await t.f.state.set('media.hlsCacheMegabytes', '0');
      const other = await t.media.hls(t.video.path, `${t.dir}/hls`, {
        width: 158,
        height: 118,
      });
      assert(other);
      const final = await other.segment(other.segments.length - 1);
      assert(final);
      await final.cancel();
      await other.release();
      assertEquals(
        (await paths()).length,
        1,
        'only read lease pins original above budget',
      );
      if (cancel) await held.body!.cancel();
      else assert((await held.arrayBuffer()).byteLength > 0);
      assertEquals(await paths(), [], 'last read release permits eviction');
    }
  } finally {
    await t.close();
  }
});

Deno.test('API HLS: discovered stream indices select distinct decoded audio through master and segment links', async () => {
  const t = await setup();
  const music = await Deno.makeTempDir();
  try {
    await videoFixture(`${music}/choices.mkv`, 320, 180, 2, 25, 'h264');
    await createLibraries(t.f.store).add('Choices', music);
    await scanLibrary(t.f.store);
    const video = (await t.library.videos()).find((song) =>
      song.path.endsWith('choices.mkv')
    )!;
    await t.f.state.set('server.baseUrl', `${t.f.origin}/music`);
    const discovery = new URL(
      `/music/_melofon/api/v1/videos/${video.id}/playback`,
      t.f.origin,
    );
    const response = await t.read(discovery, t.cookie);
    assertEquals(response.status, 200);
    const playback = await response.json();
    assertEquals(
      playback.audioTracks.map((track: { index: number }) => track.index),
      [1, 2],
    );
    assertEquals(
      playback.audioTracks.map((track: { channels: number }) => track.channels),
      [1, 2],
    );
    for (const [ordinal, track] of playback.audioTracks.entries()) {
      for (const encode of [false, true]) {
        const parent = new URL(playback.hls, discovery);
        parent.searchParams.set('audioTrack', String(track.index));
        if (encode) {
          parent.searchParams.append('bitRateKbps', '100@160x90');
          parent.searchParams.append('bitRateKbps', '200@320x180');
        }
        const initial = await t.playlist(parent, t.cookie);
        const variant = encode ? t.resolve(uris(initial)[0], parent) : parent;
        assertEquals(
          variant.searchParams.get('audioTrack'),
          String(track.index),
        );
        const text = await t.vod(
          variant,
          t.bearer,
          encode ? undefined : initial,
        );
        let samples = 0;
        for (const uri of uris(text)) {
          const segment = t.resolve(uri, variant);
          assertEquals(
            segment.searchParams.get('audioTrack'),
            String(track.index),
          );
          const received = await t.read(segment, t.bearer);
          assertEquals(received.status, 200);
          await using input = await Demuxer.open(
            Buffer.from(await received.arrayBuffer()),
          );
          const audio = input.audio()!;
          assertEquals(audio.codecpar.codecId, AV_CODEC_ID_AAC);
          assertEquals(audio.codecpar.channelLayout.nbChannels, ordinal + 1);
          using decoder = await Decoder.create(audio);
          const consume = (
            frames: Awaited<ReturnType<Decoder['decodeAll']>>,
          ) => {
            for (const frame of frames) {
              assertEquals(frame.channelLayout.nbChannels, ordinal + 1);
              samples += frame.nbSamples;
              frame.free();
            }
          };
          for await (const packet of input.packets()) {
            if (!packet) continue;
            try {
              if (packet.streamIndex === audio.index) {
                consume(await decoder.decodeAll(packet));
              }
            } finally {
              packet.free();
            }
          }
          consume(await decoder.decodeAll(null));
        }
        assert(
          samples >= 48000 * 1.9 && samples <= 48000 * 2.2,
          String(samples),
        );
      }
    }
  } finally {
    await t.close();
    await Deno.remove(music, { recursive: true });
  }
});
