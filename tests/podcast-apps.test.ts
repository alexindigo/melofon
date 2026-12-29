import { assert, assertEquals } from '@std/assert';
import { podcastAppsFixture } from './helpers/podcast-apps.ts';

type WireEpisode = {
  id: string;
  bookmarkPosition?: number;
  played?: string;
  playCount?: number;
};
type EpisodeResponse = {
  podcasts: { channel: { episode: WireEpisode[] }[] };
  newestPodcasts: { episode: WireEpisode[] };
  podcastEpisode: WireEpisode;
};

for (const alias of [false, true]) {
  Deno.test(`podcast app bookmarks: ${alias ? 'old alias' : 'episode ID'} shares native place and reversible removal`, async () => {
    const t = await podcastAppsFixture();
    const id = t.episodes[0].id, appId = alias ? `stream-${id}` : id;
    try {
      assertEquals(
        (await t.rest('createBookmark', {
          id: appId,
          position: '300000',
          comment: 'not stored',
        })).status,
        'ok',
      );
      const saved = (await t.native(id)).progress;
      assertEquals(saved.positionMs, 300000);
      assertEquals(saved.isPlayed, false);
      const bookmarks = (await t.rest('getBookmarks')).bookmarks.bookmark;
      assertEquals(bookmarks.length, 1);
      assertEquals(bookmarks[0].position, 300000);
      assertEquals(bookmarks[0].entry.id, id);
      assertEquals(bookmarks[0].entry.bookmarkPosition, 300000);
      assertEquals(bookmarks[0].entry.artist, 'Show');
      assertEquals(bookmarks[0].comment, undefined);
      assertEquals(
        bookmarks[0].created,
        new Date(saved.changedAtMs).toISOString(),
      );
      assertEquals(bookmarks[0].changed, bookmarks[0].created);
      assertEquals(await t.f.store.bookmarks.list('bob'), []);
      await t.rest('deleteBookmark', { id: appId });
      const removed = (await t.native(id)).progress;
      assertEquals(removed.positionMs, 300000);
      assertEquals(removed.isPlayed, true);
      assertEquals((await t.rest('getBookmarks')).bookmarks.bookmark, []);
      assertEquals(await t.f.podcastProgress.resumePosition(t.bob.id, id), 0);
      const notifications = t.f.notifications.length;
      await t.rest('deleteBookmark', { id: appId });
      await t.rest('deleteBookmark', { id: t.episodes[1].id });
      assertEquals(t.f.notifications.length, notifications);
      assertEquals((await t.native(id)).progress, removed);
      assertEquals((await t.native(t.episodes[1].id)).progress, null);
      await t.write(id, { isPlayed: false });
      assertEquals(
        await t.f.podcastProgress.resumePosition(t.bob.id, id),
        300000,
      );
      assertEquals(
        (await t.rest('getBookmarks')).bookmarks.bookmark[0].position,
        300000,
      );
    } finally {
      await t.close();
    }
  });
}

Deno.test('podcast app projection: all episode reads and bookmarks are private, uncached and downloadable only', async () => {
  const t = await podcastAppsFixture(), id = t.episodes[0].id;
  try {
    const unstarted =
      (await t.rest('getNewestPodcasts')).newestPodcasts.episode;
    assertEquals(unstarted.length, t.episodes.length);
    assert(
      unstarted.every((row: WireEpisode) => row.bookmarkPosition === undefined),
    );
    await t.write(id, { positionMs: 42000 });
    for (const person of ['bob', 'carol', 'admin'] as const) {
      for (
        const [operation, params, select] of [
          [
            'getPodcasts',
            {},
            (r: EpisodeResponse) => r.podcasts.channel[0].episode,
          ],
          [
            'getNewestPodcasts',
            {},
            (r: EpisodeResponse) => r.newestPodcasts.episode,
          ],
          [
            'getPodcastEpisode',
            { id },
            (r: EpisodeResponse) => [r.podcastEpisode],
          ],
        ] as const
      ) {
        const response = await t.response(operation, params, person);
        assertEquals(
          response.headers.get('cache-control'),
          'private, no-store',
        );
        const rows = select((await response.json())['subsonic-response']);
        const row = rows.find((row: { id: string }) => row.id === id)!;
        assertEquals(
          row.bookmarkPosition,
          person === 'bob' ? 42000 : undefined,
        );
        assertEquals(row.played, undefined);
        assertEquals(row.playCount, undefined);
      }
      assertEquals(
        (await t.rest('getBookmarks', {}, person)).bookmarks.bookmark.length,
        person === 'bob' ? 1 : 0,
      );
    }
    await t.f.store.podcasts.finish(id, { status: 'deleted' });
    assertEquals((await t.rest('getBookmarks')).bookmarks.bookmark, []);
    assertEquals((await t.native(id)).progress.positionMs, 42000);
    await t.rest('createBookmark', { id, position: '80000' });
    assertEquals((await t.native(id)).progress.positionMs, 80000);
    await t.copy(id);
    assertEquals(
      (await t.rest('getBookmarks')).bookmarks.bookmark[0].position,
      80000,
    );
    await t.write(id, { positionMs: 1190000 });
    assertEquals((await t.rest('getBookmarks')).bookmarks.bookmark, []);
    assertEquals(
      (await t.rest('getPodcastEpisode', { id })).podcastEpisode
        .bookmarkPosition,
      undefined,
    );
    for (const op of ['createBookmark', 'deleteBookmark']) {
      assertEquals(
        (await t.rest(op, { id: 'episode-missing', position: '1000' })).error
          .code,
        70,
      );
    }
  } finally {
    await t.close();
  }
});

