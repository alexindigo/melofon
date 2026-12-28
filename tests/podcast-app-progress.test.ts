import { assert, assertEquals, assertRejects } from '@std/assert';
import { podcastAppsFixture } from './helpers/podcast-apps.ts';
import { createLibrary } from '../src/library.ts';

Deno.test('app deletion is a conditional shared-lane write after an accepted pending place', async () => {
  const t = await podcastAppsFixture(), id = t.episodes[0].id;
  const release = Promise.withResolvers<void>(),
    entered = Promise.withResolvers<void>();
  const changes: string[] = [];
  const progress = t.f.podcastProgress;
  const unsubscribe = progress.subscribe(({ episodeId }) =>
    changes.push(episodeId)
  );
  const set = t.f.store.podcastProgress.set;
  t.f.store.podcastProgress.set = async function heldWrite(...args) {
    entered.resolve();
    await release.promise;
    return await set(...args);
  };
  let pending: Promise<unknown> | undefined,
    deletion: Promise<unknown> | undefined;
  try {
    pending = progress.patch(t.bob.id, id, { positionMs: 345000 });
    await entered.promise;
    deletion = progress.markPlayed(t.bob.id, id);
    assertEquals(await progress.resumePosition(t.bob.id, id), 0);
    release.resolve();
    await Promise.all([pending, deletion]);
    const row = await progress.get(t.bob.id, id);
    assertEquals([row?.positionMs, row?.isPlayed], [345000, true]);
    assertEquals(changes, [id, id]);
    const events = t.f.notifications.length;
    await progress.markPlayed(t.bob.id, id);
    await progress.markPlayed(t.bob.id, t.episodes[1].id);
    assertEquals(changes, [id, id]);
    assertEquals(t.f.notifications.length, events);
    assertEquals(await progress.get(t.bob.id, id), row);
    await progress.patch(t.bob.id, id, { isPlayed: false });
    assertEquals((await progress.started(t.bob.id)).map((r) => r.episodeId), [
      id,
    ]);
    assertEquals(await progress.started(t.carol.id), []);
  } finally {
    release.resolve();
    await Promise.all([pending, deletion]);
    unsubscribe();
    await t.close();
  }
});

for (const firstFails of [false, true]) {
  Deno.test(`overlapping played receipts retain durable bookmark deletion after first failure=${firstFails}`, async () => {
    const t = await podcastAppsFixture(), id = t.episodes[0].id;
    const progress = t.f.podcastProgress;
    const release = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>();
    const receipts: Promise<
      { row: Awaited<ReturnType<typeof progress.markPlayed>> } | {
        error: unknown;
      }
    >[] = [];
    function mark() {
      return progress.markPlayed(t.bob.id, id).then(
        (row) => ({ row }),
        (error: unknown) => ({ error }),
      );
    }
    try {
      await progress.patch(t.bob.id, id, { positionMs: 345000 });
      const notifications = t.f.notifications.length;
      const set = t.f.store.podcastProgress.set;
      let writes = 0;
      t.f.store.podcastProgress.set = async function heldPlayedWrite(...args) {
        writes++;
        if (writes === 1) {
          entered.resolve();
          await release.promise;
          if (firstFails) throw new Error('first played write failed');
        }
        return await set(...args);
      };
      receipts.push(mark());
      await entered.promise;
      receipts.push(mark());
      assertEquals(await progress.resumePosition(t.bob.id, id), 0);
      assertEquals(writes, 1);
      assertEquals(
        (await t.rest('getBookmarks')).bookmarks.bookmark[0].position,
        345000,
        'uncommitted flags do not remove durable app bookmarks',
      );
      release.resolve();
      const [first, second] = await Promise.all(receipts);
      const durable = await progress.get(t.bob.id, id);
      if (firstFails) {
        assert('error' in first && first.error instanceof Error);
        assertEquals(first.error.message, 'first played write failed');
      } else {
        assertEquals(first, { row: durable });
      }
      assertEquals(second, { row: durable });
      assertEquals([durable?.positionMs, durable?.isPlayed], [345000, true]);
      assertEquals((await t.native(id)).progress, durable);
      assertEquals((await t.rest('getBookmarks')).bookmarks.bookmark, []);
      assertEquals(writes, firstFails ? 2 : 1);
      assertEquals(t.f.notifications.length, notifications + 1);
    } finally {
      release.resolve();
      await Promise.all(receipts);
      await t.close();
    }
  });
}

