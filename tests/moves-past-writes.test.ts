// Files move while reads go past writes. Whoever moves, compares or stores asks
// behind every accepted write; whoever only opens a file finds it in any case.
import { assert, assertEquals } from '@std/assert';
import { DuckDBConnection } from '@duckdb/node-api';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createDecisions } from '../src/decisions.ts';
import { createLibrary } from '../src/library.ts';
import { createTurns } from '../src/library-upload.ts';
import type { Log } from '../src/logging.ts';
import { createLyrics } from '../src/lyrics.ts';
import { createMedia } from '../src/media.ts';
import { createScan } from '../src/scan.ts';
import { openSong } from '../src/song-file.ts';
import { createState } from '../src/state.ts';
import { engineForTesting } from '../src/store/engine.ts';
import { openStore, type Store } from '../src/store/index.ts';
import type { NewRelocation } from '../src/store/relocations.ts';
import { rawSql } from '../src/store/testing.ts';
import { createTidyFiles } from '../src/tidy-files.ts';
import { createZip } from '../src/zip.ts';
import { createHolds } from './helpers/holds.ts';
import { eventually } from './helpers/lookup.ts';
import { lookupLibrary } from './helpers/lookup-library.ts';
import {
  belongings,
  engineFor,
  places,
  relocationLibrary,
  tree,
} from './helpers/relocation-library.ts';

