import { createSocket } from 'node:dgram';
import { assert, assertEquals } from '@std/assert';
import { startServer } from '../../src/server.ts';
import { createLibraries } from '../../src/libraries.ts';
import { createLibrary } from '../../src/library.ts';
import { createNotify } from '../../src/notify.ts';
import { createNowPlaying } from '../../src/nowplaying.ts';
import { createPersistence } from '../../src/persistence.ts';
import { createPlaybackReports } from '../../src/playback-reports.ts';
import { createOutputs } from '../../src/player.ts';
import { createPlayers } from '../../src/players.ts';
import { scanLibrary } from '../../src/scan.ts';
import { openStore, type Store } from '../../src/store/index.ts';
import { reservePorts } from '../helpers/ports.ts';

/** A library, and a player that was playing on a speaker at this address. */
async function seed(dir: string) {
  const store = await openStore(dir);
  await createLibraries(store).add(
    'Music',
    await Deno.realPath('tests/fixtures/library'),
  );
  await scanLibrary(store);
  const notify = createNotify();
  const persistence = createPersistence(store);
  const outputs = createOutputs({ notify, persistence });
  await outputs.ready();
  outputs.register({
    id: 'speaker',
    name: 'Speaker',
    type: 'AirPlay',
    host: '127.0.0.1',
    port: 7000,
    selected: true,
    playerId: 1,
    volume: 50,
  });
  await outputs.adopt('speaker');
  const library = createLibrary(store);
  const nowPlaying = createNowPlaying(store);
  const reports = createPlaybackReports({
    nowPlaying,
    library,
    notify,
    serverRows: () => players.serverRows(),
  });
  const players = await createPlayers({
    store,
    persistence,
    outputs,
    reports,
    notify,
    maxResumeAgeMs: 300_000,
    playback: {
      nowPlaying,
      library,
      cfg: {},
      resolveQueueReference: () => Promise.resolve(null),
    },
  });
  const songs = await library.listSongs({ offset: 0, size: 2 });
  await players.get(1).queueAdd(songs, { play: true });
  await players.close();
  await reports.close();
  await persistence.close();
  const saved = await playback(store);
  assertEquals(saved.state?.state, 'play');
  await store.close();
  return saved;
}
async function playback(store: Store) {
  return {
    queue: await store.playback.loadQueue(1),
    state: await store.playback.loadPlayerState(1),
  };
}

for (const held of ['scan', 'restore'] as const) {
  Deno.test(`SIGTERM ends a startup that waits for its ${held}`, async () => {
    const dir = await Deno.makeTempDir({ prefix: 'startup-stop-' });
    const saved = await seed(dir);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const exited = Promise.withResolvers<number>();
    // Hears the lookup of the speaker, and never answers it.
    const speaker = createSocket('udp4');
    if (held === 'restore') speaker.once('message', () => entered.resolve());
    await new Promise<void>((resolve) =>
      speaker.bind(5353, '127.0.0.1', resolve)
    );
    const signalled = Promise.withResolvers<void>();
    const onSignal = () => signalled.resolve();
    Deno.addSignalListener('SIGTERM', onSignal);
    using ports = reservePorts(3);
    const [port, own, ws] = ports.ports;
    const acquired: string[] = [];
    ports.release();
    const starting = startServer({
      exit: (code) => exited.resolve(code),
      acquired: (name) => acquired.push(name),
      env: {
        MELOFON_DATA: dir,
        MELOFON_SECRET: 'startup-stop-secret',
        MELOFON_USER: 'admin',
        MELOFON_PASSWORD: 'startup-stop-password',
        MELOFON_LISTEN: `0.0.0.0:${port}`,
        MELOFON_LISTEN_owntone: `${own},${ws}`,
        MELOFON_AIRPLAY_MDNS: 'off',
      },
      async openStore(...args) {
        const store = await openStore(...args);
        if (held === 'scan') {
          const replace = store.catalog.replaceCatalog;
          store.catalog.replaceCatalog = async (...args) => {
            entered.resolve();
            await release.promise;
            return replace(...args);
          };
        }
        return store;
      },
    });
    const ended = starting.then(() => 'started', () => 'interrupted');
    try {
      await entered.promise;
      Deno.kill(Deno.pid, 'SIGTERM');
      // The catalog write in progress finishes once the server has been told.
      await signalled.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      release.resolve();
      assertEquals(await exited.promise, 0);
      assertEquals(await ended, 'interrupted');
      // Nothing more was acquired after the owner that was waiting.
      assertEquals(acquired.at(-1), held === 'scan' ? 'lookups' : 'discovery');
      const reopened = await openStore(dir);
      try {
        assertEquals(await playback(reopened), saved);
        assert((await reopened.catalog.scanFilesSnapshot()).length > 0);
      } finally {
        await reopened.close();
      }
    } finally {
      release.resolve();
      await ended;
      Deno.removeSignalListener('SIGTERM', onSignal);
      speaker.close();
      await Deno.remove(dir, { recursive: true });
    }
  });
}
