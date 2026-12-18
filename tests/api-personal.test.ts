import {
  assert,
  assertEquals,
  assertNotEquals,
  assertThrows,
} from '@std/assert';
import { personalPayload, ratingValue } from '../layers/melofon/personal.ts';
import { personalFilter } from '../layers/melofon/browse.ts';
import { createAnnotation } from '../src/annotation.ts';
import { error, unixMs } from './helpers/api.ts';
import { browseFixture } from './helpers/browse.ts';

const empty = {
  isStarred: false,
  starredAtMs: null,
  rating: null,
  playCount: 0,
  lastPlayedAtMs: null,
};

Deno.test('native personal facts and filter inputs project the API types', () => {
  assertEquals(personalPayload(), empty);
  assertEquals(
    personalPayload({ starredAtMs: 0, rating: 3 }, {
      playCount: 2,
      lastPlayedMs: 1234,
    }),
    {
      isStarred: true,
      starredAtMs: 0,
      rating: 3,
      playCount: 2,
      lastPlayedAtMs: 1234,
    },
  );
  assertEquals(personalFilter(new URLSearchParams(), 'user-id'), undefined);
  assertEquals(
    personalFilter(
      new URLSearchParams('isStarred=false&minRating=4'),
      'user-id',
    ),
    {
      userId: 'user-id',
      isStarred: false,
      minRating: 4,
    },
  );
  for (const value of [null, 1, 5]) assertEquals(ratingValue(value), value);
  for (const value of [undefined, '3', 0, 6, 2.5]) {
    assertThrows(() => ratingValue(value));
  }
});

async function ok(response: Response) {
  assertEquals(response.status, 200, await response.clone().text());
  return await response.json();
}

