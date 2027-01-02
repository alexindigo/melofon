// A stop says nothing about a picture: what is stored after it was either there
// before, or is what an undisturbed run stores.
import { assert, assertEquals } from '@std/assert';
import { setTimeout as delay } from 'node:timers/promises';
import { type ArtworkRef, createArtwork } from '../src/artwork.ts';
import { createArtworkBackground } from '../src/artwork/background.ts';
import { createLibraries } from '../src/libraries.ts';
import {
  setLibraries,
  startLibraryCalls,
  stopLibraryCalls,
} from '../src/library-files.ts';
import { createLibrary } from '../src/library.ts';
import { createLookupRunner } from '../src/lookups/runner.ts';
import { createNotify } from '../src/notify.ts';
import { createPlaylists } from '../src/playlists.ts';
import { scanLibrary } from '../src/scan.ts';
import { createState } from '../src/state.ts';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { picture } from './helpers/artwork-library.ts';
import { diskCalls } from './helpers/disk-calls.ts';
import {
  lookupManifest,
  lookupPlugin,
  settledLookups,
} from './helpers/lookup.ts';
import { pictured } from './helpers/pictured.ts';
import { librariesAt } from './helpers/library-files.ts';

/** Every stored row about pictures, without what differs in each run. */
const TABLES = {
  sources: 'SELECT * FROM artwork_sources',
  previews: 'SELECT * FROM artwork_previews',
  looks: 'SELECT kind, id, not_before, library FROM artwork_looks',
  files: 'SELECT * FROM catalog_pictures',
  asked: `SELECT entity_type, entity_id, plugin FROM lookup_looks`,
  jobs: 'SELECT plugin, entity_type, entity_id, mode FROM lookup_jobs',
};

async function household() {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'stop-pictures-' }),
  );
  const music = `${dir}/music`, data = `${dir}/data`;
  for (const [n, name] of ['A', 'B', 'C', 'D', 'E'].entries()) {
    const album = `${music}/${name}/Album ${name}`;
    // One with a picture in its song, three with a file, one without any.
    await pictured(`${album}/song.mp3`, n === 0 ? picture(1) : undefined, {
      TIT2: `Song ${name}`,
      TPE1: name,
      TPE2: name,
      TALB: `Album ${name}`,
    });
    if (n > 0 && n < 4) {
      await Deno.writeFile(`${album}/cover.png`, picture(n + 1));
    }
  }
  await Deno.writeFile(`${music}/B/artist.png`, picture(9));
  const written = Date.now();
  await lookupPlugin(
    `${dir}/lookups`,
    `export default { cover() { return { candidates: [] }; }, photo() { return { candidates: [] }; } };`,
    'fixture',
    lookupManifest({
      capabilities: [
        {
          id: 'cover',
          accepts: 'album',
          provides: ['album.image.front'],
          requires: [],
        },
        {
          id: 'photo',
          accepts: 'artist',
          provides: ['artist.image.primary'],
          requires: [],
        },
      ],
    }),
  );
  async function open() {
    const store = await openStore(data), notify = createNotify();
    const state = createState(store, undefined, notify);
    const playlists = createPlaylists(store, notify);
    const artwork = createArtwork(
      createLibrary(store, undefined, { dataDir: data, state }),
      { state, dataDir: data, playlists, facts: store.artwork },
    );
    const rows = async () =>
      Object.fromEntries(
        await Promise.all(
          Object.entries(TABLES).map(async ([name, sql]) =>
            [
              name,
              (await rawSql(store).all(sql)).map((row) => JSON.stringify(row))
                .sort(),
            ] as const
          ),
        ),
      );
    return { dir, data, store, notify, state, playlists, artwork, rows };
  }
  const first = await open();
  await first.store.users.seedFirst(crypto.randomUUID(), 'admin', 'x');
  await createLibraries(first.store).add('Music', music);
  first.state.declare('lookups.plugin.fixture.hosts', {
    type: 'string',
    default: '',
  });
  await first.state.set(
    'lookups.plugin.fixture.hosts',
    'fixture.test,*.images.test',
  );
  await scanLibrary(first.store);
  const songs = await first.store.catalog.scanFilesSnapshot();
  const { id } = await first.playlists.create(
    'admin',
    'List',
    songs.map((song) => song.id),
  );
  const artists = await rawSql(first.store).all<{ id: string }>(
    `SELECT DISTINCT album_artist_id AS id FROM albums ORDER BY id`,
  );
  assertEquals(artists.length, 5);
  const refs: ArtworkRef[] = [
    ...songs.map((song) => ({ kind: 'song' as const, id: song.id })),
    ...songs.map((song) => ({ kind: 'album' as const, id: song.albumId! })),
    ...artists.map(({ id }) => ({ kind: 'artist' as const, id })),
    { kind: 'playlist', id },
  ];
  await first.artwork.close();
  await first.store.close();
  // A picture which changed less than a second ago is looked at again. Every run
  // has to make the same calls, so none begins before that is over.
  await delay(Math.max(0, written + 1000 - Date.now()));
  const copy = async (from: string, to: string) =>
    await new Deno.Command('cp', { args: ['-a', from, to] }).output();
  await copy(data, `${dir}/fresh`);
  return {
    music,
    refs,
    open,
    async again() {
      await Deno.remove(data, { recursive: true });
      await copy(`${dir}/fresh`, data);
      setLibraries(librariesAt(music));
      startLibraryCalls();
    },
    async close() {
      setLibraries([]);
      startLibraryCalls();
      await Deno.remove(dir, { recursive: true });
    },
  };
}
/** An item which has yet to be looked at, and not because of a failure. */
const stillToDo = (table: string, row: string) =>
  table === 'asked' ||
  table === 'looks' && row.endsWith('"not_before":null,"library":null}');

