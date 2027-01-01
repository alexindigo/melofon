import { assertEquals, assertNotEquals } from '@std/assert';
import { dirname } from 'node:path';
import { createAnnotation } from '../src/annotation.ts';
import { createGoneCheck } from '../src/gone-files.ts';
import { createLibraries } from '../src/libraries.ts';
import { createMedia } from '../src/media.ts';
import { scanLibrary } from '../src/scan.ts';
import type { ScanSelection } from '../src/scan-scope.ts';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { seedFirstUser } from '../src/users.ts';
import { tagged } from './helpers/tagged.ts';

/** Two libraries. Another program works in their folders. */
async function setup() {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-renamed-' });
  const store = await openStore(`${dir}/db`);
  await seedFirstUser(store, {
    dataDir: '',
    listen: undefined,
    user: 'mira',
    password: 'x',
    secret: 'test-secret',
  });
  const ids: Record<string, string> = {};
  for (const name of ['one', 'two']) {
    await Deno.mkdir(`${dir}/${name}`);
    ids[name] = (await createLibraries(store).add(name, `${dir}/${name}`)).id;
  }
  const media = createMedia();
  const place = (path: string) => `${dir}/${path}`;
  const scan = (selection?: ScanSelection) =>
    scanLibrary(store, media, undefined, undefined, {
      mode: 'quick',
      ...(selection && { selection }),
    });
  return {
    store,
    place,
    scan,
    /** Only this folder of a library, as after an upload into it. */
    look: (library: string, path: string) =>
      scan({ folder: { libraryId: ids[library], path } }),
    async song(path: string, title = 'One') {
      await Deno.mkdir(dirname(place(path)), { recursive: true });
      await tagged(place(path), { TIT2: title, TPE1: 'Mira', TALB: 'Tide' });
    },
    async rename(from: string, to: string) {
      await Deno.mkdir(dirname(place(to)), { recursive: true });
      await Deno.rename(place(from), place(to));
    },
    /** The songs which the catalog shows, by place. */
    async songs(): Promise<Record<string, string>> {
      const rows = await rawSql(store).all<{ id: string; path: string }>(
        `SELECT f.id, f.path FROM files f JOIN file_identity i ON i.id = f.id
          AND i.present AND ends_with(f.path, '/' || i.rel_path)
        ORDER BY f.path`,
      );
      return Object.fromEntries(
        rows.map(({ id, path }) => [path.slice(dir.length + 1), id]),
      );
    },
    events: async () =>
      (await rawSql(store).all<{ kind: string }>(
        `SELECT kind FROM file_events WHERE kind <> 'new' ORDER BY seq`,
      )).map(({ kind }) => kind),
    async close() {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}
type Fixture = Awaited<ReturnType<typeof setup>>;
function renameTest(name: string, work: (t: Fixture) => Promise<void>) {
  Deno.test(name, async () => {
    const t = await setup();
    try {
      await t.song('one/A/a.mp3');
      await t.scan();
      await work(t);
    } finally {
      await t.close();
    }
  });
}
const first = async (t: Fixture) => (await t.songs())['one/A/a.mp3'];

for (
  const [name, to, folder] of [
    ['another folder', 'one/B/b.mp3', ['one', 'B']],
    ['another library', 'two/B/b.mp3', ['two', 'B']],
  ] as const
) {
  renameTest(
    `a song that another program moved to ${name} is the same one when only that is scanned`,
    async (t) => {
      const id = await first(t);
      await createAnnotation(t.store).star('mira', id);
      await t.rename('one/A/a.mp3', to);
      await t.look(folder[0], folder[1]);
      assertEquals(await t.songs(), { [to]: id });
      assertEquals(await t.events(), ['linked']);
      // The old place has nothing left to say.
      await t.look('one', 'A');
      await t.scan();
      assertEquals(await t.songs(), { [to]: id });
      assertEquals(await t.events(), ['linked']);
      assertEquals(
        await rawSql(t.store).all('SELECT target_id FROM star_events'),
        [{ target_id: id }],
      );
    },
  );
}

renameTest(
  'a song that vanished before comes back with its ID, wherever it is put',
  async (t) => {
    const id = await first(t);
    await Deno.rename(t.place('one/A/a.mp3'), t.place('kept.mp3'));
    await t.scan();
    assertEquals(await t.songs(), {});
    await t.rename('kept.mp3', 'one/B/b.mp3');
    await t.look('one', 'B');
    assertEquals(await t.songs(), { 'one/B/b.mp3': id });
  },
);

renameTest(
  'a copy is another song, because the first one is still there',
  async (t) => {
    const id = await first(t);
    await Deno.mkdir(t.place('one/B'));
    await Deno.copyFile(t.place('one/A/a.mp3'), t.place('one/B/b.mp3'));
    await t.look('one', 'B');
    const songs = await t.songs();
    assertEquals(songs['one/A/a.mp3'], id);
    assertNotEquals(songs['one/B/b.mp3'], id);
    assertEquals(await t.events(), []);
  },
);

renameTest(
  'of two songs that sound alike the one that is gone has moved',
  async (t) => {
    await t.song('one/A/same.mp3', 'Other title');
    await t.scan();
    const { 'one/A/a.mp3': gone, 'one/A/same.mp3': there } = await t.songs();
    await t.rename('one/A/a.mp3', 'one/B/b.mp3');
    await t.look('one', 'B');
    assertEquals(await t.songs(), {
      'one/A/same.mp3': there,
      'one/B/b.mp3': gone,
    });
  },
);

renameTest(
  'nobody guesses between two that are gone, or between two new ones',
  async (t) => {
    await t.song('one/A/same.mp3', 'Other title');
    await t.scan();
    const known = Object.values(await t.songs());
    await t.rename('one/A/a.mp3', 'one/B/b.mp3');
    await Deno.remove(t.place('one/A/same.mp3'));
    await t.look('one', 'B');
    assertEquals(known.includes((await t.songs())['one/B/b.mp3']), false);
    assertEquals(await t.events(), ['ambiguous']);
  },
);

renameTest(
  'two new files that sound alike take no ID from outside',
  async (t) => {
    const id = await first(t);
    await t.rename('one/A/a.mp3', 'one/B/b.mp3');
    await Deno.copyFile(t.place('one/B/b.mp3'), t.place('one/B/c.mp3'));
    await t.look('one', 'B');
    const songs = await t.songs();
    assertNotEquals(songs['one/B/b.mp3'], id);
    assertNotEquals(songs['one/B/c.mp3'], id);
  },
);

for (
  const [name, take] of [
    ['is away', (t: Fixture) => Deno.rename(t.place('one'), t.place('away'))],
    ['is an empty folder', async (t: Fixture) => {
      // What is left of a disk that is not mounted.
      await Deno.rename(t.place('one'), t.place('away'));
      await Deno.mkdir(t.place('one'));
    }],
    ["can't be read", (t: Fixture) => Deno.chmod(t.place('one'), 0)],
    [
      "has a folder that can't be read",
      (t: Fixture) => Deno.chmod(t.place('one/A'), 0),
    ],
  ] as const
) {
  renameTest(
    `a song stays where it was while its library ${name}`,
    async (t) => {
      const id = await first(t);
      await Deno.mkdir(t.place('two/B'));
      await Deno.copyFile(t.place('one/A/a.mp3'), t.place('two/B/b.mp3'));
      await take(t);
      try {
        await t.look('two', 'B');
        const songs = await t.songs();
        assertEquals(songs['one/A/a.mp3'], id);
        assertNotEquals(songs['two/B/b.mp3'], id);
      } finally {
        for (const path of ['one', 'one/A']) {
          await Deno.chmod(t.place(path), 0o755).catch(() => {});
        }
      }
    },
  );
}

Deno.test('a library that goes away during a scan says nothing about its files any more', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-gone-' });
  try {
    await Deno.mkdir(`${dir}/one/A`, { recursive: true });
    await Deno.writeTextFile(`${dir}/one/A/there.mp3`, '');
    const isGone = createGoneCheck([{ id: 'one', path: `${dir}/one` }]);
    assertEquals(await isGone('one', 'A/there.mp3'), false);
    assertEquals(await isGone('one', 'A/gone.mp3'), true);
    assertEquals(await isGone('unknown', 'A/gone.mp3'), false);
    // The disk is not mounted any more, and its folder is empty.
    await Deno.rename(`${dir}/one`, `${dir}/away`);
    await Deno.mkdir(`${dir}/one`);
    assertEquals(await isGone('one', 'A/there.mp3'), false);
    assertEquals(await isGone('one', 'A/gone.mp3'), false);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});

renameTest(
  'a song whose library goes away during the scan keeps its ID and its place',
  async (t) => {
    await t.song('one/A/there.mp3', 'Two');
    // Shorter, so that it has a sound of its own.
    const path = t.place('one/A/there.mp3');
    await Deno.truncate(path, (await Deno.stat(path)).size - 420);
    await t.scan();
    const { 'one/A/there.mp3': there } = await t.songs();
    // One song has moved, and of the other one there is only a copy.
    await t.rename('one/A/a.mp3', 'two/B/moved.mp3');
    await Deno.copyFile(t.place('one/A/there.mp3'), t.place('two/B/copy.mp3'));
    const { lstat } = Deno;
    let isAway = false;
    Deno.lstat = async (file) => {
      if (!isAway && String(file) === path) {
        isAway = true;
        await Deno.rename(t.place('one'), t.place('away'));
        await Deno.mkdir(t.place('one'));
      }
      return await lstat(file);
    };
    try {
      await t.look('two', 'B');
    } finally {
      Deno.lstat = lstat;
    }
    assertEquals(isAway, true);
    const songs = await t.songs();
    assertEquals(songs['one/A/there.mp3'], there);
    assertNotEquals(songs['two/B/copy.mp3'], there);
  },
);

renameTest(
  'a place that a scan has to leave alone is not taken for empty',
  async (t) => {
    const id = await first(t);
    await t.rename('one/A/a.mp3', 'one/B/b.mp3');
    const [{ id: library }] = await t.store.catalog.listLibraries();
    const look = (leave: { library: string; path: string }[]) =>
      scanLibrary(t.store, createMedia(), undefined, undefined, {
        mode: 'quick',
        selection: { folder: { libraryId: library, path: 'B' } },
        leave,
      });
    // Its file may have two names just now, and this one is not to be judged.
    await look([{ library, path: 'A/a.mp3' }]);
    const songs = await t.songs();
    assertEquals(songs['one/A/a.mp3'], id);
    assertNotEquals(songs['one/B/b.mp3'], id);
  },
);
