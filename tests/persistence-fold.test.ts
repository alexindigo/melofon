// Player saves which wait are stored together, and never anything else.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { createPersistence, type Persistence } from '../src/persistence.ts';
import { engineForTesting } from '../src/store/engine.ts';
import { openStore, type Store } from '../src/store/index.ts';
import {
  contents,
  copyDatabase,
  killAfterEveryStatement,
} from './helpers/kills.ts';
import { createHolds } from './helpers/holds.ts';
import {
  createPublisher,
  newHousehold,
  stored,
  text,
} from './helpers/player-publications.ts';
import { songQueue, stopped } from './helpers/queue.ts';

const speaker = {
  id: '11',
  name: 'Speaker',
  type: 'Test',
  selected: false,
  volume: 40,
};
type Changes = Parameters<Store['players']['saveChanges']>[0];

/** A real store with two players. Every save is written down when it begins;
 * the first one can be held, and any can fail. */
async function household(
  test: (t: {
    dir: string;
    store: Store;
    persistence: Persistence;
    /** What was stored, in order: of players what `saveChanges` was given. */
    saves: (string | Changes)[];
    /** Holds the next save until the returned function is called. */
    hold(): Promise<() => void>;
    fail(on: boolean): void;
    timers: number[];
  }) => Promise<void>,
) {
  const dir = await Deno.makeTempDir({ prefix: 'persistence-fold-' });
  const store = await openStore(dir);
  await store.players.create('Kitchen');
  const saves: (string | Changes)[] = [];
  const timers: number[] = [];
  const holds = createHolds();
  let gate: Promise<void> | undefined;
  let failing = false;
  const observed = <Args extends unknown[], Result>(
    save: (...args: Args) => Promise<Result>,
    note: (...args: Args) => string | Changes,
  ) =>
  async (...args: Args) => {
    saves.push(note(...args));
    await gate;
    if (failing) throw new Error('storage offline');
    return await save(...args);
  };
  const persistence = createPersistence(
    {
      ...store,
      players: {
        ...store.players,
        saveChanges: observed(
          store.players.saveChanges,
          (changes) => structuredClone(changes),
        ),
        delete: observed(store.players.delete, (id) => `delete ${id}`),
      },
      playback: {
        ...store.playback,
        saveQueue: observed(store.playback.saveQueue, (id) => `queue ${id}`),
        saveState: observed(store.playback.saveState, (id) => `state ${id}`),
        saveOutput: observed(store.playback.saveOutput, () => 'speaker'),
      },
      speakers: {
        ...store.speakers,
        saveAdopted: observed(store.speakers.saveAdopted, () => 'adopt'),
        saveIgnored: observed(store.speakers.saveIgnored, () => 'ignore'),
        deleteAdopted: observed(store.speakers.deleteAdopted, () => 'forget'),
      },
    },
    { event() {} },
    undefined,
    undefined,
    { set: (_fire, delay) => (timers.push(delay), { cancel() {} }) },
  );
  try {
    await test({
      dir,
      store,
      persistence,
      saves,
      timers,
      async hold() {
        const { promise, release } = holds.hold();
        gate = promise;
        const before = saves.length;
        persistence.forPlayer(2).saveCommand!(1);
        for (let turns = 0; saves.length === before; turns++) {
          assert(turns < 1000, 'no save began');
          await Promise.resolve();
        }
        gate = undefined;
        return release;
      },
      fail: (on) => failing = on,
    });
  } finally {
    holds.releaseAll();
    failing = false;
    await persistence.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
}
const volumes = (saves: (string | Changes)[]) =>
  saves.map((save) =>
    typeof save === 'string'
      ? save
      : save.players!.map((row) => row.volume ?? 'other').join()
  );

Deno.test('waiting saves: however many additions there are, one save runs and one group waits', () =>
  household(async ({ persistence, saves, hold, store }) => {
    const free = await hold();
    const engine = persistence.forPlayer(1);
    const done: number[] = [];
    for (let n = 1; n <= 300; n++) {
      void persistence.publishedCommands.publish(() => {
        engine.saveQueue(songQueue(Array(n).fill('song')), stopped);
        engine.saveCommand!(n);
      }).saved.then(() => done.push(n));
    }
    assertEquals(persistence.health(), { pendingWrites: 301 });
    assertEquals([saves.length, done.length], [1, 0]);
    free();
    await persistence.drain();
    assertEquals(saves.length, 2);
    assertEquals(done, Array.from({ length: 300 }, (_, n) => n + 1));
    assertEquals(persistence.health(), { pendingWrites: 0 });
    assertEquals((await store.playback.loadQueue(1)).items.length, 300);
    assertEquals((await store.players.list())[0].commandedAtMs, 300);
  }));

Deno.test('waiting saves: a calm server stores each at once and by itself', () =>
  household(async ({ persistence, saves, timers }) => {
    const engine = persistence.forPlayer(1);
    for (let n = 1; n <= 3; n++) {
      engine.saveVolume!(n);
      // Nothing but the turn itself lies between a publication and its save.
      for (let i = 0; i < 10; i++) await Promise.resolve();
      assertEquals(saves.length, n);
      await persistence.drain();
    }
    engine.saveQueue(songQueue(['a']), stopped);
    await persistence.drain();
    engine.saveState(stopped);
    await persistence.drain();
    assertEquals(volumes(saves), ['1', '2', '3', 'queue 1', 'state 1']);
    assertEquals(timers, []);
  }));

Deno.test('waiting saves: nothing of another kind is crossed, and it splits the group', async () => {
  const others: [string, (p: Persistence) => Promise<unknown> | void][] = [
    ['adopt', (p) => p.adoptOutput!({ ...speaker, id: '12' })],
    ['ignore', (p) => p.setOutputIgnored!('13', true)],
    ['forget', (p) => p.deleteOutput!('11')],
    ['speaker', (p) => p.saveOutput({ ...speaker, volume: 77 })],
    ['delete 2', (p) => p.deletePlayer(2)],
  ];
  for (const [name, other] of others) {
    await household(async ({ persistence, saves, hold }) => {
      await persistence.adoptOutput!(speaker);
      const engine = persistence.forPlayer(1);
      const free = await hold();
      saves.length = 0;
      engine.saveVolume!(1);
      engine.saveVolume!(2);
      const done = other(persistence);
      engine.saveVolume!(3);
      engine.saveVolume!(4);
      free();
      await done;
      await persistence.drain();
      assertEquals(volumes(saves), ['2', name, '4']);
    });
  }
});

Deno.test('waiting saves: a publication which changes speakers stays by itself, one with two players stays whole', () =>
  household(async ({ persistence, saves, hold }) => {
    await persistence.adoptOutput!(speaker);
    const [home, kitchen] = [1, 2].map((id) => persistence.forPlayer(id));
    const free = await hold();
    saves.length = 0;
    home.saveVolume!(1);
    await persistence.changePlayers(() => {
      home.saveVolume!(2);
      kitchen.saveVolume!(20);
    });
    kitchen.saveVolume!(21);
    await persistence.changePlayers(() => {
      home.saveVolume!(3);
      persistence.saveOutput({ ...speaker, volume: 30 });
    });
    home.saveVolume!(4);
    free();
    await persistence.drain();
    assertEquals(volumes(saves), ['2,21', '3', '4']);
    assertEquals((saves[1] as Changes).outputs?.length, 1);
  }));

Deno.test('waiting saves: a group which fails is not stored at all, and is folded again with what came since', () =>
  household(async ({ persistence, saves, hold, fail, store }) => {
    const engine = persistence.forPlayer(1);
    const done: number[] = [];
    const publish = (n: number) =>
      void persistence.publishedCommands.publish(() => engine.saveVolume!(n))
        .saved.then(() => done.push(n));
    const free = await hold();
    fail(true);
    publish(1);
    publish(2);
    free();
    await assertRejects(() => persistence.drain(), Error, 'storage offline');
    assertEquals((await store.players.list())[0].volume, 50);
    publish(3);
    await assertRejects(() => persistence.drain(), Error, 'storage offline');
    assertEquals(persistence.health(), { pendingWrites: 4 });
    assertEquals(persistence.hasFailedWrites(), true);
    assertEquals(done, []);
    fail(false);
    saves.length = 0;
    await persistence.drain();
    assertEquals(saves.length, 1);
    assertEquals(done, [1, 2, 3]);
    assertEquals(persistence.health(), { pendingWrites: 0 });
    assertEquals(persistence.hasFailedWrites(), false);
    assertEquals((await store.players.list())[0].volume, 3);
  }));

Deno.test('waiting saves: only the place which counts is waited for, and a failed one keeps its own', () =>
  household(async ({ persistence, hold, store }) => {
    const engine = persistence.forPlayer(1);
    const free = await hold();
    engine.saveState({ ...stopped, positionMs: 1 }, new Promise(() => {}));
    engine.saveState(
      { ...stopped, positionMs: 2 },
      Promise.reject(new Error('no place')),
    );
    free();
    await persistence.drain();
    assertEquals((await store.playback.loadPlayerState(1))?.positionMs, 2);
  }));

Deno.test('waiting saves: a deleted or retired player leaves the group, the others stay', () =>
  household(async ({ persistence, saves, hold, store, fail }) => {
    const [home, kitchen] = [1, 2].map((id) => persistence.forPlayer(id));
    const free = await hold();
    fail(true);
    home.saveVolume!(1);
    kitchen.saveVolume!(20);
    free();
    await assertRejects(() => persistence.drain(), Error, 'storage offline');
    kitchen.retire();
    fail(false);
    saves.length = 0;
    await persistence.drain();
    assertEquals(volumes(saves), ['1']);
    assertEquals((await store.players.list()).map((row) => row.volume), [
      1,
      50,
    ]);
    assertEquals(persistence.health(), { pendingWrites: 0 });
  }));

/** Each is allowed, since the one before it has given the name up. Saved in
 * another order, or only with their last names, two players share one. */
const RENAMES: Record<string, [number, { volume?: number; name?: string }][]> =
  {
    // The held save names the second player first, and so would a fold.
    'a name which was given up is taken': [
      [2, { volume: 7 }],
      [1, { name: 'Attic' }],
      [2, { name: 'Home' }],
    ],
    'two names are swapped by way of a third one': [
      [1, { volume: 7 }],
      [2, { name: 'Attic' }],
      [1, { name: 'Kitchen' }],
      [2, { name: 'Home' }],
    ],
  };
for (const [what, steps] of Object.entries(RENAMES)) {
  for (const isFailing of [false, true]) {
    const when = isFailing ? 'after a failed save' : 'behind a held save';
    Deno.test(`waiting saves: ${what} ${when}, and everything is stored in order`, () =>
      household(async ({ dir, persistence, saves, hold, fail, store }) => {
        await store.openViews();
        const expected = new Map([
          [1, { name: 'Home', volume: 50 }],
          [2, { name: 'Kitchen', volume: 50 }],
        ]);
        const done: number[] = [];
        let published = 0;
        const publish = (id: number, change: typeof steps[number][1]) => {
          const n = ++published;
          Object.assign(expected.get(id)!, change);
          void persistence.publishedCommands.publish(() => {
            const engine = persistence.forPlayer(id);
            if (change.volume) engine.saveVolume!(change.volume);
            if (change.name) engine.saveName(change.name);
          }).saved.then(() => done.push(n));
        };
        const free = await hold();
        fail(isFailing);
        for (const step of steps) publish(...step);
        free();
        if (isFailing) {
          await assertRejects(() => persistence.drain(), Error, 'offline');
          fail(false);
        }
        publish(1, { volume: 11 });
        publish(2, { volume: 22 });
        saves.length = 0;
        await persistence.drain();
        assertEquals(
          saves.flatMap((save) =>
            (save as Changes).players!.flatMap(({ name }) => name ?? [])
          ),
          steps.flatMap(([, { name }]) => name ?? []),
        );
        assertEquals(done, Array.from({ length: published }, (_, n) => n + 1));
        assertEquals(persistence.health(), { pendingWrites: 0 });
        // As after a restart.
        await copyDatabase(dir, `${dir}/copy`);
        const again = await openStore(`${dir}/copy`);
        try {
          assertEquals(
            (await again.players.list()).map(({ id, name, volume }) => [
              id,
              { name, volume },
            ]),
            [...expected],
          );
        } finally {
          await again.close();
        }
      }));
  }
}

Deno.test('waiting saves: a new name joins nothing, and nothing joins it', () =>
  household(async ({ persistence, saves, hold }) => {
    const [home, kitchen] = [1, 2].map((id) => persistence.forPlayer(id));
    const free = await hold();
    saves.length = 0;
    home.saveVolume!(1);
    kitchen.saveVolume!(2);
    home.saveName('Attic');
    home.saveVolume!(3);
    kitchen.saveVolume!(4);
    free();
    await persistence.drain();
    assertEquals(volumes(saves), ['1,2', 'other', '3,4']);
  }));

Deno.test('waiting saves: closing stores the group which waits and settles every receipt once', () =>
  household(async ({ persistence, hold, store }) => {
    const engine = persistence.forPlayer(1);
    const free = await hold();
    const done: number[] = [];
    for (let n = 1; n <= 20; n++) {
      void persistence.publishedCommands.publish(() => engine.saveVolume!(n))
        .saved.then(() => done.push(n));
    }
    const closing = persistence.close();
    assertEquals(done, []);
    free();
    await closing;
    assertEquals(done, Array.from({ length: 20 }, (_, n) => n + 1));
    assertEquals((await store.players.list())[0].volume, 20);
  }));

Deno.test('waiting saves: a kill after any statement leaves a state which was published, in this order', async () => {
  let grouped = 0;
  for (let seed = 0; seed < 6; seed++) {
    const dir = await Deno.makeTempDir({ prefix: 'persistence-kill-' });
    try {
      const store = await openStore(`${dir}/live`);
      await store.players.create('Kitchen');
      const persistence = createPersistence(store, { event() {} });
      const publisher = createPublisher(persistence, seed);
      const states = [text(newHousehold())];
      const isStored: boolean[] = [true];
      let transactions = 0;
      const { exclusive } = engineForTesting(store);
      engineForTesting(store).exclusive = (fn) => {
        transactions++;
        return exclusive(fn);
      };
      const kills = await killAfterEveryStatement(
        `${dir}/live`,
        `${dir}/copies`,
        async () => {
          for (let n = 1; n <= 24; n++) {
            const { saved, after } = publisher.publish();
            states.push(after);
            void saved.then(() => {
              assert(isStored[n - 1], `receipt ${n} before ${n - 1}`);
              isStored[n] = true;
            });
            // Some come alone, some together.
            if (n % 5 === seed % 5) await persistence.drain();
            else if (n % 3 === 0) await new Promise((r) => setTimeout(r, 2));
          }
          await persistence.drain();
        },
      );
      assertEquals(isStored.filter(Boolean).length, 25);
      if (transactions < 24) grouped++;
      let last = 0;
      for (const kill of kills) {
        const found = stored(await contents(kill.dir));
        const at = states.indexOf(found, last);
        assert(at >= 0, `seed ${seed}, after ${kill.statement}: ${found}`);
        last = at;
      }
      await persistence.close();
      await store.close();
      assertEquals(stored(await contents(`${dir}/live`)), states.at(-1));
    } finally {
      await Deno.remove(dir, { recursive: true });
    }
  }
  assertEquals(grouped, 6, 'every sequence had saves which were folded');
});