type Opened = Awaited<
  ReturnType<Awaited<ReturnType<typeof household>>['open']>
>;

/** Each begins its work, and gives when that is done and how it is closed. */
const WORK: Record<
  string,
  (
    server: Opened,
    refs: ArtworkRef[],
  ) => Promise<{ done: Promise<unknown>; close(): Promise<void> }>
> = {
  'a page of pictures': ({ artwork }, refs) =>
    Promise.resolve({
      done: artwork.describePage(refs, { username: 'admin' }),
      close: () => Promise.resolve(),
    }),
  'the collage of a playlist': ({ artwork }, refs) =>
    Promise.resolve({
      done: artwork.get(refs.at(-1)!, { username: 'admin' }),
      close: () => Promise.resolve(),
    }),
  'the background of the pictures': (server) => {
    const background = createArtworkBackground(server);
    return Promise.resolve({
      done: background.idle(),
      close: () => background.close(),
    });
  },
  'the lookups': async ({ dir, data, store, state, notify }) => {
    const runner = await createLookupRunner({
      store,
      state,
      notify,
      dataDir: data,
      builtin: `${dir}/lookups`,
    });
    return {
      done: settledLookups(runner, store, 'fixture'),
      close: () => runner.close(),
    };
  },
};

for (const [what, work] of Object.entries(WORK)) {
  // It reads the same files as a page, several times.
  const every = what === 'the background of the pictures' ? 7 : 1;
  Deno.test(`a stop during ${what} stores nothing that is not so`, async () => {
    const home = await household();
    let disk: ReturnType<typeof diskCalls> | undefined;
    /** One server from its start until its work is done, or `stop`. */
    async function run(
      stop?: (work: Promise<unknown>) => Promise<void>,
    ) {
      const server = await home.open();
      const { done, close } = await work(server, home.refs);
      // Only a stop may end the work with a failure.
      const failure = await (stop ? stop(done) : done)
        .then(() => null, (error) => ({ error }));
      const closing = close();
      if (stop) stopLibraryCalls();
      await closing;
      await server.artwork.close();
      const rows = await server.rows();
      await server.store.close();
      if (failure) throw failure.error;
      return rows;
    }
    try {
      await home.again();
      const server = await home.open(), before = await server.rows();
      await server.artwork.close();
      await server.store.close();
      disk = diskCalls(home.music);
      const complete = await run();
      disk.restore();
      const { calls } = disk;
      assert(calls.length >= 20);
      if (what === 'a page of pictures') {
        // The fixture has one picture of an artist, and each of its steps is held.
        const names = calls.map(({ name }) => name);
        assert(names.some((name) => /^open .*artist\.png$/.test(name)));
      }
      for (let held = 0; held < calls.length; held += every) {
        const at = `held: ${calls[held].name} (${held + 1} of ${calls.length})`;
        await home.again();
        disk = diskCalls(home.music, held);
        const stopped = await run(disk.reachedBy);
        disk.restore();
        for (const [table, rows] of Object.entries(stopped)) {
          const right = new Set([...before[table], ...complete[table]]);
          assertEquals(
            rows.filter((row) => !right.has(row) && !stillToDo(table, row)),
            [],
            `${table}, ${at}`,
          );
        }
        disk.answer();
        startLibraryCalls();
        assertEquals(await run(), complete, `the next start, ${at}`);
      }
    } finally {
      disk?.restore();
      await home.close();
    }
  });
}
