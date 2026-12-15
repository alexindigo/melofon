import { assertEquals } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { createState } from '../src/state.ts';
import { seedFirstUser } from '../src/users.ts';
import { createAuthentication } from '../src/authentication.ts';
import { createLibrary } from '../src/library.ts';
import { createPlaylists } from '../src/playlists.ts';
import { createPlayback } from '../src/playback.ts';
import { createPlayer } from '../src/player.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { createHatData } from '../src/hat-data.ts';
import { findHats, loadLayers } from '../src/layers.ts';
import { facade } from '../src/facade.ts';
import { actingAccountId } from '../layers/owntone/payloads.ts';
import type { HatContext } from '../layers/owntone/types.ts';

const SONGS = [
  '00000011000000000000000000000000',
  '00000022000000000000000000000000',
];

function config(dir: string, mode: 'wizard' | 'env') {
  return {
    dataDir: dir,
    secret: 'acting-account-secret',
    listen: undefined,
    user: mode === 'env' ? 'first' : undefined,
    password: mode === 'env' ? 'first-password' : undefined,
  };
}

async function bootstrap(dir: string, mode: 'wizard' | 'env') {
  const store = await openStore(dir);
  try {
    const cfg = config(dir, mode);
    const state = createState(store);
    if (mode === 'env') await seedFirstUser(store, cfg);
    else {
      await findHats({ app: { state } });
      assertEquals(await state.userReference('owntone.user'), null);
      assertEquals(await state.getWithRevision('owntone.user'), {
        value: null,
        revision: 0,
      });
      const auth = createAuthentication(store, cfg, state);
      await auth.users.createFirstAdmin({
        username: 'first',
        password: 'first-password',
      });
      // Declaration readiness already finished before wizard completion.
      assertEquals(await state.userReference('owntone.user'), null);
    }
    const first = (await store.users.credentials({ username: 'first' }))!.user;
    const second = await store.users.create(first.id, {
      id: 'second-account',
      username: 'second',
      passwordEnc: 'unused',
      role: 'user',
    });
    const sql = rawSql(store);
    for (const [index, id] of SONGS.entries()) {
      await sql.run(
        `INSERT INTO libraries VALUES ('${id}', 'Library ${index}', '/music/${index}')`,
      );
      await sql.run(
        `INSERT INTO artists (id, name) VALUES ('${id}', 'Artist ${index}')`,
      );
      await sql.run(
        `INSERT INTO albums (id, name, album_artist_id, artist_kind, library_id, root_dir, folder_name)
        VALUES ('${id}', 'Album ${index}', '${id}', 'tagged', '${id}', '/music/${index}', 'Album ${index}')`,
      );
      await sql.run(
        `INSERT INTO files (id, path, library_id, title, album_id, artist_id, duration_ms, is_video)
        VALUES ('${id}', '/music/${index}/song.mp3', '${id}', 'Song ${index}', '${id}', '${id}', 1000, false)`,
      );
    }
    const playlists = createPlaylists(store);
    const firstPlaylist = await playlists.create('first', 'First mix', [
      SONGS[0],
    ]);
    const secondPlaylist = await playlists.create('second', 'Second mix', [
      SONGS[1],
    ]);
    await state.describe();
    return { first, second, firstPlaylist, secondPlaylist };
  } finally {
    await store.close();
  }
}

