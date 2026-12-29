/** A library with real pictures, its artwork service and inventory, and a count
 * of the statements which the database is asked. */
import { createArtwork } from '../../src/artwork.ts';
import { createArtworkBackground } from '../../src/artwork/background.ts';
import { createLibraries } from '../../src/libraries.ts';
import { createLibrary } from '../../src/library.ts';
import { createNotify } from '../../src/notify.ts';
import { createPlaylists } from '../../src/playlists.ts';
import { createRadio } from '../../src/radio.ts';
import { scanLibrary } from '../../src/scan.ts';
import { createState } from '../../src/state.ts';
import type { CatalogChanges } from '../../src/store/catalog-changes.ts';
import { engineForTesting } from '../../src/store/engine.ts';
import { rawSql } from '../../src/store/testing.ts';
import { openStore } from '../../src/store/index.ts';
import { pictured } from './pictured.ts';
import { scanWithRelease } from './released-catalog.ts';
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
  let background: ReturnType<typeof createArtworkBackground> | undefined;
  /** Previews which were computed. */
  let computed = 0;
  const logs: string[] = [];
  /** The process is dead before the first statement which this accepts. */
  let deadBefore: ((sql: string) => boolean) | undefined;
  let dead = false;
  const ask = (sql: string) => {
    dead ||= deadBefore?.(sql) ?? false;
    if (dead) throw new Error('fixture kill');
    statements.push(sql);
  };
  async function open() {
    const store = await openStore(`${dir}/data`);
    const engine = engineForTesting(store);
    const exclusive = engine.exclusive;
    engine.exclusive = (work) =>
      exclusive((q) =>
        work({
          ...q,
          async run(sql) {
            ask(sql);
            await q.run(sql);
          },
          async all(sql, values) {
            ask(sql);
            return await q.all(sql, values);
          },
        })
      );
    const notify = createNotify();
    const state = createState(store, undefined, notify);
    const playlists = createPlaylists(store, notify);
    const library = createLibrary(store, undefined, { dataDir: dir, state });
    const radio = createRadio(store, { state, notify, dataDir: dir });
    const artwork = createArtwork(library, {
      state,
      dataDir: dir,
      playlists,
      radio,
      facts: store.artwork,
    });
    return { store, state, notify, playlists, radio, library, artwork };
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
    get radio() {
      return opened.radio;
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
    /** What a scan reports. */
    async changes() {
      let changes: CatalogChanges | undefined;
      await scanLibrary(opened.store, undefined, undefined, undefined, {
        mode: 'quick',
        published: (publication) => {
          changes = publication.changes;
        },
      });
      return { changes };
    },
    /** Starts the inventory anew, as after a start of the server. */
    async start(
      overrides: Partial<Parameters<typeof createArtworkBackground>[0]> = {},
    ) {
      await background?.close();
      background = createArtworkBackground({
        artwork: opened.artwork,
        store: opened.store,
        state: opened.state,
        notify: opened.notify,
        onComputing: () => computed++,
        log: { event: (id) => logs.push(id) },
        ...overrides,
      });
      await background.idle();
    },
    /** What the end of a scan leads to. */
    async look() {
      opened.notify.emit(['database'], undefined, 'all');
      await background!.idle();
    },
    async scanned(mode?: 'quick' | 'full') {
      await f.scan(mode);
      await f.look();
    },
    idle: () => background!.idle(),
    logs,
    /** How many previews `work` leads to. */
    async computed(work: () => Promise<unknown>): Promise<number> {
      const before = computed;
      await work();
      return computed - before;
    },
    /** From this statement on the database hears nothing more of `work`, as
     * after a kill. Whether it came so far. */
    async killed(
      before: (sql: string) => boolean,
      work: () => Promise<unknown>,
    ): Promise<boolean> {
      deadBefore = before;
      dead = false;
      try {
        await work().catch(() => {});
        await background?.close();
        background = undefined;
        return dead;
      } finally {
        const died = dead;
        deadBefore = undefined;
        dead = false;
        // It may have died outside of a transaction.
        if (died) {
          await engineForTesting(opened.store).exclusive((q) =>
            q.run('ROLLBACK')
          ).catch(() => {});
        }
      }
    },
    /** What is still on the list, by kind. */
    async open(): Promise<string[]> {
      const rows = await rawSql(opened.store).all<{ kind: string }>(
        'SELECT DISTINCT kind, id FROM artwork_looks ORDER BY kind',
      );
      return rows.map((row) => row.kind);
    },
    /** The same with their IDs, each as `kind id`. */
    async listed(): Promise<Set<string>> {
      const rows = await rawSql(opened.store).all<{ item: string }>(
        `SELECT DISTINCT kind || ' ' || id AS item FROM artwork_looks`,
      );
      return new Set(rows.map((row) => row.item));
    },
    scanWithRelease: () => scanWithRelease(opened.store),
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
      await background?.close();
      background = undefined;
      await opened.artwork.close();
      await opened.store.close();
      opened = await open();
    },
    async close() {
      await background?.close();
      await opened.artwork.close();
      await opened.store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
  return f;
}
export type ArtworkLibrary = Awaited<ReturnType<typeof artworkLibrary>>;
