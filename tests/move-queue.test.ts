import { assertEquals } from '@std/assert';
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
async function setup(options: Engine = {}) {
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
    writes,
    moved: (_library, folders) => {
      moved.push(folders);
      return Promise.resolve();
    },
    ...options,
  });
  const time = queueClock();
  const moves = createMoveQueue({
    store,
    relocations,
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
