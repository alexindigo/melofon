import {
  assert,
  assertEquals,
  assertStringIncludes,
  assertThrows,
} from '@std/assert';
import {
  shareChanges,
  shareIds,
  shareKind,
  shareOf,
} from '../layers/melofon/shares.ts';
import { createLibraries } from '../src/libraries.ts';
import { createPlaylists } from '../src/playlists.ts';
import { createScan } from '../src/scan.ts';
import { createLibrary } from '../src/library.ts';
import { createShares } from '../src/shares.ts';
import { apiFixture, error, unixMs } from './helpers/api.ts';

type Fixture = Awaited<ReturnType<typeof apiFixture>>;
const collection = '/api/v1/shares';

function shareApi(f: Fixture, credential: string, prefix = '') {
  const path = `${prefix}${collection}`;
  return {
    post: (body: unknown) => f.json(path, 'POST', body, credential),
    get: (suffix = '') => f.get(`${path}${suffix}`, credential),
    patch: (id: string, body: unknown) =>
      f.json(`${path}/${id}`, 'PATCH', body, credential),
    remove: (id: string) =>
      f.request(`${path}/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bearer ${credential}` },
      }),
  };
}

async function resource(response: Response, status = 200) {
  assertEquals(response.status, status, await response.clone().text());
  assertEquals(response.headers.get('cache-control'), 'private, no-store');
  const body = await response.json();
  assertEquals(Object.keys(body), ['share']);
  return body.share as ReturnType<typeof shareOf>;
}

async function member(f: Fixture, username: string, prefix = '') {
  const user = await f.auth.users.create(f.admin.id, {
    username,
    password: 'password-member',
    role: 'user',
  });
  const { credential } = await f.login('bearer', username, 'password-member');
  return { user, api: shareApi(f, credential, prefix) };
}

Deno.test('native share request fields distinguish unset, reset, false and epoch', () => {
  assertEquals(shareChanges({}), {
    description: undefined,
    expiresAtMs: undefined,
    downloadable: undefined,
  });
  assertEquals(
    shareChanges({ description: null, expiresAtMs: 0, isDownloadable: false }),
    { description: '', expiresAtMs: 0, downloadable: false },
  );
  assertEquals(shareChanges({ expiresAtMs: null }).expiresAtMs, null);
  assertThrows(() => shareChanges({ expiresAtMs: 8640000000000001 }));
  assertThrows(() => shareChanges({ isDownloadable: null }));
  assertEquals(shareKind('playlist'), 'playlist');
  assertThrows(() => shareKind('artist'));
  assertEquals(shareIds(['2', '1', '2']), ['2', '1', '2']);
  assertThrows(() => shareIds([' ']));
});

Deno.test('shareOf projects legacy rows with nullable metadata and a wire URL', () => {
  assertEquals(
    shareOf({
      id: 'share1',
      ownerId: 'account1',
      owner: 'listener',
      resourceType: 'artist',
      resourceIds: ['artist1'],
      description: '',
      expiresAtMs: null,
      downloadable: false,
      createdAtMs: 1,
      updatedAtMs: 2,
      lastVisitedAtMs: null,
      visitCount: 0,
    }, 'http://melofon.home/music/share/'),
    {
      id: 'share1',
      url: 'http://melofon.home/music/share/share1',
      owner: { id: 'account1', username: 'listener' },
      kind: 'artist',
      ids: ['artist1'],
      description: null,
      expiresAtMs: null,
      isDownloadable: false,
      createdAtMs: 1,
      updatedAtMs: 2,
      lastVisitedAtMs: null,
      visitCount: 0,
    },
  );
});

Deno.test('native shares gate every method on live sharing settings', async () => {
  const f = await apiFixture();
  try {
    const { credential } = await f.login('bearer');
    const api = shareApi(f, credential);
    await error(await f.get(collection), 401, 'unauthenticated');
    await error(await api.get(), 403, 'sharing_disabled');
    await error(await api.post({}), 403, 'sharing_disabled');
    await error(await api.get('/missing'), 403, 'sharing_disabled');
    await error(await api.patch('missing', {}), 403, 'sharing_disabled');
    await error(await api.remove('missing'), 403, 'sharing_disabled');
    await f.state.set('sharing.enabled', 'true');
    const empty = await api.get();
    assertEquals(empty.status, 200);
    assertEquals(await empty.json(), {
      shares: [],
      offset: 0,
      limit: 50,
      total: 0,
    });
    await error(await api.get('/missing'), 404, 'not_found');
    await error(await api.patch('missing', {}), 404, 'not_found');
    await error(await api.remove('missing'), 404, 'not_found');
    await f.state.set('sharing.enabled', 'false');
    await error(await api.get(), 403, 'sharing_disabled');
  } finally {
    await f.close();
  }
});