Deno.test('native stars and ratings round trip for each kind and invalidate the caller catalog', async () => {
  const f = await browseFixture();
  try {
    const owner = (await f.login('bearer')).credential;
    const listener =
      (await f.login('cookie', 'listener', 'password-listener')).credential;
    const song = f.songs.find((row) => row.title === 'Tagged Song')!;
    const cases = [
      ['songs', 'song', song.id],
      ['albums', 'album', song.albumId!],
      ['artists', 'artist', song.artistId!],
    ] as const;
    for (const [plural, singular, id] of cases) {
      const collection = `/api/v1/${plural}`;
      const detail = `${collection}/${id}`;
      assertEquals(
        (await ok(await f.get(detail, owner)))[singular].personal,
        empty,
      );

      const initial = await f.get(collection, owner);
      const tag = initial.headers.get('etag')!;
      assertEquals(initial.headers.get('vary'), 'Cookie, Authorization');
      await initial.body?.cancel();
      const other = await f.get(collection, listener, { 'If-None-Match': tag });
      assertNotEquals(other.headers.get('etag'), tag);
      const listenerTag = other.headers.get('etag')!;
      await ok(other);

      const missing = id + 'no-such-id';
      await error(
        await f.json(`${collection}/${missing}/star`, 'PUT', {}, owner),
        404,
        'not_found',
      );
      await error(
        await f.json(`${detail}/star`, 'PUT', { unknown: true }, owner),
        400,
        'unknown_field',
        'unknown',
      );
      await error(
        await f.json(`${detail}/rating`, 'PUT', {}, owner),
        400,
        'invalid_field',
        'rating',
      );
      await error(
        await f.json(`${detail}/rating`, 'PUT', { rating: 1.5 }, owner),
        400,
        'invalid_field',
        'rating',
      );
      await error(
        await f.get(`${collection}?isStarred=1`, owner),
        400,
        'invalid_field',
        'isStarred',
      );
      await error(
        await f.get(`${collection}?minRating=0`, owner),
        400,
        'invalid_field',
        'minRating',
      );

      const starred = await f.request(`${detail}/star`, {
        method: 'PUT',
        headers: { Authorization: `Bearer ${owner}` },
      });
      assertEquals(starred.headers.get('cache-control'), 'private, no-store');
      const { personal } = await ok(starred);
      unixMs(personal.starredAtMs);
      assertEquals(personal, {
        ...empty,
        isStarred: true,
        starredAtMs: personal.starredAtMs,
      });
      const refreshed = await f.get(collection, owner, {
        'If-None-Match': tag,
      });
      const starredTag = refreshed.headers.get('etag')!;
      assertNotEquals(starredTag, tag);
      assertEquals(
        (await ok(refreshed))[plural].find((row: { id: string }) =>
          row.id === id
        ).personal,
        personal,
      );
      const rated = await ok(
        await f.json(`${detail}/rating`, 'PUT', { rating: 4 }, owner),
      );
      assertEquals(rated.personal, { ...personal, rating: 4 });
      const refreshedRating = await f.get(collection, owner, {
        'If-None-Match': starredTag,
      });
      assertEquals(refreshedRating.status, 200);
      assertNotEquals(refreshedRating.headers.get('etag'), starredTag);
      assertEquals(
        (await ok(refreshedRating))[plural].find((row: { id: string }) =>
          row.id === id
        ).personal.rating,
        4,
      );
      assertEquals(
        (await f.get(collection, listener, { 'If-None-Match': listenerTag }))
          .status,
        304,
      );
      assertEquals(
        (await ok(await f.get(detail, listener)))[singular].personal,
        empty,
      );
      const filtered =
        `${collection}?isStarred=true&minRating=4&index=true&limit=1`;
      const page = await ok(await f.get(filtered, owner));
      assertEquals(page.total, 1);
      assertEquals(page[plural].map((row: { id: string }) => row.id), [id]);
      assertEquals(page.index.map((row: { count: number }) => row.count), [1]);
      assertEquals(
        (await ok(await f.get(`${filtered}&offset=1`, owner)))[plural],
        [],
      );
      assertEquals((await ok(await f.get(filtered, listener))).total, 0);
      assert(
        !(await ok(await f.get(`${collection}?isStarred=false`, owner)))[plural]
          .some((row: { id: string }) => row.id === id),
      );
      assertEquals(
        (await ok(
          await f.json(`${detail}/rating`, 'PUT', { rating: null }, owner),
        )).personal.rating,
        null,
      );
      const unstar = await f.json(`${detail}/star`, 'DELETE', undefined, owner);
      assertEquals(unstar.status, 204);
      assertEquals(await unstar.text(), '');
      assertEquals(
        (await ok(await f.get(detail, owner)))[singular].personal,
        empty,
      );
    }
    await error(
      await f.json(`/api/v1/albums/${song.id}/star`, 'PUT', {}, owner),
      404,
      'not_found',
    );
    await error(
      await f.json(
        '/api/v1/artists/unknown/rating',
        'PUT',
        { rating: 3 },
        owner,
      ),
      404,
      'not_found',
    );
  } finally {
    await f.close();
  }
});

Deno.test('native personal facts and ETags reflect existing shared annotations and listens', async () => {
  const f = await browseFixture();
  try {
    const { credential } = await f.login('bearer');
    const song = f.songs.find((row) => row.title === 'Tagged Song')!;
    const page = '/api/v1/songs?offset=100';
    const initial = await f.get(page, credential);
    const originalTag = initial.headers.get('etag')!;
    await initial.body?.cancel();
    const legacy = createAnnotation(f.store);
    assert(await legacy.star('admin', song.id));
    assert(await legacy.setRating('admin', song.id, 5));
    assert(
      await f.store.listens.record('admin', song.id, {
        source: 'test',
        playedAtMs: 9876,
      }),
    );
    // The revision covers writes even when the requested page has no rows.
    const refreshed = await f.get(page, credential, {
      'If-None-Match': originalTag,
    });
    assertNotEquals(refreshed.headers.get('etag'), originalTag);
    assertEquals((await ok(refreshed)).songs, []);
    const { album } = await ok(
      await f.get(`/api/v1/albums/${song.albumId}`, credential),
    );
    assertEquals(album.personal, {
      ...empty,
      playCount: 1,
      lastPlayedAtMs: 9876,
    });
    const personal = album.songs.find((row: { id: string }) =>
      row.id === song.id
    ).personal;
    unixMs(personal.starredAtMs);
    assertEquals(personal, {
      ...empty,
      isStarred: true,
      starredAtMs: personal.starredAtMs,
      rating: 5,
      playCount: 1,
      lastPlayedAtMs: 9876,
    });
  } finally {
    await f.close();
  }
});
