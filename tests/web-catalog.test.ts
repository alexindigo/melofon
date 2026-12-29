import { assert, assertEquals, assertRejects, assertThrows } from '@std/assert';
import type { ApiClient, ApiOptions, ApiReply } from '../web/src/client/api.ts';
import { createArtworkCache } from '../web/src/client/artwork-cache.ts';
import { createCatalog, groupDiscs } from '../web/src/client/catalog.ts';
import {
  artworkUrl,
  resolvePlaybackArtwork,
} from '../web/src/client/catalog-query.ts';
import type {
  Clock,
  EventBus,
  Invalidations,
} from '../web/src/client/events.ts';
import {
  createPlayers,
  playbackArtist,
  playbackCover,
  playbackDuration,
  playbackTitle,
  playingSong,
  projectedPosition,
} from '../web/src/client/players.ts';
import type { AlbumDetail } from '../web/src/protocol/catalog.ts';
import { ApiError } from '../web/src/protocol/errors.ts';
import type {
  Album,
  Artwork,
  Me,
  PlayerDetails,
  Server,
  Song,
} from '../web/src/protocol/types.ts';

const base = 'http://melofon.home/music/api/v1/';
const cover: Artwork = {
  url: 'artwork/cover?v=123',
  version: '123',
  width: null,
  height: null,
  thumbHash: null,
  dominantColor: null,
};

interface Call {
  url: URL;
  options: ApiOptions;
  reply(data?: unknown): void;
  reject(error: unknown): void;
}

function fixture() {
  const calls: Call[] = [];
  let count = 0;
  const api: ApiClient = {
    get generation() {
      return count;
    },
    advanceGeneration() {
      return ++count;
    },
    request<T>(path: string, options: ApiOptions = {}): Promise<ApiReply<T>> {
      // Deliberately complete aborted requests too: each owner must fence
      // changes even if the transport has already accepted the reply.
      const { promise, resolve, reject } = Promise.withResolvers<ApiReply<T>>();
      const url = new URL(path.slice(1), base);
      calls.push({
        url,
        options,
        reject,
        reply: (data) =>
          resolve({ data: data as T, url: url.href, headers: new Headers() }),
      });
      return promise;
    },
  };
  const changes = new Set<(changes: Invalidations) => void>();
  const reconnects = new Set<() => void>();
  const events: Pick<EventBus, 'onChanged' | 'onReconnect'> = {
    onChanged(callback) {
      changes.add(callback);
      return () => changes.delete(callback);
    },
    onReconnect(callback) {
      reconnects.add(callback);
      return () => reconnects.delete(callback);
    },
  };
  function take(path: string, params: Record<string, string> = {}): Call {
    const call = calls.shift();
    assert(call, `Missing request ${path}`);
    assertEquals(call.url.pathname, new URL(path, base).pathname);
    assertEquals(Object.fromEntries(call.url.searchParams), params);
    return call;
  }
  return {
    api,
    events,
    calls,
    take,
    change(value: Invalidations) {
      for (const callback of changes) callback(value);
    },
    reconnect() {
      for (const callback of reconnects) callback();
    },
  };
}

function fakeClock(): Clock & { tick(ms: number): void } {
  let at = 0;
  const timers = new Map<() => void, number>();
  return {
    now() {
      return at;
    },
    after(ms, callback) {
      timers.set(callback, at + ms);
      return () => {
        timers.delete(callback);
      };
    },
    tick(ms) {
      at += ms;
      for (const [callback, time] of timers) {
        if (time <= at) {
          timers.delete(callback);
          callback();
        }
      }
    },
  };
}

function catalogFixture() {
  const f = fixture();
  const clock = fakeClock();
  let seeds = 0;
  const server = {
    version: 'test',
    api: { version: 1, features: ['personal'] },
    startedAtMs: 0,
    uptimeMs: 0,
    listens: null,
    hats: null,
    warnings: null,
    songsBatchMaxIds: 2,
  } as Server & { songsBatchMaxIds: number };
  const account = { rights: ['admin.libraries'] } as Me;
  const artwork = createArtworkCache(f);
  const catalog = createCatalog({
    ...f,
    artwork,
    clock,
    seed: () => `seed-${++seeds}`,
    server: () => server,
    account: () => account,
  });
  async function start() {
    const loading = catalog.start();
    f.take('libraries').reply({ libraries: [] });
    await loading;
  }
  return { ...f, artwork, clock, server, account, catalog, start };
}

function page<T, K extends string>(
  name: K,
  items: T[],
  offset = 0,
  total = items.length,
) {
  return { [name]: items, offset, total, limit: 1 };
}

