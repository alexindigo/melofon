import { assert, assertEquals, assertRejects } from '@std/assert';
import { type ApiClient, createApiClient } from '../web/src/client/api.ts';
import { createArtworkCache } from '../web/src/client/artwork-cache.ts';
import { createCatalog } from '../web/src/client/catalog.ts';
import { createPlaylists } from '../web/src/client/playlists.ts';
import { ApiError, StaleEditError } from '../web/src/protocol/errors.ts';
import type { Me, Playlist, Server, Song } from '../web/src/protocol/types.ts';
import { playbackFixture, settled } from './helpers/web-playback.ts';

const baseUri = 'http://melofon.home/music/';
const owner = { id: 'owner', username: 'Playlist owner' };
const playlist: Playlist = {
  id: 'id /#',
  name: 'Evening',
  comment: null,
  owner,
  isPublic: false,
  createdAtMs: 1,
  updatedAtMs: 1,
  songCount: 4,
  durationMs: 2000,
  artwork: null,
};
const detailPath = '/playlists/id%20%2F%23';
const songsPath = `${detailPath}/songs`;
const fields = { name: ' Evening ', comment: null, isPublic: false };
const signal = () => new AbortController().signal;

function fixture(api?: ApiClient) {
  const f = playbackFixture();
  let me: Me | null = null;
  let features: string[] = [];
  const options = {
    ...f,
    api: api ?? f.api,
    baseUri,
    account: () => me,
    server: () => ({ api: { version: 1, features } } as Server),
  };
  const catalog = createCatalog({
    ...options,
    artwork: createArtworkCache(options),
    clock: { after: () => () => {} },
    seed: () => '1',
  });
  return {
    ...f,
    playlists: createPlaylists({ ...options, songs: catalog.playlistSongs }),
    signIn(id: string, rights: string[] = []) {
      me = {
        ...owner,
        id,
        rights,
        role: 'user',
        displayName: 'User',
        email: null,
        auth: { kind: 'session' },
        lastLoginAtMs: null,
        session: null,
      };
    },
    enableWrites(versioned = false) {
      features = versioned
        ? ['playlists-write', 'playlists-versioned']
        : ['playlists-write'];
    },
  };
}

function song(id: string): Song {
  return { id, artwork: null } as Song;
}

Deno.test('Web playlists gate writes on the feature and owner or admin rights', async () => {
  const f = fixture();
  await assertRejects(
    () => f.playlists.create(fields, signal()),
    Error,
    'cannot change',
  );
  f.signIn(owner.id);
  assertEquals(f.playlists.exportLink(playlist.id), undefined);
  assert(!f.playlists.canEdit(playlist));
  f.enableWrites();
  assert(f.playlists.canEdit(playlist));
  f.signIn('other');
  assert(f.playlists.canCreate());
  await assertRejects(
    () => f.playlists.remove(playlist, signal()),
    Error,
    'cannot change',
  );
  f.signIn('other', ['admin.privatePlaylists']);
  assert(f.playlists.canEdit(playlist));
  assertEquals(
    f.playlists.exportLink(playlist.id),
    `${baseUri}api/v1${detailPath}/m3u`,
  );
  assertEquals(f.calls.length, 0);
});