Deno.test('podcast app reports: starting, duplicate paused, ignore, unknown length and scrobbles', async () => {
  const t = await podcastAppsFixture(), id = t.episodes[0].id;
  const report = (state: string, positionMs: number, extra = {}) =>
    t.rest('reportPlayback', {
      mediaType: 'podcast',
      mediaId: id,
      state,
      positionMs: String(positionMs),
      ...extra,
    });
  try {
    assertEquals((await report('starting', 20000)).status, 'ok');
    assertEquals((await t.native(id)).progress, null);
    await report('playing', 20000);
    assertEquals(
      (await t.native(id)).progress,
      null,
      'starting participates in deduplication',
    );
    await report('playing', 30000);
    assertEquals((await t.native(id)).progress.positionMs, 30000);
    const own = (await t.native(id)).progress;
    const count = t.f.notifications.length;
    await report('paused', 30000);
    assertEquals((await t.native(id)).progress, own);
    assertEquals(t.f.notifications.length, count);
    await t.write(id, { positionMs: 40000 });
    await report('paused', 30000);
    assertEquals((await t.native(id)).progress.positionMs, 40000);
    await report('playing', 50000, { ignoreScrobble: 'true' });
    assertEquals((await t.native(id)).progress.positionMs, 40000);
    await report('stopped', 60000);
    assertEquals((await t.native(id)).progress.isPlayed, false);
    const unknown = t.episodes.find((e) => e.duration === null)!.id;
    await report('stopped', 900000, { mediaId: unknown });
    assertEquals((await t.native(unknown)).progress.isPlayed, false);
    for (const submission of ['true', 'false']) {
      await t.rest('scrobble', { id: `stream-${id}`, submission });
    }
    assertEquals((await t.native(id)).progress.positionMs, 60000);
    assertEquals((await t.rest('getNowPlaying')).nowPlaying.entry, []);
    assertEquals(
      (await t.f.store.listens.facts('bob', { songs: [id] })).songs[id]
        .playCount,
      0,
    );
    const events = t.f.notifications.length;
    await report('playing', 70000, { mediaId: `stream-${id}` });
    assertEquals((await t.native(id)).progress.positionMs, 70000);
    assertEquals(t.f.notifications.slice(events), [['podcast-progress']]);
    await report('paused', 70000);
    assertEquals(
      t.f.notifications.length,
      events + 1,
      'aliases share report memory',
    );
  } finally {
    await t.close();
  }
});

Deno.test('podcast app encodings: JSON, JSONP and XML have the same private episode place', async () => {
  const t = await podcastAppsFixture(), id = t.episodes[0].id;
  try {
    await t.f.state.set('opensubsonic.jsonp', 'on');
    for (const method of ['GET', 'POST']) {
      for (const f of ['json', 'jsonp', 'xml']) {
        for (
          const [operation, params] of [
            ['createBookmark', { id: `stream-${id}`, position: '25000' }],
            ['getPodcasts', {}],
            ['getNewestPodcasts', {}],
            ['getPodcastEpisode', { id: `stream-${id}` }],
            ['getBookmarks', {}],
            ['reportPlayback', {
              mediaType: 'podcast',
              mediaId: `stream-${id}`,
              positionMs: '27000',
              state: 'paused',
            }],
            ['deleteBookmark', { id: `stream-${id}` }],
          ] as const
        ) {
          const r = await t.response(
            operation,
            {
              ...params,
              f,
              callback: 'receive',
              c: `encoding-${method}-${f}`,
            },
            'bob',
            method,
          );
          assertEquals(r.status, 200);
          const text = await r.text();
          if (f === 'xml') assert(text.includes('status="ok"'), text);
          else {
            const json = f === 'jsonp'
              ? text.slice('receive('.length, -1)
              : text;
            assertEquals(JSON.parse(json)['subsonic-response'].status, 'ok');
          }
          if (operation.startsWith('get')) {
            assertEquals(r.headers.get('cache-control'), 'private, no-store');
            assert(
              text.includes(
                f === 'xml'
                  ? 'bookmarkPosition="25000"'
                  : '"bookmarkPosition":25000',
              ),
              text,
            );
          }
        }
        assertEquals((await t.native(id)).progress.positionMs, 27000);
        assertEquals((await t.native(id)).progress.isPlayed, true);
      }
    }
  } finally {
    await t.close();
  }
});
