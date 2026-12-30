import { assertEquals } from '@std/assert';
import { createArtwork } from '../src/artwork.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createPlaylists } from '../src/playlists.ts';
import { scanLibrary } from '../src/scan.ts';
import { engineForTesting } from '../src/store/engine.ts';
import { apiFixture } from './helpers/api.ts';
import { picture } from './helpers/artwork-library.ts';
import { pictured } from './helpers/pictured.ts';

const ALBUMS = 12;
const SONGS_EACH = 2;

/** Real playlists behind the API, and a count of what
 * the database is asked for one reply. */
async function setup() {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'melofon-list-queries-' }),
  );
  let playlists!: ReturnType<typeof createPlaylists>;
  const f = await apiFixture({
    services: async ({ store, state, cfg, notify }) => {
      await createLibraries(store).add('Music', root);
      for (let n = 0; n < ALBUMS * SONGS_EACH; n++) {
        const album = `Album ${n % ALBUMS}`;
        await pictured(`${root}/${album}/${n}.mp3`, undefined, {
          TIT2: `Song ${n}`,
          TALB: album,
        });
        await Deno.writeFile(
          `${root}/${album}/cover.png`,
          picture(n % ALBUMS),
        );
      }
      await scanLibrary(store);
      const library = createLibrary(store);
      playlists = createPlaylists(store, notify);
      return {
        library,
        playlists,
        artwork: createArtwork(library, {
          state,
          dataDir: cfg.dataDir,
          facts: store.artwork,
          playlists,
        }),
      };
    },
  });
  const engine = engineForTesting(f.store);
  const { exclusive } = engine;
  let queries = 0;
  engine.exclusive = (fn) =>
    exclusive((q) =>
      fn({
        ...q,
        run: (...args) => (queries++, q.run(...args)),
        all: (...args) => (queries++, q.all(...args)),
        rawAll: (...args) => (queries++, q.rawAll(...args)),
        prepare: (...args) => (queries++, q.prepare(...args)),
      })
    );
  // Room for every collage of a page, also where processors are few.
  await f.state.set('artwork.maxQueuedResizes', '100');
  const { credential } = await f.login('bearer');
  const songs = (await f.store.catalog.scanFilesSnapshot())
    .toSorted((a, b) => a.path < b.path ? -1 : 1).map(({ id }) => id);
  return {
    f,
    songs,
    playlists,
    /** The rows of this list, and how many queries they took. */
    async read(path: string) {
      const before = queries;
      const response = await f.get(`/api/v1${path}`, credential);
      const body = await response.json();
      assertEquals(response.status, 200, JSON.stringify(body));
      const rows = Object.values(body).find((value) =>
        Array.isArray(value)
      ) as { artwork: { version: string } | null }[];
      return { rows, queries: queries - before };
    },
    async close() {
      await f.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Reads a short and a long page whose pictures are known, and compares. */
async function sameQueries(t: Setup, short: string, long: string) {
  const { rows } = await t.read(long);
  assertEquals(
    rows.filter((row) => row.artwork === null).length,
    0,
    'the first reply shows every picture',
  );
  const [few, many] = [await t.read(short), await t.read(long)];
  assertEquals([few.rows.length, many.rows.length], [3, 12]);
  assertEquals(many.queries, few.queries, long);
}

Deno.test('a page of playlists takes as many queries as a short one, however long they are', async () => {
  const t = await setup();
  try {
    for (let n = 0; n < 12; n++) {
      // Every list has the first song. The first three are short.
      await t.playlists.create(
        'admin',
        `List ${String(n).padStart(2, '0')}`,
        t.songs.slice(0, n < 3 ? n + 1 : 2 * n),
      );
    }
    await sameQueries(t, '/playlists?limit=3', '/playlists?limit=12');
    const of = `/songs/${t.songs[0]}/playlists`;
    await sameQueries(t, `${of}?limit=3`, `${of}?limit=12`);
  } finally {
    await t.close();
  }
});

Deno.test('playlists whose collages were never drawn take as many queries, whatever their number', async () => {
  const t = await setup();
  try {
    const first = async (count: number) => {
      const user = `user-${count}`;
      await t.f.auth.users.create(t.f.admin.id, {
        username: user,
        password: `password-${user}`,
        role: 'user',
      });
      for (let n = 0; n < count; n++) {
        await t.playlists.create(user, `List ${n}`, t.songs.slice(n, n + 9));
      }
      return await t.read(`/playlists?limit=${count}`);
    };
    // The covers themselves are known from the first list.
    await first(1);
    const few = await first(3);
    const many = await first(12);
    assertEquals(
      many.rows.filter((row) => row.artwork === null).length,
      0,
      'the first reply shows every collage',
    );
    assertEquals(many.queries, few.queries);
  } finally {
    await t.close();
  }
});
