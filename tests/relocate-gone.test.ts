// A library gets another folder, or is removed, or the server stops, while the
// disk does not answer a move. Nobody waits for that disk, nothing is stored as a failure, and what is
// still under way comes before whoever goes on.
import { assert, assertEquals } from '@std/assert';
import {
  libraryCall,
  LibraryStopped,
  setLibraries,
  startLibraryCalls,
  stopLibraryCalls,
} from '../src/library-files.ts';
import { createTurns } from '../src/library-upload.ts';
import { systemClock } from '../src/lookups/queue.ts';
import type { Log } from '../src/logging.ts';
import { createMedia } from '../src/media.ts';
import { createMoveQueue } from '../src/move-queue.ts';
import { createNameSuggestions } from '../src/name-suggestions.ts';
import { scanLibrary } from '../src/scan.ts';
import { openStore, type Store } from '../src/store/index.ts';
import type { NewRelocation, Relocation } from '../src/store/relocations.ts';
import { createTurn } from '../src/turn.ts';
import { differentCalls, diskCalls } from './helpers/disk-calls.ts';
import {
  belongings,
  engineFor,
  places,
  relocationLibrary,
  tree,
} from './helpers/relocation-library.ts';

const COVER = 'Mira/Tide (2011)/cover.jpg';
/** More of them: `HELD=kinds` for each kind of call and each state of the files,
 * `HELD=all` for every call. Otherwise a few of the kinds, and half of the ends
 * for each. */
const HELD = Deno.env.get('HELD');

const ENDS = ['back', 'other', 'removed', 'stopped'] as const;

async function copy(from: string, to: string) {
  const { success } = await new Deno.Command('cp', { args: ['-a', from, to] })
    .output();
  assert(success);
}
/** Whatever could go on by now has done so. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 5));
const planned = async (store: Store) => (await store.relocations.get('plan'))!;

interface Way {
  undo?: boolean;
  /** Another program has this name. */
  taken?: string;
  /** It had begun, and one of these finishes it. */
  by?: 'save' | 'scan';
}
const WAYS: Record<string, Way> = {
  'a move': {},
  'an undo': { undo: true },
  'a move that has to turn back': { taken: COVER },
  'a move that a save finishes': { by: 'save' },
  'a move that a scan finishes': { by: 'scan' },
};

/** Stops a move after the first file has its new name. */
async function interrupt(store: Store) {
  const abort = new AbortController();
  await engineFor(store, {
    step: (step) => {
      if (step === 'named') abort.abort();
      return Promise.resolve(abort.signal.throwIfAborted());
    },
  }).move('plan', abort.signal).catch(() => {});
}

/** A library with one move, as often as somebody wants to begin with it. */
async function moving(
  way: Way,
  test: (t: {
    root: string;
    plan: NewRelocation;
    own: Awaited<ReturnType<typeof belongings>>;
    logged: string[];
    finished: string[];
    dir: string;
    /** As at the beginning, with nobody at work. */
    again(): Promise<Store>;
    /** The work of one who has the turn of the writes. */
    begin(store: Store, options?: Options): Promise<unknown>;
  }) => Promise<void>,
) {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'melofon-relocate-gone-' }),
  );
  const first = `${dir}/first`;
  const logged: string[] = [], finished: string[] = [];
  const log: Log = { event: (id) => void logged.push(id) };
  let store: Store | undefined;
  try {
    await Deno.mkdir(first);
    const { root, plan } = await relocationLibrary(first);
    store = await openStore(`${first}/db`);
    const own = await belongings(store), engine = engineFor(store);
    await engine.add(plan);
    if (way.undo) {
      await engine.move('plan');
      await engine.addUndo('plan');
    }
    if (way.taken) {
      // It comes only after the check, or nothing would move at all.
      await store.relocations.begin(await planned(store), { old: [], new: [] });
      const at = `${root}/${way.taken}`;
      await Deno.mkdir(at.slice(0, at.lastIndexOf('/')), { recursive: true });
      await Deno.writeTextFile(at, 'theirs');
    }
    if (way.by) await interrupt(store);
    await store.close();
    store = undefined;
    await copy(first, `${dir}/kept`);
    await test({
      root,
      plan,
      own,
      logged,
      finished,
      dir,
      async again() {
        await store?.close();
        await Deno.remove(first, { recursive: true });
        await copy(`${dir}/kept`, first);
        logged.length = finished.length = 0;
        // An earlier round of this test is nobody's earlier life.
        setLibraries([]);
        return store = await openStore(`${first}/db`);
      },
      async begin(store, options = {}) {
        const relocations = engineFor(store, {
          log,
          finished: (ids) => void finished.push(...ids),
          ...options,
        });
        if (way.by === 'save') {
          return await relocations.saveAfterInterrupted({
            libraryId: null,
            albumId: null,
            work: () => Promise.resolve(),
            refused: () => Promise.resolve(),
          });
        }
        if (way.by === 'scan') return await relocations.settle();
        const moved = await relocations.next();
        if (moved) finished.push(moved.id);
        return moved;
      },
    });
  } finally {
    startLibraryCalls();
    setLibraries([]);
    await store?.close();
    await Deno.remove(dir, { recursive: true });
  }
}
type Options = Parameters<typeof engineFor>[1];

