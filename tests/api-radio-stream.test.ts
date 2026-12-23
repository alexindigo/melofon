import { assert, assertEquals } from '@std/assert';
import { apiFixture, error } from './helpers/api.ts';
import { httpRadio, icyBlock, type RadioReply } from './helpers/http-radio.ts';

const stations = '/api/v1/radio-stations';
const text = new TextEncoder();
const mp3 = await Deno.readFile(
  'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3',
);

function radioFixture() {
  const interrupted: string[] = [];
  const upstream = httpRadio((request, signal): RadioReply => {
    const path = new URL(request.url).pathname;
    const playlist = (mime: string, content: string) => ({
      headers: { 'content-type': mime },
      body: [text.encode(content)],
    });
    switch (path) {
      case '/radio.pls':
        return playlist('audio/x-scpls', '[playlist]\nFile1=/icy');
      case '/radio.m3u':
        return playlist('audio/x-mpegurl', '#EXTM3U\n/redirect');
      case '/redirect':
        return {
          statusLine: 'HTTP/1.1 302 Found',
          headers: { location: '/plain' },
        };
      case '/private.m3u':
        return playlist('audio/x-mpegurl', `#EXTM3U\n${privateUrl()}`);
      case '/private-redirect':
        return {
          statusLine: 'HTTP/1.1 302 Found',
          headers: { location: privateUrl() },
        };
      case '/hls':
        return playlist(
          'audio/mpeg',
          '#EXTM3U\n#EXT-X-TARGETDURATION:10\n/plain',
        );
      case '/html':
        return playlist('text/html', '<p>Not audio</p>');
      case '/icy':
        return {
          headers: { 'icy-metaint': String(mp3.length - 1) },
          body: [
            mp3.subarray(0, -1),
            icyBlock("StreamTitle='A title';"),
            mp3.subarray(-1),
          ],
        };
      case '/hold':
      case '/stall':
        return { body: hold() };
      default:
        return {
          headers: { 'content-length': String(mp3.length) },
          body: [mp3],
        };
    }
    async function* hold() {
      if (path === '/hold') yield mp3;
      if (!signal.aborted) {
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true });
        });
      }
      interrupted.push(path);
    }
  });
  function privateUrl() {
    return upstream.origin.replace('melofon.home', '127.0.0.1') + '/plain';
  }
  return { ...upstream, interrupted };
}

async function withRadio(
  run: (fixture: {
    f: Awaited<ReturnType<typeof apiFixture>>;
    upstream: ReturnType<typeof radioFixture>;
    credential: string;
    station(path: string): Promise<{ resource: string; stream: string }>;
  }) => Promise<void>,
) {
  const upstream = radioFixture();
  let f: Awaited<ReturnType<typeof apiFixture>> | undefined;
  try {
    const fixture = f = await apiFixture();
    const { credential } = await fixture.login();
    const station = async (path: string) => {
      const response = await fixture.json(stations, 'POST', {
        name: path,
        streamUrl: upstream.origin + path,
      }, credential);
      assertEquals(response.status, 201);
      const { radioStation } = await response.json();
      const resource = `${stations}/${radioStation.id}`;
      return { resource, stream: `${resource}/stream` };
    };
    await run({ f: fixture, upstream, credential, station });
  } finally {
    try {
      await upstream.close();
    } finally {
      await f?.close();
    }
  }
}

Deno.test('API radio relay: signed-in GET/HEAD, wrappers, redirects and audio-only bytes', () =>
  withRadio(async ({ f, upstream, credential, station }) => {
    const start = await station('/plain');
    await error(await f.get(start.stream), 401, 'unauthenticated');
    await error(
      await f.get(`${stations}/missing/stream`, credential),
      404,
      'not_found',
    );
    assertEquals(upstream.requests.length, 0);
    for (const path of ['/plain', '/radio.pls', '/radio.m3u']) {
      const { stream } = await station(path);
      const response = await f.get(stream, credential, { Range: 'bytes=0-3' });
      assertEquals(response.status, 200);
      assertEquals(response.headers.get('content-type'), 'audio/mpeg');
      assertEquals(response.headers.get('cache-control'), 'no-store');
      assertEquals(response.headers.get('x-content-type-options'), 'nosniff');
      assertEquals(response.headers.get('accept-ranges'), 'none');
      assertEquals(response.headers.get('content-length'), null);
      assertEquals(response.headers.get('icy-metaint'), null);
      assertEquals(new Uint8Array(await response.arrayBuffer()), mp3);
    }
    const head = await f.request(start.stream, {
      method: 'HEAD',
      headers: { Cookie: credential },
    });
    assertEquals(head.status, 200);
    assertEquals(head.headers.get('content-type'), 'audio/mpeg');
    assertEquals(head.body, null);
  }));

Deno.test('API radio relay: unavailable sources and LAN trust fail without relaying', () =>
  withRadio(async ({ f, upstream, credential, station }) => {
    for (const path of ['/hls', '/html', '/private.m3u', '/private-redirect']) {
      const { stream } = await station(path);
      await error(await f.get(stream, credential), 502, 'source_unavailable');
    }
    assertEquals(
      upstream.requests.map((request) => new URL(request.url).pathname),
      [
        '/hls',
        '/html',
        '/private.m3u',
        '/private-redirect',
      ],
    );
  }));

Deno.test('API radio relay: caps count opens and active bodies; every revocation releases upstream', () =>
  withRadio(async ({ f, upstream, credential, station }) => {
    const second = (await f.login()).credential;
    const third = (await f.login()).credential;
    await f.state.set('radio.relayMaxTotal', '3');
    const live = await station('/hold');
    const stalled = await station('/stall');
    const controller = new AbortController();
    const pending = f.request(stalled.stream, {
      headers: { Cookie: credential },
      signal: controller.signal,
    });
    void pending.catch(() => {});
    try {
      await waitFor(() => upstream.requests.length === 1);
      const a = await f.get(live.stream, credential);
      assertEquals(a.status, 200);
      await error(
        await f.get(live.stream, credential),
        429,
        'too_many_streams',
      );
      const b = await f.get(live.stream, second);
      assertEquals(b.status, 200);
      await error(await f.get(live.stream, third), 429, 'too_many_streams');
      assertEquals(upstream.requests.length, 3);

      controller.abort();
      await pending.catch(() => {});
      await waitFor(() => upstream.interrupted.includes('/stall'));
      await a.body!.cancel();
      await waitFor(() => upstream.interrupted.length === 2);
      assertEquals(
        (await f.json('/api/v1/session', 'DELETE', undefined, second)).status,
        204,
      );
      await waitFor(() => upstream.interrupted.length === 3);
      await b.body!.cancel().catch(() => {});

      const c = await f.get(live.stream, third);
      assertEquals(c.status, 200);
      assertEquals(
        (await f.json(live.resource, 'PATCH', { name: 'Renamed' }, credential))
          .status,
        200,
      );
      await waitFor(() => upstream.interrupted.length === 4);
      await c.body!.cancel().catch(() => {});
      const d = await f.get(live.stream, third);
      assertEquals(d.status, 200);
      assertEquals(
        (await f.json(live.resource, 'DELETE', undefined, credential)).status,
        204,
      );
      await waitFor(() => upstream.interrupted.length === 5);
      await d.body!.cancel().catch(() => {});
    } finally {
      controller.abort();
      await pending.catch(() => {});
    }
  }));

async function waitFor(check: () => boolean) {
  const end = performance.now() + 5000;
  while (!check()) {
    assert(
      performance.now() < end,
      'radio fixture did not observe the request or close',
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
