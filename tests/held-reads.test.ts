// The whole server, while a write is stuck in the one slot of the database.
import { assert, assertEquals, assertRejects } from '@std/assert';
import { startServer } from '../src/server.ts';
import { openStore, type Store } from '../src/store/index.ts';
import { type Engine, engineForTesting } from '../src/store/engine.ts';
import { createNotify } from '../src/notify.ts';
import { createPlaylists } from '../src/playlists.ts';
import { createRadio } from '../src/radio.ts';
import { UserError } from '../src/user-errors.ts';
import { createState } from '../src/state.ts';
import { picture } from './helpers/artwork-library.ts';
import { createTestHttp } from './helpers/http.ts';
import { pictured } from './helpers/pictured.ts';
import { reservePorts } from './helpers/ports.ts';

const PASSWORD = 'held-password';
/** Only for a failure: then it says which requests are still waiting. */
const STUCK_MS = 30000;

/** Somebody is in the slot until the returned function is called. */
function occupy(engine: Engine): () => Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const slot = engine.exclusive(() => promise);
  return () => (resolve(), slot);
}

/** What answered before the slot was free, by name. */
async function whileHeld<T>(
  engine: Engine,
  asks: Record<string, () => Promise<T>>,
): Promise<{ answers: Record<string, T>; waiting: string[] }> {
  const answers: Record<string, T> = {};
  const free = occupy(engine);
  const all = Promise.allSettled(
    Object.entries(asks).map(async ([name, ask]) => {
      answers[name] = await ask();
    }),
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      all,
      new Promise((stuck) => timer = setTimeout(stuck, STUCK_MS)),
    ]);
    const waiting = Object.keys(asks).filter((name) => !(name in answers));
    return { answers: { ...answers }, waiting };
  } finally {
    clearTimeout(timer);
    await free();
    await all;
  }
}

// deno-lint-ignore no-explicit-any
type Body = any;

async function household(
  test: (h: {
    store: Store;
    engine: Engine;
    /** Status and body, as this person. */
    get(path: string, username?: string): Promise<string>;
    json(path: string, username?: string): Promise<Body>;
    /** POST to the native API. */
    send(path: string, body: unknown, username?: string): Promise<Body>;
    rest(method: string, extra?: string, username?: string): string;
  }) => Promise<void>,
) {
  const root = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'melofon-held-reads-' }),
  );
  using reserved = reservePorts(1);
  const [port] = reserved.ports;
  for (const [i, name] of ['Oak', 'Elm'].entries()) {
    const path = `${root}/music/${name}/song.mp3`;
    await pictured(path, undefined, {
      TIT2: `${name} song`,
      TALB: name,
      TPE1: 'Artist',
    });
    await Deno.writeFile(`${root}/music/${name}/cover.png`, picture(i + 3));
  }
  let store!: Store;
  reserved.release();
  const server = await startServer({
    env: {
      MELOFON_DATA: `${root}/data`,
      MELOFON_SECRET: 'held-reads-secret',
      MELOFON_USER: 'admin',
      MELOFON_PASSWORD: PASSWORD,
      MELOFON_LISTEN: `0.0.0.0:${port}`,
      MELOFON_AIRPLAY_MDNS: 'off',
    },
    openStore: async (...args) => store = await openStore(...args),
    exit: () => {},
  });
  const origin = `http://melofon.home:${port}`;
  const http = createTestHttp(origin);
  const keys: Record<string, string> = {};
  const call = (path: string, init: RequestInit = {}, username = 'alice') =>
    http.request(`${origin}${path}`, {
      ...init,
      headers: {
        Origin: origin,
        ...(init.body ? { 'Content-Type': 'application/json' } : {}),
        ...(keys[username] && !path.startsWith('/rest/')
          ? { Authorization: `Bearer ${keys[username]}` }
          : {}),
      },
    });
  const send = async (path: string, body: unknown, username?: string) => {
    const response = await call(
      `/api/v1${path}`,
      { method: 'POST', body: JSON.stringify(body) },
      username,
    );
    const text = await response.text();
    assert(response.ok, `${path}: ${response.status} ${text}`);
    return JSON.parse(text);
  };
  const signIn = async (username: string) => {
    const { key } = await send('/session', {
      username,
      password: PASSWORD,
      use: 'bearer',
      deviceName: 'Test',
    });
    keys[username] = key;
  };
  const get = async (path: string, username?: string) => {
    const response = await call(path, {}, username);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const type = response.headers.get('content-type') ?? '';
    return `${response.status} ${
      /json|text|xml/.test(type)
        ? new TextDecoder().decode(bytes)
        : `${type} of ${bytes.length} bytes`
    }`;
  };
  try {
    await http.ready();
    await signIn('admin');
    for (const username of ['alice', 'bob']) {
      await send('/admin/users', {
        username,
        password: PASSWORD,
        role: 'user',
      }, 'admin');
      await signIn(username);
    }
    await send(
      '/admin/libraries',
      { name: 'M', path: `${root}/music` },
      'admin',
    );
    const json = async (path: string, username?: string) =>
      JSON.parse((await get(path, username)).slice(4));
    await http.until(
      async () => (await json('/api/v1/songs')).total === 2,
      'the scan',
    );
    await test({
      store,
      engine: engineForTesting(store),
      get,
      json,
      send: (path, body, username = 'alice') => send(path, body, username),
      rest: (method, extra = '', username = 'alice') =>
        `/rest/${method}?u=${username}&p=${PASSWORD}&v=1.16.1&c=held&f=json${extra}`,
    });
  } finally {
    await server.shutdown();
    await Deno.remove(root, { recursive: true });
  }
}

