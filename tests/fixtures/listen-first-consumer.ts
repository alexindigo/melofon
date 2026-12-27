import { assert, assertEquals, assertRejects } from '@std/assert';
import { startServer } from '../../src/server.ts';
import { scanLibrary } from '../../src/scan.ts';
import { openStore, type Store } from '../../src/store/index.ts';
import { reservePorts } from '../helpers/ports.ts';
import { tagged } from '../helpers/tagged.ts';

const PASSWORD = 'listen-first-password';
const AUTH = `u=admin&p=${PASSWORD}&v=1.16.1&c=listen-first&f=json`;

const song = (path: string, title: string) =>
  tagged(path, { TIT2: title, TPE1: 'Artist', TALB: 'Album' });

async function until(ready: () => Promise<boolean>) {
  while (!await ready()) await new Promise((done) => setTimeout(done, 10));
}

/** A server whose scan stops at the given step until it is released. */
async function start(
  dir: string,
  options: { step?: 'reading' | 'publishing'; admin?: boolean } = {},
) {
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  const scanning = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<number>();
  const hold = async () => {
    scanning.resolve();
    await release.promise;
  };
  let store!: Store;
  ports.release();
  const server = await startServer({
    exit: (code) => exited.resolve(code),
    env: {
      MELOFON_DATA: `${dir}/data`,
      MELOFON_SECRET: 'listen-first-secret',
      ...(options.admin === false
        ? {}
        : { MELOFON_USER: 'admin', MELOFON_PASSWORD: PASSWORD }),
      MELOFON_LISTEN: `0.0.0.0:${port}`,
      MELOFON_LISTEN_owntone: `${own},${ws}`,
      MELOFON_AIRPLAY_MDNS: 'off',
    },
    async openStore(...args) {
      store = await openStore(...args);
      const { catalog } = store;
      const { identitySnapshot, replaceCatalog } = catalog;
      catalog.identitySnapshot = async () => {
        if (options.step === 'reading') await hold();
        return await identitySnapshot();
      };
      catalog.replaceCatalog = async (...args) => {
        if (options.step === 'publishing') await hold();
        return await replaceCatalog(...args);
      };
      return store;
    },
  });
  const origin = `http://melofon.home:${port}`;
  let headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Origin: origin,
  };
  const get = (path: string) => fetch(`${origin}${path}`, { headers });
  const json = async (path: string) => {
    const response = await get(path);
    assertEquals(response.status, 200, path);
    return await response.json();
  };
  return {
    origin,
    server,
    store,
    get,
    json,
    scanning: scanning.promise,
    release: release.resolve,
    exited: exited.promise,
    async send(method: string, path: string, body: unknown) {
      const response = await fetch(`${origin}/api/v1${path}`, {
        method,
        headers,
        body: JSON.stringify(body),
      });
      const text = await response.text();
      assert(response.ok, `${method} ${path}: ${response.status} ${text}`);
      return JSON.parse(text);
    },
    async signIn() {
      const response = await fetch(`${origin}/api/v1/session`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          username: 'admin',
          password: PASSWORD,
          use: 'bearer',
          deviceName: 'Listen first',
        }),
      });
      assertEquals(response.status, 201);
      const { key } = await response.json();
      headers = { ...headers, Authorization: `Bearer ${key}` };
    },
    titles: async () =>
      (await json('/api/v1/songs')).songs
        .map((song: { title: string }) => song.title).sort(),
    scan: async () => (await json('/api/v1/admin/scans/current')).scan,
    owntone: async () =>
      await (await fetch(`http://melofon.home:${own}/api/library`)).json(),
    indexes: async (since = 0) =>
      (await json(`/rest/getIndexes?${AUTH}&ifModifiedSince=${since}`))[
        'subsonic-response'
      ].indexes,
    async stop() {
      release.resolve();
      await server.shutdown();
    },
  };
}

