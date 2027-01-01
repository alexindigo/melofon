import { assert, assertEquals, assertRejects } from '@std/assert';
import { LibraryError } from '../src/library-errors.ts';
import { createMedia } from '../src/media.ts';
import { createScan, scanLibrary } from '../src/scan.ts';
import { openStore, type Store } from '../src/store/index.ts';
import type { NewRelocation } from '../src/store/relocations.ts';
import { createMoveQueue } from '../src/move-queue.ts';
import { createTurn } from '../src/turn.ts';
import { eventually } from './helpers/lookup.ts';
import {
  belongings,
  engineFor,
  places,
  relocationLibrary,
  tree,
} from './helpers/relocation-library.ts';

function libraryTest(
  name: string,
  work: (
    t: { root: string; store: Store; plan: NewRelocation },
  ) => Promise<void>,
) {
  Deno.test(name, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'melofon-relocate-scan-' });
    try {
      const { root, plan } = await relocationLibrary(dir);
      const store = await openStore(`${dir}/db`);
      try {
        await work({ root, store, plan });
      } finally {
        await store.close();
      }
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  });
}
const newPaths = (plan: NewRelocation) =>
  plan.files.flatMap((file) => file.kind === 'song' ? [file.new] : []).sort();

libraryTest(
  'a move that was asked for during a scan starts by itself when it ends',
  async ({ root, store, plan }) => {
    const own = await belongings(store);
    const scans = createTurn();
    const writes = createTurn();
    const engine = engineFor(store, { writes });
    const moves = createMoveQueue({
      store,
      relocations: engine,
      scans,
      writes,
    });
    const reading = Promise.withResolvers<void>();
    const goOn = Promise.withResolvers<void>();
    const media = createMedia();
    const scan = createScan(store, {
      ...media,
      async describeAudio(path) {
        reading.resolve();
        await goOn.promise;
        return await media.describeAudio(path);
      },
    }, { relocations: { scans, settle: engine.settle } });
    try {
      const first = scan.run({ mode: 'full' });
      await reading.promise;
      // The scan has read the catalog and the first file of this album.
      await engine.add(plan);
      moves.wake();
      await eventually(async () =>
        (await moves.progress()).waitingFor === 'scan'
      );
      assertEquals(await moves.progress(), {
        total: 1,
        done: 0,
        waitingFor: 'scan',
      });
      assertEquals(Object.values(await places(store, root)).sort(), [
        'Inbox/in/a.mp3',
        'Inbox/in/b.mp3',
      ]);
      goOn.resolve();
      await first;
      // Nobody asks for another scan.
      await eventually(async () => (await moves.progress()).total === 0);
      assertEquals(
        Object.values(await places(store, root)).sort(),
        newPaths(plan),
      );
      assertEquals(await belongings(store), own);
    } finally {
      goOn.resolve();
      await moves.close();
      await scan.close();
    }
  },
);

libraryTest(
  'a scan leaves files alone that may have two names',
  async ({ root, store, plan }) => {
    const own = await belongings(store);
    const known = await places(store, root);
    await Deno.mkdir(`${root}/Mira/Tide (2011)`, { recursive: true });
    const leave = plan.files.flatMap(({ old, new: now }) =>
      [old, now].map((path) => ({ library: plan.libraryId, path }))
    );
    for (const file of plan.files) {
      await Deno.link(`${root}/${file.old}`, `${root}/${file.new}`);
    }
    await Deno.copyFile(`${root}/Inbox/in/a.mp3`, `${root}/Inbox/new.mp3`);
    for (const mode of ['quick', 'full'] as const) {
      await scanLibrary(store, createMedia(), undefined, undefined, {
        mode,
        leave,
      });
      const { songs, ...rest } = await belongings(store);
      assertEquals(rest, {
        stars: own.stars,
        ratings: own.ratings,
        listens: own.listens,
        playlist: own.playlist,
      });
      // Everything else is scanned as always.
      assertEquals(songs.length, own.songs.length + 1);
      const now = await places(store, root);
      for (const [id, path] of Object.entries(known)) {
        assertEquals(
          now[id],
          path,
        );
      }
    }
  },
);

libraryTest(
  'a scan of a folder that a move took away meanwhile has nothing to do',
  async ({ store, plan }) => {
    const scans = createTurn();
    const engine = engineFor(store);
    const failures: string[] = [];
    const scan = createScan(store, createMedia(), {
      log: { event: (id) => void (id === 'scan_failed' && failures.push(id)) },
      relocations: { scans, settle: engine.settle },
    });
    const folder = { libraryId: plan.libraryId, path: 'Inbox/in' };
    try {
      await engine.add(plan);
      const joined = await scans.run(async () => {
        await scan.request({ folder });
        assertEquals((await engine.move('plan'))!.state, 'done');
        // Whoever joins that scan gets its result.
        return { scan: scan.run() };
      });
      await joined.scan;
      const { lastError, count } = await scan.status();
      assertEquals([lastError, count, failures], [null, 2, []]);
      // At the time of the request it is still a mistake.
      await assertRejects(() => scan.request({ folder }), LibraryError);
    } finally {
      await scan.close();
    }
  },
);

