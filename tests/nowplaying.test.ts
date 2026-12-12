// tests/nowplaying.test.ts — M3 amendment: real getNowPlaying. scrobble
// submission=false replaces the (user, client) now_playing row and never
// appends listens; submission=true appends listens and never touches
// now-playing. Entries are server-wide, newest first, Navidrome-shaped
// (username, minutesAgo, playerId, playerName).
import { assert, assertEquals } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import { openStore, type Store } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { seedFirstUser } from '../src/users.ts';
import { scanLibrary } from '../src/scan.ts';
import { createLibraries } from '../src/libraries.ts';
import { createUserService } from '../src/user.ts';
import { createAnnotation } from '../src/annotation.ts';
import { createLibrary } from '../src/library.ts';
import { createListens } from '../src/listens.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import { createPlayer } from '../src/player.ts';
import { createPlayback } from '../src/playback.ts';
import { createNotify } from '../src/notify.ts';
import { loadLayers } from '../src/layers.ts';
import { createState } from '../src/state.ts';
import { facade } from '../src/facade.ts';
import { restored } from './helpers/prepared.ts';

const AUTH = 'u=admin&p=test&v=1.16.1&c=melofon-test';

function config(dir: string) {
  return {
    listen: undefined,
    dataDir: dir,
    user: 'admin',
    password: 'test',
    secret: 's3cret',
    version: '0.0.0-test',
  };
}

