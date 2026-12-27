import { assertEquals } from '@std/assert';
import { startServer } from '../../src/server.ts';
import { createLibraries } from '../../src/libraries.ts';
import { scanLibrary } from '../../src/scan.ts';
import { openStore } from '../../src/store/index.ts';
import { reservePorts } from '../helpers/ports.ts';

const PASSWORD = 'shutdown-saves-password';

Deno.test('a stop keeps the changes whose save is still in progress', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'shutdown-saves-' });
  const seeded = await openStore(dir);
  await createLibraries(seeded).add(
    'Music',
    await Deno.realPath('tests/fixtures/library'),
  );
  await scanLibrary(seeded);
  await seeded.close();
  using ports = reservePorts(3);
  const [port, own, ws] = ports.ports;
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let armed = false, storeClosing = false;
  ports.release();
  const server = await startServer({
    exit() {},
    env: {
      MELOFON_DATA: dir,
      MELOFON_SECRET: 'shutdown-saves-secret',
      MELOFON_USER: 'admin',
      MELOFON_PASSWORD: PASSWORD,
      MELOFON_LISTEN: `0.0.0.0:${port}`,
      MELOFON_LISTEN_owntone: `${own},${ws}`,
      MELOFON_AIRPLAY_MDNS: 'off',
    },
    async openStore(...args) {
      const store = await openStore(...args);
      const save = store.players.saveChanges;
      store.players.saveChanges = async (changes) => {
        if (armed) {
          entered.resolve();
          await release.promise;
        }
        assertEquals(storeClosing, false, 'no save after the store closes');
        await save(changes);
      };
      const close = store.close;
      store.close = () => {
        storeClosing = true;
        return close();
      };
      return store;
    },
  });
  const origin = `http://melofon.home:${port}`;
  const owntone = `http://melofon.home:${own}/api`;
  let requests: Promise<unknown>[] = [];
  try {
    const login = await fetch(`${origin}/api/v1/session`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin },
      body: JSON.stringify({
        username: 'admin',
        password: PASSWORD,
        use: 'bearer',
        deviceName: 'Saves shutdown',
      }),
    });
    assertEquals(login.status, 201);
    const { key } = await login.json();
    const albums = await (await fetch(`${owntone}/library/albums`)).json();
    armed = true;
    const dropped = (request: Promise<Response>) =>
      request.then((response) => response.body?.cancel()).catch(() => {});
    requests = [
      dropped(fetch(`${origin}/api/v1/players/1`, {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({ name: 'Den' }),
      })),
      dropped(fetch(
        `${owntone}/queue/items/add?uris=${
          encodeURIComponent(albums.items[0].uri)
        }`,
        { method: 'POST' },
      )),
    ];
    await entered.promise;
    const player = server.players.get(1);
    while (
      server.players.list()[0].name !== 'Den' ||
      !player.queueView().items.length
    ) await new Promise((resolve) => setTimeout(resolve, 5));
    const queued = player.queueView().items.length;
    const closing = server.shutdown();
    // The drop of its connections shows that the stop has begun.
    await requests[0];
    assertEquals(storeClosing, false);
    release.resolve();
    await closing;
    assertEquals(storeClosing, true);
    const reopened = await openStore(dir);
    try {
      assertEquals((await reopened.players.list())[0].name, 'Den');
      const saved = await reopened.playback.loadQueue(1);
      assertEquals(saved.items.length, queued);
    } finally {
      await reopened.close();
    }
  } finally {
    release.resolve();
    await server.shutdown();
    await Promise.all(requests);
    await Deno.remove(dir, { recursive: true });
  }
});
