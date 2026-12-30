import { assertEquals, assertRejects } from '@std/assert';
import { createArtwork } from '../src/artwork.ts';
import { createFolders } from '../src/folders.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createPlaylists } from '../src/playlists.ts';
import { createQueueExpansion } from '../src/queue-expansion.ts';
import { scanLibrary } from '../src/scan.ts';
import { engineForTesting } from '../src/store/engine.ts';
import { apiFixture } from './helpers/api.ts';
import { picture } from './helpers/artwork-library.ts';
import { pictured } from './helpers/pictured.ts';

/** Alice asks. Bob has a private playlist and a public one. `leaks` tells what
 * of the private one left the database during `work`: rights which are checked
 * after reading would show there. */
async function setup() {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'melofon-playlist-rights-' }),
  );
  let playlists!: ReturnType<typeof createPlaylists>;
  let library!: ReturnType<typeof createLibrary>;
  let artwork!: ReturnType<typeof createArtwork>;
  const f = await apiFixture({
    services: async ({ store, state, cfg, notify }) => {
      await createLibraries(store).add('Music', root);
      for (const name of ['Both', 'Hidden']) {
        await pictured(`${root}/${name}/song.mp3`, undefined, {
          TIT2: name,
          TALB: name,
        });
        await Deno.writeFile(
          `${root}/${name}/cover.png`,
          picture(name.length),
        );
      }
      await scanLibrary(store);
      library = createLibrary(store);
      playlists = createPlaylists(store, notify);
      artwork = createArtwork(library, {
        state,
        dataDir: cfg.dataDir,
        facts: store.artwork,
        playlists,
      });
      return { library, playlists, artwork };
    },
  });
  for (const username of ['alice', 'bob']) {
    await f.auth.users.create(f.admin.id, {
      username,
      password: `password-${username}`,
      role: 'user',
    });
  }
  const songs = await library.listSongs({ offset: 0, size: 10 });
  const [both, hidden] = ['Both', 'Hidden'].map((title) =>
    songs.find((song) => song.title === title)!
  );
  const secret = await playlists.create('bob', 'Unspoken', [
    both.id,
    hidden.id,
  ]);
  const open = await playlists.create('bob', 'Spoken', [both.id], true);
  // Somebody who may see it has it drawn, so that there is something to leak.
  await artwork.describe({ kind: 'playlist', id: secret.id }, {
    username: 'bob',
  });
  const { credential } = await f.login('bearer', 'alice', 'password-alice');
  const engine = engineForTesting(f.store);
  const { exclusive } = engine;
  let rows: unknown[] = [];
  engine.exclusive = (work) =>
    exclusive((q) =>
      work({
        ...q,
        async all<T>(sql: string, values?: Parameters<typeof q.all>[1]) {
          const found = await q.all<T>(sql, values);
          rows.push(...found);
          return found;
        },
      })
    );
  return {
    f,
    secret,
    open,
    both,
    artwork,
    expand: createQueueExpansion({
      library,
      playlists,
      folders: createFolders(f.store),
    }),
    get: (path: string) => f.get(`/api/v1${path}`, credential),
    async leaks(work: () => Promise<unknown>): Promise<unknown[]> {
      rows = [];
      await work();
      return rows.filter((row) => {
        const text = JSON.stringify(
          row,
          (_, value) => typeof value === 'bigint' ? String(value) : value,
        );
        return [secret.id, secret.name, hidden.id, hidden.albumId!].some((
          word,
        ) => text.includes(word));
      });
    },
    async close() {
      await f.close();
      await Deno.remove(root, { recursive: true });
    },
  };
}
type Setup = Awaited<ReturnType<typeof setup>>;

function way(name: string, test: (t: Setup) => Promise<void>) {
  Deno.test(`a private playlist stays private: ${name}`, async () => {
    const t = await setup();
    try {
      await test(t);
    } finally {
      await t.close();
    }
  });
}
/** Somebody else's playlist is as unknown as one which does not exist. */
async function unknown(t: Setup, path: (id: string) => string) {
  const answers: unknown[] = [];
  assertEquals(
    await t.leaks(async () => {
      for (const id of [t.secret.id, crypto.randomUUID()]) {
        const response = await t.get(path(id));
        answers.push([response.status, await response.text()]);
      }
    }),
    [],
  );
  assertEquals(answers[0], answers[1]);
  assertEquals((answers[0] as unknown[])[0], 404);
  const allowed = await t.get(path(t.open.id));
  assertEquals(allowed.status, 200);
  await allowed.body?.cancel();
}

way('the list', async (t) => {
  assertEquals(
    await t.leaks(async () => {
      const { playlists, total } = await (await t.get('/playlists')).json();
      assertEquals([playlists.map((row: { id: string }) => row.id), total], [
        [t.open.id],
        1,
      ]);
      assertEquals(playlists[0].artwork === null, false);
    }),
    [],
  );
});
way('the sidebar, which reads page by page', async (t) => {
  assertEquals(
    await t.leaks(async () => {
      for (const [offset, count] of [[0, 1], [1, 0]]) {
        const { playlists, total } =
          await (await t.get(`/playlists?limit=1&offset=${offset}`)).json();
        assertEquals([playlists.length, total], [count, 1]);
      }
    }),
    [],
  );
});
way('the playlists with a song', async (t) => {
  assertEquals(
    await t.leaks(async () => {
      const response = await t.get(`/songs/${t.both.id}/playlists`);
      const { playlists, total } = await response.json();
      assertEquals([playlists.map((row: { id: string }) => row.id), total], [
        [t.open.id],
        1,
      ]);
    }),
    [],
  );
});
way('the playlist itself', async (t) => {
  await unknown(t, (id) => `/playlists/${id}`);
});
way('its songs', async (t) => {
  await unknown(t, (id) => `/playlists/${id}/songs`);
});
way('its file', async (t) => {
  await unknown(t, (id) => `/playlists/${id}/m3u`);
});
way('its picture', async (t) => {
  await unknown(t, (id) => `/artwork/playlist:${id}`);
});
way('its picture for other apps', async (t) => {
  // OpenSubsonic apps ask with this prefix.
  assertEquals(
    await t.leaks(async () => {
      assertEquals(
        await t.artwork.get(`pl-${t.secret.id}`, { username: 'alice' }),
        { kind: 'unknown' },
      );
    }),
    [],
  );
});
way('the search', async (t) => {
  assertEquals(
    await t.leaks(async () => {
      const found = await (await t.get('/search?query=Unspoken')).text();
      assertEquals(found.includes(t.secret.id), false);
      assertEquals(found.includes('Unspoken'), false);
    }),
    [],
  );
});
way('the source of a player', async (t) => {
  const add = (id: string) => t.expand({ kind: 'playlist', id }, 'alice', 100);
  assertEquals(
    await t.leaks(() => assertRejects(() => add(t.secret.id))),
    [],
  );
  assertEquals((await add(t.open.id)).length, 1);
});
