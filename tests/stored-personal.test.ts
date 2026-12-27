import { assert, assertEquals } from '@std/assert';
import { situations, storedSongs } from './helpers/stored-songs.ts';

for (const situation of situations) {
  Deno.test(`hidden favorites and finished plays survive: ${situation}`, async (t) => {
    await using f = await storedSongs();
    const { hidden } = f.id;
    await f.hide(situation);
    const playedAt = Date.now() - 60000;
    await f.s.rest('bob', 'star', [['id', hidden]]);
    await f.s.rest('bob', 'scrobble', [['id', hidden], [
      'time',
      String(playedAt),
    ]]);
    await t.step(
      'native favorite accepts the retained song identity',
      async () => {
        assertEquals(
          (await f.s.raw('PUT', `/songs/${hidden}/star`, {})).status,
          200,
        );
      },
    );
    await t.step(
      'native reports at four minutes store a finish, not just a success',
      async () => {
        for (const [sequence, state] of ['playing', 'stopped'].entries()) {
          assertEquals(
            (await f.s.raw('POST', '/me/playback', {
              songId: hidden,
              run: 1,
              sequence,
              state,
              positionMs: 240000,
            })).status,
            200,
          );
        }
        assertEquals(
          (await f.s.raw('POST', '/me/playback', {
            songId: hidden,
            run: 1,
            sequence: 2,
            state: 'stopped',
            positionMs: 240000,
          })).status,
          409,
        );
      },
    );
    const invisible = situation !== 'library unavailable';
    await t.step(
      'OpenSubsonic now-playing notices retain their successful answer when no hidden length is known',
      async () => {
        const short = await f.s.rest('bob', 'scrobble', [
          ['id', hidden],
          ['submission', 'false'],
          ['position', '0'],
        ]);
        assertEquals(short.status, 'ok');
      },
    );
    await t.step(
      'OpenSubsonic reportPlayback retains error 70 for an unreportable hidden song',
      async () => {
        const short = await f.s.rest('bob', 'reportPlayback', [
          ['mediaId', hidden],
          ['mediaType', 'song'],
          ['positionMs', '0'],
          ['state', 'playing'],
        ]);
        assertEquals(short.status, invisible ? 'failed' : 'ok');
        if (invisible) {
          assertEquals(short.error, { code: 70, message: 'Media not found' });
        }
        assertEquals(
          (await f.s.rest('bob', 'scrobble', [
            ['id', hidden],
            ['submission', 'false'],
            ['position', '240'],
          ])).status,
          'ok',
        );
      },
    );
    // No length in this login: no invented threshold, no successful dropped play.
    assertEquals(
      (await f.s.raw('POST', '/me/playback', {
        songId: hidden,
        run: 2,
        sequence: 0,
        state: 'playing',
        positionMs: 0,
      }, 'other')).status,
      invisible ? 404 : 200,
    );
    // Unknown ids and rating/bookmark eligibility keep their old answers.
    assertEquals(
      (await f.s.raw('PUT', '/songs/never-known/star', {})).status,
      404,
    );
    assertEquals(
      (await f.s.raw('POST', '/me/playback', {
        songId: 'never-known',
        run: 3,
        sequence: 0,
        state: 'playing',
        positionMs: 240000,
      })).status,
      404,
    );
    assertEquals(
      (await f.s.rest('bob', 'star', [['id', 'never-known']])).status,
      'ok',
    );
    assertEquals(
      (await f.s.rest('bob', 'scrobble', [['id', 'never-known']])).status,
      'ok',
    );
    assertEquals(
      (await f.s.raw('PUT', `/songs/${hidden}/rating`, { rating: 5 })).status,
      invisible ? 404 : 200,
    );
    const rows = (await f.s.api('GET', '/now-playing')).nowPlaying;
    if (invisible) {
      assert(
        !rows.some((row: { song: { id: string } }) => row.song?.id === hidden),
      );
    }
    await f.restore(situation);
    await t.step(
      'restored API facts include both users favorites and their plays',
      async () => {
        const native = (await f.s.api('GET', `/songs/${hidden}`)).song;
        const os = (await f.s.rest('bob', 'getSong', [['id', hidden]])).song;
        assertEquals(native.personal.isStarred, true);
        assertEquals(native.personal.playCount, 1);
        assertEquals(os.playCount, 1);
        assertEquals(Date.parse(os.played), playedAt);
        assert(os.starred);
      },
    );
  });
}

Deno.test('hidden reports use only the same login and run previous length', async () => {
  await using f = await storedSongs();
  const { hidden } = f.id;
  const song = (await f.s.api('GET', `/songs/${hidden}`)).song;
  const half = Math.ceil(song.durationMs / 2);
  assert(half > 0 && half < 240000);
  await f.s.api('POST', '/me/playback', {
    songId: hidden,
    run: 1,
    sequence: 0,
    state: 'playing',
    positionMs: 0,
  });
  await f.s.rest('bob', 'scrobble', [['id', hidden], ['submission', 'false']]);
  await f.hide('away for one scan');
  assertEquals(
    (await f.s.raw('POST', '/me/playback', {
      songId: hidden,
      run: 1,
      sequence: 1,
      state: 'paused',
      positionMs: half,
    })).status,
    200,
  );
  assertEquals(
    (await f.s.raw('POST', '/me/playback', {
      songId: hidden,
      run: 1,
      sequence: 2,
      state: 'stopped',
      positionMs: half,
    })).status,
    200,
  );
  assertEquals(
    (await f.s.raw('POST', '/me/playback', {
      songId: hidden,
      run: 2,
      sequence: 0,
      state: 'playing',
      positionMs: half,
    })).status,
    404,
  );
  assertEquals(
    (await f.s.raw('POST', '/me/playback', {
      songId: hidden,
      run: 1,
      sequence: 0,
      state: 'playing',
      positionMs: half,
    }, 'other')).status,
    404,
  );
  await f.s.login('admin');
  assertEquals(
    (await f.s.raw('POST', '/me/playback', {
      songId: hidden,
      run: 1,
      sequence: 0,
      state: 'playing',
      positionMs: half,
    })).status,
    404,
  );
  // Legacy now-playing retains its own duration over a hidden-song update.
  assertEquals(
    (await f.s.rest('bob', 'scrobble', [
      ['id', hidden],
      ['submission', 'false'],
      ['position', String(half / 1000)],
    ])).status,
    'ok',
  );
  await f.restore('away for one scan');
  const restored = (await f.s.api('GET', `/songs/${hidden}`)).song;
  assertEquals(restored.personal.playCount, 1);
});

Deno.test('removed-library song identities have the same answers as unknown ids', async () => {
  await using f = await storedSongs();
  const { hidden } = f.id;
  await f.s.api('DELETE', '/admin/libraries/music');
  await f.s.idle();
  for (const id of [hidden, 'never-known']) {
    assertEquals((await f.s.raw('PUT', `/songs/${id}/star`, {})).status, 404);
    assertEquals(
      (await f.s.raw('POST', '/me/playback', {
        songId: id,
        run: 1,
        sequence: 0,
        state: 'playing',
        positionMs: 240000,
      })).status,
      404,
    );
    assertEquals((await f.s.rest('bob', 'star', [['id', id]])).status, 'ok');
    assertEquals(
      (await f.s.rest('bob', 'scrobble', [['id', id]])).status,
      'ok',
    );
  }
});
