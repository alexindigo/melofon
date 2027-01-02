import { assert, assertEquals, assertRejects } from '@std/assert';
import { LibrarySourcesChanged } from '../src/library-errors.ts';
import { createLibraries } from '../src/libraries.ts';
import { createMedia } from '../src/media.ts';
import { scanLibrary } from '../src/scan.ts';
import { openStore } from '../src/store/index.ts';
import {
  type NewRelocation,
  type Relocation,
  RelocationBusyError,
} from '../src/store/relocations.ts';
import { rawSql } from '../src/store/testing.ts';

const album = 'tests/fixtures/library/Fixture Artist/Fixture Album';
const FIRST = `${album}/01 - First Song.mp3`;
const SECOND = `${album}/02 - Second Song.mp3`;

/** A scanned library with two songs in `in/`, and the plan to rename them. */
async function setup() {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-relocations-' });
  const root = `${dir}/music`;
  await Deno.mkdir(`${root}/in`, { recursive: true });
  await Deno.copyFile(FIRST, `${root}/in/a.mp3`);
  await Deno.copyFile(SECOND, `${root}/in/b.mp3`);
  await Deno.writeFile(`${root}/in/cover.jpg`, Uint8Array.of(1, 2, 3));
  const store = await openStore(`${dir}/db`);
  const library = await createLibraries(store).add('Music', root);
  const media = createMedia();
  const scan = () => scanLibrary(store, media, undefined, undefined, {});
  await scan();
  const songs = async () =>
    await rawSql(store).all<
      { id: string; path: string; album_id: string; present: boolean }
    >(`SELECT f.id, substring(f.path, ${root.length + 2}) AS path, f.album_id,
        i.present FROM files f JOIN file_identity i ON i.id = f.id
        AND i.rel_path = substring(f.path, ${root.length + 2}) ORDER BY path`);
  const [a, b] = await songs();
  const plan: NewRelocation = {
    id: 'plan',
    albumId: a.album_id,
    libraryId: library.id,
    otherAccess: false,
    files: [
      { kind: 'song', songId: a.id, old: 'in/a.mp3', new: "out/1 it's.mp3" },
      { kind: 'song', songId: b.id, old: 'in/b.mp3', new: 'out/2.mp3' },
      {
        kind: 'picture',
        songId: null,
        old: 'in/cover.jpg',
        new: 'out/cover.jpg',
      },
    ],
  };
  const folders = {
    old: [{ path: 'in', access: { uid: 1, gid: 2, mode: 0o2750 } }],
    new: [{ path: 'out', access: { uid: 1, gid: 2, mode: 0o2750 } }],
  };
  return {
    root,
    store,
    library,
    scan,
    songs,
    a,
    b,
    plan,
    folders,
    async close() {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

const planned = async (t: Awaited<ReturnType<typeof setup>>) =>
  (await t.store.relocations.get('plan'))!;

Deno.test('a relocation is kept with the side of every file, also across a restart', async () => {
  const t = await setup();
  try {
    const { relocations } = t.store;
    assertEquals(await relocations.get('plan'), null);
    await relocations.add(t.plan);
    const waiting = await relocations.get('plan');
    assertEquals(await relocations.isUnderWay(waiting!), false);
    assertEquals(waiting, {
      request: waiting!.request,
      ...t.plan,
      wanted: 'new',
      target: 'new',
      state: 'waiting',
      folders: { old: [], new: [] },
      problem: null,
      files: t.plan.files.map((file) => ({ ...file, side: 'old' as const })),
    });
    assertEquals(await relocations.unfinished(), ['plan']);
    const moving = await relocations.begin(await planned(t), t.folders);
    assertEquals(moving, { ...waiting!, state: 'moving', folders: t.folders });
    assertEquals(await relocations.isUnderWay(waiting!), true);
    // The folders of an attempt under way are what a restart has to go by.
    const again = await relocations.begin(await planned(t), {
      old: [],
      new: [],
    });
    assertEquals(again, moving);

    await relocations.fileMoved(await planned(t), 1, t.root);
    const problem = { code: 'file_exists', path: 'out/1.mp3' } as const;
    const back = (await relocations.turnBack(await planned(t), problem))!;
    assertEquals(back.target, 'old');
    assertEquals(back.problem, problem);
    assertEquals(back.files.map(({ side }) => side), ['old', 'new', 'old']);
    await relocations.fileMoved(await planned(t), 1, t.root);
    // It is there already.
    await relocations.fileMoved(await planned(t), 1, t.root);
    await relocations.finish(await planned(t), 'old', problem);
    const done = (await relocations.get('plan'))!;
    assertEquals([done.state, done.problem], ['done', problem]);
    assertEquals(await relocations.isUnderWay(done), false);
    assert(done.files.every(({ side }) => side === 'old'));
    assertEquals(await relocations.unfinished(), []);
  } finally {
    await t.close();
  }
});

Deno.test('a moved song keeps its ID and album through the next scan', async () => {
  const t = await setup();
  try {
    const before = await t.songs();
    const { relocations, catalog } = t.store;
    await relocations.add(t.plan);
    await relocations.begin(await planned(t), t.folders);
    const { revision } = await catalog.librariesSnapshot();
    await Deno.rename(`${t.root}/in`, `${t.root}/out`);
    await Deno.rename(`${t.root}/out/a.mp3`, `${t.root}/out/1 it's.mp3`);
    await Deno.rename(`${t.root}/out/b.mp3`, `${t.root}/out/2.mp3`);
    for (const position of [0, 1, 2]) {
      await relocations.fileMoved(await planned(t), position, t.root);
    }
    await relocations.finish(await planned(t), 'new', null);
    const moved = [
      { ...before[0], path: "out/1 it's.mp3" },
      { ...before[1], path: 'out/2.mp3' },
    ];
    assertEquals(await t.songs(), moved);
    assert((await catalog.librariesSnapshot()).revision !== revision);
    // Whoever remembers the old place learns the new one without a question.
    assertEquals(
      catalog.renamed(t.a.id, `${t.root}/in/a.mp3`),
      `${t.root}/out/1 it's.mp3`,
    );
    assertEquals(
      await rawSql(t.store).all('SELECT rel_path FROM catalog_pictures'),
      [{ rel_path: 'out/cover.jpg' }],
    );
    const events = await catalog.events({ limit: 10 });
    assertEquals(
      events.map((e) => [e.kind, e.fileId, e.fromPath, e.toPath]).reverse(),
      [
        ['moved', t.a.id, 'in/a.mp3', "out/1 it's.mp3"],
        ['moved', t.b.id, 'in/b.mp3', 'out/2.mp3'],
      ],
    );
    await t.scan();
    assertEquals(await t.songs(), moved);
    // The scan had nothing to find out about these songs.
    assertEquals((await catalog.events({ limit: 10 })).length, 2);
    assertEquals(
      await rawSql(t.store).all(
        'SELECT root_dir FROM album_identity WHERE present',
      ),
      [{ root_dir: 'out' }],
    );

    await relocations.addReturn('plan', 'old', true, [{
      kind: 'lyrics',
      songId: t.a.id,
      old: 'in/a.lrc',
      new: "out/1 it's.lrc",
    }]);
    const back = (await relocations.get('plan'))!;
    assertEquals([back.state, back.target, back.otherAccess, back.problem], [
      'waiting',
      'old',
      true,
      null,
    ]);
    assertEquals(back.files.map(({ kind, side }) => [kind, side]), [
      ['song', 'new'],
      ['song', 'new'],
      ['picture', 'new'],
      ['lyrics', 'new'],
    ]);
    await assertRejects(
      () => relocations.addReturn('plan', 'new', false),
      RelocationBusyError,
    );
  } finally {
    await t.close();
  }
});

Deno.test('a song can take the place of one that vanished, and no scan mixes them up', async () => {
  const t = await setup();
  try {
    // Another song had this very name once. The catalog remembers its place.
    await Deno.mkdir(`${t.root}/out`);
    await Deno.writeFile(
      `${t.root}/out/2.mp3`,
      new Uint8Array(await Deno.readFile(FIRST)),
    );
    await t.scan();
    const former = (await t.songs()).find(({ path }) => path === 'out/2.mp3')!;
    const { relocations, catalog } = t.store;
    await relocations.add(t.plan);
    await relocations.begin(await planned(t), t.folders);
    const known = await catalog.songsAt(t.library.id, ['out/2.mp3', 'x.mp3']);
    assertEquals([...known.keys()], ['out/2.mp3']);
    assertEquals(known.get('out/2.mp3')!.id, former.id);
    // While it is still known there, nothing takes its place.
    const moving = await planned(t);
    await assertRejects(() => relocations.fileMoved(moving, 1, t.root));
    assertEquals((await relocations.get('plan'))!.files[1].side, 'old');

    await Deno.remove(`${t.root}/out/2.mp3`);
    await t.scan();
    assertEquals((await catalog.songsAt(t.library.id, ['out/2.mp3'])).size, 0);
    await Deno.rename(`${t.root}/in/b.mp3`, `${t.root}/out/2.mp3`);
    await relocations.fileMoved(await planned(t), 1, t.root);
    await t.scan();
    const songs = await t.songs();
    assertEquals(songs.map(({ id, path }) => [id, path]), [
      [t.a.id, 'in/a.mp3'],
      [t.b.id, 'out/2.mp3'],
    ]);
  } finally {
    await t.close();
  }
});

Deno.test('a move ends when its library got another folder or was removed', async () => {
  const t = await setup();
  try {
    const { relocations, catalog } = t.store;
    await relocations.add(t.plan);
    const moving = (await relocations.begin(await planned(t), t.folders))!;
    await assertRejects(
      () => relocations.fileMoved(moving, 0, `${t.root}/elsewhere`),
      LibrarySourcesChanged,
    );
    await catalog.removeLibrary(t.library.id);
    await assertRejects(
      () => relocations.fileMoved(moving, 0, t.root),
      LibrarySourcesChanged,
    );
    assertEquals((await relocations.get('plan'))!.files[0].side, 'old');
  } finally {
    await t.close();
  }
});

Deno.test('who works on an earlier request can change nothing of a later one', async () => {
  const t = await setup();
  try {
    const { relocations } = t.store;
    const isStale = async (earlier: Relocation) => {
      const now = await planned(t);
      assert(now.request !== earlier.request);
      assertEquals(await relocations.addFiles(earlier, []), null);
      assertEquals(await relocations.begin(earlier, t.folders), null);
      assertEquals(await relocations.finish(earlier, 'old', null), false);
      assertEquals(await relocations.fileMoved(earlier, 0, t.root), false);
      const problem = { code: 'failed', path: null } as const;
      assertEquals(await relocations.turnBack(earlier, problem), null);
      await relocations.stopped(earlier, problem);
      assertEquals(await relocations.isUnderWay(earlier), false);
      assertEquals(await planned(t), now);
    };
    await relocations.add(t.plan);
    const first = await planned(t);
    assertEquals(await relocations.cancelWaiting(), ['plan']);
    await relocations.add(t.plan);
    await isStale(first);

    await relocations.begin(await planned(t), t.folders);
    await isStale(first);
    for (const position of [0, 1, 2]) {
      await relocations.fileMoved(await planned(t), position, t.root);
    }
    await relocations.finish(await planned(t), 'new', null);
    await relocations.addReturn('plan', 'old', false);
    const undo = await planned(t);
    await relocations.cancelWaiting();
    await relocations.addReturn('plan', 'old', true);
    await isStale(undo);
    assertEquals((await planned(t)).otherAccess, true);
  } finally {
    await t.close();
  }
});
