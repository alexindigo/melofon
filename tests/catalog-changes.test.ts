import { assertEquals } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { coversLibraries } from '../src/scan-scope.ts';
import {
  type CatalogPublication,
  createScan,
  lyricsFacts,
  reusableLyrics,
} from '../src/scan.ts';
import { changedKeys, pictureKeys } from '../src/store/catalog-changes.ts';
import { openStore } from '../src/store/index.ts';
import { tagged } from './helpers/tagged.ts';

Deno.test('changed keys are the added, changed and removed ones', () => {
  const before = new Map([['same', '1'], ['other', '1'], ['gone', '1']]);
  const after = new Map([['same', '1'], ['other', '2'], ['new', '1']]);
  assertEquals(changedKeys(before, after).sort(), ['gone', 'new', 'other']);
  assertEquals(changedKeys(after, after), []);
});

Deno.test('the pictures of an item are those in its folders, in their order', () => {
  const files = new Map([['/a', ['1']], ['/b', ['2', '3']]]);
  assertEquals(
    pictureKeys(
      new Map([['both', ['/b', '/a']], ['one', ['/a']], ['none', ['/c']]]),
      files,
    ),
    new Map([['both', '["2","3","1"]'], ['one', '["1"]']]),
  );
});

Deno.test('embedded lyrics are read again only under another limit', () => {
  const entry = { language: 'eng', synced: false, lines: [{ text: 'Words' }] };
  const embedded = { origin: 'embedded', entry };
  const facts = {
    pictures: [],
    ...lyricsFacts([embedded, { origin: '/music/song.lrc', entry }], 100),
  };
  assertEquals(facts.embeddedLyrics, [embedded]);
  assertEquals(reusableLyrics(facts, 100), [embedded]);
  assertEquals(reusableLyrics(facts, 10), undefined);
  assertEquals(reusableLyrics(facts, 1000), undefined);
  // Rows from before the limit was kept.
  const older = { pictures: [], embeddedLyrics: [embedded] };
  assertEquals(reusableLyrics(older, 10), [embedded]);
});

Deno.test('a scan is meant for every library only without a folder or library left out', () => {
  const libraries = [{ id: 'a' }, { id: 'b' }];
  const targets = [{ library: 'a', path: '' }, { library: 'b', path: '' }];
  assertEquals(coversLibraries({ libraries: ['a', 'b'] }, libraries), true);
  assertEquals(coversLibraries({ libraries: ['a'] }, libraries), false);
  assertEquals(
    coversLibraries({ libraries: ['a', 'b'], targets }, libraries),
    true,
  );
  assertEquals(
    coversLibraries({
      libraries: ['a', 'b'],
      targets: [targets[0], { library: 'b', path: 'Folder' }],
    }, libraries),
    false,
  );
});

Deno.test('every finished scan reports what it was meant for and what changed', async () => {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'scan-report-' }),
  );
  const root = `${dir}/music`;
  const song = async (path: string, title: string) => {
    await Deno.mkdir(`${root}/${path}`, { recursive: true });
    await tagged(`${root}/${path}/song.mp3`, {
      TIT2: title,
      TPE1: path.split('/')[0],
      TALB: path.split('/')[1],
    });
  };
  await song('Ann/Anns', 'One');
  await song('Bob/Bobs', 'Two');
  const store = await openStore(`${dir}/data`);
  const scan = createScan(store);
  const reports: CatalogPublication[] = [];
  const release = scan.onScanned((report) => void reports.push(report));
  try {
    const { id } = await createLibraries(store).add('Music', root);
    const names = async () =>
      new Map([
        ...(await store.catalog.listSongs({ offset: 0, size: 10 })).map((s) =>
          [s.id, s.title] as const
        ),
        ...(await store.catalog.listAlbums({
          sort: 'name',
          offset: 0,
          size: 9,
        }))
          .map((a) => [a.id, a.name] as const),
        ...(await store.catalog.listArtists()).map((a) =>
          [a.id, a.name] as const
        ),
      ]);
    let known = new Map<string, string | null>();
    /** The last report, with names for the ids. */
    const report = async () => {
      known = new Map([...known, ...await names()]);
      const { changes, ...facts } = reports.at(-1)!;
      return {
        ...facts,
        changes: Object.fromEntries(
          Object.entries(changes).map(([kind, ids]) => [
            kind,
            (ids as string[]).map((id) => known.get(id)).sort(),
          ]),
        ),
      };
    };
    const everything = {
      libraries: [id],
      targets: [{ library: id, path: '' }],
      excluded: [],
    };
    const nothing = { songs: [], albums: [], artists: [] };
    await scan.run();
    assertEquals(await report(), {
      complete: true,
      mode: 'full',
      whole: true,
      coverage: everything,
      changes: {
        songs: ['One', 'Two'],
        albums: ['Anns', 'Bobs'],
        artists: ['Ann', 'Bob'],
      },
    });
    await scan.run({ mode: 'quick' });
    assertEquals(await report(), {
      complete: true,
      mode: 'quick',
      whole: true,
      coverage: everything,
      changes: nothing,
    });
    // A new cover is a change of its album, a photo one of its artist.
    await Deno.writeTextFile(`${root}/Ann/Anns/cover.jpg`, 'cover');
    await Deno.writeTextFile(`${root}/Bob/artist.jpg`, 'photo');
    const folder = { libraryId: id, path: 'Ann' };
    await scan.run({ mode: 'quick', folder });
    assertEquals(await report(), {
      complete: false,
      mode: 'quick',
      whole: false,
      coverage: { ...everything, targets: [{ library: id, path: 'Ann' }] },
      changes: { ...nothing, albums: ['Anns'] },
    });
    await scan.run({ mode: 'quick' });
    assertEquals((await report()).changes, { ...nothing, artists: ['Bob'] });
    await Deno.writeTextFile(`${root}/Ann/Anns/cover.jpg`, 'another cover');
    await Deno.remove(`${root}/Bob`, { recursive: true });
    await scan.run({ mode: 'quick' });
    assertEquals((await report()).changes, {
      songs: ['Two'],
      albums: ['Anns', 'Bobs'],
      artists: ['Bob'],
    });
    const count = reports.length;
    release();
    await scan.run({ mode: 'quick' });
    assertEquals(reports.length, count);
  } finally {
    await scan.close();
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
