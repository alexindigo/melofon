import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import { createApiClient } from '../web/src/client/api.ts';
import { createRadio, stationFields } from '../web/src/client/radio.ts';
import type { Me, RadioStation, Server } from '../web/src/protocol/types.ts';
import { playbackFixture, settled } from './helpers/web-playback.ts';

const path = '/radio-stations';
const base = 'http://melofon.home/music/';
const signal = () => new AbortController().signal;
const fields = {
  name: ' Late FM ',
  streamUrl: 'https://radio.example/listen',
  homePageUrl: '  ',
};
const station: RadioStation = {
  ...stationFields(fields),
  id: 'id /#',
  createdAtMs: 1,
  updatedAtMs: 2,
  artwork: {
    url: '../artwork/station',
    version: '1',
    width: 32,
    height: 32,
    dominantColor: null,
    thumbHash: null,
  },
};

Deno.test('Web radio validates the name and both absolute HTTP(S) URLs, and clears the website with null', () => {
  assertEquals(stationFields(fields), {
    name: 'Late FM',
    streamUrl: fields.streamUrl,
    homePageUrl: null,
  });
  assertThrows(
    () => stationFields({ ...fields, name: ' ' }),
    Error,
    'station name',
  );
  for (
    const invalid of [
      '/relative',
      'ftp://example.org',
      'javascript:test',
      'https://user@example.org',
    ]
  ) {
    assertThrows(
      () => stationFields({ ...fields, streamUrl: invalid }),
      Error,
      'stream URL',
    );
    assertThrows(
      () => stationFields({ ...fields, homePageUrl: invalid }),
      Error,
      'website URL',
    );
  }
});

Deno.test('Web radio pages and revalidates station reads; only the write feature gates member mutations', async () => {
  const f = playbackFixture();
  let features: string[] = [];
  const radio = createRadio({
    ...f,
    account: () => ({ id: 'user', role: 'user' } as Me),
    server: () => ({ api: { features } } as Server),
  });
  const page = radio.open();
  const payload = { radioStations: [station], total: 1, offset: 0 };
  const firstPage = `${path}?offset=0`;
  f.take(firstPage).reply(payload);
  // The fixture reply flows through the collection reader and pager window
  // before the resource commits it; a single microtask is not that boundary.
  await new Promise((resolve) => setTimeout(resolve, 0));
  assertEquals(page.state.data?.items.map((item) => item.id), [station.id]);
  await assertRejects(
    () => radio.create(fields, signal()),
    Error,
    'unavailable',
  );
  assertEquals(f.calls.length, 0);
  features = ['radio-write'];
  const create = radio.create(fields, signal());
  const post = f.take(path, 'POST');
  assertEquals(post.options.body, stationFields(fields));
  post.reply({ radioStation: station });
  await settled();
  f.take(firstPage).reply(payload);
  await create;
  const detailPath = `${path}/${encodeURIComponent(station.id)}`;
  const read = radio.detail(station.id, signal());
  f.take(detailPath).reply({ radioStation: station });
  assertEquals((await read).artwork?.url, `${base}api/v1/artwork/station`);
  f.change({ 'radio-stations': { ids: '*', aspects: [] } });
  const old = f.take(firstPage);
  f.api.advanceGeneration();
  radio.reset();
  assert(old.options.signal?.aborted);
  old.reply(payload);
  await settled();
  assertEquals(page.state.data, null);
  page.dispose();
});

Deno.test('Web radio artwork upload sends the original bytes through the fenced native API client', async () => {
  const { events } = playbackFixture();
  const image = new Blob([Uint8Array.of(1, 2, 3)], { type: 'image/png' });
  const api = createApiClient({
    baseUri: base,
    onUnauthorized: () => {},
    fetch(url, init) {
      assertEquals(
        url,
        `${base}api/v1${path}/${encodeURIComponent(station.id)}/artwork`,
      );
      assertEquals(init.method, 'PUT');
      assertEquals(init.credentials, 'same-origin');
      assertEquals(init.body, image);
      assertEquals(new Headers(init.headers).has('Content-Type'), false);
      return Promise.resolve(Response.json({ artwork: null }));
    },
  });
  const radio = createRadio({
    api,
    events,
    account: () => ({} as Me),
    server: () => ({ api: { features: ['radio-write'] } } as Server),
  });
  await radio.uploadArtwork(station.id, image, signal());
});

for (const baseUri of ['http://melofon.home/', base]) {
  Deno.test(`Web radio probes the discovered same-origin relay at ${baseUri}`, async () => {
    const { events } = playbackFixture();
    const url = `${baseUri}api/v1${path}/${
      encodeURIComponent(station.id)
    }/stream`;
    let features: string[] = [];
    const probes: string[] = [];
    const api = createApiClient({
      baseUri,
      onUnauthorized() {},
      fetch(request, init) {
        probes.push(request);
        assertEquals(init.method, 'HEAD');
        assertEquals(init.credentials, 'same-origin');
        return Promise.resolve(
          probes.length === 1
            ? new Response(null, { headers: { 'Content-Type': 'audio/mpeg' } })
            : new Response(null, { status: 502 }),
        );
      },
    });
    const radio = createRadio({
      api,
      events,
      account: () => ({} as Me),
      server: () => ({ api: { features } } as Server),
    });
    const unsupported = "This station can't play in the browser.";
    await assertRejects(
      () => radio.stream(station.id, signal()),
      Error,
      unsupported,
    );
    assertEquals(probes, []);
    features = ['radio-stream'];
    assertEquals(await radio.stream(station.id, signal()), {
      url,
      contentType: 'audio/mpeg',
    });
    await assertRejects(
      () => radio.stream(station.id, signal()),
      Error,
      unsupported,
    );
    assertEquals(probes, [url, url]);
  });
}