Deno.test('native shares persist CRUD, enforce visibility and return working public links', async () => {
  const f = await apiFixture({
    allLayers: true,
    services: async (f) => {
      await createLibraries(f.store).add(
        'Fixture music',
        await Deno.realPath('tests/fixtures/library'),
      );
      await createScan(f.store).run();
      return {};
    },
  });
  try {
    await f.state.set('sharing.enabled', 'true');
    await f.state.set('sharing.downloadableByDefault', 'true');
    await f.state.set('sharing.defaultExpirationDays', '2');
    const prefix = '/music';
    await f.state.set('server.baseUrl', prefix);
    const { credential } = await f.login('bearer');
    const admin = shareApi(f, credential, prefix);
    const { user, api: owner } = await member(f, 'owner', prefix);
    const { api: other } = await member(f, 'other', prefix);
    const library = createLibrary(f.store);
    const [song, second] = await library.listSongs({ offset: 0, size: 2 });
    assert(song.albumId);
    const playlists = createPlaylists(f.store);
    const privateList = await playlists.create('other', 'Private', [song.id]);
    const ownerList = await playlists.create('owner', 'Own', [song.id]);
    for (
      const [fields, name] of [
        [{ kind: 'artist' }, 'kind'],
        [{ ids: [] }, 'ids'],
        [{ ids: [true] }, 'ids'],
        [{ description: 10 }, 'description'],
        [{ expiresAtMs: 1.25 }, 'expiresAtMs'],
        [{ isDownloadable: 'false' }, 'isDownloadable'],
      ] as const
    ) {
      await error(
        await owner.post({ kind: 'song', ids: [song.id], ...fields }),
        400,
        'invalid_field',
        name,
      );
    }
    await error(
      await owner.post({ kind: 'album', ids: [song.id] }),
      404,
      'missing_reference',
    );
    await error(
      await owner.post({ kind: 'playlist', ids: [privateList.id] }),
      404,
      'missing_reference',
    );
    await error(await owner.get('?limit=0'), 400, 'invalid_field', 'limit');
    await error(await owner.get('?sort=name'), 400, 'unknown_field', 'sort');

    const ids = [second.id, song.id, second.id];
    const created = await resource(
      await owner.post({ kind: 'song', ids, description: 'Shared songs' }),
      201,
    );
    assertEquals(created.owner, { id: user.id, username: user.username });
    assertEquals(created.kind, 'song');
    assertEquals(created.ids, ids);
    assertEquals(created.description, 'Shared songs');
    assertEquals(created.isDownloadable, true);
    assertEquals(created.lastVisitedAtMs, null);
    assertEquals(created.visitCount, 0);
    unixMs(created.createdAtMs);
    unixMs(created.updatedAtMs);
    unixMs(created.expiresAtMs);
    const publicPath = new URL(created.url).pathname;
    assertEquals(created.url, `${f.origin}${prefix}/share/${created.id}`);
    const publicPage = await f.get(publicPath);
    assertEquals(publicPage.status, 200);
    assertStringIncludes(await publicPage.text(), 'Download ZIP');

    const album = await resource(
      await other.post({
        kind: 'album',
        ids: [song.albumId],
        expiresAtMs: null,
      }),
      201,
    );
    assertEquals(album.kind, 'album');
    assertEquals(album.expiresAtMs, null);
    const playlist = await resource(
      await owner.post({ kind: 'playlist', ids: [ownerList.id] }),
      201,
    );
    const albumDetail = await library.getAlbum(song.albumId);
    const artistId = albumDetail?.album.artistId;
    assert(artistId);
    const legacy = await createShares(f.store, f.state, library, playlists)
      .create('owner', [artistId]);
    assert(legacy && typeof legacy === 'object' && 'id' in legacy);
    assertEquals(
      (await resource(await owner.get(`/${legacy.id}`))).kind,
      'artist',
    );
    const mine = await (await owner.get('?offset=0&limit=10')).json();
    assertEquals(mine.total, 3);
    assertEquals(
      new Set(mine.shares.map((row: { id: string }) => row.id)),
      new Set([created.id, playlist.id, legacy.id]),
    );
    const page = await (await admin.get('?offset=1&limit=2')).json();
    const all = await (await admin.get()).json();
    assertEquals(page, {
      shares: all.shares.slice(1, 3),
      offset: 1,
      limit: 2,
      total: 4,
    });
    assertEquals(
      await (await owner.get('?offset=99&limit=2')).json(),
      { shares: [], offset: 99, limit: 2, total: 3 },
    );

    await error(await other.get(`/${created.id}`), 404, 'not_found');
    await error(await other.patch(created.id, {}), 403, 'forbidden');
    await error(await other.remove(created.id), 403, 'forbidden');
    await error(
      await owner.patch(created.id, { ids }),
      400,
      'unknown_field',
      'ids',
    );
    const read = await resource(await admin.get(`/${created.id}`));
    assertEquals(read.description, 'Shared songs');
    assertEquals(read.visitCount, 1);
    unixMs(read.lastVisitedAtMs);
    const expired = await resource(
      await owner.patch(created.id, { expiresAtMs: 0 }),
    );
    assertEquals(expired.expiresAtMs, 0);
    assertEquals(expired.description, created.description);
    const expiredPage = await f.get(publicPath);
    assertEquals(expiredPage.status, 410);
    await expiredPage.body?.cancel();
    await f.state.set('server.publicUrl', 'https://music.example/shared/');
    const updated = await resource(
      await admin.patch(created.id, {
        description: null,
        expiresAtMs: null,
        isDownloadable: false,
      }),
    );
    assertEquals(
      updated.url,
      `https://music.example/shared/share/${created.id}`,
    );
    assertEquals(updated.description, null);
    assertEquals(updated.expiresAtMs, null);
    assertEquals(updated.isDownloadable, false);
    assertEquals(updated.owner, created.owner);
    assertEquals(await resource(await owner.get(`/${created.id}`)), updated);
    const reopened = await f.get(publicPath);
    assertEquals(reopened.status, 200);
    assert(!(await reopened.text()).includes('Download ZIP'));
    const revoked = await admin.remove(created.id);
    assertEquals(revoked.status, 204);
    assertEquals(await revoked.text(), '');
    await error(await owner.get(`/${created.id}`), 404, 'not_found');
    const revokedPage = await f.get(publicPath);
    assertEquals(revokedPage.status, 404);
    await revokedPage.body?.cancel();
    assertEquals((await owner.remove(playlist.id)).status, 204);
  } finally {
    await f.close();
  }
});