Deno.test('Web playlist reads resolve server prefixes, page, and refresh only on relevant changes', async () => {
  const f = fixture();
  const started = f.playlists.start();
  f.take('/playlists?offset=0').reply({
    playlists: [playlist],
    total: 2,
    offset: 0,
  });
  await started;
  const more = f.playlists.list.more();
  f.take('/playlists?offset=1').reply({
    playlists: [{ ...playlist, id: 'other' }],
    total: 2,
    offset: 1,
  });
  await more;
  assertEquals(f.playlists.list.state.data?.items.map(({ id }) => id), [
    playlist.id,
    'other',
  ]);
  const detail = f.playlists.resource<Playlist>();
  const load = detail.start((signal) =>
    f.playlists.detail(playlist.id, signal)
  );
  f.take(detailPath).reply({ playlist });
  await load;
  f.change({ libraries: { ids: '*', aspects: ['personal'] } });
  assertEquals(f.calls.length, 0);
  for (
    const change of [{ playlists: { ids: '*' as const, aspects: [] } }, {
      libraries: { ids: '*' as const, aspects: ['catalog'] },
    }]
  ) {
    f.change(change);
    f.take('/playlists?offset=0').reply({
      playlists: [playlist],
      total: 1,
      offset: 0,
    });
    f.take(detailPath).reply({ playlist: { ...playlist, name: 'Updated' } });
    await settled();
  }
  assertEquals(detail.state.data?.name, 'Updated');
  f.reconnect();
  const lateList = f.take('/playlists?offset=0');
  const lateDetail = f.take(detailPath);
  f.api.advanceGeneration();
  f.playlists.reset();
  lateList.reply({ playlists: [playlist], total: 1, offset: 0 });
  lateDetail.reply({ playlist });
  await settled();
  assertEquals(f.playlists.list.state.data, null);
  assertEquals(detail.state.data, null);

  const paths: string[] = [];
  const api = createApiClient({
    baseUri,
    onUnauthorized() {},
    fetch(input) {
      paths.push(input);
      return Promise.resolve(Response.json({ playlist }));
    },
  });
  const owner = createPlaylists({
    api,
    events: f.events,
    baseUri,
    account: () => null,
    server: () => null,
    songs: () => {
      throw Error('Not used');
    },
  });
  assertEquals(await owner.detail(playlist.id), playlist);
  assertEquals(paths, [`${baseUri}api/v1${detailPath}`]);
});

Deno.test('Web playlist writes preserve duplicate song IDs and fence delayed completion', async () => {
  const f = fixture();
  f.signIn(owner.id);
  f.enableWrites();
  const create = f.playlists.create(fields, signal(), ['a', 'a', 'b']);
  const post = f.take('/playlists', 'POST');
  assertEquals(post.options.body, {
    ...fields,
    name: 'Evening',
    songIds: ['a', 'a', 'b'],
  });
  post.reply({ playlist });
  assertEquals(await create, playlist);

  const append = f.playlists.append(playlist, ['b', 'a', 'b'], signal());
  const appendRequest = f.take(songsPath, 'POST');
  assertEquals(appendRequest.options.body, { songIds: ['b', 'a', 'b'] });
  appendRequest.reply({ playlist });
  await append;

  const edit = f.playlists.edit(
    playlist,
    { ...fields, isPublic: true },
    signal(),
  );
  const patch = f.take(detailPath, 'PATCH');
  assertEquals(patch.options.body, {
    ...fields,
    name: 'Evening',
    isPublic: true,
  });
  f.api.advanceGeneration();
  patch.reply({ playlist });
  await assertRejects(() => edit, DOMException, 'Session changed');
  const remove = f.playlists.remove(playlist, signal());
  f.take(detailPath, 'DELETE').reply(undefined);
  await remove;
});

Deno.test('Web playlist preconditions: every edit sends its own snapshot version', async () => {
  const f = fixture();
  f.signIn(owner.id);
  f.enableWrites(true);
  const snapshot = { ...playlist, version: 0 };
  const visible = {
    items: ['a', 'b', 'a'].map(song),
    offset: 0,
    total: 3,
    version: 4,
  };
  const append = f.playlists.append(snapshot, ['a', 'a'], signal());
  const posted = f.take(songsPath, 'POST');
  assertEquals(posted.options.body, {
    songIds: ['a', 'a'],
    expectedVersion: 0,
  });
  posted.reply({ playlist: snapshot });
  await append;
  const meta = f.playlists.edit(snapshot, fields, signal());
  const patched = f.take(detailPath, 'PATCH');
  assertEquals(patched.options.body, {
    ...fields,
    name: 'Evening',
    expectedVersion: 0,
  });
  patched.reply({ playlist: snapshot });
  await meta;
  const remove = f.playlists.remove(snapshot, signal());
  f.take(`${detailPath}?expectedVersion=0`, 'DELETE').reply(undefined);
  await remove;
  const removeSong = f.playlists.removeSong(snapshot, visible, 1, signal());
  f.take(`${songsPath}?indexes=1&expectedVersion=4`, 'DELETE').reply(undefined);
  await removeSong;
  const reorder = f.playlists.reorder(snapshot, visible, 1, 0, signal());
  const ordered = f.take(songsPath, 'PATCH');
  assertEquals(ordered.options.body, {
    songIds: ['b', 'a', 'a'],
    expectedVersion: 4,
  });
  ordered.reply({ playlist: snapshot });
  await reorder;
  assertEquals(f.calls.length, 0);
});