Deno.test('while a write is stuck both APIs answer what they answer otherwise', () =>
  household(async ({ store, engine, get, json, rest }) => {
    const { songs } = await json('/api/v1/songs');
    const [song] = songs;
    const ids = songs.map(({ id }: { id: string }) => id);
    const list = (await store.playlists.create('alice', 'Mine', ids)).after;
    const secret = (await store.playlists.create('bob', 'Secret', ids)).after;
    const station = await store.radio.create({
      name: 'Station',
      streamUrl: 'http://radio.test/stream',
      homePageUrl: null,
    });
    const channel = await store.podcasts.add('http://feed.test/rss');
    await store.podcasts.saveFeed(channel.id, {
      title: 'Show',
      description: null,
      imageUrl: null,
      episodes: [{
        guid: 'one',
        title: 'Episode',
        description: null,
        publishDate: null,
        enclosureUrl: 'http://feed.test/one.mp3',
        contentType: 'audio/mpeg',
        enclosureLength: 1,
        duration: 60,
      }],
    }, Date.now());
    const [episode] = await store.podcasts.episodes(channel.id);
    await store.annotations.appendStarEvent('alice', song.id, 'song', 'star');
    await store.bookmarks.set('alice', song.id, 1000);
    await store.state.set('sharing.enabled', 'true');
    const cover = new URL(song.artwork.url, 'http://x');
    cover.searchParams.set('size', '64');

    const paths = [
      ...[
        '/songs',
        '/songs?isStarred=true',
        `/songs/${song.id}`,
        `/songs/${song.id}/lyrics`,
        `/songs/${song.id}/playlists`,
        `/songs/${song.id}/stream`,
        `/songs/${song.id}/download`,
        '/albums',
        `/albums/${song.albumId}`,
        '/artists',
        `/artists/${song.artistId}`,
        `/artists/${song.artistId}/albums`,
        '/genres',
        '/folders',
        '/videos',
        '/statistics',
        '/libraries',
        '/search?query=song',
        '/playlists',
        `/playlists/${list.id}`,
        `/playlists/${list.id}/songs`,
        `/playlists/${list.id}/m3u`,
        `/playlists/${secret.id}`,
        `/playlists/${secret.id}/songs`,
        '/radio-stations',
        `/radio-stations/${station.id}`,
        '/podcasts',
        `/podcasts/${channel.id}`,
        `/podcasts/${channel.id}/episodes`,
        `/podcast-episodes/${episode.id}`,
        '/shares',
        '/players',
        '/me/bookmarks',
        '/me/queue',
        '/me/preferences',
      ].map((path) => `/api/v1${path}`),
      cover.pathname + cover.search,
      `/api/v1/artists/${song.artistId}/info`,
      `/api/v1/artists/${song.artistId}/top-songs`,
      rest('getArtistInfo2', `&id=${song.artistId}`),
      rest('getTopSongs', '&artist=Artist'),
      rest('getMusicFolders'),
      rest('getIndexes'),
      rest('getUser', '&username=alice'),
      rest('getAlbumList2', '&type=alphabeticalByName&musicFolderId=FOLDER'),
      rest('search3', '&query=song&musicFolderId=FOLDER'),
      rest('getSong', `&id=${song.id}`),
      rest('getAlbum', `&id=${song.albumId}`),
      rest('getArtists'),
      rest('getArtist', `&id=${song.artistId}`),
      rest('getGenres'),
      rest('getStarred2'),
      rest('getPlaylists'),
      rest('getPlaylist', `&id=${list.id}`),
      rest('getPlaylist', `&id=${secret.id}`),
      rest('getCoverArt', `&id=${song.albumId}&size=64`),
      rest('getLyricsBySongId', `&id=${song.id}`),
      rest('getInternetRadioStations'),
      rest('getPodcasts'),
      rest('getNewestPodcasts'),
      rest('getBookmarks'),
      rest('getPlayQueue'),
      rest('stream', `&id=${song.id}`),
    ];
    // Numbers are given out once. Later they are only read.
    const { musicFolders } =
      (await json(rest('getMusicFolders')))['subsonic-response'];
    for (const [i, path] of paths.entries()) {
      paths[i] = path.replace('FOLDER', musicFolders.musicFolder[0].id);
    }
    // The first time covers are drawn, and what they are made of is written.
    for (const path of paths) await get(path);
    const calm: Record<string, string> = {};
    for (const path of paths) calm[path] = await get(path);

    const { answers, waiting } = await whileHeld(
      engine,
      Object.fromEntries(paths.map((path) => [path, () => get(path)])),
    );
    assertEquals(waiting, []);
    assertEquals(answers, calm);
    for (const path of paths) {
      const isSecret = path.includes(secret.id);
      assert(
        isSecret
          ? !calm[path].includes('Secret')
          : /^20[06] /.test(calm[path]) &&
            !calm[path].includes('"status":"failed"'),
        `${path}: ${calm[path].slice(0, 300)}`,
      );
    }
    // Its owner does see it.
    const own = await whileHeld(engine, {
      native: () => get(`/api/v1/playlists/${secret.id}`, 'bob'),
      rest: () => get(rest('getPlaylist', `&id=${secret.id}`, 'bob')),
    });
    assertEquals(own.waiting, []);
    for (const answer of Object.values(own.answers)) {
      assert(answer.includes('Secret'), answer);
    }
  }));

