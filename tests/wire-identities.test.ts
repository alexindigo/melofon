import { assert, assertEquals, assertNotEquals } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import { createHatData } from '../src/hat-data.ts';
import { createAnnotation } from '../src/annotation.ts';
import { createLibrary } from '../src/library.ts';
import { createLibraries } from '../src/libraries.ts';
import { createListens } from '../src/listens.ts';
import { createFolders } from '../src/folders.ts';
import { createPlaylists } from '../src/playlists.ts';
import { createPlayer } from '../src/player.ts';
import { createPlayback } from '../src/playback.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { createState } from '../src/state.ts';
import { createUserService } from '../src/user.ts';
import { seedFirstUser } from '../src/users.ts';
import { facade } from '../src/facade.ts';
import { loadLayers } from '../src/layers.ts';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import {
  actingAccountId,
  findAlbumByWire,
  findArtistByWire,
  findPlaylistByWire,
  findSongByWire,
  preferredWireInt,
  queueItemsPayload,
  trackPayload,
} from '../layers/owntone/payloads.ts';
import type { HatContext } from '../layers/owntone/types.ts';

const IDS = [
  '00000001000000000000000000000000',
  '80000001000000000000000000000000',
  '00000009000000000000000000000000',
];

async function fixture(dir: string, seed: boolean) {
  const store = await openStore(dir);
  const cfg = {
    listen: undefined,
    dataDir: dir,
    user: 'admin',
    password: 'password',
    secret: 'secret',
  };
  await seedFirstUser(store, cfg);
  const sql = rawSql(store);
  if (seed) {
    const admin = (await store.users.credentials({ username: 'admin' }))!.user;
    for (const [index, id] of IDS.entries()) {
      await sql.run(
        `INSERT INTO libraries VALUES ('${id}', 'Folder ${index}', '/music/${index}')`,
      );
      await sql.run(
        `INSERT INTO artists (id, name) VALUES ('${id}', 'Artist ${index}')`,
      );
      await seedCatalogRows(store, id, index);
      await sql.run(
        `INSERT INTO playlists (id, user_id, name, created_at, changed_at)
        VALUES ('${id}', '${admin.id}', 'Playlist ${index}', now(), now())`,
      );
      await sql.run(`INSERT INTO playlist_tracks VALUES ('${id}', 0, '${id}')`);
    }
  }
  const library = createLibrary(store);
  const playback = createPlayback({
    player: createPlayer(),
    nowPlaying: createNowPlaying(store),
    library,
    cfg,
  });
  const hatData = createHatData(store, cfg);
  const bag = {
    cfg,
    state: createState(store),
    hatData,
    library,
    annotation: createAnnotation(store),
    listens: createListens(store),
    folders: createFolders(store),
    libraries: createLibraries(store),
    playlists: createPlaylists(store),
    user: createUserService(store, cfg),
    shares: { enabled: () => Promise.resolve(false) },
    playback,
    // Observe the ID reaching the existing artwork owner, not the URL alone.
    artwork: { cover: (id: string) => Promise.resolve(new Response(id)) },
  };
  const layers = await loadLayers({ app: bag });
  const core = await pathfinder({ roots: ['core/'], app: { store, cfg } });
  const own = facade(core, layers, {
    listenPort: 3689,
    defaultPort: 4534,
    env: {},
  });
  const sub = facade(core, layers);
  return {
    store,
    library,
    playback,
    app: {
      ...bag,
      hatData: hatData('owntone'),
    } as unknown as HatContext['app'],
    own: (path: string, method = 'GET') =>
      own(
        new Request(
          `http://x${path.startsWith('/artwork/') ? path : `/api${path}`}`,
          { method },
        ),
      ),
    async rest(
      op: string,
      extra: Record<string, string> = {},
      expectedStatus = 'ok',
    ) {
      const query = new URLSearchParams({
        u: 'admin',
        p: 'password',
        c: 'wire',
        v: '1.16.1',
        f: 'json',
        ...extra,
      });
      const response = await sub(new Request(`http://x/rest/${op}?${query}`));
      assertEquals(response.status, 200);
      const body = (await response.json())['subsonic-response'];
      assertEquals(body.status, expectedStatus);
      return body;
    },
    close: () => store.close(),
  };
}