async function setup() {
  const dir = await restored('nowplaying', async (dir) => {
    const store = await openStore(dir);
    try {
      await seedFirstUser(store, config(dir));
      const libraries = createLibraries(store);
      await libraries.add(
        'Music',
        await Deno.realPath('tests/fixtures/library'),
      );
      await scanLibrary(store);
    } finally {
      await store.close();
    }
  }, 'melofon-np-');
  const store = await openStore(dir);
  const db = store;
  const cfg = config(dir);
  const libraries = createLibraries(store);
  const library = createLibrary(store);
  const notify = createNotify();
  const player = createPlayer();
  const nowPlaying = createNowPlaying(store);
  const bag = {
    state: createState(store),
    cfg,
    libraries,
    user: createUserService(store, cfg),
    library,
    annotation: createAnnotation(store),
    listens: createListens(store),
    nowPlaying,
    player,
    playback: createPlayback({ player, nowPlaying, library, cfg }),
    notify,
  };
  const core = await pathfinder({ roots: ['core/'], app: { store, cfg } });
  const app = facade(core, await loadLayers({ app: bag }));
  const songIds = (await rawSql(db).all(
    'SELECT id, title FROM files ORDER BY album_id, track',
  )) as { id: string; title: string }[];
  return {
    db,
    app,
    songIds,
    close: async () => {
      await db.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

type Envelope = Record<string, unknown> & { status: string };

async function get(
  app: (req: Request) => Promise<Response>,
  op: string,
  extra = '',
  auth = AUTH,
): Promise<Envelope> {
  const res = await app(
    new Request(`http://x/rest/${op}?${auth}&f=json${extra}`),
  );
  assertEquals(res.status, 200);
  const body = await res.json();
  return (body as Record<string, Envelope>)['subsonic-response'];
}

async function listensCount(db: Store): Promise<number> {
  const rows = (await rawSql(db).all(
    'SELECT count(*) AS n FROM listens',
  )) as { n: bigint }[];
  return Number(rows[0].n);
}

Deno.test('now-playing projects a report committed during the read to the post-read clock', async () => {
  const { db, songIds, close } = await setup();
  let clock = 1_000;
  const now = () => clock;
  const writer = createNowPlaying(db, { now });
  const reader = createNowPlaying({
    ...db,
    nowPlaying: {
      ...db.nowPlaying,
      async list(expiry) {
        clock = 2_000;
        await writer.set('admin', 'Phone', songIds[0].id, 'stream', 500, 5_000);
        const rows = await db.nowPlaying.list(expiry);
        clock = 3_000;
        return rows;
      },
    },
  }, { now });
  try {
    assertEquals(
      (await reader.list()).map((
        { reportedAtMs, positionAtMs, positionMs },
      ) => [reportedAtMs, positionAtMs, positionMs]),
      [[2_000, 3_000, 1_500]],
    );
  } finally {
    await close();
  }
});

Deno.test('scrobble submission=false lists the song in getNowPlaying', async () => {
  const { app, db, songIds, close } = await setup();
  try {
    await get(app, 'scrobble', `&id=${songIds[0].id}&submission=false`);
    const body = await get(app, 'getNowPlaying');
    const entries = (body.nowPlaying as { entry: Record<string, unknown>[] })
      .entry;
    assertEquals(entries.length, 1);
    assertEquals(entries[0].title, songIds[0].title);
    assertEquals(entries[0].username, 'admin');
    assertEquals(entries[0].playerName, 'melofon-test');
    assertEquals(entries[0].playerId, 1);
    assertEquals(entries[0].minutesAgo, 0);
    // The amendment: now-playing never appends listens.
    assertEquals(await listensCount(db), 0);
  } finally {
    await close();
  }
});

Deno.test('a new play replaces the same client row; other clients keep theirs', async () => {
  const { app, songIds, close } = await setup();
  try {
    await get(app, 'scrobble', `&id=${songIds[0].id}&submission=false`);
    await get(app, 'scrobble', `&id=${songIds[1].id}&submission=false`);
    let body = await get(app, 'getNowPlaying');
    let entries = (body.nowPlaying as { entry: Record<string, unknown>[] })
      .entry;
    assertEquals(entries.length, 1);
    assertEquals(entries[0].title, songIds[1].title);

    const otherClient = 'u=admin&p=test&v=1.16.1&c=other-client';
    await get(
      app,
      'scrobble',
      `&id=${songIds[0].id}&submission=false`,
      otherClient,
    );
    body = await get(app, 'getNowPlaying');
    entries = (body.nowPlaying as { entry: Record<string, unknown>[] }).entry;
    assertEquals(entries.length, 2);
    assertEquals(
      entries.map((e) => e.playerName).sort(),
      ['melofon-test', 'other-client'],
    );
  } finally {
    await close();
  }
});

Deno.test('submission=true appends listens and leaves now-playing alone', async () => {
  const { app, db, songIds, close } = await setup();
  try {
    await get(app, 'scrobble', `&id=${songIds[0].id}&submission=false`);
    await get(app, 'scrobble', `&id=${songIds[1].id}&submission=true`);
    assertEquals(await listensCount(db), 1);
    const body = await get(app, 'getNowPlaying');
    const entries = (body.nowPlaying as { entry: Record<string, unknown>[] })
      .entry;
    assertEquals(entries.length, 1);
    assertEquals(entries[0].title, songIds[0].title);
  } finally {
    await close();
  }
});

Deno.test('getNowPlaying renders entries as XML', async () => {
  const { app, songIds, close } = await setup();
  try {
    await get(app, 'scrobble', `&id=${songIds[0].id}&submission=false`);
    const res = await app(
      new Request(`http://x/rest/getNowPlaying?${AUTH}`),
    );
    const xml = await res.text();
    assert(xml.includes('<nowPlaying>'));
    assert(xml.includes('username="admin"'));
    assert(xml.includes('minutesAgo="0"'));
    assert(xml.includes('playerName="melofon-test"'));
  } finally {
    await close();
  }
});

Deno.test('playback.reportPlaying emits nowPlaying; a failed report emits nothing', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-np-emit-' });
  const store = await openStore(dir);
  const db = store;
  try {
    const cfg = {
      listen: undefined,
      dataDir: dir,
      user: 'admin',
      password: 'test',
      secret: 's3cret',
      version: '0.0.0-test',
    };
    await seedFirstUser(store, cfg);
    const events: string[][] = [];
    const notify = createNotify();
    notify.subscribe((types) => events.push(types));
    const playback = createPlayback({
      player: createPlayer(),
      nowPlaying: createNowPlaying(store),
      library: createLibrary(store),
      cfg,
      notify,
    });

    await playback.reportPlaying({
      username: 'admin',
      client: 'narjo',
      trackId: 'some-track-id',
      streamId: 'stream-1',
    });
    assertEquals(events, [['nowPlaying']]);

    // A failed report (unknown user) emits nothing.
    await playback.reportPlaying({
      username: 'ghost',
      client: 'narjo',
      trackId: 'some-track-id',
      streamId: 'stream-2',
    }).catch(() => {});
    assertEquals(events, [['nowPlaying']]);
  } finally {
    await db.close();
    await Deno.remove(dir, { recursive: true });
  }
});