/** As `libraries` does it. */
async function giveFolder(
  store: Store,
  { libraryId }: NewRelocation,
  path: string,
) {
  await store.catalog.updateLibrary(libraryId, { path });
  setLibraries(await store.catalog.forWriting.listLibraries(), libraryId);
}

for (const [name, way] of Object.entries(WAYS)) {
  Deno.test(`${name}: its library gets another folder, the same again, or none, or the server stops, while the disk holds any of its calls`, async () => {
    const media = createMedia();
    let disk: ReturnType<typeof diskCalls> | undefined;
    try {
      await moving(way, async (t) => {
        const { root, plan, logged, finished } = t;
        const undisturbed = await t.again();
        disk = diskCalls(root);
        await t.begin(undisturbed);
        disk.restore();
        const { calls } = disk, end = await tree(root);
        const done = await planned(undisturbed);
        assertEquals([done.state, logged, finished], ['done', [], ['plan']]);

        const kinds = differentCalls(calls);
        const turn = Object.keys(WAYS).indexOf(name);
        const held = HELD === 'all'
          ? [...calls.keys()]
          // The last one is where a scan looks after finished moves.
          : kinds.filter((_, i) => HELD || i % 5 === turn)
            .concat(calls.length - 1);
        let count = 0;
        for (const [turn, call] of held.entries()) {
          for (const [i, leave] of ENDS.entries()) {
            if (!HELD && (turn + i) % 2) continue;
            const at = `${leave}: ${calls[call].name} (${call + 1})`;
            const store = await t.again();
            disk = diskCalls(root, call);
            const work = t.begin(store).catch((error) => {
              if (!(error instanceof LibraryStopped)) throw error;
            });
            await disk.reachedBy(work);
            const before = await planned(store);
            const begun = disk.calls.length;
            // Its folders are still looked at then.
            const wasDone = before.state === 'done';
            const other = `${t.dir}/first/other`;
            if (leave === 'removed') {
              await store.catalog.removeLibrary(plan.libraryId);
              setLibraries([], plan.libraryId);
            } else if (leave === 'stopped') stopLibraryCalls();
            else {
              await copy(root, other);
              await giveFolder(store, plan, other);
              if (leave === 'back') await giveFolder(store, plan, root);
            }
            // Nobody waits for the disk, which has not answered yet. Only a scan
            // goes on in the new life of the same folder, which comes after it.
            const waits = leave === 'back' && way.by === 'scan';
            if (!waits) await work;
            await settled();
            assertEquals(disk.calls.slice(begun), [], at);
            assertEquals(logged, [], at);
            const after = await planned(store);
            if (leave === 'removed') {
              assertEquals([after.state, after.problem?.code], [
                'done',
                wasDone ? before.problem?.code : 'library_unavailable',
              ], at);
              disk.answer();
              disk.restore();
              count++;
              continue;
            }
            // As after a kill at this moment.
            assertEquals(after, before, at);
            assertEquals(finished.length, wasDone ? 1 : 0, at);
            startLibraryCalls();
            const next = t.begin(store);
            if (leave !== 'other') {
              // What the disk still does comes first.
              await settled();
              assertEquals(disk.calls.slice(begun), [], at);
              disk.answer();
            }
            await Promise.all([work, next]);
            disk.answer();
            await disk.done();
            disk.restore();
            const last = await planned(store);
            assertEquals([last.state, last.problem?.code], [
              'done',
              done.problem?.code,
            ], at);
            assertEquals([logged, finished], [[], ['plan']], at);
            assertEquals(await tree(leave === 'other' ? other : root), end, at);
            if (leave !== 'other') {
              await places(store, root);
              await scanLibrary(store, media);
              assertEquals(await belongings(store), t.own, at);
            }
            count++;
          }
        }
        assert(count > 10);
        if (HELD) console.log(`${name}: ${count / 4} of ${calls.length} held`);
      });
    } finally {
      disk?.restore();
      await media.close();
    }
  });
}

