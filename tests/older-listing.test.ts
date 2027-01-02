// Somebody asked for a folder before it changed, and the disk has not answered
// yet. Whoever decides what is stored must not get that answer.
import { assertEquals } from '@std/assert';
import { createArtwork } from '../src/artwork.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { listFolderToShow } from '../src/library-files.ts';
import { createMedia } from '../src/media.ts';
import { abortable } from '../src/net-address.ts';
import { createScan } from '../src/scan.ts';
import { openStore } from '../src/store/index.ts';
import { picture } from './helpers/artwork-library.ts';
import { HANG_GUARD_MS, withinRunningTime } from './helpers/http.ts';
import { pictured } from './helpers/pictured.ts';

/** Fails instead of waiting for the older listing. */
const unheld = <T>(work: Promise<T>) =>
  withinRunningTime(HANG_GUARD_MS, (signal) => abortable(work, signal));

async function library(
  test: (h: {
    folder: string;
    store: Awaited<ReturnType<typeof openStore>>;
    scan(): Promise<unknown>;
    /** Runs while somebody's listing from now has no answer. */
    afterListing(work: () => Promise<void>): Promise<void>;
  }) => Promise<void>,
) {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'melofon-older-' }),
  );
  const folder = `${root}/music/Album`, { readDir } = Deno;
  const tags = { TALB: 'Album', TPE1: 'Artist' };
  await pictured(`${folder}/one.mp3`, undefined, { ...tags, TIT2: 'One' });
  const store = await openStore(`${root}/data`), media = createMedia();
  const scan = createScan(store, media);
  try {
    await createLibraries(store).add('Music', `${root}/music`);
    await scan.run();
    await test({
      folder,
      store,
      scan: () => unheld(scan.run()),
      async afterListing(work) {
        const answer = Promise.withResolvers<void>();
        Deno.readDir = async function* (path) {
          Deno.readDir = readDir;
          const before = await Array.fromAsync(readDir(path));
          await answer.promise;
          yield* before;
        };
        const shown = listFolderToShow(folder);
        await new Promise((resolve) => setTimeout(resolve, 20));
        try {
          await work();
        } finally {
          Deno.readDir = readDir;
          answer.resolve();
          assertEquals((await shown).map(({ name }) => name), ['one.mp3']);
        }
      },
    });
  } finally {
    await scan.close();
    await media.close();
    await store.close();
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test('a scan finds a song and its lyrics added after an older listing', async () => {
  await library(async ({ folder, store, scan, afterListing }) => {
    await afterListing(async () => {
      await pictured(`${folder}/two.mp3`, undefined, {
        TALB: 'Album',
        TPE1: 'Artist',
        TIT2: 'Two',
      });
      await Deno.writeTextFile(`${folder}/two.lrc`, '[00:01.00]La la');
      await scan();
      const files = await store.catalog.songFileFacts({
        songs: (await store.catalog.scanFilesSnapshot()).map(({ id }) => id),
      });
      assertEquals(
        files.map(({ path, hasLyrics }) => [path.slice(-7), hasLyrics]).sort(),
        [['one.mp3', false], ['two.mp3', true]],
      );
    });
  });
});

Deno.test('a cover added after an older listing is not taken for missing', async () => {
  await library(async ({ folder, store, afterListing }) => {
    const artwork = createArtwork(createLibrary(store), {
      facts: store.artwork,
    });
    const [{ albumId }] = await store.catalog.songFileFacts({
      songs: (await store.catalog.scanFilesSnapshot()).map(({ id }) => id),
    });
    await afterListing(async () => {
      await Deno.writeFile(`${folder}/cover.png`, picture(3));
      // As the background asks, which then counts the album as looked at.
      const [cover] = await unheld(
        artwork.describePage([{ kind: 'album', id: albumId! }], {
          uncertain: () => {},
        }),
      );
      assertEquals(cover.kind, 'image');
      const pixels = await unheld(
        artwork.pixels({ kind: 'album', id: albumId! }, { size: 10 }),
      );
      assertEquals(pixels.kind, 'pixels');
    });
    await artwork.close();
  });
});
