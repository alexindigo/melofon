/** One series of library changes, scanned by several implementations in turn,
 * and a comparison of everything their databases hold afterwards. */
import { assertEquals } from '@std/assert';
import type { Store } from '../../src/store/index.ts';
import type { NotifyFn } from '../../src/notify.ts';
import type { ScanSelection } from '../../src/scan-scope.ts';
import type { ScanMode } from '../../src/store/scan.ts';
import type { rawSql } from '../../src/store/testing.ts';
import { tagged } from './tagged.ts';

type Sql = ReturnType<typeof rawSql>;

export interface Scanner {
  store: Store;
  sql: Sql;
  scan(options: {
    mode: ScanMode;
    selection: ScanSelection;
    emit: NotifyFn;
  }): Promise<unknown>;
}

const FIXTURE = 'tests/fixtures/library/Fixture Artist/Fixture Album';

/** A song whose audio nobody else has, unless the cut is the same. */
async function song(
  path: string,
  cut: number,
  tags: Record<string, string> | [string, string][],
) {
  await Deno.mkdir(path.slice(0, path.lastIndexOf('/')), { recursive: true });
  await tagged(path, tags);
  const { size } = await Deno.stat(path);
  await Deno.truncate(path, size - cut * 500);
}

interface Step {
  name: string;
  mode?: ScanMode;
  /** Defaults to everything. */
  selection?: ScanSelection;
  /** Once for all implementations. */
  files?: (root: string) => Promise<unknown>;
  /** Once for each of them. */
  store?: (scanner: Scanner) => Promise<unknown>;
}

