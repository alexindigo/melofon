import { assertEquals } from '@std/assert';
import { apiFixture, error } from './helpers/api.ts';
import { suggestCleanup } from '../src/cleanup-session.ts';
import { createLibrary } from '../src/library.ts';

const tags = {
  title: [' Artist - Song '],
  artists: ['Artist'],
  album: null,
  albumArtists: null,
  genre: null,
  trackNumber: null,
};

Deno.test('cleanup suggestions API: either role, ordered private results, no files/store/events', async () => {
  let calls = 0;
  const f = await apiFixture({
    services: () =>
      Promise.resolve({
        cleanupFiles: {
          suggestions(input: unknown) {
            calls++;
            return suggestCleanup(input);
          },
        },
      }),
  });
  try {
    const admin = (await f.login('bearer')).credential;
    await f.auth.users.create(f.admin.id, {
      username: 'reader',
      password: 'password-reader',
      role: 'user',
    });
    const reader = (await f.login('bearer', 'reader', 'password-reader'))
      .credential;
    const path = '/api/v1/cleanup/suggestions';
    const input = {
      songs: [
        { ref: 'private-ref', fileName: 'Private name.mp3', tags },
        {
          ref: 'private-ref',
          fileName: '_.mp3',
          tags: { ...tags, title: null },
        },
      ],
    };
    const before = await f.store.catalog.scanFilesSnapshot();
    const files = [...Deno.readDirSync(f.dir)].map((e) => e.name).sort();
    const events = f.notifications.length;
    await error(await f.json(path, 'POST', input), 401, 'unauthenticated');
    await error(
      await f.json(path, 'POST', input, admin, 'http://elsewhere.test'),
      403,
      'origin',
    );
    assertEquals(calls, 0);
    for (const key of [admin, reader]) {
      const response = await f.json(path, 'POST', input, key);
      assertEquals(response.status, 200, await response.clone().text());
      assertEquals(response.headers.get('cache-control'), 'private, no-store');
      assertEquals(await response.json(), suggestCleanup(input));
    }
    assertEquals(await f.store.catalog.scanFilesSnapshot(), before);
    assertEquals([...Deno.readDirSync(f.dir)].map((e) => e.name).sort(), files);
    assertEquals(f.notifications.length, events);
    assertEquals(
      await createLibrary(f.store).getSong('private-ref'),
      null,
    );
    await error(
      await f.json(
        path,
        'POST',
        { songs: [input.songs[0]], secret: 1 },
        reader,
      ),
      400,
      'unknown_field',
      'body',
    );
    for (
      const [body, type, code, status] of [
        ['{', 'application/json', 'not_json', 400],
        ['{}', 'text/plain', 'unsupported_media_type', 415],
      ] as const
    ) {
      await error(
        await f.request(path, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${reader}`,
            Origin: f.origin,
            'Content-Type': type,
          },
          body,
        }),
        status,
        code,
      );
    }
    await f.state.set('melofon.jsonMaxBytes', '32');
    await error(
      await f.request(path, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${reader}`,
          Origin: f.origin,
          'Content-Type': 'application/json',
        },
        body: new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(JSON.stringify(input)));
            controller.close();
          },
        }),
      }),
      413,
      'too_large',
    );
  } finally {
    await f.close();
  }
});
