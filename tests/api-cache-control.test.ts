import { assertEquals } from '@std/assert';
import { privateJsonCache } from '#melofon/api/05-cache-control.ts';
import { apiFixture } from './helpers/api.ts';

Deno.test('Native JSON cache defaults do not overwrite specific or non-JSON policies', () => {
  for (
    const [type, before, after] of [
      ['Application/JSON; charset=utf-8', null, 'private, no-store'],
      ['application/json', 'no-store', 'private, no-store'],
      ['application/json', 'private, no-cache', 'private, no-cache'],
      [
        'image/png',
        'private, max-age=31536000, immutable',
        'private, max-age=31536000, immutable',
      ],
      [null, null, null],
    ] as const
  ) {
    const headers = new Headers();
    if (type !== null) headers.set('content-type', type);
    if (before !== null) headers.set('cache-control', before);
    privateJsonCache({ headers });
    assertEquals(headers.get('cache-control'), after);
  }
});

Deno.test('API cache: sign-in and authenticated JSON are private and not stored', async () => {
  const f = await apiFixture({
    services: () =>
      Promise.resolve({
        players: {
          list: () => [{ id: 1, name: 'Home', isDefault: true }],
          get: () => ({ playerView: () => ({ state: 'stop' }) }),
        },
      }),
  });
  try {
    for (const mode of ['cookie', 'bearer'] as const) {
      const { response, credential } = await f.login(mode);
      assertEquals(response.headers.get('cache-control'), 'private, no-store');
      for (
        const path of ['/api/v1/me', '/api/v1/admin/users', '/api/v1/players']
      ) {
        const read = await f.get(path, credential);
        await read.body?.cancel();
        assertEquals(read.status, 200, path);
        assertEquals(
          read.headers.get('cache-control'),
          'private, no-store',
          path,
        );
      }
      const signOut = await f.json(
        '/api/v1/session',
        'DELETE',
        undefined,
        credential,
      );
      await signOut.body?.cancel();
      assertEquals(signOut.status, 204);
      assertEquals(signOut.headers.get('cache-control'), 'private, no-store');
    }
  } finally {
    await f.close();
  }
});