async function settle() {
  // Drain continuations for invalidation-triggered reads, not a speed check.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

Deno.test('Web catalog: library invalidation preserves Retry until a read succeeds', async () => {
  const { change, catalog, start, take } = catalogFixture();
  await start();
  const libraries = catalog.libraries;
  const initial = libraries.refresh();
  const unavailable = new Error('Library read unavailable');
  take('libraries').reject(unavailable);
  await initial;
  assertEquals(libraries.state.error, unavailable);

  const invalidation = {
    libraries: { ids: '*' as const, aspects: ['catalog'] },
  };
  change(invalidation);
  assertEquals(libraries.state.busy, true);
  assertEquals(libraries.state.error, unavailable);
  const stillUnavailable = new Error('Library read still unavailable');
  take('libraries').reject(stillUnavailable);
  await settle();
  assertEquals(libraries.state.error, stillUnavailable);

  change(invalidation);
  assertEquals(libraries.state.error, stillUnavailable);
  take('libraries').reply({ libraries: [] });
  await settle();
  assertEquals(libraries.state.error, null);
  assertEquals(libraries.state.busy, false);
  catalog.dispose();
});

Deno.test('Web catalog: batch song reads dedupe pending IDs, chunk, and cache hits and misses', async () => {
  const { catalog, server, take, calls, artwork } = catalogFixture();
  server.api.features.push('songs-batch');
  const controller = new AbortController();
  const abandoned = assertRejects(
    () => catalog.song('s&1', controller.signal),
    DOMException,
  );
  const one = catalog.song('s&1');
  const two = catalog.song('s/2');
  const missing = assertRejects(
    () => catalog.song('missing'),
    ApiError,
    'Song not found',
  );
  await settle();
  const chunk = take('songs', { ids: 's&1,s/2' });
  const tail = take('songs', { ids: 'missing' });
  controller.abort();
  await abandoned;
  assertEquals(chunk.options.signal?.aborted, false);
  const duplicate = catalog.song('s/2');
  chunk.reply({
    songs: [{ id: 's&1', artwork: cover }, { id: 's/2', artwork: null }],
    missingIds: [],
  });
  tail.reply({ songs: [], missingIds: ['missing'] });
  const art = (await one).artwork;
  assertEquals(art?.url, `${base}artwork/cover?v=123`);
  assertEquals(artwork.known({ kind: 'song', id: 's&1' }), art);
  assertEquals(await two, await duplicate);
  assertEquals(await catalog.song('s&1'), await one);
  const error = await missing;
  assertEquals([error.status, error.code], [404, 'not_found']);
  await assertRejects(() => catalog.song('missing'), ApiError);
  assertEquals(calls.length, 0);
});

Deno.test('Web catalog: song invalidations cancel stale chunks and reload catalog and personal facts', async () => {
  const { catalog, server, take, start, change, reconnect } = catalogFixture();
  server.api.features.push('songs-batch');
  await start();
  const stale = assertRejects(() => catalog.song('s'), DOMException);
  await settle();
  const old = take('songs', { ids: 's' });
  change({ libraries: { ids: '*', aspects: ['catalog'] } });
  take('libraries').reply({ libraries: [] });
  await stale;
  assertEquals(old.options.signal?.aborted, true);
  old.reply({ songs: [{ id: 's', title: 'stale' }], missingIds: [] });
  for (
    const [title, invalidate] of [
      ['rescanned', () => {}],
      ['starred', () => change({ personal: { ids: ['s'], aspects: [] } })],
      ['reconnected', reconnect],
    ] as const
  ) {
    invalidate();
    if (title !== 'rescanned') take('libraries').reply({ libraries: [] });
    const fresh = catalog.song('s');
    await settle();
    take('songs', { ids: 's' }).reply({
      songs: [{ id: 's', title }],
      missingIds: [],
    });
    assertEquals((await fresh).title, title);
  }
});

Deno.test('Web catalog: song lookup falls back to detail without discovery and cancels on session change', async () => {
  const { catalog, api, take, calls, server } = catalogFixture();
  const legacy = catalog.song('one/two');
  await settle();
  take('songs/one%2Ftwo').reply({ song: { id: 'one/two' } });
  assertEquals((await legacy).id, 'one/two');

  server.api.features.push('songs-batch');
  const queued = assertRejects(() => catalog.song('queued'), DOMException);
  api.advanceGeneration();
  await queued;
  assertEquals(calls.length, 0);
  const stale = assertRejects(() => catalog.song('s'), DOMException);
  await settle();
  const old = take('songs', { ids: 's' });
  api.advanceGeneration();
  catalog.reset();
  await stale;
  assertEquals(old.options.signal?.aborted, true);
  old.reply({ songs: [{ id: 's', title: 'prior account' }], missingIds: [] });
  const fresh = catalog.song('s');
  await settle();
  take('songs', { ids: 's' }).reply({
    songs: [{ id: 's', title: 'new account' }],
    missingIds: [],
  });
  assertEquals((await fresh).title, 'new account');
});

Deno.test('Web catalog: a stale advertised song cap only reissues the rejected chunk', async () => {
  const { catalog, server, take, calls } = catalogFixture();
  server.api.features.push('songs-batch');
  const results = Promise.all(['a', 'b', 'c'].map((id) => catalog.song(id)));
  await settle();
  take('songs', { ids: 'a,b' }).reject(
    new ApiError(400, {
      code: 'invalid_field',
      details: { field: 'ids', limit: 1 },
    }),
  );
  take('songs', { ids: 'c' }).reply({ songs: [{ id: 'c' }], missingIds: [] });
  await settle();
  for (const id of ['a', 'b']) {
    take('songs', { ids: id }).reply({ songs: [{ id }], missingIds: [] });
  }
  assertEquals((await results).map(({ id }) => id), ['a', 'b', 'c']);
  assertEquals(calls.length, 0);
});

Deno.test('Web catalog: late scoped album and mix results cannot restore cleared song artwork', async () => {
  const { artwork, catalog, take, change, start } = catalogFixture();
  await start();
  const song = { id: 's', artwork: cover };
  const scope = ['only'];
  const album = catalog.album('a', scope);
  const albumRead = take('albums/a', { libraryId: 'only' });
  const mix = catalog.mix('album', 'a', scope);
  const mixRead = take('albums/a/mix', { libraryId: 'only' });

  change({ libraries: { ids: '*', aspects: ['catalog'] } });
  take('libraries').reply({ libraries: [] });
  albumRead.reply({ album: { id: 'a', artwork: null, songs: [song] } });
  assertEquals((await album).songs.map(({ id }) => id), ['s']);
  assertEquals(artwork.catalogSong('s'), undefined);
  const latest = { ...cover, version: 'fresh' };
  const detail = catalog.song('s');
  take('songs/s').reply({ song: { ...song, artwork: latest } });
  await detail;
  mixRead.reply(page('songs', [song]));
  assertEquals((await mix).map(({ id }) => id), ['s']);
  assertEquals(artwork.catalogSong('s')?.version, 'fresh');
});

Deno.test('Web catalog: shared albums reader keeps sticky random seed and loaded depth', async () => {
  const { catalog, take, calls, change, start } = catalogFixture();
  await start();
  const albums = catalog.page<Album>();
  const filters = {
    sort: 'random',
    libraryIds: ['left', 'right'],
    isStarred: true,
    minRating: 3,
  } as const;
  const params = {
    sort: 'random',
    seed: 'seed-1',
    libraryId: 'left,right',
    isStarred: 'true',
    minRating: '3',
  };
  const first = albums.start(catalog.albums(filters));
  take('albums', { ...params, offset: '0' }).reply(
    page('albums', [{ id: 'a', artwork: cover }], 0, 2),
  );
  await first;
  const data = albums.state.data;
  assert(data);
  assertEquals(data.items[0].artwork?.url, `${base}artwork/cover?v=123`);
  // Switching presentation just consumes the same snapshot (no view option
  // is part of the query or its cache key).
  assert(albums.state.data === data);
  assertEquals(calls.length, 0);
  const more = albums.more();
  take('albums', { ...params, offset: '1' }).reply(
    page('albums', [{ id: 'b', artwork: null }], 1, 2),
  );
  await more;
  assertEquals(albums.state.data?.items.map(({ id }) => id), ['a', 'b']);
  assertEquals(albums.more(), undefined);
  change({ libraries: { ids: '*', aspects: ['scan'] } });
  assertEquals(calls.length, 0);
  change({ libraries: { ids: '*', aspects: ['catalog'] } });
  take('libraries').reply({ libraries: [] });
  take('albums', { ...params, offset: '0' }).reply(
    page('albums', [{ id: 'c', artwork: null }], 0, 2),
  );
  await settle();
  take('albums', { ...params, offset: '1' }).reply(
    page('albums', [{ id: 'd', artwork: null }], 1, 2),
  );
  await settle();
  assertEquals(albums.state.data?.items.map(({ id }) => id), ['c', 'd']);
  const restart = albums.start(catalog.albums(filters));
  take('albums', { ...params, seed: 'seed-2', offset: '0' }).reply(
    page('albums', []),
  );
  await restart;
  catalog.dispose();
});

Deno.test('Web catalog: a list does not depend on the server facts of the moment, but each read uses them', async () => {
  const f = fixture();
  let features = ['personal'];
  let asked = 0;
  const catalog = createCatalog({
    ...f,
    artwork: createArtworkCache(f),
    clock: fakeClock(),
    seed: () => 'seed',
    server() {
      asked++;
      return { api: { version: 1, features } } as Server;
    },
    account: () => null,
  });
  for (const key of ['albums', 'artists', 'songs'] as const) {
    asked = 0;
    const read = catalog[key]({ isStarred: true, minRating: 3 });
    assertEquals(asked, 0, 'a view would start the list again with new facts');
    for (const [offered, filtered] of [[['personal'], true], [[], false]]) {
      features = offered as string[];
      const loading = read(0, new AbortController().signal);
      const call = f.calls.shift()!;
      assertEquals(call.url.searchParams.has('isStarred'), filtered);
      assertEquals(call.url.searchParams.has('minRating'), filtered);
      call.reply(page(key, []));
      await loading;
    }
  }
  catalog.dispose();
});

Deno.test('Web catalog: one list never mixes rows with and without a personal filter', async () => {
  const f = fixture();
  let features: string[] = [];
  const catalog = createCatalog({
    ...f,
    artwork: createArtworkCache(f),
    clock: fakeClock(),
    seed: () => 'seed',
    server: () => ({ api: { version: 1, features } } as Server),
    account: () => null,
  });
  const artists = catalog.page<{ id: string }>();
  function answer(offset: number, filtered: boolean, ids: string[]) {
    const call = f.calls.shift()!;
    assertEquals([
      call.url.searchParams.get('offset'),
      call.url.searchParams.has('isStarred'),
    ], [String(offset), filtered]);
    call.reply(page('artists', ids.map((id) => ({ id })), offset, 4));
  }
  const ids = () => artists.state.data?.items.map(({ id }) => id);
  const first = artists.start(
    catalog.artists({ isStarred: true }) as Parameters<typeof artists.start>[0],
  );
  answer(0, false, ['a', 'b']);
  await first;
  const more = artists.more();
  answer(2, false, ['c', 'd']);
  await more;
  // The facts of the server change between two pages of a refresh.
  const refreshed = artists.refresh();
  answer(0, false, ['a', 'b']);
  features = ['personal'];
  await settle();
  answer(2, true, ['y', 'z']);
  await refreshed;
  assertEquals(ids(), ['a', 'b']);
  // The next page brings the filtered list from its start.
  const next = artists.more();
  answer(2, true, ['y', 'z']);
  await settle();
  answer(0, true, ['w', 'x']);
  await next;
  assertEquals(ids(), ['w', 'x']);
  const last = artists.more();
  answer(2, true, ['y', 'z']);
  await last;
  assertEquals(ids(), ['w', 'x', 'y', 'z']);
  catalog.dispose();
});

Deno.test('Web catalog: index jump, filter switch and session reset fence stale data', async () => {
  const { catalog, api, take, calls, start } = catalogFixture();
  await start();
  const artists = catalog.page();
  const index = [{ key: 'S', label: 'S', offset: 17, count: 4 }];
  const first = artists.start(catalog.artists({ index: true }));
  take('artists', { index: 'true', offset: '0' }).reply({
    ...page('artists', [{ id: 'a' }], 0, 30),
    index,
  });
  await first;
  assertEquals(artists.state.data?.index, index);
  const jump = artists.jump(index[0].offset);
  const stale = take('artists', { index: 'true', offset: '17' });
  const next = artists.start(
    catalog.artists({ isStarred: true, libraryIds: ['source'] }),
  );
  const fresh = take('artists', {
    isStarred: 'true',
    libraryId: 'source',
    offset: '0',
  });
  assert(stale.options.signal?.aborted);
  stale.reply(page('artists', [{ id: 'stale' }], 17, 30));
  await jump;
  assertEquals(artists.state.data, null);
  fresh.reply(page('artists', [{ id: 'only-favorite' }]));
  await next;
  assertEquals(artists.state.data?.items, [{ id: 'only-favorite' }]);
  const refresh = artists.refresh();
  const oldSession = take('artists', {
    isStarred: 'true',
    libraryId: 'source',
    offset: '0',
  });
  api.advanceGeneration();
  catalog.reset();
  oldSession.reply(page('artists', [{ id: 'old-session' }]));
  await refresh;
  assert(oldSession.options.signal?.aborted);
  assertEquals(artists.state, { data: null, busy: false, error: null });
  assertEquals(artists.refresh(), undefined);
  assertEquals(calls.length, 0);
  catalog.dispose();
});

Deno.test('Web catalog: detail, folder, genre, mix and inspector routes preserve API shapes', async () => {
  const { catalog, take, start } = catalogFixture();
  await start();
  const signal = new AbortController().signal;
  const album = catalog.album('a/b', ['local'], signal);
  take('albums/a%2Fb', { libraryId: 'local' }).reply({
    album: {
      artwork: null,
      metadata: { discTitles: [{ disc: 2, title: 'Live' }] },
      songs: [{ id: 's1', disc: null, artwork: null }, {
        id: 's2',
        disc: 2,
        artwork: null,
      }, { id: 's3', disc: 1, artwork: null }],
    },
  });
  assertEquals(
    groupDiscs(await album).map((
      { disc, title, songs },
    ) => [disc, title, songs.map(({ id }) => id)]),
    [[1, null, ['s1', 's3']], [2, 'Live', ['s2']]],
  );
  const info = catalog.artistInfo('a', ['local'], signal);
  take('artists/a/info', { libraryId: 'local' }).reply({
    info: {
      biography: { text: '<em>literal</em>' },
      similarArtists: [{ present: false, name: 'Absent' }],
    },
  });
  assertEquals((await info).biography?.text, '<em>literal</em>');
  const artist = catalog.artist('various', [], signal);
  take('artists/various').reply({ artist: { id: 'various', artwork: null } });
  assertEquals((await artist).id, 'various');
  const albumPage = catalog.artistAlbums('a', ['local'])(5, signal);
  take('artists/a/albums', { libraryId: 'local', offset: '5' }).reply(
    page('albums', [{ id: 'a1' }], 5, 6),
  );
  assertEquals((await albumPage).offset, 5);
  for (
    const [path, result] of [
      ['artists/a/top-songs', catalog.topSongs('a', ['local'], signal)],
      ['songs/s/mix', catalog.mix('song', 's', ['local'], signal)],
    ] as const
  ) {
    // The two already-started reads are independent.
    take(path, { libraryId: 'local' }).reply({ songs: [{ id: 's' }] });
    assertEquals((await result)[0].id, 's');
  }
  const folders = catalog.folders(['local'], 'A & B/Live', {
    folderOffset: 1,
    songOffset: 4,
  }, signal);
  const folderReply = {
    folder: { libraryId: 'local', path: 'A & B/Live', name: 'Live' },
    folders: { folders: [], offset: 1, total: 1, limit: 1 },
    songs: { songs: [], offset: 4, total: 4, limit: 1 },
  };
  take('folders', {
    libraryId: 'local',
    path: 'A & B/Live',
    folderOffset: '1',
    songOffset: '4',
  }).reply(folderReply);
  assertEquals(await folders, folderReply);
  const genres = catalog.genres(['local'])(0, signal);
  take('genres', { libraryId: 'local', offset: '0' }).reply(
    page('genres', [{ name: 'Jazz' }]),
  );
  assertEquals((await genres).items[0].name, 'Jazz');
  const songs = catalog.songs({
    sort: '-year',
    genre: 'Jazz',
    fromYear: 1970,
    toYear: 1980,
  })(0, signal);
  take('songs', {
    sort: '-year',
    genre: 'Jazz',
    fromYear: '1970',
    toYear: '1980',
    offset: '0',
  }).reply(page('songs', [{ id: 's' }]));
  assertEquals((await songs).items[0].id, 's');
  const song = catalog.song('s', signal);
  take('songs/s').reply({ song: { id: 's', artwork: null } });
  assertEquals((await song).id, 's');
  const playlists = catalog.songPlaylists('s')(1, signal);
  take('songs/s/playlists', { offset: '1' }).reply(
    page('playlists', [{ id: 'p' }], 1, 2),
  );
  assertEquals((await playlists).items[0].id, 'p');
  assertEquals(
    artworkUrl(cover, `${base}albums`, 128)?.href,
    `${base}artwork/cover?v=123&size=128`,
  );
  assertEquals(
    artworkUrl({ ...cover, url: '//other.home/cover.jpg' }, base),
    null,
  );
  assertEquals(groupDiscs({ songs: [] } as unknown as AlbumDetail), []);
  catalog.dispose();
});

Deno.test('Web catalog: a personal write stays pending until the surviving refresh publishes', async () => {
  const { catalog, take, change, start, calls } = catalogFixture();
  await start();
  const songs = catalog.page<Song>();
  const params = { offset: '0' };
  const initial = songs.start(catalog.songs());
  const personal = {
    isStarred: false,
    starredAtMs: null,
    rating: null,
    playCount: 0,
    lastPlayedAtMs: null,
  };
  const before = { id: 's', personal };
  const after = {
    id: 's',
    personal: { ...personal, isStarred: true, starredAtMs: 1 },
  };
  take('songs', params).reply(page('songs', [before]));
  await initial;

  let finished = false;
  const write = catalog.setStar('song', 's', true).then(() => finished = true);
  take('songs/s/star').reply({ personal: after.personal });
  await settle();
  take('libraries').reply({ libraries: [] });
  const first = take('songs', params);
  assertEquals(finished, false, 'Still showing pre-write personal state');

  change({ personal: { ids: ['s'], aspects: ['star'] } });
  take('libraries').reply({ libraries: [] });
  const surviving = take('songs', params);
  assert(first.options.signal?.aborted);
  await settle();
  assertEquals(finished, false, 'A superseded read did not reconcile the row');
  assert(catalog.personalWriting('song', 's'));
  assert(!catalog.personalWriting('album', 's'));
  void catalog.setStar('song', 's', true);
  void catalog.setRating('song', 's', 4);
  assertEquals(calls.length, 0, 'The shared item remains guarded');
  surviving.reply(page('songs', [after]));
  await write;
  assert(!catalog.personalWriting('song', 's'));
  first.reply(page('songs', [before]));
  await settle();
  assertEquals(songs.state.data?.items[0].personal, after.personal);
  songs.dispose();
  catalog.dispose();
});

Deno.test('Web catalog: rating waits for a superseding search read, and reset fences old writes', async () => {
  const { api, catalog, take, change, clock, calls, start } = catalogFixture();
  await start();
  const search = catalog.search();
  search.set('first');
  clock.tick(250);
  const query = { query: 'first' };
  take('search', query).reply(results('first'));
  await settle();
  const id = 'first-song';
  const path = `songs/${id}/rating`;
  const writing = catalog.setRating('song', id, 4);
  take(path).reply();
  await settle();
  take('libraries').reply({ libraries: [] });
  const obsolete = take('search', query);
  change({ personal: { ids: [id], aspects: ['rating'] } });
  take('libraries').reply({ libraries: [] });
  const replacement = take('search', query);
  assert(obsolete.options.signal?.aborted);
  assert(catalog.personalWriting('song', id));
  const after = results('first');
  replacement.reply({
    ...after,
    songs: {
      ...after.songs,
      songs: [{ id, personal: { rating: 4 } }],
    },
  });
  await writing;
  assertEquals(search.state.data?.songs.songs[0].personal.rating, 4);
  obsolete.reply(results('old'));

  const old = catalog.setRating('song', id, null);
  const oldWrite = take(path);
  api.advanceGeneration();
  catalog.reset();
  assert(oldWrite.options.signal?.aborted);
  assert(!catalog.personalWriting('song', id));
  await start();
  const current = catalog.setRating('song', id, 2);
  const currentWrite = take(path);
  oldWrite.reject(new Error('Old session'));
  await old;
  assert(catalog.personalWriting('song', id));
  assertEquals(calls.length, 0);
  currentWrite.reply();
  await settle();
  take('libraries').reply({ libraries: [] });
  await current;
  assert(!catalog.personalWriting('song', id));
  search.dispose();
  catalog.dispose();
});

Deno.test('Web catalog: personal writes refresh consumers; onboarding sends one authorized write', async () => {
  const { catalog, account, server, take, change, reconnect, calls, start } =
    catalogFixture();
  await start();
  const favorites = catalog.page<Song>();
  const favoritesParams = { isStarred: 'true', offset: '0' };
  const first = favorites.start(catalog.songs({ isStarred: true }));
  take('songs', favoritesParams).reply(page('songs', []));
  await first;
  for (
    const [method, changeStar] of [['PUT', true], ['DELETE', false]] as const
  ) {
    const write = catalog.setStar('song', 's', changeStar);
    const request = take('songs/s/star');
    assertEquals(request.options.method, method);
    request.reply();
    await settle();
    take('libraries').reply({ libraries: [] });
    take('songs', favoritesParams).reply(
      page('songs', changeStar ? [{ id: 's' }] : []),
    );
    await write;
    assertEquals(
      favorites.state.data?.items.map(({ id }) => id),
      changeStar ? ['s'] : [],
    );
  }
  const rate = catalog.setRating('album', 'a', null);
  const rating = take('albums/a/rating');
  assertEquals([rating.options.method, rating.options.body], ['PUT', {
    rating: null,
  }]);
  rating.reply({ personal: { rating: null } });
  await settle();
  take('libraries').reply({ libraries: [] });
  take('songs', favoritesParams).reply(page('songs', []));
  await rate;
  change({ personal: { ids: ['s'], aspects: ['star'] } });
  take('libraries').reply({ libraries: [] });
  take('songs', favoritesParams).reply(page('songs', [{ id: 'external' }]));
  await settle();
  assertEquals(favorites.state.data?.items[0].id, 'external');
  await catalog.setStar('artist', 'various', true);
  await catalog.setRating('artist', 'unknown', 2);
  server.api.features.length = 0;
  await catalog.setStar('song', 's', true);
  const noPersonal = favorites.start(
    catalog.songs({ isStarred: true, minRating: 3 }),
  );
  take('songs', { offset: '0' }).reply(page('songs', []));
  await noPersonal;
  const create = catalog.addLibrary('Vinyl', '/music/Vinyl');
  const request = take('admin/libraries');
  assertEquals([request.options.method, request.options.body], ['POST', {
    name: 'Vinyl',
    path: '/music/Vinyl',
  }]);
  request.reply();
  await create;
  take('libraries').reply({
    libraries: [{ id: 'l', name: 'Vinyl', isAvailable: true }],
  });
  take('songs', { offset: '0' }).reply(page('songs', []));
  await settle();
  assertEquals(catalog.libraries.state.data?.[0].id, 'l');
  account.rights.length = 0;
  await catalog.addLibrary('Absent right', '/music/Other');
  assertEquals(calls.length, 0);
  reconnect();
  take('libraries').reply({ libraries: [] });
  take('songs', { offset: '0' }).reply(page('songs', []));
  catalog.dispose();
});

function results(token: string) {
  return {
    artists: page('artists', [{ id: `${token}-artist` }], 0, 2),
    albums: page('albums', [{ id: `${token}-album` }], 0, 2),
    songs: page('songs', [{ id: `${token}-song` }], 0, 2),
  };
}

Deno.test('Web search: debounce fences superseded replies and paging merges only the requested categories', async () => {
  const { catalog, clock, take, calls, start } = catalogFixture();
  await start();
  const search = catalog.search();
  search.set('discard');
  clock.tick(249);
  assertEquals(calls.length, 0);
  search.set('old');
  clock.tick(250);
  const old = take('search', { query: 'old' });
  search.set('  Jazz & Soul ', ['a', 'b']);
  assert(old.options.signal?.aborted);
  clock.tick(250);
  const query = { query: 'Jazz & Soul', libraryId: 'a,b' };
  take('search', query).reply(results('first'));
  old.reply(results('stale'));
  await settle();
  assertEquals(search.state.data?.songs.songs[0].id, 'first-song');
  const artists = search.more('artists');
  const artistPage = take('search', {
    ...query,
    artistOffset: '1',
    albumLimit: '1',
    songLimit: '1',
  });
  const songs = search.more('songs');
  const second = results('second');
  take('search', {
    ...query,
    songOffset: '1',
    albumLimit: '1',
    artistLimit: '1',
  }).reply({ ...second, songs: { ...second.songs, offset: 1 } });
  await songs;
  const third = results('third');
  artistPage.reply({ ...third, artists: { ...third.artists, offset: 1 } });
  await artists;
  assertEquals(search.state.data?.songs.songs.map(({ id }) => id), [
    'first-song',
    'second-song',
  ]);
  assertEquals(search.state.data?.artists.artists.map(({ id }) => id), [
    'first-artist',
    'third-artist',
  ]);
  assertEquals(search.state.data?.albums.albums.map(({ id }) => id), [
    'first-album',
  ]);
  assertEquals(search.more('songs'), undefined);
  const albums = search.more('albums');
  const pending = take('search', {
    ...query,
    albumOffset: '1',
    artistLimit: '1',
    songLimit: '1',
  });
  catalog.reset();
  pending.reply(results('discard'));
  await albums;
  assert(pending.options.signal?.aborted);
  assertEquals(search.state.data, null);
  search.dispose();
  catalog.dispose();
});

Deno.test('Web search invalidation rereads each loaded group before publishing and fences query changes', async () => {
  const { catalog, clock, take, calls, start, change } = catalogFixture();
  await start();
  const search = catalog.search();
  const query = { query: 'Jazz', libraryId: 'a' };
  const later = {
    ...query,
    songOffset: '1',
    artistLimit: '1',
    albumLimit: '1',
  };
  search.set('Jazz', ['a']);
  clock.tick(250);
  take('search', query).reply(results('first'));
  await settle();
  const more = search.more('songs');
  const second = results('second');
  take('search', later).reply({
    ...second,
    songs: { ...second.songs, offset: 1 },
  });
  await more;

  function invalidate() {
    change({ personal: { ids: ['s'], aspects: ['star'] } });
    take('libraries').reply({ libraries: [] });
    take('search', query).reply(results('fresh'));
  }
  invalidate();
  await settle();
  assertEquals(search.state.data?.songs.songs.map(({ id }) => id), [
    'first-song',
    'second-song',
  ]);
  const tail = results('fresh-tail');
  take('search', { ...later, songLimit: '1' }).reply({
    ...tail,
    songs: { ...tail.songs, offset: 1 },
  });
  await settle();
  assertEquals(search.state.data?.songs.songs.map(({ id }) => id), [
    'fresh-song',
    'fresh-tail-song',
  ]);
  assertEquals(search.state.data?.albums.albums.map(({ id }) => id), [
    'fresh-album',
  ]);

  invalidate();
  await settle();
  const outdated = take('search', { ...later, songLimit: '1' });
  search.set('Soul', ['a']);
  assert(outdated.options.signal?.aborted);
  clock.tick(250);
  take('search', { ...query, query: 'Soul' }).reply(results('new'));
  outdated.reply({ ...tail, songs: { ...tail.songs, offset: 1 } });
  await settle();
  assertEquals(search.state.data?.songs.songs.map(({ id }) => id), [
    'new-song',
  ]);
  assertEquals(calls.length, 0);
  search.dispose();
  catalog.dispose();
});

Deno.test('Web search rejects a refresh whose tail total is smaller than its loaded prefix', async () => {
  const { catalog, clock, take, start } = catalogFixture();
  await start();
  const search = catalog.search();
  const query = { query: 'Jazz' };
  const later = {
    ...query,
    songOffset: '1',
    artistLimit: '1',
    albumLimit: '1',
  };
  search.set('Jazz');
  clock.tick(250);
  take('search', query).reply(results('first'));
  await settle();
  const more = search.more('songs');
  const second = results('second');
  take('search', later).reply({
    ...second,
    songs: { ...second.songs, offset: 1 },
  });
  await more;
  const before = search.state.data;

  const refresh = search.refresh();
  take('search', query).reply(results('fresh'));
  await settle();
  const shrunk = results('shrunk');
  take('search', { ...later, songLimit: '1' }).reply({
    ...shrunk,
    songs: { ...shrunk.songs, offset: 1, songs: [], total: 0 },
  });
  await refresh;
  assert(search.state.data === before, 'Do not publish a partial refresh');
  assert(search.state.error instanceof Error);

  const retry = search.refresh();
  take('search', query).reply({
    ...shrunk,
    songs: { ...shrunk.songs, songs: [], total: 0 },
  });
  await retry;
  assertEquals(search.state.data?.songs.songs, []);
  assertEquals(search.state.data?.songs.total, 0);
  assertEquals(search.state.error, null);
  search.dispose();
  catalog.dispose();
});

function player(id: string, queueVersion = 11): PlayerDetails {
  return {
    id,
    isDefault: id === 'default',
    name: id,
    state: 'paused',
    queueVersion,
  } as PlayerDetails;
}

Deno.test('Web players: remembered selection, stale reply fencing, WS and reconnect', async () => {
  const { take, change, reconnect, calls, api, events } = fixture();
  let remembered = 'other';
  const players = createPlayers({
    api,
    events,
    remembered: () => remembered,
    remember: (id) => {
      remembered = id;
    },
  });
  const started = players.start();
  const available = [player('default'), player('other')];
  take('players').reply({ players: available });
  await settle();
  const stale = take('players/other');
  players.select('default');
  assertEquals(players.state.selectedId, 'default');
  assertEquals(remembered, 'default');
  assert(stale.options.signal?.aborted);
  take('players/default').reply({ player: available[0] });
  stale.reply({ player: available[1] });
  await started;
  assertEquals(players.state.player?.id, 'default');
  change({ queue: { ids: ['other'], aspects: ['items'] } });
  assertEquals(calls.length, 0);
  change({ queue: { ids: ['default'], aspects: ['items'] } });
  take('players/default').reply({ player: player('default', 12) });
  await settle();
  assertEquals(players.state.player?.queueVersion, 12);
  reconnect();
  take('players').reply({ players: [player('other')] });
  await settle();
  const obsolete = take('players/other');
  api.advanceGeneration();
  players.reset();
  obsolete.reply({ player: player('other') });
  await settle();
  assertEquals(players.state.player, null);
  players.dispose();
});

Deno.test('Web players: conflict refreshes without replay and enqueue intent sends exact payloads', async () => {
  const { take, calls, api, events } = fixture();
  const players = createPlayers({
    api,
    events,
    remembered: () => 'not-listed',
    remember: () => {},
  });
  const started = players.start();
  take('players').reply({ players: [player('other'), player('default')] });
  await settle();
  take('players/default').reply({ player: player('default') });
  await started;
  const references = [{ kind: 'album', id: 'a' }] as const;
  const pending = players.enqueue(references, {
    clear: true,
    startPlaying: true,
  });
  const rejected = assertRejects(() => pending, ApiError);
  const replace = take('players/default/queue/items');
  assertEquals([replace.options.method, replace.options.body], ['POST', {
    references,
    clear: true,
    startPlaying: true,
    expectedVersion: 11,
  }]);
  replace.reject(
    new ApiError(409, {
      code: 'queue_conflict',
      message: 'Queue changed',
    }),
  );
  await settle();
  take('players/default').reply({ player: player('default', 12) });
  await rejected;
  assertEquals(calls.length, 0);
  assertEquals(players.state.player?.queueVersion, 12);
  for (const where of ['next', 'end', 'mix'] as const) {
    const append = players.enqueue(references, { where });
    const request = take('players/default/queue/items');
    assertEquals([request.options.method, request.options.body], ['POST', {
      references,
      where,
    }]);
    request.reply();
    await settle();
    take('players/default').reply({ player: player('default') });
    await append;
  }
  for (const command of ['play', 'pause', 'next', 'previous'] as const) {
    const transport = players.command(command);
    const request = take(`players/default/${command}`);
    assertEquals([request.options.method, request.options.body], [
      'POST',
      undefined,
    ]);
    request.reply();
    await settle();
    take('players/default').reply({ player: player('default') });
    await transport;
  }
  players.dispose();
});

Deno.test('Web players: a prepared queue action cannot follow a player switch, even back to the same ID', async () => {
  const { take, calls, api, events } = fixture();
  const players = createPlayers({
    api,
    events,
    remembered: () => null,
    remember: () => {},
  });
  const started = players.start();
  take('players').reply({ players: [player('default'), player('other')] });
  await settle();
  take('players/default').reply({ player: player('default') });
  await started;
  const target = players.captureQueueTarget();
  assert(target);
  players.select('other');
  take('players/other').reply({ player: player('other') });
  await settle();
  players.select('default');
  take('players/default').reply({ player: player('default') });
  await settle();
  const references = [{ kind: 'song', id: 'seed' }] as const;
  assertThrows(
    () => target(references, { where: 'next' }),
    Error,
    'selected player changed',
  );
  assertEquals(calls.length, 0);
  const current = players.captureQueueTarget();
  assert(current);
  const queued = current(references, { where: 'next' });
  const write = take('players/default/queue/items');
  assertEquals(write.options.body, {
    references: [...references],
    where: 'next',
  });
  write.reply();
  await settle();
  take('players/default').reply({ player: player('default') });
  await queued;
  players.dispose();
});

Deno.test('Web players: empty and populated idle queues have distinct transport availability', async () => {
  const { take, api, events, change } = fixture();
  const players = createPlayers({
    api,
    events,
    remembered: () => null,
    remember: () => {},
  });
  const idle = { ...player('default'), current: null };
  const started = players.start();
  take('players').reply({ players: [idle] });
  await settle();
  take('players/default').reply({ player: idle });
  await settle();
  take('players/default/queue', { view: 'all', limit: '1' }).reply({
    total: 0,
  });
  await started;
  assertEquals(players.state.hasQueueItems, false);
  change({ queue: { ids: ['default'], aspects: ['items'] } });
  take('players/default').reply({ player: idle });
  await settle();
  take('players/default/queue', { view: 'all', limit: '1' }).reply({
    total: 1,
  });
  await settle();
  assertEquals(players.state.hasQueueItems, true);
  players.dispose();
});

Deno.test('Web playback title uses media facts, not the server player label', () => {
  const current = {
    label: 'melofon',
    kind: 'song',
    song: { label: 'Music track' },
  } as NonNullable<PlayerDetails['current']>;
  assertEquals(playbackTitle(current), 'Music track');
  assertEquals(playbackTitle(null), 'Nothing playing');
});

Deno.test('Web playback shows an episode with its podcast, length and cover', () => {
  const artwork = {
    url: '/api/v1/artwork/podcast%3Ap?v=1',
    version: '1',
    width: 1,
    height: 1,
    thumbHash: null,
    dominantColor: null,
  };
  const episode = {
    id: 'e',
    title: 'Pilot',
    podcastId: 'p',
    podcastTitle: 'Test Show',
    durationMs: 61000,
    artwork,
  };
  const item = resolvePlaybackArtwork(
    { kind: 'episode' as const, episode },
    'http://melofon.home/music/api/v1/players/1',
  );
  assertEquals(playbackTitle(item), 'Pilot');
  assertEquals(playbackArtist(item), 'Test Show');
  assertEquals(playbackDuration(item), 61000);
  assertEquals(playbackCover(item), {
    media: { kind: 'episode', id: 'e' },
    artwork: { ...artwork, url: `http://melofon.home${artwork.url}` },
  });
  const untitled = {
    kind: 'episode' as const,
    episode: { ...episode, title: null },
  };
  assertEquals(playbackTitle(untitled), 'Test Show');
  assertEquals(
    playbackTitle({
      kind: 'episode',
      episode: { ...episode, title: null, podcastTitle: null },
    }),
    'Untitled episode',
  );
  const media = {
    title: 'FM',
    artistName: null,
    durationMs: null,
    mode: 'live' as const,
    isSeekable: false,
    streamTitle: null,
  };
  assertEquals(playbackCover({ kind: 'station', media }), null);
  assertEquals(playbackDuration({ kind: 'station', media }), null);
  assertEquals(playbackCover(null), null);
});

Deno.test('Web playback clock: offset, playback rate, pause and duration', () => {
  const current = { kind: 'song', playbackRate: 2, song: { id: 's' } } as const;
  const playing = {
    ...player('default'),
    current,
    state: 'playing',
    positionAtMs: 1000,
    positionMs: 100,
    durationMs: 1000,
  } as PlayerDetails;
  assertEquals(projectedPosition(playing, 1000, 100), 300);
  assertEquals(projectedPosition(playing, 0, 100), 100);
  assertEquals(projectedPosition(playing, 1600, 100), 1000);
  assertEquals(
    projectedPosition({ ...playing, state: 'paused' }, 1600, 100),
    100,
  );
  assertEquals(
    projectedPosition(
      { ...playing, current: { ...playing.current!, playbackRate: 0 } },
      1600,
      100,
    ),
    100,
  );
  assertEquals(projectedPosition({ ...playing, current: null }, 1600, 100), 0);
  assertEquals(playingSong(playing)?.id, 's');
  assertEquals(playingSong({ ...playing, state: 'paused' }), null);
});
