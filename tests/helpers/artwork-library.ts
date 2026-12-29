/** A library with real pictures, its artwork service, and a count of the
 * statements which the database is asked. */
import { createArtwork } from '../../src/artwork.ts';
import { createLibraries } from '../../src/libraries.ts';
import { createLibrary } from '../../src/library.ts';
import { createNotify } from '../../src/notify.ts';
import { createPlaylists } from '../../src/playlists.ts';
import { scanLibrary } from '../../src/scan.ts';
import { createState } from '../../src/state.ts';
import { engineForTesting } from '../../src/store/engine.ts';
import { openStore } from '../../src/store/index.ts';
import { pictured } from './pictured.ts';
import { pixelPng } from './pixel-image.ts';

/** A small picture which no other number has. */
export const picture = (n: number) =>
  pixelPng(2, 1, new Uint8Array([n % 256, n >> 8, 7, 255, 9, 9, n % 256, 255]));

export async function artworkLibrary() {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'artwork-library-' }),
  );
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  let statements: string[] = [];
  let cut = 0;
  async function open() {
    const store = await openStore(`${dir}/data`);
    const engine = engineForTesting(store);
    const exclusive = engine.exclusive;
    engine.exclusive = (work) =>
      exclusive((q) =>
        work({
          ...q,
          run: (sql) => (statements.push(sql), q.run(sql)),
          all: (sql, values) => (statements.push(sql), q.all(sql, values)),
        })
      );
    const state = createState(store);
    const notify = createNotify();
    const playlists = createPlaylists(store, notify);
    const library = createLibrary(store, undefined, { dataDir: dir, state });
    const artwork = createArtwork(library, {
      state,
      dataDir: dir,
      playlists,
      facts: store.artwork,
    });
    return { store, state, notify, playlists, library, artwork };
  }
  let opened = await open();
  await opened.store.users.seedFirst(crypto.randomUUID(), 'admin', 'x');
  const { id: libraryId } = await createLibraries(opened.store).add(
    'Music',
    root,
  );
  const f = {
    dir,
    root,
    libraryId,
    get store() {
      return opened.store;
    },
    get state() {
      return opened.state;
    },
    get notify() {
      return opened.notify;
    },
    get playlists() {
      return opened.playlists;
    },
    get library() {
      return opened.library;
    },
    get artwork() {
      return opened.artwork;
    },
    /** A song whose audio nobody else has, in an `Artist/Album` folder. */
    async song(rel: string, image?: Uint8Array, title = rel) {
      const [artist, album] = rel.split('/');
      await pictured(`${root}/${rel}`, image, {
        TIT2: title,
        TPE1: artist,
        TPE2: artist,
        TALB: album,
      });
      const { size } = await Deno.stat(`${root}/${rel}`);
      await Deno.truncate(`${root}/${rel}`, size - 100 * (++cut % 150 + 1));
    },
    write: (rel: string, bytes: Uint8Array) =>
      Deno.writeFile(`${root}/${rel}`, bytes),
    scan: (mode: 'quick' | 'full' = 'quick') =>
      scanLibrary(opened.store, undefined, undefined, undefined, { mode }),
    async songIds() {
      const songs = await opened.store.catalog.scanFilesSnapshot();
      return songs.toSorted((a, b) => a.path < b.path ? -1 : 1)
        .map((song) => song.id);
    },
    /** What the database was asked during `work`. */
    async statements(work: () => Promise<unknown>): Promise<string[]> {
      statements = [];
      await work();
      return statements;
    },
    /** Closes the database and opens it again. */
    async reopen() {
      await opened.artwork.close();
      await opened.store.close();
      opened = await open();
    },
    async close() {
      await opened.artwork.close();
      await opened.store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
  return f;
}
export type ArtworkLibrary = Awaited<ReturnType<typeof artworkLibrary>>;