async function fixture(dir: string, mode: 'wizard' | 'env') {
  const store = await openStore(dir);
  const cfg = config(dir, mode);
  const state = createState(store);
  const library = createLibrary(store);
  const playlists = createPlaylists(store);
  const playback = createPlayback({
    player: createPlayer(),
    nowPlaying: createNowPlaying(store),
    library,
    cfg,
  });
  let switchTo: string | undefined;
  let afterResolution: (() => Promise<void>) | undefined;
  let beforeDetail: (() => Promise<void>) | undefined;
  let resolutions = 0;
  const namespaces: string[] = [];
  const allocations: string[][] = [];
  const hatData = createHatData(store, cfg);
  const observedHatData: ReturnType<typeof createHatData> = (hat) => {
    const data = hatData(hat);
    return {
      ...data,
      integerIds(...args: Parameters<typeof data.integerIds>) {
        if (hat === 'owntone' && args[0] === 'playlist') {
          allocations.push(args[1].map((candidate) => candidate.id).sort());
        }
        return data.integerIds(...args);
      },
    };
  };
  const bag = {
    cfg,
    library,
    playback,
    hatData: observedHatData,
    state: {
      ...state,
      async userReference(key: string) {
        resolutions++;
        const account = await state.userReference(key);
        const mutate = afterResolution;
        afterResolution = undefined;
        if (mutate) await mutate();
        if (switchTo !== undefined) {
          const target = switchTo;
          switchTo = undefined;
          await state.set(key, target);
        }
        return account;
      },
    },
    playlists: {
      ...playlists,
      listOwnedBy(userId: string) {
        namespaces.push(userId);
        return playlists.listOwnedBy(userId);
      },
      async getOwnedBy(userId: string, id: string) {
        const mutate = beforeDetail;
        beforeDetail = undefined;
        if (mutate) await mutate();
        return playlists.getOwnedBy(userId, id);
      },
    },
  };
  const layers = await loadLayers({ app: bag });
  const core = await pathfinder({ roots: ['core/'], app: { store, cfg } });
  const own = facade(core, layers, {
    listenPort: 3689,
    defaultPort: 4534,
    env: {},
  });
  return {
    store,
    state,
    playlists,
    playback,
    mutateAfterResolution(mutate: () => Promise<void>) {
      afterResolution = mutate;
      resolutions = 0;
      namespaces.length = 0;
    },
    mutateBeforeDetail(mutate: () => Promise<void>) {
      beforeDetail = mutate;
      resolutions = 0;
      namespaces.length = 0;
    },
    switchAfterResolution(id: string) {
      switchTo = id;
      resolutions = 0;
      namespaces.length = 0;
      allocations.length = 0;
    },
    scopeObservations() {
      return {
        resolutions,
        namespaces: [...namespaces],
        allocations: [...allocations],
      };
    },
    request(path: string, method = 'GET') {
      return own(new Request(`http://melofon.home/api${path}`, { method }));
    },
    async json(path: string) {
      const response = await own(new Request(`http://melofon.home/api${path}`));
      assertEquals(response.status, 200, await response.clone().text());
      return response.json();
    },
    async close() {
      await playback.close();
      await state.describe();
      await store.close();
    },
  };
}

async function selectedConsumer(
  f: Awaited<ReturnType<typeof fixture>>,
  name: string,
  songId: string,
): Promise<number> {
  const listed = (await f.json('/library/playlists')).items;
  assertEquals(listed.map((p: { name: string }) => p.name), [name]);
  const wire = listed[0].id;
  const search = await f.json('/search?type=playlists&query=mix');
  assertEquals(search.playlists.items.map((p: { id: number }) => p.id), [wire]);
  assertEquals((await f.json(`/library/playlists/${wire}`)).name, name);
  const tracks = await f.json(`/library/playlists/${wire}/tracks`);
  assertEquals(tracks.items.length, 1);
  const response = await f.request(
    `/queue/items/add?uris=library:playlist:${wire}&clear=true`,
    'POST',
  );
  assertEquals(response.status, 200, await response.clone().text());
  await response.json();
  assertEquals(f.playback.queueView().items.map((entry) => entry.reference), [
    { kind: 'song', id: songId },
  ]);
  const queue = await f.json('/queue');
  assertEquals(queue.items.map((item: { track_id: number }) => item.track_id), [
    tracks.items[0].id,
  ]);
  return wire;
}

