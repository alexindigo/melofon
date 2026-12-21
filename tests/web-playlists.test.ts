import { assert, assertEquals, assertRejects } from '@std/assert';
import { createApiClient } from '../web/src/client/api.ts';
import { createArtworkCache } from '../web/src/client/artwork-cache.ts';
import { createCatalog } from '../web/src/client/catalog.ts';
import { createPlaylists } from '../web/src/client/playlists.ts';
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

function fixture() {
  const f = playbackFixture();
  let me: Me | null = null;
  let features: string[] = [];
  const options = {
    ...f,
    baseUri,
    account: () => me,
    server: () => ({ api: { version: 1, features } } as Server),
  };
  const catalog = createCatalog({
    ...options,
    artwork: createArtworkCache(f),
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
    enableWrites() {
      features = ['playlists-write'];
    },
  };
}

function song(id: string): Song {
  return { id, artwork: null } as Song;
}

// The reader, page collector, and mutation each await the previous layer.
// Observe the request after the whole promise chain, not one microtask deep.
function drainReads(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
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

Deno.test('Web playlist reorder writes complete order; absolute removal and stale views are checked', async () => {
  const f = fixture();
  f.signIn(owner.id);
  f.enableWrites();
  const visible = { items: ['a', 'b'].map(song), offset: 0, total: 4 };
  const reordered = f.playlists.reorder(playlist, visible, 0, 1, signal());
  f.take(`${songsPath}?offset=0`).reply({
    songs: visible.items,
    offset: 0,
    total: 4,
  });
  await settled();
  f.take(`${songsPath}?offset=2`).reply({
    songs: ['a', 'c'].map(song),
    offset: 2,
    total: 4,
  });
  await settled();
  await drainReads();
  const patch = f.take(songsPath, 'PATCH');
  assertEquals(patch.options.body, { songIds: ['b', 'a', 'a', 'c'] });
  patch.reply({ playlist });
  await reordered;

  const remove = f.playlists.removeSong(
    playlist,
    { items: ['a', 'c'].map(song), offset: 2, total: 4 },
    3,
    signal(),
  );
  f.take(`${songsPath}?offset=3`).reply({
    songs: [song('c')],
    offset: 3,
    total: 4,
  });
  await settled();
  await drainReads();
  const deletion = f.take(`${songsPath}?indexes=3`, 'DELETE');
  assertEquals(deletion.options.body, undefined);
  deletion.reply(undefined);
  await remove;

  const stale = f.playlists.reorder(playlist, visible, 0, 1, signal());
  f.take(`${songsPath}?offset=0`).reply({
    songs: ['c', 'a'].map(song),
    offset: 0,
    total: 4,
  });
  await assertRejects(() => stale, Error, 'changed');
  assertEquals(f.calls.length, 0);
});
