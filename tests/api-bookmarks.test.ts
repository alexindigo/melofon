import { assert, assertEquals, assertThrows } from '@std/assert';
import { bookmarkInput } from '../layers/melofon/bookmarks.ts';
import { error, unixMs } from './helpers/api.ts';
import { browseFixture } from './helpers/browse.ts';

const path = '/api/v1/me/bookmarks';

Deno.test('bookmark input accepts a safe position and nullable comment', () => {
  assertEquals(bookmarkInput({ positionMs: 0 }), {
    positionMs: 0,
    comment: null,
  });
  assertEquals(
    bookmarkInput({ positionMs: Number.MAX_SAFE_INTEGER, comment: '' }),
    {
      positionMs: Number.MAX_SAFE_INTEGER,
      comment: '',
    },
  );
  for (const positionMs of [undefined, -1, 1.1, '1', 2 ** 53]) {
    assertThrows(() => bookmarkInput({ positionMs }));
  }
  assertThrows(() => bookmarkInput({ positionMs: 0, comment: 2 }));
});

async function ok(response: Response) {
  assertEquals(response.status, 200, await response.clone().text());
  assertEquals(response.headers.get('cache-control'), 'private, no-store');
  assertEquals(response.headers.get('etag'), null);
  return await response.json();
}

Deno.test('native bookmarks page only visible songs and round-trip per account', async () => {
  const f = await browseFixture();
  try {
    const other = (await f.login('bearer')).credential;
    const owner =
      (await f.login('cookie', 'listener', 'password-listener')).credential;
    const [first, second] = f.songs;
    const url = `${path}/${first.id}`;
    const unknown = `${path}/unavailable-song`;
    await error(await f.get(path), 401, 'unauthenticated');
    await error(
      await f.json(url, 'PUT', { positionMs: 1 }, owner, 'http://foreign.home'),
      403,
      'origin',
    );
    await error(
      await f.get(`${path}?username=admin`, owner),
      400,
      'unknown_field',
      'username',
    );
    await error(
      await f.get(`${path}?limit=0`, owner),
      400,
      'invalid_field',
      'limit',
    );
    await error(
      await f.json(url, 'PUT', { positionMs: -1 }, owner),
      400,
      'invalid_field',
      'positionMs',
    );
    await error(
      await f.json(url, 'PUT', { positionMs: 0, comment: 1 }, owner),
      400,
      'invalid_field',
      'comment',
    );
    await error(
      await f.json(unknown, 'PUT', { positionMs: 0 }, owner),
      404,
      'not_found',
    );
    const { bookmark: created } = await ok(
      await f.json(
        url,
        'PUT',
        { positionMs: 17, comment: 'Resume here' },
        owner,
      ),
    );
    const detail = await f.get(`/api/v1/songs/${first.id}`, owner);
    assertEquals(detail.status, 200);
    const { song } = await detail.json();
    assertEquals(created.song, song);
    assertEquals(created.songId, first.id);
    assertEquals(created.positionMs, 17);
    assertEquals(created.comment, 'Resume here');
    unixMs(created.createdAtMs);
    assertEquals(created.updatedAtMs, created.createdAtMs);
    assertEquals((await ok(await f.get(path, other))).total, 0);
    await error(
      await f.json(url, 'DELETE', undefined, other),
      404,
      'not_found',
    );
    const { bookmark: updated } = await ok(
      await f.json(url, 'PUT', { positionMs: 0, comment: null }, owner),
    );
    assertEquals(updated.positionMs, 0);
    assertEquals(updated.comment, null);
    assertEquals(updated.createdAtMs, created.createdAtMs);
    assert(updated.updatedAtMs >= created.updatedAtMs);
    const { bookmark: next } = await ok(
      await f.json(`${path}/${second.id}`, 'PUT', { positionMs: 9 }, owner),
    );
    assertEquals(next.comment, null);
    // Kept across scans: a bookmark with no current catalog row is not paged.
    await f.store.bookmarks.set('listener', 'unavailable-song', 41);
    assertEquals(await ok(await f.get(`${path}?limit=1`, owner)), {
      bookmarks: [next],
      offset: 0,
      limit: 1,
      total: 2,
    });
    assertEquals(await ok(await f.get(`${path}?offset=1&limit=1`, owner)), {
      bookmarks: [updated],
      offset: 1,
      limit: 1,
      total: 2,
    });
    assertEquals(await ok(await f.get(`${path}?offset=9&limit=1`, owner)), {
      bookmarks: [],
      offset: 9,
      limit: 1,
      total: 2,
    });
    await ok(await f.json(url, 'PUT', { positionMs: 117 }, other));
    const removed = await f.json(url, 'DELETE', undefined, owner);
    assertEquals(removed.status, 204);
    assertEquals(removed.headers.get('cache-control'), 'private, no-store');
    assertEquals(await removed.text(), '');
    await error(
      await f.json(url, 'DELETE', undefined, owner),
      404,
      'not_found',
    );
    assertEquals((await ok(await f.get(path, owner))).bookmarks, [next]);
    assertEquals(
      (await ok(await f.get(path, other))).bookmarks[0].positionMs,
      117,
    );
  } finally {
    await f.close();
  }
});