async function unavailableConsumer(
  f: Awaited<ReturnType<typeof fixture>>,
  wire: number,
) {
  assertEquals((await f.json('/library/playlists')).items, []);
  assertEquals(
    (await f.json('/search?type=playlists&query=mix')).playlists.items,
    [],
  );
  for (
    const path of [
      `/library/playlists/${wire}`,
      `/library/playlists/${wire}/tracks`,
    ]
  ) {
    const response = await f.request(path);
    assertEquals(response.status, 404);
    await response.text();
  }
  const before = f.playback.queueView().items;
  const response = await f.request(
    `/queue/items/add?uris=library:playlist:${wire}&clear=true`,
    'POST',
  );
  assertEquals(response.status, 404);
  await response.text();
  assertEquals(f.playback.queueView().items, before);
}

for (const mode of ['wizard', 'env'] as const) {
  Deno.test(`OwnTone acting account: ${mode} setup, rename, selection, restart, reset and missing target reach consumers`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'melofon-acting-account-' });
    const { first, second, firstPlaylist } = await bootstrap(dir, mode);
    let f = await fixture(dir, mode);
    try {
      assertEquals(await f.state.userReference('owntone.user'), {
        id: first.id,
        username: 'first',
      });
      const firstWire = await selectedConsumer(f, 'First mix', SONGS[0]);
      await f.store.users.update(first.id, first.id, {
        username: 'first-renamed',
      });
      assertEquals(await selectedConsumer(f, 'First mix', SONGS[0]), firstWire);
      await f.close();
      f = await fixture(dir, mode);
      assertEquals(await selectedConsumer(f, 'First mix', SONGS[0]), firstWire);
      await f.state.change(first.id, [{
        key: 'owntone.user',
        value: second.id,
      }]);
      const secondWire = await selectedConsumer(f, 'Second mix', SONGS[1]);
      assertEquals(await f.playlists.get('second', firstPlaylist.id), null);
      const privateLookup = await f.request(`/library/playlists/${firstWire}`);
      assertEquals(privateLookup.status, 404);
      await privateLookup.text();
      await f.store.users.update(first.id, second.id, {
        username: 'second-renamed',
      });
      assertEquals(
        await selectedConsumer(f, 'Second mix', SONGS[1]),
        secondWire,
      );
      await f.close();
      f = await fixture(dir, mode);
      assertEquals(
        await selectedConsumer(f, 'Second mix', SONGS[1]),
        secondWire,
      );
      // A newer unrelated admin never replaces the explicit selection.
      await f.store.users.create(first.id, {
        id: 'later-admin',
        username: 'later',
        passwordEnc: 'unused',
        role: 'admin',
      });
      await f.state.change(first.id, [{ key: 'owntone.user', value: null }]);
      await unavailableConsumer(f, secondWire);
      await f.close();
      f = await fixture(dir, mode);
      await unavailableConsumer(f, secondWire);
      await f.state.set('owntone.user', second.id);
      await selectedConsumer(f, 'Second mix', SONGS[1]);
      await rawSql(f.store).run(
        "DELETE FROM users WHERE id = 'second-account'",
      );
      await f.store.users.create(first.id, {
        id: 'replacement-account',
        username: 'second-renamed',
        passwordEnc: 'unused',
        role: 'user',
      });
      await f.playlists.create('second-renamed', 'Replacement mix', [SONGS[0]]);
      await unavailableConsumer(f, secondWire);
      await f.close();
      f = await fixture(dir, mode);
      await unavailableConsumer(f, secondWire);
      assertEquals(await f.state.getTyped('owntone.user'), second.id);
    } finally {
      await f.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}

Deno.test('OwnTone acting account ID delegates only to the declared stable user reference', async () => {
  const keys: string[] = [];
  let selected: { id: string; username: string } | null = {
    id: 'stable',
    username: 'current',
  };
  const app = {
    state: {
      userReference(key: string) {
        keys.push(key);
        return Promise.resolve(selected);
      },
    },
    cfg: { user: 'stale-bootstrap-name' },
  } as unknown as HatContext['app'];
  assertEquals(await actingAccountId(app), 'stable');
  selected = null;
  assertEquals(await actingAccountId(app), null);
  assertEquals(keys, ['owntone.user', 'owntone.user']);
});