Deno.test('a folder changed and changed back during a step of the store: the next attempt waits for that step', async () => {
  await moving({}, async (t) => {
    await t.begin(await t.again());
    const end = await tree(t.root);
    for (const held of ['begin', 'fileMoved', 'finish'] as const) {
      for (const when of ['before', 'after'] as const) {
        const store = await t.again(), at = `${when} ${held}`;
        const reached = Promise.withResolvers<void>();
        const answered = Promise.withResolvers<void>();
        const steps: string[] = [];
        const own = store.relocations[held] as (
          ...args: unknown[]
        ) => Promise<unknown>;
        const step = async (...args: unknown[]) => {
          const wait = () => (reached.resolve(), answered.promise);
          if (when === 'before') await wait();
          const answer = await own(...args);
          if (when === 'after') await wait();
          return answer;
        };
        const seen = {
          ...store,
          relocations: { ...store.relocations, [held]: step },
        } as Store;
        const old = t.begin(store, { store: seen });
        await reached.promise;
        await giveFolder(store, t.plan, `${t.dir}/elsewhere`);
        await giveFolder(store, t.plan, t.root);
        const next = t.begin(store, {
          step: (step) => Promise.resolve(void steps.push(step)),
        });
        await settled();
        assertEquals(steps, [], at);
        const before = await tree(t.root);
        await settled();
        assertEquals(await tree(t.root), before, at);
        answered.resolve();
        await Promise.all([old, next]);
        assertEquals((await planned(store)).state, 'done', at);
        assertEquals([t.logged, t.finished], [[], ['plan']], at);
        assertEquals(await tree(t.root), end, at);
      }
    }
  });
});

Deno.test('a move that waits behind a hanging upload lets go when its library has another folder', async () => {
  await moving({}, async (t) => {
    await t.begin(await t.again());
    const end = await tree(t.root), store = await t.again();
    const folders = createTurns(), writes = createTurn();
    const hanging = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const options: Options = {
      writes,
      folders: (root, work, signal) => {
        asked.resolve();
        return folders(root, work, signal);
      },
    };
    await engineFor(store); // Its library is known from here on.
    setLibraries(await store.catalog.forWriting.listLibraries());
    const upload = folders(
      t.root,
      () => libraryCall(`${t.root}/new`, () => hanging.promise),
    );
    const old = writes.run(() => t.begin(store, options));
    await asked.promise;
    await giveFolder(store, t.plan, `${t.dir}/elsewhere`);
    await giveFolder(store, t.plan, t.root);
    // Everybody else gets the turn of the writes, while the upload still hangs.
    await old;
    await writes.run(() => Promise.resolve());
    assertEquals((await planned(store)).state, 'moving');
    const next = t.begin(store, { folders });
    hanging.resolve();
    await Promise.all([upload, next]);
    assertEquals([t.logged, t.finished], [[], ['plan']]);
    assertEquals(await tree(t.root), end);
  });
});

