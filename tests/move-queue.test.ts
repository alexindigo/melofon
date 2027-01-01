import { assertEquals } from '@std/assert';
import type { Log } from '../src/logging.ts';
import { createMoveQueue } from '../src/move-queue.ts';
import { openStore, type Store } from '../src/store/index.ts';
import type { NewRelocation } from '../src/store/relocations.ts';
import { createTurn } from '../src/turn.ts';
import { eventually } from './helpers/lookup.ts';
import { queueClock } from './helpers/queue-clock.ts';
import {
  engineFor,
  relocationLibrary,
  tree,
} from './helpers/relocation-library.ts';

type Engine = Parameters<typeof engineFor>[1];

/** The songs of the album as albums of their own, so that there are several. */
async function setup(
  options: Engine = {},
  /** What the engine and the queue see of the store. */
  seen: (store: Store) => Pick<Store, 'catalog' | 'relocations'> = (store) =>
    store,
  log?: Log,
) {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-move-queue-' });
  const { root, plan } = await relocationLibrary(dir);
  const store = await openStore(`${dir}/db`);
  const plans: NewRelocation[] = plan.files.map((file, index) => ({
    ...plan,
    id: `plan ${index}`,
    files: [file],
  }));
  const scans = createTurn(), writes = createTurn();
  const moved: string[][] = [];
  const relocations = engineFor(store, {
    store: seen(store),
    log,
    writes,
    moved: (_library, folders) => {
      moved.push(folders);
      return Promise.resolve();
    },
    ...options,
  });
  const time = queueClock();
  /** How many moves were left before and after each pass that went on. */
  const passes: [number, number][] = [];
  const left = async () => (await store.relocations.unfinished()).length;
  const moves = createMoveQueue({
    store: seen(store),
    log,
    relocations: {
      ...relocations,
      async next(signal) {
        const before = await left();
        const relocation = await relocations.next(signal);
        if (relocation) passes.push([before, await left()]);
        // Or a queue that never ends would never end this test.
        if (passes.length > 20) throw new Error('The queue goes in circles');
        return relocation;
      },
    },
    scans,
    writes,
    clock: time.clock,
  });
  return {
    root,
    store,
    plans,
    scans,
    moved,
    relocations,
    moves,
    passes,
    time,
    async close() {
      await moves.close();
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}
const idle = (t: { store: Store }) =>
  eventually(async () => !(await t.store.relocations.unfinished()).length);

Deno.test('albums move one after the other, and a scan comes in between', async () => {
  const order: string[] = [];
  const t = await setup({
    step: (step) => {
      if (step === 'begun') order.push('album');
      return Promise.resolve();
    },
  });
  try {
    const held = Promise.withResolvers<void>();
    const running = t.scans.run(() => held.promise);
    for (const plan of t.plans) await t.relocations.add(plan);
    t.moves.wake();
    await eventually(async () =>
      (await t.moves.progress()).waitingFor === 'scan'
    );
    const scan = t.scans.run(() => Promise.resolve(order.push('scan')));
    held.resolve();
    await Promise.all([running, scan]);
    await idle(t);
    assertEquals(order, ['album', 'scan', 'album', 'album', 'album']);
    // All folders are scanned once, after the last album.
    await eventually(() => t.moved.length === 1);
    assertEquals(t.moved, [['Mira/Tide (2011)']]);
    await eventually(async () => (await t.moves.progress()).total === 0);
  } finally {
    await t.close();
  }
});

Deno.test('Stop ends after the current album, and progress tells how far it got', async () => {
  const second = Promise.withResolvers<void>();
  const goOn = Promise.withResolvers<void>();
  let begun = 0;
  const t = await setup({
    async step(step) {
      if (step !== 'begun' || ++begun !== 2) return;
      second.resolve();
      await goOn.promise;
    },
  });
  try {
    for (const plan of t.plans) await t.relocations.add(plan);
    t.moves.wake();
    await second.promise;
    assertEquals(await t.moves.progress(), {
      total: 4,
      done: 1,
      waitingFor: null,
    });
    assertEquals(await t.moves.stop(), 2);
    goOn.resolve();
    await idle(t);
    const states = [];
    for (const { id } of t.plans) {
      states.push((await t.store.relocations.get(id))?.state);
    }
    assertEquals(states, ['done', 'done', undefined, undefined]);
    const { files } = await tree(t.root);
    assertEquals(Object.keys(files).sort(), [
      'Inbox/in/b.mp3',
      'Inbox/in/cover.jpg',
      'Mira/Tide (2011)/01 One.lrc',
      'Mira/Tide (2011)/01 One.mp3',
    ]);
    // Those can be asked for again.
    await t.relocations.add(t.plans[2]);
    t.moves.wake();
    await idle(t);
  } finally {
    goOn.resolve();
    await t.close();
  }
});

Deno.test('Stop leaves an album moved whose undo has not begun', async () => {
  const t = await setup();
  try {
    await t.relocations.add(t.plans[0]);
    t.moves.wake();
    await idle(t);
    const held = Promise.withResolvers<void>();
    const running = t.scans.run(() => held.promise);
    await t.moves.undo('plan 0', false);
    assertEquals(await t.moves.stop(), 1);
    held.resolve();
    await running;
    const { state, wanted, files } = (await t.store.relocations.get('plan 0'))!;
    assertEquals([state, wanted, files[0].side], ['done', 'new', 'new']);
  } finally {
    await t.close();
  }
});

for (const wanted of ['new', 'old'] as const) {
  for (const works of [true, false]) {
    Deno.test(
      `Stop during the check of ${
        wanted === 'new' ? 'a move' : 'an undo'
      } that ${
        works ? 'could go' : 'would be refused'
      } leaves everything as it is, and the next one goes at once`,
      async () => {
        const failures: string[] = [];
        let atCheck: (() => Promise<void>) | undefined;
        const t = await setup(
          {
            trials: {
              async canAddName() {
                const stop = atCheck;
                atCheck = undefined;
                await stop?.();
                return works || !stop;
              },
              canGiveAccess: () => Promise.resolve(true),
            },
          },
          undefined,
          { event: (id) => void failures.push(id) },
        );
        const states = async () => {
          const row = await t.store.relocations.get('plan 0');
          return row && [row.state, row.wanted, row.target, row.problem];
        };
        try {
          const [first, next] = t.plans;
          await t.relocations.add(first);
          if (wanted === 'old') {
            t.moves.wake();
            await idle(t);
            t.passes.length = 0;
          }
          const before = [await states(), (await tree(t.root)).files];
          let stopped = 0;
          atCheck = async () => {
            stopped = await t.moves.stop();
            // Somebody says yes to another one right away.
            await t.relocations.add(next);
            t.moves.wake();
          };
          if (wanted === 'old') await t.moves.undo('plan 0', false);
          else t.moves.wake();
          await idle(t);
          await eventually(async () => (await t.moves.progress()).total === 0);
          assertEquals([stopped, failures], [1, []]);
          assertEquals(await states(), wanted === 'new' ? null : before[0]);
          const { files } = await tree(t.root);
          assertEquals(files[next.files[0].new] !== undefined, true);
          assertEquals(files[first.files[0][wanted]], undefined);
          assertEquals(t.time.delays(), []);
        } finally {
          await t.close();
        }
      },
    );
  }
}

for (const wanted of ['new', 'old'] as const) {
  Deno.test(
    `${
      wanted === 'new' ? 'a move' : 'an undo'
    } that is asked for again after Stop does not end with the check of the first`,
    async () => {
      const failures: string[] = [];
      let atCheck: (() => Promise<void>) | undefined;
      let isGiven = true, isAskedAgain = false;
      const t = await setup(
        {
          trials: {
            canAddName: () => Promise.resolve(true),
            async canGiveAccess() {
              const stop = atCheck;
              atCheck = undefined;
              await stop?.();
              return isGiven;
            },
          },
        },
        undefined,
        { event: (id) => void failures.push(id) },
      );
      try {
        const [plan] = t.plans;
        const ask = async (otherAccess: boolean) => {
          if (wanted === 'old') return await t.moves.undo(plan.id, otherAccess);
          await t.relocations.add({ ...plan, otherAccess });
          t.moves.wake();
        };
        if (wanted === 'old') {
          // The folder is gone afterwards, and the way back has to make it.
          for (const { files: [file] } of t.plans.slice(1)) {
            await Deno.remove(`${t.root}/${file.old}`);
          }
          await t.relocations.add(plan);
          t.moves.wake();
          await idle(t);
        }
        isGiven = false;
        atCheck = async () => {
          assertEquals(await t.moves.stop(), 1);
          // With the second yes this time.
          await ask(true);
          isAskedAgain = true;
        };
        await ask(false);
        await eventually(() => isAskedAgain);
        await idle(t);
        const { state, target, problem, files } =
          (await t.store.relocations.get(plan.id))!;
        assertEquals([state, target, problem, files[0].side, failures], [
          'done',
          wanted,
          null,
          wanted,
          [],
        ]);
      } finally {
        await t.close();
      }
    },
  );
}

Deno.test('a move behind an interrupted one starts once that is finished', async () => {
  const t = await setup();
  try {
    const abort = new AbortController();
    const stopped = engineFor(t.store, {
      step(step) {
        if (step === 'named') abort.abort();
        return Promise.resolve(abort.signal.throwIfAborted());
      },
    });
    await stopped.add(t.plans[0]);
    await stopped.move('plan 0', abort.signal).catch(() => {});
    await Deno.rename(t.root, `${t.root}-away`);
    await t.relocations.add(t.plans[2]);
    t.moves.wake();
    await eventually(async () =>
      (await t.moves.progress()).waitingFor === 'interrupted'
    );
    assertEquals(await t.moves.progress(), {
      total: 2,
      done: 0,
      waitingFor: 'interrupted',
    });
    // The disk is back, and nobody says so.
    await Deno.rename(`${t.root}-away`, t.root);
    await time(t);
    await idle(t);
    for (const id of ['plan 0', 'plan 2']) {
      assertEquals((await t.store.relocations.get(id))!.files[0].side, 'new');
    }
  } finally {
    await t.close();
  }
});

/** Lets the wait for another attempt pass. */
async function time(t: Awaited<ReturnType<typeof setup>>) {
  await eventually(() => t.time.delays().length > 0);
  t.time.advance(60_000);
}

/** Everything that a move asks before it changes the first name. */
const questions = [
  'the row',
  'the libraries',
  'the suggestion',
  'more files',
  'known songs',
  'a trial link',
  'a trial folder',
  'the beginning',
] as const;
type Question = typeof questions[number];

/** The first album meets a failing disk or database at this question. */
async function failing(question: Question, isStored = true) {
  let broken = true, album = '';
  const fail = <T>(at: Question, work: () => Promise<T>): Promise<T> =>
    broken && album === 'plan 0' && at === question
      ? Promise.reject(new Error('EIO: i/o error'))
      : work();
  const errors: string[] = [];
  const t = await setup(
    {
      current: ({ id, files }) =>
        fail('the suggestion', () =>
          Promise.resolve(
            id === 'plan 0' && files.length === 1
              ? [{
                kind: 'picture',
                songId: null,
                old: 'Inbox/in/back.jpg',
                new: 'Mira/Tide (2011)/back.jpg',
              }]
              : [],
          )),
      trials: {
        canAddName: () => fail('a trial link', () => Promise.resolve(true)),
        canGiveAccess: () =>
          fail('a trial folder', () => Promise.resolve(true)),
      },
    },
    (store) => ({
      ...store,
      catalog: {
        ...store.catalog,
        forWriting: {
          ...store.catalog.forWriting,
          listLibraries: () =>
            fail(
              'the libraries',
              () => store.catalog.forWriting.listLibraries(),
            ),
        },
        songsAt: (...args) =>
          fail('known songs', () => store.catalog.songsAt(...args)),
      },
      relocations: {
        ...store.relocations,
        get(id) {
          album = id;
          return fail('the row', () => store.relocations.get(id));
        },
        addFiles: (...args) =>
          fail('more files', () => store.relocations.addFiles(...args)),
        begin: (...args) =>
          fail('the beginning', () => store.relocations.begin(...args)),
        finish: (...args) =>
          broken && !isStored && args[0].id === 'plan 0'
            ? Promise.reject(new Error('IO Error: no space left'))
            : store.relocations.finish(...args),
      },
    }),
    { event: (name: string) => void errors.push(name) } as unknown as Log,
  );
  await Deno.writeTextFile(`${t.root}/Inbox/in/back.jpg`, 'back');
  for (const plan of t.plans) await t.relocations.add(plan);
  return { ...t, errors, repair: () => broken = false };
}
/** Nothing is left, or the queue waits for a better time. */
const rest = (t: Awaited<ReturnType<typeof setup>>) =>
  eventually(async () => {
    const { total, waitingFor } = await t.moves.progress();
    return !total || waitingFor === 'interrupted';
  });
const ends = async (t: { store: Store }) => {
  const rows = [];
  for (const n of [0, 1, 2, 3]) {
    const row = (await t.store.relocations.get(`plan ${n}`))!;
    rows.push([row.state, row.target, row.problem?.code ?? null]);
  }
  return rows;
};
const moved = ['done', 'new', null];

for (const question of questions) {
  Deno.test(`an error at ${question} ends this move or the pass, never repeats it`, async () => {
    const t = await failing(question);
    const before = await tree(t.root);
    try {
      t.moves.wake();
      await rest(t);
      if (question === 'the row') {
        // Then the database can't even tell what to move.
        assertEquals(t.passes, []);
        t.repair();
        t.time.advance(60_000);
        await idle(t);
        assertEquals(await ends(t), [moved, moved, moved, moved]);
      } else {
        // Nothing of the first album moved, and the others went on.
        assertEquals(await ends(t), [
          ['done', 'old', 'failed'],
          moved,
          moved,
          moved,
        ]);
        const { files } = await tree(t.root);
        assertEquals(files['Inbox/in/a.mp3'], before.files['Inbox/in/a.mp3']);
        assertEquals(files['Inbox/in/back.jpg'] !== undefined, true);
      }
      await eventually(async () => (await t.moves.progress()).total === 0);
      assertEquals(t.passes, [[4, 3], [3, 2], [2, 1], [1, 0]]);
      assertEquals(t.errors.length, 1);
    } finally {
      t.repair();
      await t.close();
    }
  });

  if (question === 'the row') continue;
  Deno.test(`an error at ${question} that can't be stored either waits for another attempt`, async () => {
    const t = await failing(question, false);
    try {
      t.moves.wake();
      await eventually(async () =>
        (await t.moves.progress()).waitingFor === 'interrupted'
      );
      assertEquals(await t.moves.progress(), {
        total: 4,
        done: 0,
        waitingFor: 'interrupted',
      });
      assertEquals(t.passes, []);
      assertEquals(t.time.delays(), [60_000]);
      t.repair();
      t.time.advance(60_000);
      await idle(t);
      assertEquals(await ends(t), [moved, moved, moved, moved]);
    } finally {
      t.repair();
      await t.close();
    }
  });
}

Deno.test('a move that has begun and stays open is not counted, and the others go on', async () => {
  let removed = 0;
  const t = await setup({
    async step(step) {
      if (step !== 'removed' || ++removed !== 1) return;
      // Another program has a new name of this album, and then an old one.
      const [song, lyrics] = both.files;
      await Deno.writeTextFile(`${t.root}/${lyrics.new}`, 'other');
      await Deno.writeTextFile(`${t.root}/${song.old}`, 'other');
    },
  });
  const both = {
    ...t.plans[0],
    files: [...t.plans[0].files, ...t.plans[1].files],
  };
  try {
    for (const plan of [both, t.plans[2], t.plans[3]]) {
      await t.relocations.add(plan);
    }
    t.moves.wake();
    await rest(t);
    assertEquals(await t.moves.progress(), {
      total: 3,
      done: 2,
      waitingFor: 'interrupted',
    });
    assertEquals(t.passes, [[3, 2], [2, 1]]);
    const { state, problem } = (await t.store.relocations.get('plan 0'))!;
    assertEquals([state, problem?.code], ['moving', 'file_exists']);
  } finally {
    await t.close();
  }
});

Deno.test('an error in the middle of a move is kept with it, and its library waits', async () => {
  let broken = true;
  const finished: string[][] = [];
  const t = await setup({
    step: (step) =>
      broken && step === 'begun'
        ? Promise.reject(new Error('EIO: i/o error'))
        : Promise.resolve(),
    finished: (ids) => finished.push(ids),
  });
  try {
    for (const plan of t.plans) await t.relocations.add(plan);
    t.moves.wake();
    await rest(t);
    assertEquals(t.passes, []);
    const { state, problem } = (await t.store.relocations.get('plan 0'))!;
    assertEquals([state, problem?.code], ['moving', 'failed']);
    broken = false;
    t.time.advance(60_000);
    await idle(t);
    assertEquals(await ends(t), [moved, moved, moved, moved]);
    // The pages hear of the one that no pass returned.
    assertEquals(finished, [['plan 0']]);
  } finally {
    broken = false;
    await t.close();
  }
});