async function renameAndReuse(
  f: Awaited<ReturnType<typeof fixture>>,
  adminId: string,
  selectedId: string,
) {
  await f.store.users.update(adminId, selectedId, {
    username: 'selected-renamed',
  });
  await f.store.users.update(adminId, adminId, { username: 'second' });
}

for (const boundary of ['resolution', 'detail'] as const) {
  for (
    const consumer of ['list', 'search', 'detail', 'tracks', 'queue'] as const
  ) {
    if (
      boundary === 'detail' && (consumer === 'list' || consumer === 'search')
    ) continue;
    for (const deleted of [false, true]) {
      Deno.test(`OwnTone stable identity: ${deleted ? 'deletion' : 'rename/name reuse'} before ${boundary} reaches ${consumer}`, async () => {
        const dir = await Deno.makeTempDir({
          prefix: 'melofon-playlist-identity-',
        });
        const { first, second } = await bootstrap(dir, 'wizard');
        const f = await fixture(dir, 'wizard');
        try {
          // Select the regular user A; the admin B then reuses A's old name.
          await f.state.set('owntone.user', second.id);
          const wire = (await f.json('/library/playlists')).items[0].id;
          const mutate = async () => {
            if (deleted) {
              await rawSql(f.store).run(
                "DELETE FROM users WHERE id = 'second-account'",
              );
              await f.store.users.update(first.id, first.id, {
                username: 'second',
              });
            } else {
              await renameAndReuse(f, first.id, second.id);
            }
          };
          if (boundary === 'resolution') f.mutateAfterResolution(mutate);
          else f.mutateBeforeDetail(mutate);
          const path = consumer === 'list'
            ? '/library/playlists'
            : consumer === 'search'
            ? '/search?type=playlists&query=mix'
            : consumer === 'queue'
            ? `/queue/items/add?clear=true&uris=library:playlist:${wire}`
            : `/library/playlists/${wire}${
              consumer === 'tracks' ? '/tracks' : ''
            }`;
          const before = f.playback.queueView();
          const response = await f.request(
            path,
            consumer === 'queue' ? 'POST' : 'GET',
          );
          if (consumer === 'list' || consumer === 'search') {
            assertEquals(response.status, 200);
            const body = await response.json();
            const rows = consumer === 'list'
              ? body.items
              : body.playlists.items;
            assertEquals(
              rows.map((row: { name: string }) => row.name),
              deleted ? [] : ['Second mix'],
            );
          } else if (deleted) {
            assertEquals(response.status, 404, await response.clone().text());
            await response.text();
            assertEquals(f.playback.queueView(), before);
          } else {
            assertEquals(response.status, 200, await response.clone().text());
            const body = await response.json();
            if (consumer === 'detail') assertEquals(body.name, 'Second mix');
            else if (consumer === 'tracks') {
              assertEquals(
                body.items.map((row: { title: string }) => row.title),
                ['Song 1'],
              );
            } else {
              assertEquals(
                f.playback.queueView().items.map((entry) => entry.reference),
                [
                  { kind: 'song', id: SONGS[1] },
                ],
              );
            }
          }
          const observations = f.scopeObservations();
          assertEquals(observations.resolutions, 1);
          assertEquals(
            observations.namespaces,
            consumer === 'list' || consumer === 'search' ? [second.id] : [],
          );
          // The persistent setting still identifies A after B takes the old name.
          assertEquals(await f.state.getTyped('owntone.user'), second.id);
        } finally {
          await f.close();
          await Deno.remove(dir, { recursive: true });
        }
      });
    }
  }
}