async function seedCatalogRows(
  store: Awaited<ReturnType<typeof openStore>>,
  id: string,
  index: number,
) {
  const sql = rawSql(store);
  await sql.run(
    `INSERT INTO albums (id, name, album_artist_id, artist_kind, library_id, root_dir, folder_name)
    VALUES ('${id}', 'Album ${index}', '${id}', 'tagged', '${id}', '/music/${index}', 'Album ${index}')`,
  );
  await sql.run(
    `INSERT INTO files (id, path, library_id, title, album_id, artist_id, duration_ms, is_video)
    VALUES ('${id}', '/music/${index}/song.mp3', '${id}', 'Song ${index}', '${id}', '${id}', 1000, false)`,
  );
}

Deno.test('collision identities round-trip browse, embedded references, queue URIs, artwork and folders', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-wire-ids-' });
  let f = await fixture(dir, true);
  try {
    const get = async (path: string) => {
      const response = await f.own(path);
      assertEquals(response.status, 200, await response.clone().text());
      return response.json();
    };
    const albums = (await get('/library/albums')).items;
    const artists = (await get('/library/artists')).items;
    const playlists = (await get('/library/playlists')).items;
    const tracks = (await get('/search?type=tracks&query=Song')).tracks.items;
    for (const items of [albums, artists, playlists, tracks]) {
      assertEquals(items.length, 3);
      const ids = items.map((item: { id: string | number }) => String(item.id));
      assertEquals(new Set(ids).size, 3);
      assert(!ids.includes('1'));
      assertEquals(String(items[2].id), '9');
    }
    for (const [index, id] of IDS.entries()) {
      const album = albums.find((a: { name: string }) =>
        a.name === `Album ${index}`
      );
      const artist = artists.find((a: { name: string }) =>
        a.name === `Artist ${index}`
      );
      const playlist = playlists.find((p: { name: string }) =>
        p.name === `Playlist ${index}`
      );
      const track = tracks.find((t: { title: string }) =>
        t.title === `Song ${index}`
      );
      assertEquals(track.album_id, album.id);
      assertEquals(track.album_artist_id, artist.id);
      assertEquals(album.artist_id, artist.id);
      assertEquals(
        (await get(`/library/tracks/${track.id}`)).path,
        `/music/${index}/song.mp3`,
      );
      assertEquals((await get(`/library/albums/${album.id}`)).name, album.name);
      assertEquals(
        (await get(`/library/artists/${artist.id}`)).name,
        artist.name,
      );
      assertEquals(
        (await get(`/library/playlists/${playlist.id}`)).name,
        playlist.name,
      );
      for (
        const path of [
          `/library/albums/${album.id}/tracks`,
          `/library/playlists/${playlist.id}/tracks`,
        ]
      ) {
        assertEquals((await get(path)).items.map((t: { id: number }) => t.id), [
          track.id,
        ]);
      }
      assertEquals(
        (await get(`/library/artists/${artist.id}/albums`)).items[0].id,
        album.id,
      );
      const directory = encodeURIComponent(`/music/${index}`);
      const files = await get(`/library/files?directory=${directory}`);
      assertEquals(files.tracks.items.map((t: { id: number }) => t.id), [
        track.id,
      ]);
      for (const payload of [track, album, artist]) {
        const response = await f.own(payload.artwork_url.replace('./', '/'));
        assertEquals(response.status, 200);
        assertEquals(await response.text(), id);
      }
      for (const payload of [track, album, artist, playlist]) {
        const response = await f.own(
          `/queue/items/add?clear=true&uris=${payload.uri}`,
          'POST',
        );
        assertEquals(response.status, 200);
        const added = await response.json();
        assertEquals(added.items[0].track_id, track.id);
        assertEquals(added.items[0].uri, track.uri);
        assertEquals(f.playback.queueView().items[0].reference, {
          kind: 'song',
          id,
        });
      }
    }
    const search = await get(
      '/search?type=tracks,albums,artists,playlists&query=',
    );
    assertEquals(search.tracks.items, tracks);
    assertEquals(search.albums.items, albums);
    assertEquals(search.artists.items, artists);
    assertEquals(search.playlists.items, playlists);
    for (const kind of ['albums', 'artists', 'playlists', 'tracks']) {
      assertEquals((await f.own(`/library/${kind}/1`)).status, 404);
    }
    for (const kind of ['album', 'artist', 'playlist', 'track']) {
      const response = await f.own(
        `/queue/items/add?uris=library:${kind}:1`,
        'POST',
      );
      assertEquals(response.status, 404);
    }
    for (const kind of ['item', 'group']) {
      assertEquals((await f.own(`/artwork/${kind}/1`)).status, 404);
    }
    const folders = (await f.rest('getMusicFolders')).musicFolders.musicFolder;
    const folderIds = folders.map((folder: { id: number }) => folder.id);
    assertEquals(new Set(folderIds).size, 3);
    assertEquals(folderIds[2], 9);
    assert(!folders.some((folder: { id: number }) => folder.id === 1));
    assertEquals(
      (await f.rest('getUser', { username: 'admin' })).user.folder,
      folderIds,
    );
    assertEquals((await f.rest('getUsers')).users.user[0].folder, folderIds);
    for (const [index, id] of IDS.entries()) {
      const folder = folders.find((folder: { name: string }) =>
        folder.name === `Folder ${index}`
      );
      for (const musicFolderId of [String(folder.id), id]) {
        const result = await f.rest('getAlbumList2', {
          type: 'alphabeticalByName',
          musicFolderId,
        });
        assertEquals(result.albumList2.album.map((a: { id: string }) => a.id), [
          id,
        ]);
      }
    }
    const missing = await f.rest('getAlbumList2', {
      type: 'alphabeticalByName',
      musicFolderId: '1',
    }, 'failed');
    assertEquals(missing.error.code, 70);
    const admin = (await f.store.users.credentials({
      username: 'admin',
    }))!.user;
    await f.store.users.create(admin.id, {
      id: 'second-user',
      username: 'other',
      passwordEnc: 'unused-fixture',
      role: 'user',
    });
    const state = createState(f.store);
    state.declare('owntone.user', { type: 'string', reference: 'user' });
    for (const playlist of playlists) {
      await state.set('owntone.user', 'second-user');
      assertEquals(
        await findPlaylistByWire(
          f.app,
          String(playlist.id),
          await actingAccountId(f.app),
        ),
        null,
      );
      await state.set('owntone.user', admin.id);
      assertEquals(
        (await findPlaylistByWire(
          f.app,
          String(playlist.id),
          await actingAccountId(f.app),
        ))?.name,
        playlist.name,
      );
    }
    await f.close();
    f = await fixture(dir, false);
    assertEquals((await get('/library/albums')).items, albums);
    assertEquals(
      (await get('/search?type=tracks&query=Song')).tracks.items,
      tracks,
    );
    assertEquals(
      (await f.rest('getMusicFolders')).musicFolders.musicFolder,
      folders,
    );
  } finally {
    await f.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('retained queue facts get identities without restoring removed catalog visibility', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-retained-wire-' });
  const f = await fixture(dir, true);
  try {
    const songs = await Promise.all(
      IDS.slice(0, 2).map((id) => f.library.getSong(id)),
    );
    assert(songs.every((song) => song !== null));
    await f.playback.queueAdd(songs.filter((song) => song !== null));
    const entries = f.playback.queueView().items;
    // Remove before the first wire request: the allocation must include both
    // retained rows, not just the current browse set or the first payload item.
    await rawSql(f.store).run(
      `DELETE FROM files WHERE id IN ('${IDS[0]}', '${IDS[1]}')`,
    );
    await rawSql(f.store).run(
      `DELETE FROM albums WHERE id IN ('${IDS[0]}', '${IDS[1]}')`,
    );
    const items = await queueItemsPayload(f.app, entries);
    const one = items[0], two = items[1];
    assert('track_id' in one && 'track_id' in two);
    assertNotEquals(one.track_id, two.track_id);
    assertNotEquals(one.track_id, 1);
    assertNotEquals(two.track_id, 1);
    assertEquals(one.id, entries[0].id);
    assertEquals(two.id, entries[1].id);
    assert(!JSON.stringify(items).includes('undefined'));
    for (const item of [one, two]) {
      assert('album_id' in item);
      assertEquals(typeof item.track_id, 'number');
      assertEquals(typeof item.album_id, 'string');
      assertEquals(
        (await f.own(`/library/tracks/${item.track_id}`)).status,
        404,
      );
      assertEquals((await f.own(`/artwork/item/${item.track_id}`)).status, 404);
      assertEquals(
        (await f.own(`/library/albums/${item.album_id}`)).status,
        404,
      );
    }
    // Explicit artist facts are allocated even without a browse row.
    const projected = await trackPayload(f.app, songs[0]!, {
      id: IDS[0],
      name: 'Retained artist',
    });
    assertEquals(projected.id, one.track_id);
    assertEquals(typeof projected.album_artist_id, 'string');
    assertEquals(
      (await f.own(`/library/artists/${projected.album_artist_id}`)).status,
      404,
    );
    const queue = await f.own('/queue');
    assertEquals(queue.status, 200);
    assertEquals((await queue.json()).items, items);
    for (const [index, id] of IDS.slice(0, 2).entries()) {
      await seedCatalogRows(f.store, id, index);
      const item = index === 0 ? one : two;
      const response = await f.own(`/library/tracks/${item.track_id}`);
      assertEquals(response.status, 200);
      assertEquals((await response.json()).title, `Song ${index}`);
    }
  } finally {
    await f.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('unbrowsed preferred wire IDs resolve and persist only matching identities', async () => {
  function unexpectedBrowse(): never {
    throw new Error('Persisted track lookup must not browse or allocate');
  }
  const dir = await Deno.makeTempDir({ prefix: 'melofon-wire-miss-' });
  const f = await fixture(dir, true);
  try {
    const id = IDS[2];
    const wire = String(preferredWireInt(id));
    const userId = (await f.store.users.credentials({ username: 'admin' }))!
      .user.id;
    await f.store.users.create(userId, {
      id: 'other-user',
      username: 'other',
      passwordEnc: 'unused-fixture',
      role: 'user',
    });
    assertEquals(await findPlaylistByWire(f.app, wire, 'other-user'), null);
    for (
      const [kind, lookup] of [
        ['track', () => findSongByWire(f.app, wire)],
        ['album', () => findAlbumByWire(f.app, wire)],
        ['artist', () => findArtistByWire(f.app, wire)],
        ['playlist', () => findPlaylistByWire(f.app, wire, userId)],
      ] as const
    ) {
      assertEquals(
        await f.app.hatData.integerIdOwner(kind, Number(wire)),
        null,
      );
      assertEquals((await lookup())?.id, id, kind);
      assertEquals(await f.app.hatData.integerIdOwner(kind, Number(wire)), id);
      assertEquals(await f.app.hatData.integerIdOwner(kind, 0), null);
      assertEquals(await f.app.hatData.integerIdOwner(kind, 1), null);
    }

    const app = {
      ...f.app,
      library: { ...f.app.library, listSongs: unexpectedBrowse },
      hatData: { ...f.app.hatData, integerIds: unexpectedBrowse },
    };
    assertEquals((await findSongByWire(app, wire))?.id, id);
  } finally {
    await f.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('unbrowsed colliding wire IDs use the permanent allocator', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-wire-collision-' });
  const f = await fixture(dir, true);
  try {
    assertEquals(await findSongByWire(f.app, '1'), null);
    assertEquals(await f.app.hatData.integerIdOwner('track', 1), null);
    assertEquals((await findSongByWire(f.app, '0'))?.id, IDS[0]);
    assertEquals((await findSongByWire(f.app, '2'))?.id, IDS[1]);
  } finally {
    await f.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('track projection and persisted reverse lookup never browse', async () => {
  function unexpectedBrowse(): never {
    throw new Error('Track projection and reverse lookup must not browse');
  }
  const dir = await Deno.makeTempDir({ prefix: 'melofon-wire-pages-' });
  const f = await fixture(dir, true);
  try {
    const emptyPage = await f.own('/search?type=tracks&query=Song&limit=0');
    assertEquals(emptyPage.status, 200);
    assertEquals((await emptyPage.json()).tracks, {
      items: [],
      total: 3,
      offset: 0,
      limit: 0,
    });
    assertEquals(await f.app.hatData.integerIdOwner('track', 9), null);
    const first = (await f.library.getSong(IDS[0]))!;
    const last = (await f.library.getSong(IDS[1]))!;
    const allocations: { kind: string; ids: string[] }[] = [];
    const app = {
      ...f.app,
      library: {
        ...f.app.library,
        listSongs: unexpectedBrowse,
        listAlbums: unexpectedBrowse,
        listArtists: unexpectedBrowse,
      },
      hatData: {
        ...f.app.hatData,
        integerIds(...args: Parameters<typeof f.app.hatData.integerIds>) {
          allocations.push({
            kind: args[0],
            ids: args[1].map((candidate) => candidate.id),
          });
          return f.app.hatData.integerIds(...args);
        },
      },
    };
    const projected = await trackPayload(app, first, {
      id: IDS[0],
      name: 'Artist 0',
    });
    assertEquals(allocations.splice(0), [
      { kind: 'track', ids: [IDS[0]] },
      { kind: 'album', ids: [IDS[0]] },
      { kind: 'artist', ids: [IDS[0]] },
    ]);
    assertEquals((await findSongByWire(app, String(projected.id)))?.id, IDS[0]);
    assertEquals(allocations, []);

    const collision = await trackPayload(app, last, null);
    assertNotEquals(projected.id, collision.id);
    assertEquals((await findSongByWire(app, String(collision.id)))?.id, IDS[1]);
    assertEquals((await findSongByWire(app, String(projected.id)))?.id, IDS[0]);
  } finally {
    await f.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('OwnTone shows a queued episode as a podcast without a path or address', async () => {
  const app = {} as Parameters<typeof queueItemsPayload>[0];
  const facts = {
    kind: 'episode' as const,
    channelId: 'podcast-1',
    title: 'Pilot',
    artistName: 'Test Show',
    durationMs: 61000,
  };
  const reference = { kind: 'episode' as const, id: 'episode-1' };
  assertEquals(
    await queueItemsPayload(app, [
      { id: 7, reference, facts },
      {
        id: 8,
        reference,
        facts: { ...facts, title: null, artistName: null, durationMs: null },
      },
    ]),
    [{
      id: 7,
      position: 0,
      title: 'Pilot',
      artist: 'Test Show',
      artist_sort: 'Test Show',
      album: 'Test Show',
      album_sort: 'Test Show',
      length_ms: 61000,
      media_kind: 'podcast',
      data_kind: 'file',
      uri: 'library:episode:episode-1',
      artwork_url: './artwork/podcast/podcast-1',
    }, {
      id: 8,
      position: 1,
      title: '',
      length_ms: 0,
      media_kind: 'podcast',
      data_kind: 'file',
      uri: 'library:episode:episode-1',
      artwork_url: './artwork/podcast/podcast-1',
    }],
  );
});