libraryTest(
  'folders asked for together are read in one scan',
  async ({ root, store, plan }) => {
    const own = await belongings(store);
    const scan = createScan(store, createMedia());
    try {
      // Moved by somebody else: only both folders together show where it went.
      await Deno.mkdir(`${root}/Elsewhere`);
      await Deno.rename(`${root}/Inbox/in/a.mp3`, `${root}/Elsewhere/a.mp3`);
      const scanned = new Promise<void>((resolve) =>
        scan.onScanned(() => resolve())
      );
      await scan.request({
        mode: 'quick',
        scopes: ['Inbox/in', 'Elsewhere', 'gone'].map((path) => ({
          folder: { libraryId: plan.libraryId, path },
        })),
      });
      await scanned;
      assertEquals(Object.values(await places(store, root)).sort(), [
        'Elsewhere/a.mp3',
        'Inbox/in/b.mp3',
      ]);
      assertEquals(
        (await belongings(store)).songs.map((song) => song.id),
        own.songs.map((song) => song.id),
      );
    } finally {
      await scan.close();
    }
  },
);

libraryTest(
  'what a stop left is finished before the first scan reads the library',
  async ({ root, store, plan }) => {
    const own = await belongings(store);
    const abort = new AbortController();
    const stopped = engineFor(store, {
      step(step) {
        if (step === 'recorded') abort.abort();
        return Promise.resolve(abort.signal.throwIfAborted());
      },
    });
    await stopped.add(plan);
    await stopped.move('plan', abort.signal).catch(() => {});
    // One song has two names now.
    const { files } = await tree(root);
    assert(files['Inbox/in/a.mp3'] && files['Mira/Tide (2011)/01 One.mp3']);
    const scans = createTurn();
    const scan = createScan(store, createMedia(), {
      relocations: { scans, settle: engineFor(store).settle },
    });
    try {
      await scan.run({ mode: 'full' });
      assertEquals(await belongings(store), own);
      assertEquals(
        Object.values(await places(store, root)).sort(),
        newPaths(plan),
      );
      assertEquals(Object.keys((await tree(root)).files).sort(), [
        'Mira/Tide (2011)/01 One.lrc',
        'Mira/Tide (2011)/01 One.mp3',
        'Mira/Tide (2011)/02 Two.mp3',
        'Mira/Tide (2011)/cover.jpg',
      ]);
    } finally {
      await scan.close();
    }
  },
);

libraryTest(
  'an old name that is back after a finished move is a song of its own',
  async ({ root, store, plan }) => {
    const own = await belongings(store);
    const engine = engineFor(store);
    await engine.add(plan);
    await engine.move('plan');
    const known = await places(store, root);
    // As after a power failure, or a link which somebody made on purpose: nobody
    // can tell them apart, so nothing is taken away.
    await Deno.mkdir(`${root}/Inbox/in`, { recursive: true });
    await Deno.link(
      `${root}/${plan.files[0].new}`,
      `${root}/${plan.files[0].old}`,
    );
    for (const mode of ['quick', 'full'] as const) {
      assertEquals(await engine.settle(), []);
      await scanLibrary(store, createMedia(), undefined, undefined, { mode });
      const now = await places(store, root);
      for (const [id, path] of Object.entries(known)) {
        assertEquals(now[id], path);
      }
      assertEquals(Object.keys(now).length, 3);
    }
    await Deno.remove(`${root}/${plan.files[0].old}`);
    await scanLibrary(store, createMedia());
    assertEquals(await places(store, root), known);
    assertEquals(await belongings(store), own);
  },
);

libraryTest(
  'while a move is stuck, nobody else gets the ID of a song whose known name went away',
  async ({ root, store, plan }) => {
    const own = await belongings(store);
    let broken = true;
    const engine = engineFor(store, {
      step: (step) =>
        broken && ['recorded', 'folders removed'].includes(step)
          ? Promise.reject(new Error('EIO: i/o error'))
          : Promise.resolve(),
    });
    const scan = createScan(store, createMedia(), {
      relocations: { scans: createTurn(), settle: engine.settle },
    });
    try {
      await engine.add(plan);
      assertEquals((await engine.move('plan'))!.state, 'moving');
      const [song] = plan.files;
      const known = (await places(store, root))[song.songId!];
      // Another program takes the name which the catalog knows. The file still
      // has its other one.
      await Deno.mkdir(`${root}/Else`);
      await Deno.rename(`${root}/${known}`, `${root}/Else/x.mp3`);
      const look = () =>
        scan.run({
          mode: 'quick',
          folder: { libraryId: plan.libraryId, path: 'Else' },
        });
      await look();
      const during = await places(store, root);
      assertEquals(during[song.songId!], known);
      const [other] = Object.entries(during).find(([, path]) =>
        path === 'Else/x.mp3'
      )!;
      assert(other !== song.songId);

      // In the end the song is at a place that exists, with all that is its own.
      broken = false;
      assertEquals(await engine.settle(), []);
      await scan.run({ mode: 'full' });
      const after = (await places(store, root))[song.songId!];
      assert(after && (await Deno.lstat(`${root}/${after}`)).isFile);
      const { stars, ratings, listens, playlist } = await belongings(store);
      assertEquals({ stars, ratings, listens, playlist }, {
        stars: own.stars,
        ratings: own.ratings,
        listens: own.listens,
        playlist: own.playlist,
      });
    } finally {
      await scan.close();
    }
  },
);