async function household(scanned: boolean) {
  const dir = await Deno.realPath(
    await Deno.makeTempDir({ prefix: 'listen-first-' }),
  );
  await Deno.mkdir(`${dir}/data`);
  await Deno.mkdir(`${dir}/music/Album`, { recursive: true });
  for (const name of ['One', 'Two', 'Three']) {
    await song(`${dir}/music/Album/${name}.mp3`, name);
  }
  const store = await openStore(`${dir}/data`);
  await store.catalog.addLibrary({
    id: 'music',
    name: 'Music',
    path: `${dir}/music`,
  });
  if (scanned) await scanLibrary(store);
  await store.close();
  return dir;
}

Deno.test('a server answers with the songs it knows while its first scan is held', async () => {
  const dir = await household(true);
  await song(`${dir}/music/Album/Four.mp3`, 'Four');
  const server = await start(dir, { step: 'publishing' });
  try {
    await server.scanning;
    await server.signIn();
    assertEquals(await server.titles(), ['One', 'Three', 'Two']);
    const { songs } = await server.json('/api/v1/songs');
    const played = await server.get(`/api/v1/songs/${songs[0].id}/stream`);
    assertEquals(played.status, 200);
    assert((await played.bytes()).length > 0);

    // Everyone who shows a scan shows this one, with the last result known.
    const scan = await server.scan();
    assertEquals([scan.isScanning, scan.mode, scan.count], [true, 'full', 3]);
    assert(scan.lastScanEndedAtMs < scan.startedAtMs);
    const { server: status } = await server.json('/api/v1/server');
    assert(
      status.warnings.some((w: { code: string }) => w.code === 'scanning'),
    );
    const owntone = await server.owntone();
    assertEquals([owntone.updating, owntone.songs], [true, 3]);
    assert(owntone.updated_at);

    // A client which syncs now has to be told later that there is more.
    const early = await server.indexes();
    assert(early.index);
    assertEquals((await server.indexes(early.lastModified)).index, undefined);
    server.release();
    await until(async () => !(await server.scan()).isScanning);
    assertEquals(await server.titles(), ['Four', 'One', 'Three', 'Two']);
    const later = await server.indexes(early.lastModified);
    assert(later.lastModified > early.lastModified);
    assert(later.index);
    assertEquals((await server.scan()).count, 4);
  } finally {
    await server.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a song whose file went away before the start fails like one that goes away later', async () => {
  const dir = await household(true);
  await Deno.remove(`${dir}/music/Album/One.mp3`);
  const server = await start(dir, { step: 'publishing' });
  try {
    await server.scanning;
    await server.signIn();
    const { songs } = await server.json('/api/v1/songs');
    const play = async (title: string) => {
      const { id } = songs.find((song: { title: string }) =>
        song.title === title
      );
      const native = await server.get(`/api/v1/songs/${id}/stream`);
      const subsonic = await server.get(`/rest/stream?${AUTH}&id=${id}`);
      return [
        native.status,
        await native.text(),
        subsonic.status,
        await subsonic.text(),
      ];
    };
    const before = await play('One');
    await Deno.remove(`${dir}/music/Album/Two.mp3`);
    assertEquals(before, await play('Two'));
    assert(before[0] !== 200, `the file is missing: ${before}`);
    server.release();
    await until(async () => !(await server.scan()).isScanning);
    assertEquals(await server.titles(), ['Three', 'Two']);
  } finally {
    await server.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a library which was never scanned: the app answers and shows the scan', async () => {
  const dir = await household(false);
  const server = await start(dir, { step: 'publishing' });
  try {
    await server.scanning;
    const page = await fetch(server.origin, {
      headers: { Accept: 'text/html' },
    });
    assertEquals(page.status, 200);
    await page.body?.cancel();
    await server.signIn();
    assertEquals(await server.titles(), []);
    const scan = await server.scan();
    assertEquals([scan.isScanning, scan.filesSeen, scan.count], [true, 3, 0]);
    assertEquals(scan.lastScanEndedAtMs, null);
    server.release();
    await until(async () => !(await server.scan()).isScanning);
    assertEquals(await server.titles(), ['One', 'Three', 'Two']);
  } finally {
    await server.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a new install shows its setup page while the empty scan is held', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'listen-first-' });
  const server = await start(dir, { step: 'publishing', admin: false });
  try {
    await server.scanning;
    const page = await fetch(server.origin, {
      headers: { Accept: 'text/html' },
    });
    assertEquals([page.status, new URL(page.url).pathname], [200, '/setup']);
    assert((await page.text()).includes('<form'));
  } finally {
    await server.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

async function finishSignalTest(
  server: Pick<
    Awaited<ReturnType<typeof start>>,
    'release' | 'exited' | 'stop'
  >,
) {
  await server.stop();
}

Deno.test('signal-test cleanup requests shutdown even when the test failed before SIGTERM', async () => {
  const calls: string[] = [];
  await finishSignalTest({
    release: () => calls.push('release'),
    stop() {
      calls.push('stop');
      return Promise.resolve();
    },
    get exited() {
      calls.push('wait for exit');
      return Promise.resolve(0);
    },
  });
  assertEquals(calls, ['stop']);
});

for (const step of ['reading', 'publishing'] as const) {
  Deno.test(`an early signal-test failure releases the real ${step} scan and its listener`, async () => {
    const dir = await household(true);
    const server = await start(dir, { step });
    try {
      await server.scanning;
      await assertRejects(
        async () => {
          try {
            throw new Error('forced failure before SIGTERM');
          } finally {
            await finishSignalTest(server);
          }
        },
        Error,
        'forced failure before SIGTERM',
      );
      await assertRejects(() => server.get('/api/v1/server'));
      const store = await openStore(`${dir}/data`);
      try {
        assertEquals((await store.catalog.scanFilesSnapshot()).length, 3);
      } finally {
        await store.close();
      }
    } finally {
      await server.stop();
      await Deno.remove(dir, { recursive: true });
    }
  });
}

for (const step of ['reading', 'publishing'] as const) {
  Deno.test(`SIGTERM cancels a scan which is ${step}, of a server which already answers`, async () => {
    const dir = await household(true);
    await song(`${dir}/music/Album/Four.mp3`, 'Four');
    const signalled = Promise.withResolvers<void>();
    const onSignal = () => signalled.resolve();
    Deno.addSignalListener('SIGTERM', onSignal);
    const server = await start(dir, { step });
    try {
      await server.scanning;
      await server.signIn();
      assertEquals((await server.scan()).isScanning, true);
      Deno.kill(Deno.pid, 'SIGTERM');
      await signalled.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      server.release();
      assertEquals(await server.exited, 0);
      const store = await openStore(`${dir}/data`);
      const files = await store.catalog.scanFilesSnapshot();
      await store.close();
      // The next start scans again; this one published nothing.
      assertEquals(files.map((file) => file.title).sort(), [
        'One',
        'Three',
        'Two',
      ]);
    } finally {
      await finishSignalTest(server);
      Deno.removeSignalListener('SIGTERM', onSignal);
      await Deno.remove(dir, { recursive: true });
    }
  });
}

/** Four songs, of which the catalog knows three: Four was away for one scan, as
 * when its folder is not mounted, and is back before the next start. */
async function awayForOneScan() {
  const dir = await household(true);
  const four = `${dir}/music/Album/Four.mp3`;
  await song(four, 'Four');
  const store = await openStore(`${dir}/data`);
  await scanLibrary(store);
  const songs = new Map(
    (await store.catalog.scanFilesSnapshot()).map((file) => [
      file.title!,
      file.id,
    ]),
  );
  await Deno.rename(four, `${dir}/Four.mp3`);
  await scanLibrary(store);
  await Deno.rename(`${dir}/Four.mp3`, four);
  return { dir, store, songs };
}

Deno.test('a playlist which is edited during the held scan keeps the song it does not show', async () => {
  const { dir, store, songs } = await awayForOneScan();
  await store.close();
  const server = await start(dir, { step: 'publishing' });
  try {
    await server.scanning;
    await server.signIn();
    const ids = (...titles: string[]) => titles.map((t) => songs.get(t)!);
    const named = new Map([...songs].map(([title, id]) => [id, title]));
    const create = async (name: string) =>
      (await server.send('POST', '/playlists', {
        name,
        songIds: ids('One', 'Four', 'Two', 'Three'),
      })).playlist.id;
    const shown = async (id: string) =>
      (await server.json(`/api/v1/playlists/${id}/songs`)).songs
        .map((song: { id: string }) => named.get(song.id));
    const reversed = ids('Three', 'Two', 'One');
    const edits: Record<string, (id: string) => Promise<unknown>> = {
      reorder: (id) =>
        server.send('PATCH', `/playlists/${id}/songs`, { songIds: reversed }),
      replace: (id) =>
        server.send('POST', `/playlists/${id}/songs`, {
          songIds: reversed,
          replace: true,
        }),
      openSubsonic: (id) =>
        server.json(
          `/rest/createPlaylist?${AUTH}&playlistId=${id}` +
            reversed.map((song) => `&songId=${song}`).join(''),
        ),
    };
    const lists = new Map<string, string>();
    for (const [name, edit] of Object.entries(edits)) {
      const id = await create(name);
      lists.set(name, id);
      assertEquals(await shown(id), ['One', 'Two', 'Three'], name);
      await edit(id);
      assertEquals(await shown(id), ['Three', 'Two', 'One'], name);
    }
    server.release();
    await until(async () => !(await server.scan()).isScanning);
    for (const [name, id] of lists) {
      assertEquals(await shown(id), ['Three', 'Two', 'One', 'Four'], name);
    }
  } finally {
    await server.stop();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('a saved queue keeps a song which only the held scan can find again', async () => {
  const { dir, store, songs } = await awayForOneScan();
  await store.playback.saveQueue(1, {
    items: ['One', 'Four', 'Two'].map((title, index) => ({
      id: index + 1,
      reference: { kind: 'song', id: songs.get(title)! },
    })),
    nextId: 4,
    version: 7,
  }, {
    state: 'pause',
    currentIndex: 1,
    positionMs: 400,
    repeat: 'off',
    shuffle: false,
    consume: false,
  });
  await store.close();
  const saved = async () => {
    const store = await openStore(`${dir}/data`);
    const queue = await store.playback.loadQueue(1);
    const state = await store.playback.loadPlayerState(1);
    await store.close();
    return [
      queue.items.map(({ id }) => id),
      state?.currentIndex,
      state?.positionMs,
    ];
  };
  try {
    // A stop before the scan has finished must not lose it either.
    const stopped = await start(dir, { step: 'reading' });
    await stopped.scanning;
    const stopping = stopped.server.shutdown();
    stopped.release();
    await stopping;
    assertEquals(await saved(), [[1, 2, 3], 1, 400]);

    const server = await start(dir, { step: 'publishing' });
    try {
      await server.scanning;
      const playback = server.server.players.get(1);
      const queued = () => playback.queueView().items.map(({ id }) => id);
      assertEquals(queued(), [1, 3]);
      server.release();
      await until(() => Promise.resolve(queued().length === 3));
      assertEquals(queued(), [1, 2, 3]);
      const view = playback.playerView();
      assertEquals([view.state, view.current?.id, view.itemProgressMs], [
        'pause',
        2,
        400,
      ]);
    } finally {
      await server.stop();
    }
    assertEquals(await saved(), [[1, 2, 3], 1, 400]);
  } finally {
    await Deno.remove(dir, { recursive: true });
  }
});