Deno.test('OwnTone playlist scope: interleaved selection keeps one account through every consumer', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-playlist-scope-' });
  const { first, second, firstPlaylist, secondPlaylist } = await bootstrap(
    dir,
    'wizard',
  );
  const f = await fixture(dir, 'wizard');
  try {
    const unmatched = await f.playlists.create('first', 'Unmatched', [
      SONGS[0],
    ]);
    const original = (await f.json('/library/playlists')).items;
    const firstWire = original.find((row: { name: string }) =>
      row.name === 'First mix'
    ).id;
    await f.state.set('owntone.user', second.id);
    const secondWire = (await f.json('/library/playlists')).items[0].id;
    // The domain permits admin lookup, so only the captured own-only namespace
    // can prevent a mixed-account lookup from exposing the other private list.
    assertEquals(
      (await f.playlists.get('first', secondPlaylist.id))?.id,
      secondPlaylist.id,
    );
    const cases = [
      { path: '/library/playlists', kind: 'list' },
      { path: '/search?type=playlists&query=First', kind: 'search' },
      { path: `/library/playlists/${firstWire}`, kind: 'detail' },
      { path: `/library/playlists/${firstWire}/tracks`, kind: 'tracks' },
      { path: `/library/playlists/${secondWire}`, kind: 'refuse' },
      { path: `/library/playlists/${secondWire}/tracks`, kind: 'refuse' },
      {
        path:
          `/queue/items/add?clear=true&uris=library:playlist:${firstWire},library:playlist:${firstWire}`,
        kind: 'queue',
      },
      {
        path: `/queue/items/add?clear=true&uris=library:playlist:${secondWire}`,
        kind: 'refuse-queue',
      },
      {
        path:
          `/queue/items/add?clear=true&uris=library:playlist:${firstWire},library:playlist:${secondWire}`,
        kind: 'refuse-queue',
      },
    ];
    for (const test of cases) {
      await f.state.set('owntone.user', first.id);
      const before = f.playback.queueView();
      f.switchAfterResolution(second.id);
      const response = await f.request(
        test.path,
        test.kind.includes('queue') ? 'POST' : 'GET',
      );
      if (test.kind.startsWith('refuse')) {
        assertEquals(response.status, 404, await response.clone().text());
        await response.text();
        assertEquals(f.playback.queueView(), before);
      } else {
        assertEquals(response.status, 200, await response.clone().text());
        const body = await response.json();
        if (test.kind === 'list') {
          assertEquals(body.items, original);
        } else if (test.kind === 'search') {
          assertEquals(
            body.playlists.items.map((row: { id: number }) => row.id),
            [firstWire],
          );
        } else if (test.kind === 'detail') {
          assertEquals(body.name, 'First mix');
          assertEquals(body.id, firstWire);
        } else if (test.kind === 'tracks') {
          assertEquals(
            body.items.map((row: { title: string }) => row.title),
            ['Song 0'],
          );
        } else {
          assertEquals(
            f.playback.queueView().items.map((entry) => entry.reference),
            [
              { kind: 'song', id: SONGS[0] },
              { kind: 'song', id: SONGS[0] },
            ],
          );
          assertEquals(body.items.length, 2);
        }
      }
      const observations = f.scopeObservations();
      assertEquals(observations.resolutions, 1, test.path);
      assertEquals(
        observations.namespaces,
        test.kind === 'list' || test.kind === 'search' ? [first.id] : [],
        test.path,
      );
      const expectedAllocations = test.kind === 'list'
        ? [[firstPlaylist.id, unmatched.id].sort()]
        : test.kind === 'search' || test.kind === 'detail'
        ? [[firstPlaylist.id]]
        : [];
      assertEquals(observations.allocations, expectedAllocations, test.path);
      assertEquals(await f.state.userReference('owntone.user'), {
        id: second.id,
        username: 'second',
      });
      // The snapshot lasts for this request only: the next request sees B.
      assertEquals(
        (await f.json('/library/playlists')).items.map((row: { id: number }) =>
          row.id
        ),
        [secondWire],
      );
      assertEquals(
        (await f.json(`/library/playlists/${secondWire}`)).name,
        'Second mix',
      );
    }
  } finally {
    await f.close();
    await Deno.remove(dir, { recursive: true });
  }
});