Deno.test('songs are added to a queue while a write is stuck, each with a number of its own', () =>
  household(async ({ engine, json, send }) => {
    const { songs } = await json('/api/v1/songs');
    const [player] = (await json('/api/v1/players')).players;
    const path = `/players/${player.id}/queue/items`;
    const references = songs.map(({ id }: { id: string }) => ({
      kind: 'song',
      id,
    }));
    const add = async () =>
      (await send(path, { references })).items.map((
        { entryId }: { entryId: string },
      ) => Number(entryId));
    const first: number[] = await add();
    const { answers, waiting } = await whileHeld(engine, {
      second: add,
      album: async () => {
        const { items } = await send(path, {
          references: [{ kind: 'album', id: songs[0].albumId }],
        });
        return items.map(({ entryId }: { entryId: string }) => Number(entryId));
      },
    });
    assertEquals(waiting, []);
    const given = [...first, ...answers.second, ...answers.album];
    assertEquals(new Set(given).size, 5);
    for (const [a, b] of [first, answers.second]) assertEquals(b, a + 1);
    const queue = await json(`/api/v1/players/${player.id}/queue?view=all`);
    assertEquals(
      new Set(queue.items.map(({ entryId }: Body) => Number(entryId))),
      new Set(given),
    );
  }));

Deno.test('what an event has just announced is found while the next write is stuck', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-held-events-' });
  const store = await openStore(dir);
  const engine = engineForTesting(store);
  try {
    await store.openViews();
    await store.users.seedFirst('admin', 'admin', 'x');
    const notify = createNotify();
    const found: Promise<unknown>[] = [];
    const read: Record<string, (id: string) => Promise<unknown>> = {
      playlists: (id) => store.playlists.summary(id),
      radioStations: (id) => store.radio.get(id),
    };
    notify.subscribe((_names, keys) => {
      for (const [kind, ids] of Object.entries(keys ?? {})) {
        for (const id of ids) {
          const free = occupy(engine);
          found.push(read[kind](id).finally(free));
        }
      }
    });
    const playlist = await createPlaylists(store, notify).create(
      'admin',
      'New',
      [],
    );
    const station = await createRadio(store, {
      state: createState(store),
      notify,
    }).create({ name: 'New', streamUrl: 'http://x.test/', homePageUrl: null });
    assert(!('invalid' in station));
    assertEquals(
      new Set(
        (await Promise.all(found)).map((row) => (row as { id: string }).id),
      ),
      new Set([playlist.id, station.id]),
    );
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('an expired sign-in has no capabilities, though its deletion is stuck', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-held-session-' });
  const store = await openStore(dir);
  try {
    await store.openViews();
    await store.users.seedFirst('admin', 'admin', 'x');
    await store.sessions.create({
      id: 'session',
      userId: 'admin',
      keyHash: 'hash',
      deviceName: 'Test',
      userAgent: 'Test',
      now: 1,
    });
    await store.sessions.replacePlaybackCapabilities('admin', 'session', '{}');
    const ask = () => store.sessions.playbackCapabilities('admin', 'session');
    const free = occupy(engineForTesting(store));
    try {
      assertEquals(await ask(), '{}');
      const { auth } = await store.sessions.authenticate('hash', 1000, 10, 1);
      assertEquals(auth, null);
      await assertRejects(ask, UserError, 'not_found');
    } finally {
      await free();
    }
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
