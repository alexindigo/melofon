import { assert, assertEquals } from '@std/assert';
import { createArtwork } from '../src/artwork.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createPlaylists } from '../src/playlists.ts';
import { createPodcasts } from '../src/podcasts.ts';
import { createRadio } from '../src/radio.ts';
import { scanLibrary } from '../src/scan.ts';
import { engineForTesting } from '../src/store/engine.ts';
import { apiFixture } from './helpers/api.ts';
import { picture } from './helpers/artwork-library.ts';
import { pictured } from './helpers/pictured.ts';

const ALBUMS = 12;
const SONGS_EACH = 2;

/** Real playlists, podcasts and stations behind the API, and a count of what
 * the database is asked for one reply. */
async function setup() {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'melofon-list-queries-' }),
  );
  let playlists!: ReturnType<typeof createPlaylists>;
  let podcasts!: Awaited<ReturnType<typeof createPodcasts>>;
  let radio!: ReturnType<typeof createRadio>;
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
      podcasts = await createPodcasts({ store, state, dataDir: cfg.dataDir });
      radio = createRadio(store, { state, dataDir: cfg.dataDir, notify });
      return {
        library,
        playlists,
        podcasts,
        radio,
        artwork: createArtwork(library, {
          state,
          dataDir: cfg.dataDir,
          facts: store.artwork,
          playlists,
          podcasts,
          radio,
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
    podcasts,
    radio,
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
    /** A podcast with a cover, as after its download. */
    async podcast(n: number, episodes = 1) {
      const { id } = await f.store.podcasts.add(`https://pod.test/${n}.xml`);
      await f.store.podcasts.saveFeed(id, {
        title: `Podcast ${n}`,
        description: null,
        imageUrl: null,
        episodes: Array.from({ length: episodes }, (_, at) => ({
          guid: `${n}-${at}`,
          title: `Episode ${at}`,
          description: null,
          publishDate: null,
          enclosureUrl: `https://pod.test/${n}/${at}.mp3`,
          contentType: 'audio/mpeg',
          enclosureLength: 1,
          duration: 1,
        })),
      }, 1);
      const directory = `${f.cfg.dataDir}/podcasts/${id}`;
      await Deno.mkdir(directory, { recursive: true });
      await Deno.writeFile(`${directory}/cover.png`, picture(100 + n));
      await engine.exclusive((q) =>
        q.run(
          `UPDATE podcast_channels SET image_path = '${directory}/cover.png'
          WHERE id = '${id}'`,
        )
      );
      return id;
    },
    async close() {
      await podcasts.close();
      await f.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

/** Reads a short and a long page whose pictures are known, and compares. */
async function sameQueries(t: Setup, short: string, long: string) {
  // Each reply draws a few collages of those which were never drawn.
  while ((await t.read(long)).rows.some((row) => row.artwork === null));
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
        await t.playlists.create(
          user,
          `${String(20 - count).padStart(2, '0')} ${n}`,
          t.songs.slice(n, n + 9),
        );
      }
      return await t.read(`/playlists?limit=${count}`);
    };
    // The covers themselves are known from the first list. An admin sees them
    // all, and later ones come first.
    await first(1);
    const few = await first(3);
    const many = await first(12);
    assertEquals(
      [few, many].map(({ rows }) => rows.map((row) => row.artwork !== null)),
      [Array(3).fill(true), Array.from({ length: 12 }, (_, n) => n < 4)],
      'the first four are drawn',
    );
    assertEquals(many.queries, few.queries);
  } finally {
    await t.close();
  }
});

Deno.test('a page of stations takes as many queries as a short one', async () => {
  const t = await setup();
  try {
    for (let n = 0; n < 12; n++) {
      await t.radio.create({
        name: `Station ${n}`,
        streamUrl: `https://radio.test/${n}`,
        homePageUrl: null,
      });
    }
    await sameQueries(
      t,
      '/radio-stations?limit=3',
      '/radio-stations?limit=12',
    );
  } finally {
    await t.close();
  }
});

Deno.test('a list of podcasts takes as many queries as a short one', async () => {
  const t = await setup();
  try {
    const counted = async (count: number) => {
      const known = (await t.podcasts.channels()).length;
      for (let n = known; n < count; n++) await t.podcast(n);
      await t.read('/podcasts');
      const { rows, queries } = await t.read('/podcasts');
      assertEquals(rows.length, count);
      assert(rows.every((row) => row.artwork !== null), 'each has a picture');
      return queries;
    };
    const few = await counted(3);
    const many = await counted(12);
    assertEquals(many, few);
  } finally {
    await t.close();
  }
});

Deno.test('a page of episodes looks once for the cover which they share', async () => {
  const t = await setup();
  try {
    const path = `/podcasts/${await t.podcast(0, 12)}/episodes`;
    await sameQueries(t, `${path}?limit=3`, `${path}?limit=12`);
  } finally {
    await t.close();
  }
});
