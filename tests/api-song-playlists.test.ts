import { assert, assertEquals } from '@std/assert';
import { apiFixture, error, unixMs } from './helpers/api.ts';
import { tagged } from './helpers/tagged.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createListens } from '../src/listens.ts';
import { createPlaylists, type PlaylistRow } from '../src/playlists.ts';
import { createUserService } from '../src/user.ts';
import { scanLibrary } from '../src/scan.ts';

const ids = (rows: { id: string }[]) => rows.map((row) => row.id);
const endpoint = (songId: string) => `/api/v1/songs/${songId}/playlists`;

async function fixture() {
  const root = await Deno.makeTempDir({ prefix: 'melofon-song-playlists-' });
  try {
    const f = await apiFixture({
      allLayers: true,
      services: async (f) => {
        const libraries = createLibraries(f.store);
        await libraries.add('Music', root);
        await tagged(`${root}/one.mp3`, { TIT2: 'One' });
        await tagged(`${root}/two.mp3`, { TIT2: 'Two' });
        await scanLibrary(f.store);
        return {
          library: createLibrary(f.store),
          listens: createListens(f.store),
          playlists: createPlaylists(f.store),
          user: createUserService(f.store, f.cfg),
        };
      },
    });
    for (const username of ['alice', 'bob']) {
      await f.auth.users.create(f.admin.id, {
        username,
        password: `password-${username}`,
        role: 'user',
      });
    }
    const library = createLibrary(f.store);
    const songs = await library.listSongs({ offset: 0, size: 100 });
    const one = songs.find((row) => row.title === 'One')!;
    const two = songs.find((row) => row.title === 'Two')!;
    assert(one && two);
    const playlists = createPlaylists(f.store);
    const own = await playlists.create('alice', 'alpha', [
      one.id,
      one.id,
      'missing',
    ]);
    await playlists.update('alice', own.id, { comment: 'Kept comment' });
    const publicOne = await playlists.create(
      'bob',
      'élan',
      [one.id, two.id],
      true,
    );
    const publicTwo = await playlists.create('admin', 'ELAN', [one.id], true);
    const privateOther = await playlists.create('bob', 'Secret', [one.id]);
    const privateAdmin = await playlists.create('admin', 'Zulu', [one.id]);
    const unrelated = await playlists.create('alice', 'Not a member', [
      two.id,
      'missing',
    ]);
    const orphan = await playlists.create('alice', 'Only missing', ['missing']);
    const empty = await playlists.create('alice', 'Empty', []);
    const tied = [publicOne, publicTwo].sort((a, b) => a.id < b.id ? -1 : 1);
    return {
      ...f,
      root,
      library,
      playlists,
      one,
      two,
      own,
      publicOne,
      publicTwo,
      privateOther,
      privateAdmin,
      unrelated,
      orphan,
      empty,
      tied,
      async close() {
        await f.close();
        await Deno.remove(root, { recursive: true });
      },
    };
  } catch (error) {
    await Deno.remove(root, { recursive: true });
    throw error;
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>;

async function playlistWrite(response: Response, status: number) {
  assertEquals(response.status, status, await response.clone().text());
  assertEquals(response.headers.get('cache-control'), 'private, no-store');
  const body = await response.json();
  assertEquals(Object.keys(body), ['playlist']);
  assertEquals(typeof body.playlist.id, 'string');
  unixMs(body.playlist.createdAtMs);
  unixMs(body.playlist.updatedAtMs);
  return body.playlist;
}

async function removePlaylistOccurrence(
  f: Fixture,
  path: string,
  credential: string,
) {
  return await f.request(path, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${credential}` },
  });
}

async function emptyPlaylistWrite(response: Response) {
  assertEquals(response.status, 204, await response.clone().text());
  assertEquals(response.headers.get('cache-control'), 'private, no-store');
  assertEquals(await response.text(), '');
}

Deno.test('playlist preconditions: native writes advance once and reject stale versions without changing the snapshot', async () => {
  const f = await fixture();
  try {
    const { credential } = await f.login('bearer');
    const created = await playlistWrite(
      await f.json('/api/v1/playlists', 'POST', {
        name: 'Versioned',
        songIds: [f.one.id, f.two.id],
      }, credential),
      201,
    );
    assertEquals(created.version, 0);
    const path = `/api/v1/playlists/${created.id}`;
    const songs = `${path}/songs`;
    const patch = (expectedVersion: number) =>
      f.json(path, 'PATCH', { name: 'Renamed', expectedVersion }, credential);
    const append = (expectedVersion: number) =>
      f.json(
        songs,
        'POST',
        { songIds: [f.one.id], expectedVersion },
        credential,
      );
    const replace = (expectedVersion: number) =>
      f.json(songs, 'POST', {
        replace: true,
        songIds: [f.one.id, f.two.id],
        expectedVersion,
      }, credential);
    const reorder = (expectedVersion: number) =>
      f.json(songs, 'PATCH', {
        songIds: [f.two.id, f.one.id],
        expectedVersion,
      }, credential);
    const remove = (expectedVersion: number) =>
      removePlaylistOccurrence(
        f,
        `${songs}?indexes=0&expectedVersion=${expectedVersion}`,
        credential,
      );
    const destroy = (expectedVersion: number) =>
      removePlaylistOccurrence(
        f,
        `${path}?expectedVersion=${expectedVersion}`,
        credential,
      );
    const detail = () =>
      f.get(path, credential).then((r) => playlistWrite(r, 200));
    const page = () => f.get(songs, credential).then((r) => r.json());

    let version = 0;
    for (const write of [patch, append, replace, reorder, remove]) {
      const before = await detail();
      const beforePage = await page();
      assertEquals(before.version, version);
      assertEquals(beforePage.version, version);
      const conflict = await write(version + 1);
      assertEquals(conflict.status, 409);
      const body = await conflict.json();
      assertEquals(body.code, 'playlist_conflict');
      assertEquals(body.details, { version });
      assertEquals(await detail(), before);
      assertEquals(await page(), beforePage);
      const accepted = await write(version++);
      if (write === remove) await emptyPlaylistWrite(accepted);
      else assertEquals((await playlistWrite(accepted, 200)).version, version);
    }
    const finalPage = await page();
    assertEquals(finalPage.version, version);
    assertEquals(ids(finalPage.songs), [f.one.id]);
    const staleDelete = await destroy(version - 1);
    assertEquals(staleDelete.status, 409);
    assertEquals((await staleDelete.json()).details, { version });
    assertEquals(await page(), finalPage);
    await emptyPlaylistWrite(await destroy(version));
    await error(await f.get(path, credential), 404, 'not_found');
  } finally {
    await f.close();
  }
});

Deno.test('playlist preconditions: concurrent writes from one version have exactly one winner', async () => {
  const f = await fixture();
  try {
    const { credential } = await f.login('bearer');
    const path = `/api/v1/playlists/${f.own.id}`;
    const names = ['First writer', 'Second writer'];
    const responses = await Promise.all(
      names.map((name) =>
        f.json(path, 'PATCH', { name, expectedVersion: 1 }, credential)
      ),
    );
    assertEquals(responses.map((r) => r.status).sort(), [200, 409]);
    const winner = responses.findIndex((r) => r.status === 200);
    assertEquals((await playlistWrite(responses[winner], 200)).version, 2);
    const conflict = await responses[1 - winner].json();
    assertEquals(conflict.code, 'playlist_conflict');
    assertEquals(conflict.details, { version: 2 });
    const saved = await playlistWrite(await f.get(path, credential), 200);
    assertEquals([saved.name, saved.version], [names[winner], 2]);
  } finally {
    await f.close();
  }
});

Deno.test('playlist preconditions: native write routes reject invalid expectedVersion', async () => {
  const f = await fixture();
  try {
    const { credential } = await f.login('bearer');
    const path = `/api/v1/playlists/${f.own.id}`;
    const songs = `${path}/songs`;
    for (const expectedVersion of [-1, 1.5, '1', null, 2 ** 53]) {
      for (
        const [route, method] of [[path, 'PATCH'], [songs, 'POST'], [
          songs,
          'PATCH',
        ]] as const
      ) {
        await error(
          await f.json(route, method, {
            ...(route === songs ? { songIds: [] } : { name: 'Invalid edit' }),
            expectedVersion,
          }, credential),
          400,
          'invalid_field',
          'expectedVersion',
        );
      }
    }
    for (
      const value of [
        '-1',
        '1.5',
        'x',
        '',
        '9007199254740992',
        '1&expectedVersion=1',
      ]
    ) {
      for (const route of [`${path}?`, `${songs}?indexes=0&`]) {
        await error(
          await removePlaylistOccurrence(
            f,
            `${route}expectedVersion=${value}`,
            credential,
          ),
          400,
          'invalid_field',
          'expectedVersion',
        );
      }
    }
  } finally {
    await f.close();
  }
});

Deno.test('playlist preconditions: OpenSubsonic writes advance the native version without changing their wire shape', async () => {
  const f = await fixture();
  try {
    const { credential } = await f.login('bearer');
    const call = async (op: string, params: Record<string, string>) => {
      const query = new URLSearchParams({
        u: 'admin',
        p: 'password-admin',
        v: '1.16.1',
        c: 'test',
        f: 'json',
        ...params,
      });
      const response = await f.request(`/rest/${op}?${query}`);
      const envelope = (await response.json())['subsonic-response'];
      assertEquals(envelope.status, 'ok');
      return envelope;
    };
    const { playlist } = await call('createPlaylist', {
      name: 'Subsonic',
      songId: f.one.id,
    });
    assert(!Object.hasOwn(playlist, 'version'));
    const id: string = playlist.id;
    const path = `/api/v1/playlists/${id}`;
    const snapshot = async () =>
      await playlistWrite(await f.get(path, credential), 200);
    assertEquals((await snapshot()).version, 0);
    await call('createPlaylist', { playlistId: id, songId: f.two.id });
    assertEquals((await snapshot()).version, 1);
    await call('updatePlaylist', {
      playlistId: id,
      name: 'Edited',
      songIndexToRemove: '0',
      songIdToAdd: f.one.id,
    });
    const after = await snapshot();
    assertEquals([after.name, after.version], ['Edited', 2]);
    const page = await (await f.get(`${path}/songs`, credential)).json();
    assertEquals(ids(page.songs), [f.one.id]);
    await call('deletePlaylist', { id });
    await error(await f.get(path, credential), 404, 'not_found');
  } finally {
    await f.close();
  }
});

Deno.test('API playlist writes: create, patch metadata, append, remove, replace and delete persist', async () => {
  const f = await fixture();
  try {
    const owner = await f.login('bearer', 'alice', 'password-alice');
    const { credential } = owner;
    const admin = (await f.login('bearer')).credential;
    const root = '/api/v1/playlists';
    const { id } = await playlistWrite(
      await f.json(
        root,
        'POST',
        {
          name: 'My mix',
          comment: 'First note',
          songIds: [f.one.id, 'missing', f.two.id, f.one.id],
        },
        credential,
        null,
      ),
      201,
    );
    const path = `${root}/${id}`;
    const detail = await playlistWrite(await f.get(path, credential), 200);
    assertEquals(detail.owner, { id: owner.body.me.id, username: 'alice' });
    assertEquals(
      [detail.name, detail.comment, detail.isPublic, detail.songCount],
      ['My mix', 'First note', false, 3],
    );
    assertEquals(
      await playlistWrite(
        await f.json(path, 'PATCH', {
          name: 'Renamed',
          isPublic: true,
          comment: null,
        }, admin),
        200,
      ),
      {
        ...detail,
        version: 1,
        name: 'Renamed',
        comment: null,
        isPublic: true,
        updatedAtMs:
          (await (await f.get(path, credential)).json()).playlist.updatedAtMs,
      },
    );
    const songsPath = `${path}/songs`;
    const appended = await playlistWrite(
      await f.json(songsPath, 'POST', {
        songIds: [f.two.id],
      }, admin),
      200,
    );
    assertEquals(appended.songCount, 4);
    assertEquals(appended.version, 2);
    await emptyPlaylistWrite(
      await removePlaylistOccurrence(f, `${songsPath}?indexes=0,2`, admin),
    );
    assertEquals(
      ids((await (await f.get(songsPath, credential)).json()).songs),
      [
        f.two.id,
        f.two.id,
      ],
    );
    const replaced = await playlistWrite(
      await f.json(songsPath, 'POST', {
        songIds: [f.one.id, f.one.id, f.two.id],
        replace: true,
      }, admin),
      200,
    );
    assertEquals(replaced.songCount, 3);
    assertEquals(replaced.version, 4);
    assertEquals(
      ids((await (await f.get(songsPath, credential)).json()).songs),
      [
        f.one.id,
        f.one.id,
        f.two.id,
      ],
    );
    const cleared = await playlistWrite(
      await f.json(songsPath, 'PATCH', {
        songIds: [],
      }, admin),
      200,
    );
    assertEquals(cleared.songCount, 0);
    assertEquals(cleared.version, 5);
    assertEquals((await (await f.get(songsPath, credential)).json()).songs, []);
    await emptyPlaylistWrite(await removePlaylistOccurrence(f, path, admin));
    await error(await f.get(path, credential), 404, 'not_found');
    await error(
      await removePlaylistOccurrence(f, path, admin),
      404,
      'not_found',
    );
  } finally {
    await f.close();
  }
});

Deno.test('API playlist writes validate fields and distinguish invisible from visible read-only playlists', async () => {
  const f = await fixture();
  try {
    const root = '/api/v1/playlists';
    const alice =
      (await f.login('bearer', 'alice', 'password-alice')).credential;
    const own = `${root}/${f.own.id}`;
    const songs = `${own}/songs`;
    await error(
      await f.json(root, 'POST', { name: 'Anon' }),
      401,
      'unauthenticated',
    );
    for (
      const [body, field] of [
        [{ name: ' ' }, 'name'],
        [{ name: 'bad\0name' }, 'name'],
        [{ name: 'Mix', isPublic: 'true' }, 'isPublic'],
        [{ name: 'Mix', comment: 10 }, 'comment'],
        [{ name: 'Mix', comment: 'bad\0comment' }, 'comment'],
        [{ name: 'Mix', songIds: null }, 'songIds'],
        [{ name: 'Mix', songIds: [12] }, 'songIds'],
      ] as const
    ) {
      await error(
        await f.json(root, 'POST', body, alice),
        400,
        'invalid_field',
        field,
      );
    }
    await error(
      await f.json(own, 'PATCH', { owner: 'bob' }, alice),
      400,
      'unknown_field',
      'owner',
    );
    await error(
      await f.json(songs, 'POST', { songIds: [], replace: 1 }, alice),
      400,
      'invalid_field',
      'replace',
    );
    for (
      const search of [
        '',
        '?indexes=-1',
        '?indexes=',
        '?indexes=0,',
        '?indexes=0&indexes=1',
        '?indexes=9007199254740992',
      ]
    ) {
      await error(
        await removePlaylistOccurrence(f, songs + search, alice),
        400,
        'invalid_field',
        'indexes',
      );
    }
    await error(
      await removePlaylistOccurrence(f, songs + '?index=0', alice),
      400,
      'unknown_field',
      'index',
    );
    for (
      const [id, status, code] of [
        [f.publicOne.id, 403, 'forbidden'],
        [f.privateOther.id, 404, 'not_found'],
        ['missing', 404, 'not_found'],
        ['%00', 404, 'not_found'],
      ] as const
    ) {
      const path = `${root}/${id}`;
      await error(
        await f.json(path, 'PATCH', { name: 'Denied' }, alice),
        status,
        code,
      );
      await error(
        await f.json(`${path}/songs`, 'POST', { songIds: [] }, alice),
        status,
        code,
      );
      await error(
        await f.json(`${path}/songs`, 'PATCH', { songIds: [] }, alice),
        status,
        code,
      );
      await error(
        await removePlaylistOccurrence(f, `${path}/songs?indexes=0`, alice),
        status,
        code,
      );
      await error(await removePlaylistOccurrence(f, path, alice), status, code);
    }
  } finally {
    await f.close();
  }
});

Deno.test('API playlist M3U: visible occurrences use credential-free prefixed stream URLs', async () => {
  const f = await fixture();
  try {
    await f.state.set('server.baseUrl', `${f.origin}/music`);
    const alice =
      (await f.login('cookie', 'alice', 'password-alice')).credential;
    const root = '/music/api/v1';
    const { song } = await (await f.get(`${root}/songs/${f.one.id}`, alice))
      .json();
    const path = `${root}/playlists/${f.own.id}/m3u`;
    await error(await f.get(path), 401, 'unauthenticated');
    const response = await f.get(path, alice, { 'If-None-Match': '*' });
    assertEquals(response.status, 200);
    assertEquals(
      response.headers.get('content-type'),
      'audio/x-mpegurl; charset=utf-8',
    );
    assertEquals(response.headers.get('cache-control'), 'private, no-store');
    assertEquals(
      await response.text(),
      [
        '#EXTM3U',
        `${f.origin}${song.streamUrl}`,
        `${f.origin}${song.streamUrl}`,
        '',
      ].join('\n'),
    );
    const empty = await f.get(`${root}/playlists/${f.empty.id}/m3u`, alice);
    assertEquals(await empty.text(), '#EXTM3U\n');
    await error(
      await f.get(`${root}/playlists/${f.privateOther.id}/m3u`, alice),
      404,
      'not_found',
    );
    await error(
      await f.get(`${path}?offset=0`, alice),
      400,
      'unknown_field',
      'offset',
    );
  } finally {
    await f.close();
  }
});

Deno.test('API playlists: page visible playlists and ordered song occurrences', async () => {
  const f = await fixture();
  try {
    const { credential } = await f.login('bearer', 'bob', 'password-bob');
    for (
      const [offset, expected] of [[1, [f.privateOther.id]], [9, []]] as const
    ) {
      const response = await f.get(
        `/api/v1/playlists?offset=${offset}&limit=1`,
        credential,
      );
      assertEquals(response.status, 200, await response.clone().text());
      const { playlists, ...page } = await response.json();
      assertEquals({ ids: ids(playlists), ...page }, {
        ids: expected,
        offset,
        limit: 1,
        total: 3,
      });
    }

    const list = await f.playlists.create('bob', 'Ordered', [
      f.two.id,
      'missing',
      f.one.id,
      f.one.id,
      f.two.id,
    ]);
    const path = `/api/v1/playlists/${list.id}`;
    const detail = await f.get(path, credential);
    assertEquals(detail.status, 200, await detail.clone().text());
    const { playlist } = await detail.json();
    assertEquals(playlist.songCount, 4);
    assert(!('trackIds' in playlist));
    for (
      const [offset, expected] of [[1, [f.one.id, f.one.id]], [9, []]] as const
    ) {
      const response = await f.get(
        `${path}/songs?offset=${offset}&limit=2`,
        credential,
      );
      assertEquals(response.status, 200, await response.clone().text());
      assertEquals(response.headers.get('cache-control'), 'private, no-store');
      const { songs, ...page } = await response.json();
      assertEquals({ ids: ids(songs), ...page }, {
        ids: expected,
        offset,
        limit: 2,
        total: 4,
        version: playlist.version,
      });
    }
    await error(
      await f.get(`/api/v1/playlists/${f.own.id}/songs`, credential),
      404,
      'not_found',
    );
  } finally {
    await f.close();
  }
});

async function read(
  f: Fixture,
  credential: string,
  query = '',
  songId = f.one.id,
  condition = '*',
) {
  const response = await f.get(`${endpoint(songId)}${query}`, credential, {
    Origin: 'http://foreign.home',
    'If-None-Match': condition,
  });
  assertEquals(response.status, 200, await response.clone().text());
  assertEquals(response.headers.get('cache-control'), 'private, no-store');
  assertEquals(response.headers.get('etag'), null);
  const body = await response.json() as {
    playlists:
      (Omit<PlaylistRow, 'owner' | 'ownerId' | 'changedAtMs' | 'public'> & {
        isPublic: boolean;
        owner: { id: string; username: string };
        artwork: null;
        updatedAtMs: number;
        version: number;
      })[];
    total: number;
    offset: number;
    limit: number;
  };
  assertEquals(Object.keys(body).sort(), [
    'limit',
    'offset',
    'playlists',
    'total',
  ]);
  return body;
}

async function restVisible(f: Fixture, username: string) {
  const response = await f.get(
    `/rest/getPlaylists?u=${username}&p=password-${username}&v=1.16.1&c=a12&f=json`,
  );
  const body = (await response.json())['subsonic-response'];
  assertEquals(body.status, 'ok');
  return body.playlists.playlist as PlaylistRow[];
}

Deno.test('API song playlists: core own/public/admin visibility agrees with the existing hat', async () => {
  const f = await fixture();
  try {
    const expected = {
      alice: [f.own, ...f.tied],
      bob: [...f.tied, f.privateOther],
      admin: [f.own, ...f.tied, f.privateOther, f.privateAdmin],
    };
    for (const use of ['cookie', 'bearer'] as const) {
      for (const username of ['alice', 'bob', 'admin'] as const) {
        const { credential } = await f.login(
          use,
          username,
          `password-${username}`,
        );
        const body = await read(f, credential);
        assertEquals(ids(body.playlists), ids(expected[username]));
        assertEquals(body.total, expected[username].length);
        assertEquals([body.offset, body.limit], [0, 50]);
        const visible = await f.playlists.visible(username);
        assert(Array.isArray(visible));
        const legacy = await restVisible(f, username);
        for (const row of body.playlists) {
          assert(visible.some((p) => p.id === row.id));
          assert(legacy.some((p) => p.id === row.id));
          const detail = await f.playlists.get(username, row.id);
          assert(detail);
          const {
            trackIds: _tracks,
            owner,
            ownerId,
            changedAtMs,
            public: isPublic,
            ...summary
          } = detail;
          assertEquals(row, {
            ...summary,
            owner: { id: ownerId, username: owner },
            isPublic,
            artwork: null,
            updatedAtMs: changedAtMs,
          });
          assertEquals(Object.keys(row).sort(), [
            'artwork',
            'comment',
            'createdAtMs',
            'durationMs',
            'id',
            'isPublic',
            'name',
            'owner',
            'songCount',
            'updatedAtMs',
            'version',
          ]);
        }
        const own = body.playlists.find((p) => p.id === f.own.id);
        if (own) {
          assertEquals(own.songCount, 2);
          assertEquals(own.durationMs, 2 * (f.one.durationMs ?? 0));
          assertEquals(own.comment, 'Kept comment');
        }
        assert(!JSON.stringify(body).includes(f.root));
      }
    }
    assert(
      f.peers.length > 0 && f.peers.every((peer) => !peer.startsWith('127.')),
    );
  } finally {
    await f.close();
  }
});

Deno.test('API song playlists: folded name/id pages partition membership with exact past-end totals', async () => {
  const f = await fixture();
  try {
    for (const use of ['cookie', 'bearer'] as const) {
      const { credential } = await f.login(use, 'alice', 'password-alice');
      const expected = ids([f.own, ...f.tied]);
      const actual: string[] = [];
      for (let offset = 0; offset < expected.length; offset++) {
        const page = await read(
          f,
          credential,
          `?sort=name&offset=${offset}&limit=1`,
        );
        assertEquals([page.total, page.offset, page.limit], [3, offset, 1]);
        assertEquals(ids(page.playlists), [expected[offset]]);
        actual.push(...ids(page.playlists));
      }
      assertEquals(actual, expected);
      const beyond = await read(f, credential, '?offset=999&limit=2');
      assertEquals(beyond, { playlists: [], total: 3, offset: 999, limit: 2 });
      await f.playlists.setTracks('alice', f.own.id, [f.two.id]);
      await f.playlists.setTracks('bob', f.publicOne.id, [f.two.id]);
      await f.playlists.setTracks('admin', f.publicTwo.id, [f.two.id]);
      const none = await read(f, credential, '?offset=7&limit=1');
      assertEquals(none, { playlists: [], total: 0, offset: 7, limit: 1 });
      await f.playlists.setTracks('alice', f.own.id, [
        f.one.id,
        f.one.id,
        'missing',
      ]);
      await f.playlists.setTracks('bob', f.publicOne.id, [f.one.id, f.two.id]);
      await f.playlists.setTracks('admin', f.publicTwo.id, [f.one.id]);
    }
    // Unoptioned core paging preserves the legacy binary name default.
    const core = await f.playlists.containingSong('admin', f.one.id, {
      offset: 0,
      limit: 100,
    });
    assert(core);
    assertEquals(core.rows.map((p) => p.name), [
      'ELAN',
      'Secret',
      'Zulu',
      'alpha',
      'élan',
    ]);
  } finally {
    await f.close();
  }
});

Deno.test('API song playlists: visibility and occurrence edits are fresh even with conditional requests', async () => {
  const f = await fixture();
  try {
    for (const use of ['cookie', 'bearer'] as const) {
      const { credential } = await f.login(use, 'alice', 'password-alice');
      const detail = await f.get(`/api/v1/songs/${f.one.id}`, credential);
      const tag = detail.headers.get('etag')!;
      await detail.json();
      assert(tag);
      await read(f, credential, '', f.one.id, tag);
      await f.playlists.update('bob', f.publicOne.id, { public: false });
      assertEquals(ids((await read(f, credential)).playlists), [
        f.own.id,
        f.publicTwo.id,
      ]);
      assert(
        !(await restVisible(f, 'alice')).some((p) => p.id === f.publicOne.id),
      );
      await f.playlists.update('bob', f.privateOther.id, {
        public: true,
        name: 'Beta',
      });
      assertEquals(
        ids((await read(f, credential, '', f.one.id, tag)).playlists),
        [f.own.id, f.privateOther.id, f.publicTwo.id],
      );
      await f.playlists.update('alice', f.own.id, { removeAtPositions: [0] });
      assertEquals((await read(f, credential)).playlists[0].songCount, 1);
      await f.playlists.update('alice', f.own.id, { removeAtPositions: [0] });
      assertEquals(ids((await read(f, credential)).playlists), [
        f.privateOther.id,
        f.publicTwo.id,
      ]);
      await f.playlists.setTracks('alice', f.own.id, [
        f.one.id,
        f.one.id,
        'missing',
      ]);
      await f.playlists.update('bob', f.publicOne.id, { public: true });
      await f.playlists.update('bob', f.privateOther.id, {
        public: false,
        name: 'Secret',
      });
      assertEquals(
        ids((await read(f, credential)).playlists),
        ids([f.own, ...f.tied]),
      );
      const unchanged = await f.get(`/api/v1/songs/${f.one.id}`, credential, {
        'If-None-Match': tag,
      });
      assertEquals(unchanged.status, 304);
      assertEquals(await unchanged.text(), '');
    }
    await f.playlists.delete('bob', f.publicOne.id);
    const alice = await f.login('bearer', 'alice', 'password-alice');
    assertEquals(ids((await read(f, alice.credential)).playlists), [
      f.own.id,
      f.publicTwo.id,
    ]);
  } finally {
    await f.close();
  }
});

Deno.test('API song playlists: auth, strict paging, caller spoofing and missing song errors precede conditions', async () => {
  const f = await fixture();
  try {
    await error(
      await f.get(endpoint(f.one.id), undefined, { 'If-None-Match': '*' }),
      401,
      'unauthenticated',
    );
    const { credential } = await f.login('cookie', 'alice', 'password-alice');
    await error(
      await f.get(endpoint(f.one.id), credential, {
        Authorization: 'Bearer invalid',
      }),
      401,
      'unauthenticated',
    );
    for (
      const query of [
        '?offset=-1',
        '?offset=1.2',
        '?offset=9007199254740992',
        '?offset=',
        '?limit=0',
        '?limit=1001',
        '?limit=1&limit=2',
        '?sort=-name',
        '?sort=name&sort=name',
        '?username=admin',
        '?libraryId=anything',
        '?unknown=1',
      ]
    ) {
      await error(
        await f.get(`${endpoint(f.one.id)}${query}`, credential, {
          'If-None-Match': '*',
        }),
        400,
        /^\?(username|libraryId|unknown)=/.test(query)
          ? 'unknown_field'
          : 'invalid_field',
      );
    }
    for (const use of ['cookie', 'bearer'] as const) {
      const login = await f.login(use, 'alice', 'password-alice');
      await error(
        await f.get(endpoint('missing'), login.credential, {
          'If-None-Match': '*',
        }),
        404,
        'not_found',
      );
    }
    const noMethod = await f.request(endpoint(f.one.id), {
      method: 'POST',
      headers: { Cookie: credential, Origin: f.origin },
    });
    await error(noMethod, 405, 'method_not_allowed');
    assert(noMethod.headers.get('allow')?.includes('GET'));
  } finally {
    await f.close();
  }
});

Deno.test('API song playlists: catalog removal retains occurrences but unknown tracks cannot be browsed', async () => {
  const f = await fixture();
  try {
    const { credential } = await f.login('bearer', 'alice', 'password-alice');
    await Deno.remove(`${f.root}/two.mp3`);
    await scanLibrary(f.store);
    const page = await read(f, credential);
    assertEquals(
      page.playlists.find((p) => p.id === f.publicOne.id)!.songCount,
      1,
    );
    assertEquals(
      page.playlists.find((p) => p.id === f.publicOne.id)!.durationMs,
      f.one.durationMs,
    );
    await error(
      await f.get(endpoint(f.two.id), credential, { 'If-None-Match': '*' }),
      404,
      'not_found',
    );
    await Deno.remove(`${f.root}/one.mp3`);
    await scanLibrary(f.store);
    await error(
      await f.get(endpoint(f.one.id), credential, { 'If-None-Match': '*' }),
      404,
      'not_found',
    );
    const kept = await f.playlists.get('alice', f.own.id);
    assert(kept);
    assertEquals([kept.songCount, kept.durationMs, kept.trackIds], [0, 0, []]);
    // Reappearance resolves the retained duplicate occurrences without rewriting them.
    await tagged(`${f.root}/one.mp3`, { TIT2: 'One' });
    await scanLibrary(f.store);
    assertEquals(
      (await read(f, credential)).playlists.find((p) => p.id === f.own.id)!
        .songCount,
      2,
    );
  } finally {
    await f.close();
  }
});

Deno.test('playlist preconditions: scan disappearance, reappearance and library removal invalidate visible positions', async () => {
  const f = await fixture();
  try {
    const { credential } = await f.login('bearer');
    const list = await f.playlists.create('admin', 'Catalog positions', [
      f.two.id,
      f.one.id,
      f.one.id,
    ]);
    const path = `/api/v1/playlists/${list.id}/songs`;
    const page = async () => await (await f.get(path, credential)).json();
    const staleRemove = async (version: number) => {
      const reply = await removePlaylistOccurrence(
        f,
        `${path}?indexes=1&expectedVersion=${version}`,
        credential,
      );
      assertEquals(reply.status, 409);
      const body = await reply.json();
      assertEquals(body.code, 'playlist_conflict');
      assertEquals(body.details, { version: version + 1 });
    };
    const { version } = await page();
    await Deno.remove(`${f.root}/two.mp3`);
    await scanLibrary(f.store);
    await staleRemove(version);
    assertEquals(ids((await page()).songs), [f.one.id, f.one.id]);
    assertEquals(
      (await f.playlists.summary('admin', f.publicTwo.id))?.version,
      0,
    );
    await scanLibrary(f.store);
    assertEquals((await page()).version, version + 1);
    await tagged(`${f.root}/two.mp3`, { TIT2: 'Two' });
    await scanLibrary(f.store);
    await staleRemove(version + 1);
    assertEquals(ids((await page()).songs), [f.two.id, f.one.id, f.one.id]);

    const [library] = await f.store.catalog.listLibraries();
    assert(await f.store.catalog.removeLibrary(library.id));
    await staleRemove(version + 2);
    assertEquals(ids((await page()).songs), []);
  } finally {
    await f.close();
  }
});