export const steps: Step[] = [
  {
    name: 'first scan',
    mode: 'full',
    async files(root) {
      for (const library of ['music', 'more', 'videos']) {
        await Deno.mkdir(`${root}/${library}`);
      }
      const one = `${root}/music/First Artist/1999 - It's "One" & Zwölf`;
      for (const track of [1, 2, 3]) {
        await song(`${one}/0${track}.mp3`, track, [
          ['TIT2', `Song ${track}'s \u{1F3B5}`],
          ['TPE1', track === 3 ? 'Guest' : 'First Artist'],
          ['TPE2', 'First Artist'],
          ['TALB', `It's "One" & Zwölf`],
          ['TRCK', `${track}/3`],
          ['TPOS', '1/1'],
          ['TCON', track === 3 ? 'Rock; Pop' : 'Rock'],
          ['TDRC', '1999-02-03'],
          ['TCOM', 'A Composer'],
          ['TSOP', 'Artist, First'],
          ['TSO2', 'Artist, First'],
          ['TBPM', '121'],
          ['TXXX', 'REPLAYGAIN_TRACK_GAIN\0-7.43 dB'],
          ['TXXX', 'REPLAYGAIN_TRACK_PEAK\x000.988547'],
          [
            'TXXX',
            'MusicBrainz Album Artist Id\x0089ad4ac3-39f7-470e-963a-56509c546377',
          ],
          ['COMM', 'eng\0A comment\nwith a line'],
          ['USLT', 'eng\0Words in the file'],
        ]);
      }
      // Two pictures of one album, of its artist, and two texts of one song.
      await Deno.writeTextFile(`${one}/cover.jpg`, 'first cover');
      await Deno.writeTextFile(`${one}/cover.png`, 'second cover');
      await Deno.writeTextFile(`${one}/../artist.jpg`, 'first photo');
      await Deno.writeTextFile(`${one}/../artist.png`, 'second photo');
      await Deno.writeTextFile(`${one}/01.lrc`, '[00:01.00]Words beside it');
      for (const disc of [1, 2]) {
        await song(`${root}/music/Discs/CD${disc}/1.mp3`, 3 + disc, {
          TIT2: `On disc ${disc}`,
          TPE1: `Player ${disc}`,
          TALB: 'Discs',
          TRCK: '1',
          TPOS: `${disc}/2`,
        });
      }
      // Proposals of two kinds for each song, so that their numbers alternate.
      for (const track of [1, 2, 3]) {
        const file = `${root}/music/Mixed/${track}`;
        await song(`${file}.mp3`, track + 0.5, {
          TIT2: `Mixed Artist - Mixed ${track}`,
          TPE1: 'Mixed Artist',
          TALB: 'Mixed',
          USLT: 'eng\0In the file',
        });
        await Deno.writeTextFile(`${file}.lrc`, `[00:0${track}.00]Beside it`);
      }
      await song(`${root}/music/untagged.mp3`, 6, {});
      await song(`${root}/more/Other/a.mp3`, 7, {
        TIT2: 'A',
        TPE1: 'Other',
        TALB: 'Other',
      });
      await song(`${root}/more/Other/b.mp3`, 8, {
        TIT2: 'B',
        TPE1: 'Other',
        TALB: 'Other',
      });
      await Deno.copyFile(
        `${FIXTURE}/03 - Clip.mp4`,
        `${root}/videos/clip.mp4`,
      );
      await Deno.mkdir(`${root}/music/Formats`);
      for (const name of ['clip.flac', 'clip.m4a']) {
        await Deno.copyFile(
          `tests/fixtures/media/${name}`,
          `${root}/music/Formats/${name}`,
        );
      }
      await Deno.writeTextFile(`${root}/music/broken.mp3`, 'not audio');
    },
  },
  { name: 'nothing changed, quick', mode: 'quick' },
  { name: 'nothing changed, full', mode: 'full' },
  {
    name: 'a playlist, and a rejected cover',
    mode: 'full',
    async store({ store, sql: db }) {
      await db.run(`INSERT INTO playlists (id, user_id, name, created_at,
        changed_at) VALUES ('list', 'user', 'List', to_timestamp(1),
        to_timestamp(1)), ('other list', 'user', 'Other', to_timestamp(1),
        to_timestamp(1))`);
      await db.run(`INSERT INTO playlist_tracks SELECT 'list',
        row_number() OVER (ORDER BY path), id FROM files
        WHERE path LIKE '%First Artist%'`);
      await db.run(`INSERT INTO playlist_tracks SELECT 'other list',
        row_number() OVER (ORDER BY path), id FROM files
        WHERE path LIKE '%/Other/%'`);
      const [cover] = await db.all<{ id: string }>(`SELECT id FROM candidates
        WHERE entity_type = 'album' ORDER BY image_hash LIMIT 1`);
      await store.candidates.reject(cover.id);
    },
  },
  {
    name: 'songs added',
    mode: 'quick',
    async files(root) {
      await song(`${root}/music/New/n1.mp3`, 9, {
        TIT2: 'New',
        TPE1: 'New Artist',
        TALB: 'New',
      });
      await song(`${root}/more/Other/c.mp3`, 10, {
        TIT2: 'C',
        TPE1: 'Other',
        TALB: 'Other',
      });
    },
  },
  {
    name: 'a song of a playlist removed',
    mode: 'quick',
    files: (root) =>
      Deno.rename(`${root}/more/Other/a.mp3`, `${root}/a.mp3.away`),
  },
  {
    name: 'a file renamed',
    mode: 'quick',
    files: (root) =>
      Deno.rename(`${root}/more/Other/b.mp3`, `${root}/more/Other/z.mp3`),
  },
  {
    name: 'two files changed names',
    mode: 'full',
    async files(root) {
      await Deno.rename(`${root}/more/Other/z.mp3`, `${root}/swap`);
      await Deno.rename(
        `${root}/more/Other/c.mp3`,
        `${root}/more/Other/z.mp3`,
      );
      await Deno.rename(`${root}/swap`, `${root}/more/Other/c.mp3`);
    },
  },
  {
    name: 'an album moved to another library',
    mode: 'quick',
    files: (root) =>
      Deno.rename(`${root}/music/Discs`, `${root}/more/Discs moved`),
  },
  {
    name: 'tags changed',
    mode: 'quick',
    async files(root) {
      await song(`${root}/music/New/n1.mp3`, 9, [
        ['TIT2', 'Renamed'],
        ['TPE1', 'Another Artist'],
        ['TPE2', 'Another Band'],
        ['TALB', 'Newer'],
        ['TCON', 'Jazz'],
        ['TPE3', 'A Conductor'],
      ]);
      await song(`${root}/more/Discs moved/CD2/1.mp3`, 5, {
        TIT2: 'On disc 2',
        TPE1: 'Player 2',
        TALB: 'Discs, second part',
        TPOS: '2/2',
      });
    },
  },
  {
    name: 'covers, photos and lyrics changed',
    mode: 'quick',
    async files(root) {
      const artist = `${root}/music/First Artist`;
      const album = `${artist}/1999 - It's "One" & Zwölf`;
      await Deno.writeTextFile(`${album}/cover.jpg`, 'third cover');
      await Deno.remove(`${artist}/artist.png`);
      await Deno.writeTextFile(`${album}/01.lrc`, '[00:02.00]Other words');
      await Deno.writeTextFile(`${album}/02.txt`, 'Plain words');
      await Deno.writeTextFile(`${root}/more/Other/cover.jpg`, 'one');
      await Deno.writeTextFile(`${root}/more/Other/cover.webp`, 'two');
    },
  },
  {
    name: 'only one version left',
    mode: 'full',
    async files(root) {
      const album = `${root}/music/First Artist/1999 - It's "One" & Zwölf`;
      await Deno.remove(`${album}/cover.png`);
      await Deno.remove(`${album}/01.lrc`);
    },
  },
  {
    name: 'other audio at the same path, and an ambiguous copy',
    mode: 'quick',
    async files(root) {
      await song(`${root}/music/untagged.mp3`, 11, {});
      await Deno.copyFile(
        `${root}/more/Other/z.mp3`,
        `${root}/more/Other/copy 1.mp3`,
      );
      await Deno.rename(
        `${root}/more/Other/z.mp3`,
        `${root}/more/Other/copy 2.mp3`,
      );
    },
  },
  {
    name: 'one folder scanned, changes outside it too',
    mode: 'full',
    selection: { folder: { libraryId: 'more', path: 'Other' } },
    async files(root) {
      await song(`${root}/more/Other/d.mp3`, 12, {
        TIT2: 'D',
        TPE1: 'Other',
        TALB: 'Other',
      });
      await Deno.remove(`${root}/music/New/n1.mp3`);
      await Deno.rename(`${root}/a.mp3.away`, `${root}/more/Other/a.mp3`);
    },
  },
  {
    name: 'a library that cannot be read',
    mode: 'quick',
    files: (root) => Deno.rename(`${root}/more`, `${root}/more away`),
  },
  {
    name: 'everything back, one library scanned',
    mode: 'quick',
    selection: { libraries: ['more'] },
    files: (root) => Deno.rename(`${root}/more away`, `${root}/more`),
  },
  { name: 'all libraries again', mode: 'full' },
  {
    name: 'a video replaced and a file that became readable',
    mode: 'quick',
    async files(root) {
      await Deno.writeTextFile(
        `${root}/videos/clip.en.vtt`,
        'WEBVTT\n\n00:01.000 --> 00:02.000\nHello\n',
      );
      await song(`${root}/music/broken.mp3`, 13, { TIT2: 'Mended' });
    },
  },
  {
    name: 'rows from before the identities and the scan cache',
    mode: 'quick',
    async store({ sql }) {
      await sql.run(`UPDATE files SET scan_facts = NULL, album_input = NULL
        WHERE path LIKE '%First Artist%'`);
      await sql.run(`UPDATE file_identity SET fingerprint_scanned = NULL
        WHERE rel_path LIKE '%Other%'`);
      await sql.run(`DELETE FROM file_identity
        WHERE rel_path = 'untagged.mp3'`);
    },
  },
  {
    name: 'a column which this code does not know',
    mode: 'quick',
    async store({ sql }) {
      await sql.run("ALTER TABLE files ADD COLUMN later VARCHAR DEFAULT 'new'");
      await sql.run(`UPDATE files SET later = 'older value'
        WHERE path LIKE '%Other%'`);
    },
  },
  {
    name: 'a library removed',
    mode: 'quick',
    store: ({ store }) => store.catalog.removeLibrary('more'),
  },
  {
    name: 'every song gone',
    mode: 'quick',
    async files(root) {
      await Deno.remove(`${root}/music`, { recursive: true });
      await Deno.mkdir(`${root}/music`);
    },
  },
];

