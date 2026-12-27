import {
  assertEquals,
  assertMatch,
  assertNotEquals,
  assertRejects,
} from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { createNotify } from '../src/notify.ts';
import { scanLibrary } from '../src/scan.ts';
import { openStore, type Store } from '../src/store/index.ts';
import { engineForTesting } from '../src/store/engine.ts';
import type { ScanMode } from '../src/store/scan.ts';
import { rawSql } from '../src/store/testing.ts';
import { catalogOf } from './helpers/catalog-of.ts';
import { rowByRow } from './helpers/row-by-row-catalog.ts';
import { type Scanner, scanSeries } from './helpers/scan-series.ts';
import { tagged } from './helpers/tagged.ts';

function scanner(store: Store, publishing = store): Scanner {
  return {
    store,
    sql: rawSql(store),
    scan: ({ mode, selection, emit }) =>
      scanLibrary(publishing, undefined, undefined, undefined, {
        mode,
        selection,
        notify: { ...createNotify(), emit },
      }),
  };
}

Deno.test('scans leave the rows that writing them one by one leaves', async () => {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'scan-publication-' }),
  );
  await Deno.mkdir(`${dir}/files`);
  const reference = await openStore(`${dir}/reference`);
  const store = await openStore(`${dir}/store`);
  try {
    const history = await scanSeries(`${dir}/files`, [
      scanner(reference, rowByRow(reference)),
      scanner(store),
    ]);
    // The series has to contain what it is meant to compare.
    const kinds = (table: string, step: string) =>
      history.get(step)!.tables[table].map((row) => JSON.parse(row))
        .sort((a, b) => parseInt(a.seq) - parseInt(b.seq))
        .map((row) => row.kind);
    const last = [...history.keys()].at(-1)!;
    assertEquals(
      new Set(kinds('file_events', last)),
      new Set([
        'linked',
        'audio_changed',
        'ambiguous',
      ]),
    );
    assertEquals(
      new Set(kinds('album_events', last)),
      new Set([
        'moved',
        'unlinked',
      ]),
    );
    assertMatch(
      kinds('candidates', 'first scan').join(' '),
      /^cover .*lyrics fields lyrics.* cover$/,
    );
  } finally {
    await reference.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

/** Counts the statements of every slot, by wrapping the store's one engine. */
function countStatements(store: Store) {
  const engine = engineForTesting(store);
  const exclusive = engine.exclusive;
  let count = 0;
  engine.exclusive = (work) =>
    exclusive((q) =>
      work({
        ...q,
        run: (sql) => (count++, q.run(sql)),
        all: (sql, values) => (count++, q.all(sql, values)),
        prepare: (sql) => (count++, q.prepare(sql)),
      })
    );
  return async (work: () => Promise<unknown>) => {
    count = 0;
    await work();
    return count;
  };
}

Deno.test('scanning an unchanged library takes the same statements for any number of songs', async () => {
  const counts: Record<ScanMode, number[]> = { quick: [], full: [] };
  for (const albums of [1, 12]) {
    const dir = await Deno.realPath(
      await Deno.makeTempDir({ prefix: 'scan-statements-' }),
    );
    const store = await openStore(`${dir}/store`);
    const statements = countStatements(store);
    try {
      for (let album = 1; album <= albums; album++) {
        const folder = `${dir}/music/Artist ${album}/Album ${album}`;
        await Deno.mkdir(folder, { recursive: true });
        await Deno.writeTextFile(`${folder}/cover.jpg`, `cover ${album}`);
        for (const track of [1, 2]) {
          await tagged(`${folder}/${track}.mp3`, {
            TIT2: `Song ${track}`,
            TPE1: `Artist ${album}`,
            TALB: `Album ${album}`,
            USLT: 'eng\0Words',
          });
        }
      }
      await createLibraries(store).add('Music', `${dir}/music`);
      await scanLibrary(store);
      for (const mode of ['quick', 'full'] as const) {
        counts[mode].push(
          await statements(() =>
            scanLibrary(store, undefined, undefined, undefined, { mode })
          ),
        );
      }
    } finally {
      await store.close();
      await Deno.remove(dir, { recursive: true });
    }
  }
  assertEquals(counts.quick[1], counts.quick[0]);
  assertEquals(counts.full[1], counts.full[0]);
});

/** The library's first song, the number of songs and the revision, as one
 * request sees them. */
async function answer(store: Store) {
  const { rows, total, revision } = await store.catalog.songsPage({
    sort: 'name',
    offset: 0,
    limit: 1,
    ignoredArticles: [],
  });
  return JSON.stringify([rows[0]?.title, total, revision]);
}

async function smallCatalog() {
  const dir = await Deno.makeTempDir({ prefix: 'scan-slots-' });
  const store = await openStore(dir);
  await store.catalog.addLibrary({
    id: 'music',
    name: 'Music',
    path: '/music',
  });
  await store.catalog.replaceCatalog(catalogOf(2, 0, 'old'));
  return { dir, store };
}

Deno.test('requests during a large publication get the old catalog or the new one, with its revision', async () => {
  const { dir, store } = await smallCatalog();
  try {
    const before = await answer(store);
    let published = false;
    const publishing = store.catalog.replaceCatalog(catalogOf(4500, 2, 'new'))
      .finally(() => published = true);
    const seen = [];
    while (!published) seen.push(await answer(store));
    await publishing;
    const after = await answer(store);
    assertEquals(JSON.parse(after).slice(0, 2), ['new song 0', 4500]);
    assertNotEquals(JSON.parse(after)[2], JSON.parse(before)[2]);
    assertEquals(seen[0], before, 'answered while the songs are prepared');
    assertEquals([...new Set([...seen, after])], [before, after]);

    // A failure leaves nothing behind that stops the next publication.
    const broken = catalogOf(4500, 4500);
    broken.files.at(-1)!.id = broken.files[0].id;
    await assertRejects(() => store.catalog.replaceCatalog(broken));
    // Neither does one which does not know the songs that are there.
    await assertRejects(() => store.catalog.replaceCatalog(catalogOf(4500)));
    assertEquals(await answer(store), after);
    await store.catalog.replaceCatalog(catalogOf(3, 3));
    assertEquals(JSON.parse(await answer(store))[1], 3);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('publications which overlap keep their songs apart', async () => {
  const { dir, store } = await smallCatalog();
  try {
    await Promise.all([
      store.catalog.replaceCatalog(catalogOf(4500, 2, 'first')),
      // It knows the songs of the one before it, as the next scan would.
      store.catalog.replaceCatalog(catalogOf(4600, 4500, 'second')),
    ]);
    assertEquals(JSON.parse(await answer(store)).slice(0, 2), [
      'second song 0',
      4600,
    ]);
    const titles = await rawSql(store).all(
      `SELECT DISTINCT split_part(title, ' ', 1) AS title FROM files`,
    );
    assertEquals(titles, [{ title: 'second' }]);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a stop between two parts of a publication keeps the old catalog', async () => {
  const { dir, store } = await smallCatalog();
  try {
    const before = await answer(store);
    const stop = new AbortController();
    const publishing = assertRejects(
      () => store.catalog.replaceCatalog(catalogOf(4500, 2), stop.signal),
      DOMException,
    );
    // Its answer comes between the first part and the second.
    assertEquals(await answer(store), before);
    stop.abort();
    await publishing;
    assertEquals(await answer(store), before);
    await store.catalog.replaceCatalog(catalogOf(4500, 2, 'new'));
    assertEquals(JSON.parse(await answer(store)).slice(0, 2), [
      'new song 0',
      4500,
    ]);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a publication which is stopped before its turn keeps the old catalog', async () => {
  const { dir, store } = await smallCatalog();
  try {
    const before = await answer(store);
    await assertRejects(
      () => store.catalog.replaceCatalog(catalogOf(3, 2), AbortSignal.abort()),
      DOMException,
    );
    assertEquals(await answer(store), before);
    // Stopped while it waits for the database.
    const stop = new AbortController();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const busy = engineForTesting(store).exclusive(() => {
      entered.resolve();
      return release.promise;
    });
    await entered.promise;
    const publishing = assertRejects(
      () => store.catalog.replaceCatalog(catalogOf(3, 2), stop.signal),
      DOMException,
    );
    stop.abort();
    release.resolve();
    await busy;
    await publishing;
    assertEquals(await answer(store), before);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

for (
  const [moment, kept] of [
    ['between two parts', 'old'],
    ['before the commit', 'old'],
    ['after the commit', 'new'],
  ] as const
) {
  Deno.test(`a kill ${moment} of a publication leaves the ${kept} catalog and nothing else`, async () => {
    const { dir, store } = await smallCatalog();
    let next: Store | undefined;
    try {
      const before = await answer(store);
      const tables = `SELECT table_name FROM duckdb_tables() ORDER BY ALL`;
      const known = await rawSql(store).all(tables);
      await store.close();
      const { signal, stderr } = await new Deno.Command(Deno.execPath(), {
        args: [
          'run',
          '--frozen',
          '--cached-only',
          '--node-modules-dir=manual',
          '--allow-all',
          'tests/fixtures/publication-kill.ts',
          dir,
          moment,
        ],
        stdout: 'null',
        stderr: 'piped',
      }).output();
      assertEquals(signal, 'SIGKILL', new TextDecoder().decode(stderr));
      next = await openStore(dir);
      const [title, total] = JSON.parse(await answer(next));
      if (kept === 'old') assertEquals(await answer(next), before);
      else assertEquals([title, total], ['new song 0', 4500]);
      assertEquals(await rawSql(next).all(tables), known);
      await next.catalog.replaceCatalog(catalogOf(4501, total, 'next'));
      assertEquals(JSON.parse(await answer(next))[1], 4501);
    } finally {
      await store.close();
      await next?.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
