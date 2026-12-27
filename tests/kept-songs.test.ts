import { assert, assertEquals, assertRejects } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { createNotify } from '../src/notify.ts';
import { createPersistence } from '../src/persistence.ts';
import { createOutputs } from '../src/player.ts';
import { createPlaybackReports } from '../src/playback-reports.ts';
import { createPlayers } from '../src/players.ts';
import { createQueueResolver } from '../src/queue-source.ts';
import { completeScanCoverage, type ScanCoverage } from '../src/scan-scope.ts';
import { createScan, scanLibrary } from '../src/scan.ts';
import { openStore } from '../src/store/index.ts';
import { songQueue, stopped } from './helpers/queue.ts';
import { until } from './helpers/stored-songs.ts';
import { tagged } from './helpers/tagged.ts';

/** Real catalogs and permissions: b can return while c's library cannot be read. */
async function fixture(block: 'root' | 'folder') {
  const dir = await Deno.realPath(await Deno.makeTempDir({ prefix: 'kept-' }));
  const healthy = `${dir}/healthy`;
  const missing = `${dir}/missing`;
  const folder = `${missing}/album`;
  await Deno.mkdir(healthy);
  await Deno.mkdir(folder, { recursive: true });
  let store = await openStore(`${dir}/data`);
  const libraries = createLibraries(store);
  const a = await libraries.add('Healthy', healthy);
  await libraries.add('Missing', missing);
  const paths = [
    `${healthy}/a.mp3`,
    `${healthy}/b.mp3`,
    `${folder}/c.mp3`,
    `${healthy}/d.mp3`,
  ];
  for (const [index, path] of paths.entries()) {
    await tagged(path, { TIT2: String(index), TPE1: 'Artist', TALB: 'Album' });
  }
  await scanLibrary(store);
  const songs = await store.catalog.scanFilesSnapshot();
  const ids = paths.map((path) => songs.find((song) => song.path === path)!.id);
  await store.playback.saveQueue(1, songQueue(ids), {
    ...stopped,
    state: 'pause',
    currentIndex: 2,
    positionMs: 700,
  });
  for (const index of [1, 2]) {
    await Deno.rename(paths[index], `${dir}/${index}.mp3`);
  }
  await scanLibrary(store);
  for (const index of [1, 2]) {
    await Deno.rename(`${dir}/${index}.mp3`, paths[index]);
  }
  const blocked = block === 'root' ? missing : folder;
  await Deno.chmod(blocked, 0);

  async function boot() {
    const notify = createNotify();
    const scan = createScan(store, undefined, { notify });
    const persistence = createPersistence(store);
    const library = createLibrary(store);
    const nowPlaying = createNowPlaying(store);
    const reports = createPlaybackReports({
      library,
      nowPlaying,
      notify,
      serverRows: () => [],
    });
    let subscriptions = 0;
    const players = await createPlayers({
      store,
      persistence,
      notify,
      reports,
      outputs: createOutputs({ notify, persistence }),
      onCatalogued(listener) {
        subscriptions++;
        const release = scan.onCatalogued(listener);
        return () => {
          subscriptions--;
          release();
        };
      },
      maxResumeAgeMs: 0,
      playback: {
        library,
        nowPlaying,
        cfg: {},
        resolveQueueReference: createQueueResolver({
          getSong: library.getSong,
          getStation: () => Promise.resolve(null),
        }),
      },
    });
    return {
      scan,
      players,
      persistence,
      subscriptions: () => subscriptions,
      async close() {
        await players.close();
        await scan.close();
        await reports.close();
        await persistence.close();
      },
    };
  }
  let running = await boot();
  return {
    get running() {
      return running;
    },
    get store() {
      return store;
    },
    healthyId: a.id,
    blocked,
    queued: () =>
      running.players.playback.queueView().items.map(({ id }) => id),
    async saved() {
      await running.persistence.drain();
      const queue = await store.playback.loadQueue(1);
      const state = await store.playback.loadPlayerState(1);
      return {
        entries: queue.items.map(({ id }) => id),
        current: queue.items[state?.currentIndex ?? 0]?.id,
        position: state?.positionMs,
      };
    },
    async restart() {
      await running.close();
      await store.close();
      store = await openStore(`${dir}/data`);
      running = await boot();
    },
    async readable() {
      await Deno.chmod(blocked, 0o755);
    },
    async removeMissing() {
      await Deno.remove(paths[2]);
    },
    async [Symbol.asyncDispose]() {
      await Deno.chmod(blocked, 0o755);
      await running.close();
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

for (const block of ['root', 'folder'] as const) {
  for (const restart of [false, true]) {
    Deno.test(`unreadable ${block} keeps songs until a healthy scan, restart=${restart}`, async () => {
      await using f = await fixture(block);
      assertEquals(f.queued(), [1, 4]);
      await assertRejects(async () => {
        for await (const _ of Deno.readDir(f.blocked)) { /* exhaust */ }
      });
      await f.running.scan.run();
      await until(() => f.queued().includes(2));
      assertEquals(
        f.queued(),
        [1, 2, 4],
        'found songs return even with an unread library',
      );
      assertEquals(
        (await f.running.scan.problems()).problems.map(({ kind }) => kind),
        [
          block === 'root' ? 'root_unavailable' : 'folder_unreadable',
        ],
      );
      assertEquals(await f.saved(), {
        entries: [1, 2, 3, 4],
        current: 3,
        position: 700,
      });
      assertEquals(f.running.subscriptions(), 1);
      if (restart) {
        await f.restart();
        assertEquals(await f.saved(), {
          entries: [1, 2, 3, 4],
          current: 3,
          position: 700,
        });
      }
      await f.running.scan.run();
      assertEquals(await f.saved(), {
        entries: [1, 2, 3, 4],
        current: 3,
        position: 700,
      });
      await f.readable();
      await f.running.scan.run();
      await until(() => f.queued().includes(3));
      assertEquals(f.queued(), [1, 2, 3, 4]);
      const view = f.running.players.playback.playerView();
      assertEquals([view.current?.id, view.itemProgressMs, view.state], [
        3,
        700,
        'pause',
      ]);
      assertEquals(await f.saved(), {
        entries: [1, 2, 3, 4],
        current: 3,
        position: 700,
      });
      assertEquals(
        f.running.subscriptions(),
        0,
        'nothing withheld: release the subscription',
      );
    });
  }
}

Deno.test('a later complete scan gives up only the entries still missing', async () => {
  await using f = await fixture('folder');
  await f.running.scan.run();
  await until(() => f.queued().includes(2));
  assertEquals((await f.saved()).entries, [1, 2, 3, 4]);
  await f.readable();
  await f.removeMissing();
  await f.running.scan.run();
  assertEquals((await f.saved()).entries, [1, 2, 4]);
});

Deno.test('publication retries withheld songs even if candidate acquisition then fails', async () => {
  await using f = await fixture('folder');
  const original = f.store.catalog.dedicatedArtistFolders;
  f.store.catalog.dedicatedArtistFolders = () =>
    Promise.reject(new Error('after publication'));
  try {
    await assertRejects(() => f.running.scan.run(), Error, 'after publication');
    await until(() => f.queued().includes(2));
    assertEquals((await f.saved()).entries, [1, 2, 3, 4]);
  } finally {
    f.store.catalog.dedicatedArtistFolders = original;
  }
  await f.readable();
  await f.running.scan.run();
  await until(() => f.queued().includes(3));
  assertEquals((await f.saved()).entries, [1, 2, 3, 4]);
});

Deno.test('scoped publication does not resolve or give up withheld entries', async () => {
  await using f = await fixture('folder');
  await f.running.scan.run({ libraries: [f.healthyId] });
  assertEquals(f.queued(), [1, 4]);
  assertEquals((await f.saved()).entries, [1, 2, 3, 4]);
  await f.running.scan.run();
  await until(() => f.queued().includes(2));
  assertEquals((await f.saved()).entries, [1, 2, 3, 4]);
});

Deno.test('shutdown with unread songs saves them and releases publication observation', async () => {
  await using f = await fixture('root');
  await f.running.scan.run();
  await until(() => f.queued().includes(2));
  await f.running.players.close();
  assertEquals(f.running.subscriptions(), 0);
  assertEquals((await f.saved()).entries, [1, 2, 3, 4]);
  await f.readable();
  await f.running.scan.run();
  assertEquals((await f.saved()).entries, [1, 2, 3, 4]);
  assert(f.running.players.list().length === 0);
});

Deno.test('complete coverage requires every whole library and no excluded paths', () => {
  const libraries = [{ id: 'a' }, { id: 'b' }];
  const whole: ScanCoverage = {
    libraries: ['a', 'b'],
    targets: [{ library: 'a', path: '' }, { library: 'b', path: '' }],
    excluded: [],
  };
  assert(completeScanCoverage(whole, libraries));
  assert(!completeScanCoverage({ ...whole, libraries: ['a'] }, libraries));
  assert(
    !completeScanCoverage(
      { ...whole, targets: [{ library: 'a', path: '' }] },
      libraries,
    ),
  );
  assert(
    !completeScanCoverage({
      ...whole,
      targets: [{ library: 'a', path: '' }, { library: 'b', path: 'album' }],
    }, libraries),
  );
  for (const path of ['', 'album', 'album/song.mp3']) {
    assert(
      !completeScanCoverage(
        { ...whole, excluded: [{ library: 'b', path }] },
        libraries,
      ),
    );
  }
  assert(completeScanCoverage({ libraries: [], excluded: [] }, []));
});