type Row = Record<string, unknown>;
const UUID =
  /[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;
const ISO = /\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g;

/** Everything in the database, with what cannot be equal made comparable:
 * a time is the step that wrote it, a random id is what it stands for. */
function reader(db: Sql) {
  const marks = [
    { name: 'before', from: performance.timeOrigin, to: Date.now() },
  ];
  const names = new Map<string, string>();
  const when = (ms: number) =>
    marks.find(({ from, to }) => ms >= from && ms <= to)?.name;
  const text = (value: string) =>
    value.replaceAll(UUID, (id) => names.get(id) ?? id)
      .replaceAll(ISO, (iso) => {
        const step = when(Date.parse(iso));
        return step ? `<time: ${step}>` : iso;
      });
  function plain(value: unknown): unknown {
    if (typeof value === 'string') return text(value);
    if (typeof value === 'number') {
      const step = when(value);
      return step ? `<time: ${step}>` : value;
    }
    if (typeof value === 'bigint') return `${value}n`;
    if (Array.isArray(value)) return value.map(plain);
    if (value !== null && typeof value === 'object') {
      if ('micros' in value) {
        const ms = Number((value.micros as bigint) / 1000n);
        return `<time: ${when(ms) ?? ms}>`;
      }
      if ('items' in value) return plain(value.items);
      return Object.fromEntries(
        Object.entries(value).map(([key, value]) => [key, plain(value)]),
      );
    }
    return value;
  }
  return {
    plain,
    async during(name: string, work: () => Promise<unknown>) {
      const from = Date.now();
      await work();
      marks.push({ name, from, to: Date.now() });
      // The next step starts in another millisecond.
      await new Promise((resolve) => setTimeout(resolve, 2));
      for (
        const row of await db.all<Row>('SELECT run_id FROM scan_libraries')
      ) {
        if (!names.has(row.run_id as string)) {
          names.set(row.run_id as string, `<run: ${name}>`);
        }
      }
      for (const row of await db.all<Row>('SELECT * FROM candidates')) {
        const { entity_type, entity_id, kind, source, image_hash } = row;
        names.set(
          row.id as string,
          `<${[entity_type, entity_id, kind, source, image_hash].join(' ')}>`,
        );
      }
      const [{ epoch }] = await db.all<Row>(
        'SELECT epoch FROM catalog_revision',
      );
      names.set(epoch as string, '<epoch>');
    },
    async tables() {
      const tables = await db.all<{ name: string }>(
        `SELECT table_name AS name FROM duckdb_tables()
        WHERE NOT temporary ORDER BY name`,
      );
      const result: Record<string, string[]> = {};
      for (const { name } of tables) {
        // Written since the reference was, and tested on their own.
        if (
          ['catalog_pictures', 'lookup_looks', 'artwork_looks'].includes(name)
        ) continue;
        result[name] = (await db.all<Row>(`SELECT * FROM "${name}"`))
          .map((row) => JSON.stringify(plain(row))).sort();
      }
      return result;
    },
  };
}

/** The lists the apps show, in the order they show them. */
async function lists({ catalog }: Store) {
  const page = { offset: 0, size: 1000 };
  return {
    songs: await catalog.listSongs(page),
    newest: await catalog.listAlbums({ ...page, sort: 'newest' }),
    albums: await catalog.listAlbums({ ...page, sort: 'name' }),
    byYear: await catalog.listAlbums({
      ...page,
      sort: 'year',
      fromYear: 0,
      toYear: 3000,
    }),
    artists: await catalog.listArtists(),
    genres: await catalog.listGenres(),
    videos: await catalog.videos(),
    duplicates: await catalog.duplicates(),
    events: await catalog.events({ limit: 1000 }),
    libraries: await catalog.listLibraries(),
  };
}

export interface ScanResults {
  tables: Record<string, string[]>;
  lists: unknown;
  events: unknown;
}

/** Returns what the first implementation left after each step. */
export async function scanSeries(
  root: string,
  scanners: Scanner[],
  compare = (step: string, results: ScanResults[]) => {
    for (const result of results.slice(1)) {
      for (const [table, rows] of Object.entries(results[0].tables)) {
        assertEquals(result.tables[table], rows, `${step}: ${table}`);
      }
      assertEquals(result, results[0], step);
    }
  },
) {
  const readers = scanners.map(({ sql }) => reader(sql));
  for (const { store } of scanners) {
    for (const id of ['music', 'more', 'videos']) {
      // Not yet a folder, so not through the service which checks it.
      await store.catalog.addLibrary({ id, name: id, path: `${root}/${id}` });
    }
  }
  const history = new Map<string, ScanResults>();
  for (const { name, mode = 'quick', selection = {}, files, store } of steps) {
    await files?.(root);
    const results: ScanResults[] = [];
    for (const [index, scanner] of scanners.entries()) {
      const { during, plain, tables } = readers[index];
      const events: unknown[] = [];
      await during(name, async () => {
        await store?.(scanner);
        await scanner.scan({
          mode,
          selection,
          // The ids of one event are a set: nothing defines their order.
          emit: (types, ids, audience) =>
            void events.push([
              types,
              Object.entries(ids ?? {}).map(([kind, ids]) => [kind, ids]),
              audience,
            ]),
        });
      });
      results.push({
        tables: await tables(),
        lists: plain(await lists(scanner.store)),
        events: (plain(events) as [unknown, [string, string[]][], unknown][])
          .map(([types, ids, audience]) => [
            types,
            ids.map(([kind, ids]) => [kind, ids.toSorted()]),
            audience,
          ]),
      });
    }
    compare(name, results);
    history.set(name, results[0]);
  }
  return history;
}
