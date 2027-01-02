// The server stops while files move. The stop itself is no failure, whatever
// breaks for another reason is one, and the next start goes on.
import { assertEquals } from '@std/assert';
import { startLibraryCalls, stopLibraryCalls } from '../src/library-files.ts';
import type { Log } from '../src/logging.ts';
import { createMedia } from '../src/media.ts';
import { createScan } from '../src/scan.ts';
import { openStore, type Store } from '../src/store/index.ts';
import type { NewRelocation } from '../src/store/relocations.ts';
import { createMoveQueue } from '../src/move-queue.ts';
import { createTidyFiles } from '../src/tidy-files.ts';
import { createTurn } from '../src/turn.ts';
import {
  engineFor,
  places,
  relocationLibrary,
} from './helpers/relocation-library.ts';

type Options = Parameters<typeof createTidyFiles>[0];

/** The first song as an album of its own, and the server's part that moves it
 * and scans. */
async function stopping(
  work: (t: {
    root: string;
    store: Store;
    plan: NewRelocation;
    logged: string[];
    start: (
      options?: Partial<Options>,
    ) => { files: ReturnType<typeof createTidyFiles>; scan: Scan };
    /** Only the queue, for a move that nobody has suggested. */
    queue: (
      options?: Parameters<typeof engineFor>[1] & { store?: Store },
    ) => ReturnType<typeof createMoveQueue>;
  }) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-relocate-stopped-' });
  const { root, plan } = await relocationLibrary(dir);
  const store = await openStore(`${dir}/db`);
  const media = createMedia();
  const logged: string[] = [];
  const log: Log = { event: (id) => void logged.push(id) };
  const started: { close(): Promise<void> }[] = [];
  try {
    await work({
      root,
      store,
      plan: { ...plan, files: [plan.files[0]] },
      logged,
      start(options = {}) {
        const turns = createTurn();
        const files = createTidyFiles({
          store,
          media,
          log,
          folders: (_root, work) => turns.run(work),
          ...options,
        });
        const scan = createScan(store, media, {
          log,
          relocations: files.relocations,
        });
        files.follow(scan);
        started.push(files.moves, files.names, scan);
        return { files, scan };
      },
      queue({ store: seen = store, ...options } = {}) {
        const writes = createTurn();
        const moves = createMoveQueue({
          store: seen,
          log,
          relocations: engineFor(seen, { log, writes, ...options }),
          scans: createTurn(),
          writes,
        });
        started.push(moves);
        return moves;
      },
    });
  } finally {
    for (const service of started) await service.close();
    await media.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}
type Scan = ReturnType<typeof createScan>;

/** Somebody gets here, and stays until the test lets them go on. */
function gate() {
  const entered = Promise.withResolvers<void>();
  const open = Promise.withResolvers<void>();
  return {
    entered: entered.promise,
    open: open.resolve,
    pass() {
      entered.resolve();
      return open.promise;
    },
  };
}

/** The shutdown begins while somebody is held there, and ends with everything
 * that follows at once. */
async function close(
  service: { close(): Promise<void> },
  held: ReturnType<typeof gate>,
) {
  await held.entered;
  const closed = service.close();
  held.open();
  await closed;
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Stops a move after its file has got the new name. */
async function interrupt(store: Store, plan: NewRelocation) {
  const abort = new AbortController();
  const engine = engineFor(store, {
    step: (step) => {
      if (step === 'named') abort.abort();
      return Promise.resolve(abort.signal.throwIfAborted());
    },
  });
  await engine.add(plan);
  await engine.move(plan.id, abort.signal).catch(() => {});
  assertEquals(await row(store), ['moving', 'new', null]);
}
async function row(store: Store) {
  const { state, target, problem } = (await store.relocations.get('plan'))!;
  return [state, target, problem?.code ?? null];
}
/** The next start finishes it. */
async function goesOn(
  { root, store, plan }: { root: string; store: Store; plan: NewRelocation },
) {
  await engineFor(store).move(plan.id);
  assertEquals(await row(store), ['done', 'new', null]);
  const [song] = plan.files;
  assertEquals((await places(store, root))[song.songId!], song.new);
}

for (const [call, state] of [[1, 'waiting'], [2, 'moving']] as const) {
  Deno.test(`a shutdown that closes the media first refuses no move: ${state}`, () =>
    stopping(async (t) => {
      // A save has changed the file since the last scan, so only its sound
      // tells which song it is.
      await Deno.utime(`${t.root}/${t.plan.files[0].old}`, 1, 1);
      const held = gate();
      const media = createMedia();
      let calls = 0;
      const moves = t.queue({
        media: {
          async fingerprint(path) {
            if (++calls < call) return await media.fingerprint(path);
            await held.pass();
            throw new Error('Media is closed');
          },
        },
      });
      try {
        await t.store.relocations.add(t.plan);
        moves.wake();
        await close(moves, held);
        assertEquals(await row(t.store), [state, 'new', null]);
        assertEquals(t.logged, []);
        await goesOn(t);
      } finally {
        await media.close();
      }
    }));
}

/** What the services see of the store: this call breaks once it goes on. */
function breaking(
  store: Store,
  call: 'songsAt' | 'fileMoved' | 'unfinished',
  held: ReturnType<typeof gate>,
): Store {
  const broken = async () => {
    await held.pass();
    throw new Error('broken');
  };
  return call === 'songsAt'
    ? { ...store, catalog: { ...store.catalog, songsAt: broken } }
    : { ...store, relocations: { ...store.relocations, [call]: broken } };
}

for (const call of ['songsAt', 'fileMoved', 'unfinished'] as const) {
  Deno.test(`what breaks a move while the shutdown ends it is a failure: ${call}`, () =>
    stopping(async (t) => {
      const held = gate();
      const moves = t.queue({ store: breaking(t.store, call, held) });
      await t.store.relocations.add(t.plan);
      moves.wake();
      await close(moves, held);
      assertEquals(t.logged, ['relocation_failed']);
      assertEquals(await row(t.store), [
        call === 'fileMoved' ? 'moving' : 'waiting',
        'new',
        null,
      ]);
      await goesOn(t);
    }));
}

for (
  const [call, event] of [
    ['fileMoved', 'relocation_failed'],
    ['unfinished', 'scan_failed'],
  ] as const
) {
  Deno.test(`what breaks a scan that finishes a move during the shutdown is a failure: ${call}`, () =>
    stopping(async (t) => {
      await interrupt(t.store, t.plan);
      const held = gate();
      const { scan } = t.start({ store: breaking(t.store, call, held) });
      await scan.request({ mode: 'full' });
      await close(scan, held);
      assertEquals(t.logged, [event]);
      assertEquals(await row(t.store), ['moving', 'new', null]);
      await goesOn(t);
    }));
}

Deno.test('a scan that the shutdown ends while it finishes a move is no failure', () =>
  stopping(async (t) => {
    await interrupt(t.store, t.plan);
    const held = gate();
    const { scan } = t.start({
      step: (step) =>
        step === 'folders removed' ? held.pass() : Promise.resolve(),
    });
    await scan.request({ mode: 'full' });
    await close(scan, held);
    assertEquals(t.logged, []);
    await goesOn(t);
  }));

for (const asked of ['after it closed', 'while it closes', 'broken'] as const) {
  Deno.test(`a scan that finished a move asks for another during the shutdown: ${asked}`, () =>
    stopping(async (t) => {
      await interrupt(t.store, t.plan);
      const held = gate();
      const files = t.start().files;
      // The database answers the one scan until the other is asked for.
      let isAsked = false;
      const { catalog } = t.store;
      const scan = createScan(
        {
          ...t.store,
          catalog: {
            ...catalog,
            forWriting: {
              ...catalog.forWriting,
              async listLibraries() {
                if (isAsked) await held.pass();
                if (isAsked && asked === 'broken') throw new Error('broken');
                return await catalog.forWriting.listLibraries();
              },
            },
          },
        },
        createMedia(),
        {
          log: { event: (id) => void t.logged.push(id) },
          relocations: files.relocations,
        },
      );
      files.follow({
        ...scan,
        async request(input) {
          if (asked === 'after it closed') await held.pass();
          else isAsked = true;
          await scan.request(input);
        },
      });
      await scan.request({ mode: 'full' });
      await close(scan, held);
      assertEquals(t.logged, asked === 'broken' ? ['relocation_failed'] : []);
      await goesOn(t);
    }));
}

for (const breaks of [true, false]) {
  Deno.test(`a look for names that ${breaks ? 'breaks during' : 'only ends with'} the shutdown is ${breaks ? 'a' : 'no'} failure`, () =>
    stopping(async (t) => {
      await t.store.naming.set(t.plan.libraryId, {
        enabled: true,
        template: '{albumArtist}/{album}/{title}',
      });
      const held = gate();
      const { files } = t.start({
        store: {
          ...t.store,
          naming: {
            ...t.store.naming,
            async all() {
              await held.pass();
              if (breaks) throw new Error('broken');
              return await t.store.naming.all();
            },
          },
        },
      });
      const looked = files.names.refresh();
      await close(files.names, held);
      await looked;
      assertEquals(t.logged, breaks ? ['naming_failed'] : []);
    }));
}

Deno.test('a disk that holds the look at a song when the server stops turns no move back', () =>
  stopping(async (t) => {
    await interrupt(t.store, t.plan);
    // A save has changed the file since the last scan, so only its sound tells.
    await Deno.utime(`${t.root}/${t.plan.files[0].old}`, 1, 1);
    const held = gate();
    try {
      // A save has no signal of its own.
      const save = engineFor(t.store, {
        log: { event: (id) => void t.logged.push(id) },
        media: {
          fingerprint: () =>
            held.pass().then(() => ({ fingerprint: null, pcmMd5: null })),
        },
      }).saveAfterInterrupted({
        libraryId: null,
        albumId: null,
        work: () => Promise.resolve(),
        refused: () => Promise.resolve(),
      }).catch(() => {});
      await held.entered;
      stopLibraryCalls();
      await save;
      assertEquals(await row(t.store), ['moving', 'new', null]);
      assertEquals(t.logged, []);
    } finally {
      startLibraryCalls();
      // The next start comes after whatever the disk still does.
      held.open();
    }
    await goesOn(t);
  }));