Deno.test('Web playlist preconditions: conflict reloads the displayed playlist and never replays', async () => {
  const f = fixture();
  f.signIn(owner.id);
  f.enableWrites(true);
  const snapshot = { ...playlist, version: 0 };
  const detail = f.playlists.resource<Playlist>();
  const tracks = f.playlists.page<Song>();
  const initialDetail = detail.start((signal) =>
    f.playlists.detail(playlist.id, signal)
  );
  f.take(detailPath).reply({ playlist: snapshot });
  await initialDetail;
  const initialTracks = tracks.start(f.playlists.songs(playlist.id));
  f.take(`${songsPath}?offset=0`).reply({
    songs: ['a', 'b'].map(song),
    offset: 0,
    total: 2,
    version: 0,
  });
  await initialTracks;
  assert(tracks.state.data);
  const remove = f.playlists.removeSong(
    snapshot,
    tracks.state.data,
    0,
    signal(),
  );
  const fails = assertRejects(
    () => remove,
    StaleEditError,
    'The playlist changed on another device; your change was not applied',
  );
  f.take(`${songsPath}?indexes=0&expectedVersion=0`, 'DELETE').reject(
    new ApiError(409, { code: 'playlist_conflict', details: { version: 1 } }),
  );
  await settled();
  f.take(detailPath).reply({ playlist: { ...snapshot, version: 1 } });
  f.take(`${songsPath}?offset=0`).reply({
    songs: ['b', 'a'].map(song),
    offset: 0,
    total: 2,
    version: 1,
  });
  await fails;
  assertEquals(tracks.state.data?.items.map((song) => song.id), ['b', 'a']);
  assertEquals(tracks.state.data?.version, 1);
  assertEquals(f.calls.length, 0);
});

Deno.test('Web playlist preconditions: paging never gives mixed rows a single version', async () => {
  const f = fixture();
  f.enableWrites(true);
  const tracks = f.playlists.page<Song>();
  function reply(offset: number, ids: string[], version: number) {
    f.take(`${songsPath}?offset=${offset}`).reply({
      songs: ids.map(song),
      offset,
      total: 4,
      version,
    });
  }
  const initial = tracks.start(f.playlists.songs(playlist.id));
  reply(0, ['a', 'b'], 0);
  await initial;
  const more = tracks.more();
  reply(2, ['a', 'd'], 1);
  await settled();
  reply(0, ['c', 'b'], 1);
  await more;
  assertEquals(tracks.state.data?.items.map(({ id }) => id), ['c', 'b']);
  assertEquals(tracks.state.data?.version, 1);
});