Deno.test('a library that leaves while a song is recognized by its sound refuses no move', async () => {
  await moving({}, async (t) => {
    const store = await t.again();
    const heard = Promise.withResolvers<void>();
    // A save has changed the file since the last scan.
    await Deno.utime(`${t.root}/${t.plan.files[0].old}`, 1, 1);
    const work = t.begin(store, {
      media: {
        fingerprint() {
          heard.resolve();
          return new Promise(() => {});
        },
      },
    });
    await heard.promise;
    const before = await planned(store);
    await giveFolder(store, t.plan, `${t.dir}/elsewhere`);
    await work;
    assertEquals([await planned(store), t.logged], [before, []]);
  });
});

Deno.test('a library that leaves before its new folder is known leaves its move interrupted', async () => {
  await moving({}, async (t) => {
    const store = await t.again();
    let before: Relocation | undefined;
    await t.begin(store, {
      async step(step) {
        if (step !== 'named' || before) return;
        before = await planned(store);
        await store.catalog.updateLibrary(t.plan.libraryId, {
          path: `${t.dir}/elsewhere`,
        });
      },
    });
    assertEquals([await planned(store), t.logged], [before!, []]);
  });
});

for (const when of ['named', 'removed'] as const) {
  Deno.test(`who is no longer asked after "${when}" changes nothing, and the new request is taken at once`, async () => {
    await moving({}, async (t) => {
      const store = await t.again(), before = await tree(t.root);
      const writes = createTurn(), steps: string[] = [];
      const replaced = Promise.withResolvers<void>();
      let isReplaced = false;
      const relocations = engineFor(store, {
        writes,
        async step(step) {
          steps.push(step);
          if (step !== when || isReplaced) return;
          isReplaced = true;
          steps.length = 0;
          // Another attempt has ended it, and somebody wants it undone.
          const other = engineFor(store);
          await other.settle();
          assertEquals((await planned(store)).state, 'done');
          await moves.undo('plan', false);
          replaced.resolve();
        },
      });
      const moves = createMoveQueue({
        store,
        relocations,
        scans: createTurn(),
        writes,
        log: { event: (id) => void t.logged.push(id) },
        // Nothing is tried again later in this test.
        clock: { ...systemClock, schedule: () => () => {} },
      });
      moves.wake();
      await replaced.promise;
      while ((await moves.progress()).total) await settled();
      await moves.close();
      const { state, target, wanted } = await planned(store);
      assertEquals([state, target, wanted, t.logged], [
        'done',
        'old',
        'old',
        [],
      ]);
      // The first attempt went no further.
      assertEquals(steps[0], 'begun');
      assertEquals((await tree(t.root)).files, before.files);
    });
  });
}

Deno.test('a library that leaves, or a stop, while names are looked for keeps the suggestions', async () => {
  await moving({}, async (t) => {
    const store = await t.again();
    const names = createNameSuggestions({
      store,
      log: { event: (id) => void t.logged.push(id) },
    });
    const open = async () =>
      (await store.candidates.page({
        kind: 'path',
        state: 'open',
        offset: 0,
        limit: 9,
      })).rows.map(({ id }) => id);
    let disk: ReturnType<typeof diskCalls> | undefined;
    try {
      setLibraries(await store.catalog.forWriting.listLibraries());
      await names.change(t.plan.libraryId, { enabled: true });
      await names.refresh();
      const before = await open();
      assertEquals(before.length, 1);
      disk = diskCalls(t.root);
      await names.refresh();
      disk.restore();
      const { calls } = disk;
      for (
        const [held, isStop] of differentCalls(calls).flatMap((held) =>
          [[held, false], [held, true]] as const
        )
      ) {
        const at = `${calls[held].name}, ${isStop ? 'a stop' : 'it leaves'}`;
        disk = diskCalls(t.root, held);
        const looking = names.refresh();
        await disk.reachedBy(looking);
        if (isStop) stopLibraryCalls();
        else await giveFolder(store, t.plan, `${t.dir}/elsewhere`);
        await looking;
        startLibraryCalls();
        assertEquals([await open(), t.logged], [before, []], at);
        disk.answer();
        await disk.done();
        disk.restore();
        await giveFolder(store, t.plan, t.root);
      }
    } finally {
      disk?.restore();
      await names.close();
    }
  });
});