interface Fixture {
  dir: string;
  root: string;
  store: Store;
  plan: NewRelocation;
  holds: ReturnType<typeof createHolds>;
}
async function libraryTest(work: (t: Fixture) => Promise<void>) {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-moves-past-' });
  const holds = createHolds();
  try {
    const { root, plan } = await relocationLibrary(dir);
    const store = await openStore(`${dir}/db`);
    try {
      await store.openViews();
      await work({ dir, root, store, plan, holds });
    } finally {
      holds.releaseAll();
      await store.close();
    }
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
}
const suggested = (store: Store) =>
  rawSql(store).all<{ id: string }>(
    "SELECT id FROM candidates WHERE kind = 'path'",
  );
const sides = (plan: NewRelocation, side: 'old' | 'new') =>
  plan.files.flatMap((file) => file.kind === 'song' ? [file[side]] : []).sort();

/** Everything that moves files, as the server puts it together. */
function services(
  store: Store,
  log: Log,
  step?: Parameters<typeof createTidyFiles>[0]['step'],
  scanned: Store = store,
) {
  const media = createMedia();
  const tidyFiles = createTidyFiles({
    store,
    media,
    log,
    step,
    folders: createTurns(),
  });
  const scan = createScan(scanned, media, {
    log,
    relocations: tidyFiles.relocations,
  });
  tidyFiles.follow(scan);
  const { moves, names } = tidyFiles;
  return {
    scan,
    moves,
    names,
    decisions: createDecisions(store, { moves }),
    /** Nothing waits or moves any more, and the scan that follows is over. */
    async rest() {
      const isIdle = () =>
        eventually(async () => (await moves.progress()).total === 0);
      await isIdle();
      await scan.run({ mode: 'quick' });
      await isIdle();
    },
    async close() {
      await names.close();
      await moves.close();
      await scan.close();
    },
  };
}

Deno.test('suggested, moved, undone, interrupted and finished by a scan: nobody asks who may answer from before a write', () =>
  libraryTest(async ({ store, root, plan }) => {
    const engine = engineForTesting(store);
    const { read } = engine;
    const asked: string[] = [];
    engine.read = () => {
      const from = new Error().stack!.split('\n').map((line) =>
        /src\/((?!store)[\w./-]+:\d+)/.exec(line)?.[1]
      );
      asked.push(from.find((place) => place) ?? 'the store');
      return Promise.reject(new Error('This may be older than a write'));
    };
    const logged: string[] = [];
    const log = { event: (id: string) => logged.push(id) } as unknown as Log;
    let t = services(store, log);
    const own = await belongings(store);
    try {
      await store.naming.set(plan.libraryId, {
        enabled: true,
        template: '{albumArtist}/{album}/{title}',
      });
      await t.names.refresh();
      assertEquals([asked, logged], [[], []]);
      const [{ id }] = await suggested(store);
      const before = await places(store, root);
      await t.decisions.accept(id);
      await t.rest();
      const moved = await places(store, root);
      for (const song of Object.keys(before)) {
        assert(moved[song] !== before[song], song);
      }
      await t.decisions.revert(id);
      await t.rest();
      assertEquals(await places(store, root), before);
      await t.close();
      // Another start finds a move which ended between two files.
      const stop = new AbortController();
      const interrupted = engineFor(store, {
        step: (step) => {
          if (step === 'recorded') stop.abort();
          return Promise.resolve();
        },
      });
      await interrupted.add(plan);
      await interrupted.move(plan.id, stop.signal).catch(() => {});
      assertEquals((await store.relocations.get(plan.id))!.state, 'moving');
      t = services(store, log);
      await t.scan.request({ mode: 'full' });
      await t.rest();
      assertEquals(
        Object.values(await places(store, root)).sort(),
        sides(plan, 'new'),
      );
      assertEquals([asked, logged], [[], []]);
      assertEquals(
        (await belongings(store)).songs.map(({ id }) => id),
        own.songs.map(({ id }) => id),
      );
    } finally {
      engine.read = read;
      await t.close();
    }
  }));

Deno.test('a move goes by the folder that its library was given before, also if that is still being stored', () =>
  libraryTest(async ({ dir, root, store, plan, holds }) => {
    // The whole library was copied to another disk.
    const other = `${dir}/other`;
    const copied = await new Deno.Command('cp', { args: ['-a', root, other] })
      .output();
    assert(copied.success);
    const before = await tree(root);
    let asked = 0;
    let changed: Promise<unknown> | undefined;
    const relocations = engineFor({
      ...store,
      relocations: {
        ...store.relocations,
        async get(id) {
          const relocation = await store.relocations.get(id);
          // First for interrupted moves, then for this one: the next question is
          // where its library is. The change was accepted before that, and is
          // stuck on the disk for a while.
          if (++asked === 2) {
            const free = holds.occupy(store);
            changed = store.catalog.updateLibrary(plan.libraryId, {
              path: other,
            });
            setTimeout(free, 50);
          }
          return relocation;
        },
      },
    }, { log: { event() {} } as unknown as Log });
    await relocations.add(plan);
    // Nobody has the files of the new folder yet. The move stays as it is.
    const waiting = await relocations.move(plan.id);
    await changed;
    assertEquals([waiting?.state, waiting?.problem], ['waiting', null]);
    assertEquals(await tree(root), before);
    const moved = await relocations.move(plan.id);
    assertEquals(await tree(root), before);
    assertEquals([moved?.state, moved?.target, moved?.problem], [
      'done',
      'new',
      null,
    ]);
    const { files } = await tree(other);
    for (const file of plan.files) assert(files[file.new], file.new);
  }));

/** What people open, each by what the catalog tells at that moment. */
function opener(store: Store, plan: NewRelocation) {
  const library = createLibrary(store);
  const lyrics = createLyrics(store, createState(store));
  const songs = plan.files.flatMap(({ kind, songId }) =>
    kind === 'song' ? [songId!] : []
  );
  const size = async (path: string | null) =>
    path === null ? null : (await Deno.stat(path)).size;
  return async () => ({
    songs: await Promise.all(
      songs.map(async (id) => await size((await library.getSong(id))!.path)),
    ),
    lyrics: (await lyrics.bySongId(songs[0])).length,
    cover: await size(await library.albumCoverPath(plan.albumId)),
  });
}

Deno.test('whoever still reads an older view holds up no move, and opens the song under its new name', () =>
  libraryTest(async ({ root, store, plan, holds }) => {
    const engine = engineForTesting(store);
    const open = opener(store, plan);
    const before = await open();
    assertEquals([before.lyrics, before.cover], [1, 5]);
    const [{ songId, old, new: now }] = plan.files;
    const inside = Promise.withResolvers<void>();
    const leave = holds.hold();
    const free = holds.occupy(store);
    const reader = engine.read(async (q) => {
      const ask = async () =>
        (await q.all<{ path: string }>(
          `SELECT path FROM files WHERE id = '${songId}'`,
        ))[0].path;
      const first = await ask();
      inside.resolve();
      await leave.promise;
      return [first, await ask()];
    });
    await inside.promise;
    await free();
    const relocations = engineFor(store);
    await relocations.add(plan);
    assertEquals((await relocations.move(plan.id))?.state, 'done');
    leave.release();
    const path = `${root}/${old}`;
    assertEquals(await reader, [path, path]);
    await Deno.stat(path).then(() => assert(false, 'it is gone'), () => {});

    // The next write is stuck, so the catalog answers past it.
    const freeAgain = holds.occupy(store);
    const song = { id: songId!, path };
    const bytes = (path: string) => Deno.readFile(path);
    const afterRestart = {
      ...store.catalog,
      renamed: (_: string, p: string) => p,
    };
    for (const catalog of [store.catalog, afterRestart]) {
      const read = await openSong(catalog, song, bytes);
      assertEquals(read?.length, before.songs[0]);
    }
    const archive = await createZip(store.catalog).archive([
      { name: 'One.mp3', path, songId: songId! },
    ]);
    assert(archive.size > before.songs[0]!);
    assertEquals(await store.catalog.songPath(songId!), `${root}/${now}`);
    assertEquals(await open(), before);
    await freeAgain();
  }));

Deno.test('while the catalog learns a new name and its disk is stuck, everything opens, there and back', async () => {
  const { run } = DuckDBConnection.prototype;
  /** Told while the next COMMIT waits for the disk. */
  let stuck: (() => Promise<void>) | undefined;
  // The engine takes this method when it opens a connection.
  DuckDBConnection.prototype.run = async function (...args) {
    if (args[0] === 'COMMIT' && stuck) {
      const meanwhile = stuck;
      stuck = undefined;
      await meanwhile();
    }
    return await run.apply(this, args);
  };
  try {
    await libraryTest(async ({ root, store, plan }) => {
      const open = opener(store, plan);
      const before = await open();
      // Like a request, and not like a part of the write which is stuck.
      const outside = AsyncLocalStorage.snapshot();
      const seen: string[] = [];
      const look = async (when: string) => {
        const now = await outside(open);
        // Lyrics and the cover follow their song one step later.
        assertEquals(now.songs, before.songs, when);
        seen.push(when);
      };
      const relocations = engineFor(store, {
        async step(step) {
          if (step === 'named') stuck = () => look('stuck');
          else await look(step);
        },
      });
      const all = (side: 'old' | 'new') => plan.files.map((file) => file[side]);
      await relocations.add(plan);
      assertEquals((await relocations.move(plan.id))?.state, 'done');
      assertEquals(await open(), before);
      const there = (await tree(root)).files;
      for (const path of all('new')) assert(there[path], path);
      await relocations.addUndo(plan.id);
      assertEquals((await relocations.move(plan.id))?.state, 'done');
      assertEquals(await open(), before);
      const back = (await tree(root)).files;
      for (const path of all('old')) assert(back[path], path);
      assertEquals(seen.filter((when) => when === 'stuck').length, 8);
    });
  } finally {
    DuckDBConnection.prototype.run = run;
  }
});

Deno.test('a move waits for a scan that lets others in while it reads the catalog, and the scan for the move', () =>
  libraryTest(async ({ root, store, plan, holds }) => {
    const order: string[] = [];
    const log = {
      event: (id: string) => order.push(id),
    } as unknown as Log;
    const reading = Promise.withResolvers<void>();
    const moving = Promise.withResolvers<void>();
    const goOn = holds.hold();
    const finish = holds.hold();
    const { catalog } = store;
    const t = services(
      store,
      log,
      async (step) => {
        order.push(step);
        if (step !== 'named') return;
        moving.resolve();
        await finish.promise;
      },
      {
        ...store,
        catalog: {
          ...catalog,
          async scanFilesSnapshot() {
            order.push('scan reads');
            const files = await catalog.scanFilesSnapshot();
            // Others get their turn here, with many songs.
            reading.resolve();
            await goOn.promise;
            return files;
          },
          async replaceCatalog(...args) {
            const receipt = await catalog.replaceCatalog(...args);
            order.push('scan stored');
            return receipt;
          },
        },
      },
    );
    try {
      await store.naming.set(plan.libraryId, {
        enabled: true,
        template: '{albumArtist}/{album}/{title}',
      });
      await t.names.refresh();
      const [{ id }] = await suggested(store);
      const before = await places(store, root);
      await t.scan.request({ mode: 'full' });
      await reading.promise;
      await t.decisions.accept(id);
      await eventually(async () =>
        (await t.moves.progress()).waitingFor === 'scan'
      );
      assertEquals(order, ['scan reads']);
      assertEquals(await places(store, root), before);
      goOn.release();
      await moving.promise;
      assertEquals(order.slice(0, 3), ['scan reads', 'scan stored', 'begun']);
      // Now the other way round.
      await t.scan.request({ mode: 'full' });
      await new Promise((done) => setTimeout(done, 50)); // Too short, it only proves less.
      assertEquals(order.filter((what) => what === 'scan reads').length, 1);
      finish.release();
      await t.rest();
      assert(
        order.indexOf('scan reads', 1) > order.indexOf('folders removed'),
        order.join(),
      );
      const after = await places(store, root);
      assertEquals(Object.keys(after).sort(), Object.keys(before).sort());
      for (const song of Object.keys(before)) {
        assert(after[song] !== before[song], song);
      }
    } finally {
      holds.releaseAll();
      await t.close();
    }
  }));

Deno.test('an album which moves during a pass is asked about once, and only for what it lacks', async () => {
  for (const step of ['rememberLyrics', 'rememberPictures'] as const) {
    const f = await lookupLibrary();
    try {
      await f.source();
      const runner = await f.start();
      await runner.afterScan();
      for (const track of [1, 2]) await f.song(`Inbox/in/Ann ${track}.mp3`);
      await f.scan('full');
      // No scan has seen these yet, so the pass has to remember them.
      const beside = ['Inbox/in/Ann 1.lrc', 'Inbox/in/cover.jpg'];
      for (const path of beside) await f.write(path, '[00:01.00]Words');
      const songs = await rawSql(f.store).all<
        { id: string; album: string; name: string }
      >(
        `SELECT id, album_id AS album, parse_filename(path) AS name FROM files
        ORDER BY path`,
      );
      const names = [
        ...songs.map(({ name }) => name),
        'Ann 1.lrc',
        'cover.jpg',
      ];
      const plan: NewRelocation = {
        id: 'plan',
        albumId: songs[0].album,
        libraryId: f.libraryId,
        otherAccess: false,
        files: names.map((name) => ({
          kind: name.endsWith('.mp3')
            ? 'song'
            : name.endsWith('.lrc')
            ? 'lyrics'
            : 'picture',
          songId: songs.find((song) =>
            song.name.replace('.mp3', '') === name.replace(/\.\w+$/, '')
          )?.id ?? null,
          old: `Inbox/in/${name}`,
          new: `Ann/Songs/${name}`,
        })),
      };
      const { catalog } = f.store;
      const remember = catalog[step] as (...args: unknown[]) => Promise<void>;
      let moved: string | undefined;
      Object.assign(catalog, {
        async [step](...args: unknown[]) {
          if (moved === undefined && (args[0] as unknown[]).length) {
            moved = '';
            const relocations = engineFor(f.store);
            await relocations.add(plan);
            moved = (await relocations.move(plan.id))?.target;
          }
          await remember(...args);
        },
      });
      const everyJob = async () =>
        (await rawSql(f.store).all<{ job: string }>(
          `SELECT entity_type || ' ' || coalesce(parse_filename(s.path), '')
            || ' ' || attempts AS job
          FROM lookup_jobs j LEFT JOIN files s ON s.id = j.entity_id
          ORDER BY job`,
        )).map(({ job }) =>
          job
        );
      await runner.afterScan();
      await f.answered();
      assertEquals(moved, 'new', step);
      const wanted = ['artist  1', 'song Ann 2.mp3 1'];
      assertEquals(await everyJob(), wanted, step);
      // The scan which follows a move knows one cover, in its new place.
      await f.scanned('quick');
      assertEquals(await everyJob(), wanted, step);
      assertEquals(
        await rawSql(f.store).all('SELECT rel_path FROM catalog_pictures'),
        [{ rel_path: 'Ann/Songs/cover.jpg' }],
        step,
      );
    } finally {
      await f.close();
    }
  }
});