Deno.test('Web playlist preconditions: a partial reorder builds only from pages of the rendered version', async () => {
  for (const lastVersion of [2, 3]) {
    const f = fixture();
    f.signIn(owner.id);
    f.enableWrites(true);
    const visible = {
      items: ['a', 'b'].map(song),
      offset: 0,
      total: 3,
      version: 2,
    };
    const reorder = f.playlists.reorder(playlist, visible, 0, 1, signal());
    f.take(`${songsPath}?offset=0`).reply({
      songs: visible.items,
      offset: 0,
      total: 3,
      version: 2,
    });
    await settled();
    f.take(`${songsPath}?offset=2`).reply({
      songs: [song('a')],
      offset: 2,
      total: 3,
      version: lastVersion,
    });
    if (lastVersion === 2) {
      // The next task follows all promise continuations from the last page.
      await new Promise((resolve) => setTimeout(resolve, 0));
      const write = f.take(songsPath, 'PATCH');
      assertEquals(write.options.body, {
        songIds: ['b', 'a', 'a'],
        expectedVersion: 2,
      });
      write.reply({ playlist });
      await reorder;
    } else {await assertRejects(
        () => reorder,
        Error,
        'your change was not applied',
      );}
    assertEquals(f.calls.length, 0);
  }
});

function positionFixture(initial = ['a', 'b', 'c', 'd', 'e', 'a']) {
  let ids = [...initial];
  let updatedAtMs = playlist.updatedAtMs;
  let before: ((request: string) => void) | undefined;
  let after: ((request: string) => void) | undefined;
  const calls: string[] = [];
  const writes: unknown[] = [];
  const metadata = () => ({ ...playlist, updatedAtMs, songCount: ids.length });
  const api = createApiClient({
    baseUri,
    onUnauthorized() {},
    fetch(input, { method, body }) {
      const url = new URL(input);
      const path = url.pathname.replace('/music/api/v1', '');
      const request = `${method} ${path}${url.search}`;
      calls.push(request);
      before?.(request);
      let response: Response;
      if (method === 'GET' && path === detailPath) {
        response = Response.json({ playlist: metadata() });
      } else if (method === 'GET' && path === songsPath) {
        const offset = Number(url.searchParams.get('offset'));
        response = Response.json({
          songs: ids.slice(offset, offset + 2).map(song),
          offset,
          total: ids.length,
        });
      } else if (method === 'PATCH' && path === songsPath) {
        const { songIds } = JSON.parse(String(body));
        writes.push(songIds);
        ids = songIds;
        updatedAtMs++;
        response = Response.json({ playlist: metadata() });
      } else if (method === 'DELETE' && path === songsPath) {
        assertEquals(body, undefined);
        const index = Number(url.searchParams.get('indexes'));
        writes.push(index);
        ids.splice(index, 1);
        updatedAtMs++;
        response = new Response(null, { status: 204 });
      } else throw new Error(`Unexpected request: ${request}`);
      after?.(request);
      return Promise.resolve(response);
    },
  });
  const f = fixture(api);
  f.signIn(owner.id);
  f.enableWrites();
  const view = f.playlists.resource<Playlist>();
  const rendered = metadata();
  function changeOnce(
    phase: 'before' | 'after',
    request: string,
    replacement: string[],
    occurrence = 1,
    bump = true,
  ) {
    function change(call: string) {
      if (call !== request || --occurrence !== 0) return;
      ids = [...replacement];
      if (bump) updatedAtMs++;
    }
    if (phase === 'before') before = change;
    else after = change;
  }
  return {
    view,
    calls,
    writes,
    changeOnce,
    metadata,
    start: () =>
      view.start((signal) => f.playlists.detail(playlist.id, signal)),
    reorder: () => f.playlists.reorder(rendered, window(0), 0, 1, signal()),
    remove: (index: number, offset = index) =>
      f.playlists.removeSong(rendered, window(offset), index, signal()),
  };

  function window(offset: number) {
    return {
      items: initial.slice(offset, offset + 2).map(song),
      offset,
      total: initial.length,
    };
  }
}

const getDetail = `GET ${detailPath}`;
const getSongs = (offset: number) => `GET ${songsPath}?offset=${offset}`;

Deno.test('Web playlist reorder moves one occurrence and preserves the full multiset', async () => {
  const f = positionFixture();
  await f.reorder();
  assertEquals(f.writes, [['b', 'a', 'c', 'd', 'e', 'a']]);
  assertEquals(f.calls.slice(-2), [getDetail, `PATCH ${songsPath}`]);
});