Deno.test('old hidden episode bookmarks are neither imported, returned nor removed', async () => {
  const t = await podcastAppsFixture(), id = t.episodes[0].id;
  try {
    for (const track of [id, `stream-${id}`]) {
      await t.f.store.bookmarks.set('bob', track, 123000, 'old hidden comment');
    }
    const old = await t.f.store.bookmarks.list('bob');
    assertEquals((await t.rest('getBookmarks')).bookmarks.bookmark, []);
    assertEquals((await t.native(id)).progress, null);
    await t.rest('createBookmark', { id, position: '345000' });
    assertEquals(
      (await t.rest('getBookmarks')).bookmarks.bookmark[0].position,
      345000,
    );
    await t.rest('deleteBookmark', { id: `stream-${id}` });
    assertEquals((await t.rest('getBookmarks')).bookmarks.bookmark, []);
    assertEquals(await t.f.store.bookmarks.list('bob'), old);
    await t.f.podcastProgress.close();
    await assertRejects(
      () => t.f.podcastProgress.started(t.bob.id),
      Error,
      'closed',
    );
    await assertRejects(
      () => t.f.podcastProgress.markPlayed(t.bob.id, id),
      Error,
      'closed',
    );
  } finally {
    await t.close();
  }
});

Deno.test('episode app operations leave song bookmark, report, scrobble and saved-queue bytes unchanged', async () => {
  const t = await podcastAppsFixture(), id = t.episodes[0].id;
  try {
    const [song] = await createLibrary(t.f.store).listSongs({
      offset: 0,
      size: 1,
    });
    await t.rest('createBookmark', {
      id: song.id,
      position: '1234.75',
      comment: 'Song comment',
    });
    await t.rest('savePlayQueue', {
      id: song.id,
      current: song.id,
      position: '1234.75',
    });
    await t.rest('scrobble', {
      id: song.id,
      submission: 'true',
      time: '1700000000000',
    });
    await t.rest('reportPlayback', {
      mediaType: 'song',
      mediaId: song.id,
      state: 'paused',
      positionMs: '1234',
    });
    const calls = ['getBookmarks', 'getPlayQueue', 'getSong'];
    const before = await Promise.all(
      calls.map(async (operation) =>
        await (await t.response(operation, { id: song.id })).text()
      ),
    );
    const reports = await t.f.store.nowPlaying.list();
    await t.rest('createBookmark', { id: `stream-${id}`, position: '345000' });
    await t.rest('reportPlayback', {
      mediaType: 'podcast',
      mediaId: id,
      state: 'playing',
      positionMs: '456000',
    });
    for (const submission of ['true', 'false']) {
      await t.rest('scrobble', { id, submission });
    }
    await t.rest('deleteBookmark', { id });
    const after = await Promise.all(
      calls.map(async (operation) =>
        await (await t.response(operation, { id: song.id })).text()
      ),
    );
    assertEquals(after, before, 'complete UTF-8 JSON response bodies');
    assertEquals(await t.f.store.nowPlaying.list(), reports);
  } finally {
    await t.close();
  }
});

Deno.test('episode bookmark positions reject rounded fractions, unsafe integers and underflow', async () => {
  const t = await podcastAppsFixture(), id = t.episodes[0].id;
  try {
    await t.rest('createBookmark', { id, position: '300000' });
    const before = (await t.native(id)).progress;
    for (
      const position of [
        '1.0000000000000001',
        '1e-400',
        '9007199254740993',
        '1.25',
      ]
    ) {
      assertEquals(
        (await t.rest('createBookmark', { id, position })).error.code,
        10,
      );
      assertEquals((await t.native(id)).progress, before);
    }
    await t.rest('createBookmark', { id, position: '300000e-3' });
    assertEquals((await t.native(id)).progress.positionMs, 300);
    assertEquals(
      (await t.rest('getBookmarks')).bookmarks.bookmark[0].position,
      300,
    );
  } finally {
    await t.close();
  }
});
