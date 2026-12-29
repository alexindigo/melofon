import { assertEquals } from '@std/assert';
import { createLibraries } from '../src/libraries.ts';
import { type CatalogPublication, createScan } from '../src/scan.ts';
import { openStore, type Store } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { exists, fileChanges, randomFrom } from './helpers/random-library.ts';

type Kind = 'songs' | 'albums' | 'artists';

/** Everything the catalog tells about each item, with all it is linked to. */
async function views(store: Store) {
  const { catalog } = store;
  const all: Record<Kind, Map<string, string>> = {
    songs: new Map(),
    albums: new Map(),
    artists: new Map(),
  };
  const pictures = await rawSql(store).all<
    { path: string; signature: string }
  >(`SELECT l.path || '/' || p.rel_path AS path, signature
    FROM catalog_pictures p JOIN libraries l ON l.id = p.library_id
    ORDER BY path`);
  const picturesIn = (directories: string[], name: RegExp) =>
    directories.flatMap((directory) =>
      pictures.filter(({ path }) =>
        path.slice(0, path.lastIndexOf('/')) === directory &&
        name.test(path.slice(path.lastIndexOf('/') + 1))
      )
    );
  const lyrics = new Map(
    (await rawSql(store).all<{ id: string; has: boolean }>(
      'SELECT id, has_lyrics AS has FROM files',
    )).map(({ id, has }) => [id, has]),
  );
  const page = { offset: 0, size: 1000 };
  const songs = await catalog.listSongs(page);
  const songViews = new Map<string, unknown>();
  for (const song of songs) {
    const artist = song.artistId && await catalog.artistById(song.artistId);
    songViews.set(song.id, {
      ...song,
      hasLyrics: lyrics.get(song.id),
      artistMbid: artist ? artist.musicBrainzId : null,
    });
  }
  const albums = await catalog.listAlbums({ ...page, sort: 'name' });
  const { albums: covers } = await catalog.coverSources({
    songs: [],
    albums: albums.map(({ id }) => id),
  });
  for (const album of albums) {
    all.albums.set(
      album.id,
      JSON.stringify([
        album,
        songs.filter((song) => song.albumId === album.id).map(({ id }) =>
          songViews.get(id)
        ),
        picturesIn(covers.get(album.id)!.directories, /^cover\./),
      ]),
    );
  }
  for (
    const { id } of await rawSql(store).all<{ id: string }>(
      'SELECT id FROM artists',
    )
  ) {
    all.artists.set(
      id,
      JSON.stringify([
        await catalog.artistById(id),
        await catalog.albumsByArtist(id),
        songs.filter((song) =>
          song.artistId === id ||
          song.metadata?.tagDetails?.credits.some(({ artist }) =>
            artist.id === id
          )
        ).map((song) => songViews.get(song.id)),
        picturesIn(
          (await catalog.artistFolders(id)).map(({ directory }) => directory),
          /^artist\./,
        ),
      ]),
    );
  }
  for (const [id, view] of songViews) all.songs.set(id, JSON.stringify(view));
  return all;
}

for (const seed of [1, 2, 3]) {
  Deno.test(`a scan reports every item which shows something else after it (seed ${seed})`, async () => {
    const dir = await Deno.realPath(
      await Deno.makeTempDir({ prefix: 'catalog-changes-' }),
    );
    const root = `${dir}/music`;
    await Deno.mkdir(root);
    const store = await openStore(`${dir}/data`);
    const scan = createScan(store);
    const reports: CatalogPublication[] = [];
    scan.onScanned((report) => void reports.push(report));
    const random = randomFrom(seed);
    const pick = <T>(values: readonly T[]) =>
      values[Math.floor(random() * values.length)];
    const { changes, folder } = fileChanges(root, random);
    const log: string[] = [];
    try {
      const { id: libraryId } = await createLibraries(store).add('Music', root);
      let before = await views(store);
      for (let step = 0; step < 60; step++) {
        for (let n = 0; n < (step ? 1 + Math.floor(random() * 2) : 12); n++) {
          const name = pick(Object.keys(changes));
          log.push(name);
          await changes[name]();
        }
        const mode = pick(['quick', 'quick', 'full'] as const);
        const path = folder();
        const scoped = random() < 0.3 && await exists(`${root}/${path}`);
        log.push(`${mode} scan${scoped ? ` of ${path}` : ''}`);
        await scan.run({
          mode,
          ...(scoped ? { folder: { libraryId, path } } : {}),
        });
        const after = await views(store);
        const reported = reports.at(-1)!.changes;
        for (const kind of ['songs', 'albums', 'artists'] as const) {
          const [old, now] = [before[kind], after[kind]];
          const missed = [...new Set([...old.keys(), ...now.keys()])]
            .filter((id) =>
              old.get(id) !== now.get(id) && !reported[kind].includes(id)
            );
          assertEquals(
            missed.map((id) => [old.get(id), now.get(id)]),
            [],
            `${kind} missing in the report, seed ${seed}: ${log.join(', ')}`,
          );
        }
        before = after;
      }
      // And nothing without a reason.
      await scan.run({ mode: 'full' });
      await scan.run({ mode: 'full' });
      assertEquals(reports.at(-1)!.changes, {
        songs: [],
        albums: [],
        artists: [],
      });
    } finally {
      await scan.close();
      await store.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