Deno.test('Web playlist reorder reloads without writing on a changed snapshot', async (t) => {
  const swapped = ['a', 'b', 'c', 'e', 'd', 'a'];
  for (
    const [label, phase, request, replacement, occurrence, bump] of [
      ['before first page', 'before', getSongs(0), swapped, 1, true],
      ['between pages', 'after', getSongs(2), swapped, 1, true],
      ['after last page', 'after', getSongs(4), swapped, 1, true],
      ['after snapshot check', 'after', getDetail, swapped, 2, true],
      [
        'visible row differs',
        'before',
        getSongs(0),
        ['b', 'a', 'c', 'd', 'e', 'a'],
        1,
        false,
      ],
      [
        'catalog count changes',
        'after',
        getSongs(4),
        swapped.slice(0, -1),
        1,
        false,
      ],
      [
        'page total changes',
        'after',
        getSongs(2),
        swapped.slice(0, -1),
        1,
        false,
      ],
    ] as const
  ) {
    await t.step(label, async () => {
      const f = positionFixture();
      await f.start();
      f.changeOnce(phase, request, [...replacement], occurrence, bump);
      await assertRejects(f.reorder, Error, 'playlist changed');
      assertEquals(f.writes, []);
      assertEquals(f.view.state.data, f.metadata());
    });
  }
});

Deno.test('Web playlist removal checks absolute occurrences and both ends of a paged list', async (t) => {
  for (const index of [0, 2, 5]) {
    await t.step(`index ${index}`, async () => {
      const f = positionFixture();
      await f.remove(index, Math.max(0, index - 1));
      assertEquals(f.writes, [index]);
      const deleted = f.calls.indexOf(`DELETE ${songsPath}?indexes=${index}`);
      assertEquals(f.calls[deleted - 1], getDetail);
      assertEquals(f.calls[deleted + 1], getSongs(Math.max(0, index - 1)));
    });
  }
  await t.step('only occurrence', async () => {
    const f = positionFixture(['a']);
    await f.remove(0);
    assertEquals(f.writes, [0]);
    assertEquals(f.metadata().songCount, 0);
  });
});

Deno.test('Web playlist removal reloads without deleting when the occurrence or revision changed', async (t) => {
  for (
    const [label, phase, request, replacement, bump] of [
      ['position now holds a different song', 'before', getSongs(1), [
        'a',
        'c',
        'b',
        'd',
        'e',
        'a',
      ], false],
      ['edit after target read', 'after', getSongs(1), [
        'a',
        'b',
        'c',
        'e',
        'd',
        'a',
      ], true],
    ] as const
  ) {
    await t.step(label, async () => {
      const f = positionFixture();
      await f.start();
      f.changeOnce(phase, request, [...replacement], 1, bump);
      await assertRejects(() => f.remove(2), Error, 'playlist changed');
      assertEquals(f.writes, []);
      assertEquals(f.view.state.data, f.metadata());
    });
  }
});

Deno.test('Web playlist removal warns and reloads when an unconditional DELETE has an unexpected result', async (t) => {
  for (
    const [label, request, replacement] of [
      ['count differs', `DELETE ${songsPath}?indexes=2`, [
        'x',
        'a',
        'b',
        'c',
        'd',
        'e',
        'a',
      ]],
      [
        'neighbours differ despite expected count',
        `DELETE ${songsPath}?indexes=2`,
        ['a', 'c', 'b', 'd', 'e', 'a'],
      ],
      ['edit before read-back', getSongs(1), ['a', 'b', 'e', 'd', 'a']],
    ] as const
  ) {
    await t.step(label, async () => {
      const f = positionFixture();
      await f.start();
      f.changeOnce(
        'before',
        request,
        [...replacement],
        request === getSongs(1) ? 2 : 1,
      );
      await assertRejects(
        () => f.remove(2),
        Error,
        'Could not verify the removal',
      );
      assertEquals(f.writes, [2]);
      assertEquals(f.view.state.data, f.metadata());
    });
  }
});
