import { assert, assertEquals, assertRejects } from '@std/assert';
import { pathfinder } from '@pathfinder/pathfinder';
import { parse } from '@std/xml';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { seedFirstUser } from '../src/users.ts';
import { createLibraries } from '../src/libraries.ts';
import { scanLibrary } from '../src/scan.ts';
import { createUserService } from '../src/user.ts';
import { createLibrary } from '../src/library.ts';
import { createAnnotation } from '../src/annotation.ts';
import { createListens } from '../src/listens.ts';
import { createClientQueue } from '../src/clientqueue.ts';
import { QueueConflictError } from '../src/playback-errors.ts';
import { createState } from '../src/state.ts';
import { loadLayers } from '../src/layers.ts';
import { facade } from '../src/facade.ts';
import { createTestHttp } from './helpers/http.ts';

const FIXTURES = [
  'tests/fixtures/library/Fixture Artist/Fixture Album/01 - First Song.mp3',
  'tests/fixtures/library/Fixture Artist/Fixture Album/02 - Second Song.mp3',
  'tests/fixtures/library/Various Artists/Fixture OST/01 - Probe Performer - Theme.mp3',
];
const AUTH = 'u=admin&p=test&v=1.16.1&c=g1-consumer&f=json';
type QueueRequest = ReturnType<typeof createTestHttp>['request'];

async function setup() {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-queue-index-' });
  const root = `${dir}/music`;
  await Deno.mkdir(root);
  for (const [i, file] of FIXTURES.entries()) {
    await Deno.copyFile(file, `${root}/${i}.mp3`);
  }
  let store = await openStore(`${dir}/db`);
  const cfg = {
    listen: undefined,
    dataDir: `${dir}/db`,
    user: 'admin',
    password: 'test',
    secret: 'g1-secret',
    version: 'test',
  };
  await seedFirstUser(store, cfg);
  await createLibraries(store).add('Music', root);
  await scanLibrary(store);
  async function router() {
    const core = await pathfinder({ roots: ['core/'], app: { store, cfg } });
    return facade(
      core,
      await loadLayers({
        app: {
          cfg,
          state: createState(store),
          user: createUserService(store, cfg),
          library: createLibrary(store),
          annotation: createAnnotation(store),
          listens: createListens(store),
          clientQueue: createClientQueue(store),
        },
      }),
    );
  }
  let app = await router();
  const songs = await rawSql(store).all<{ id: string; path: string }>(
    'SELECT id, path FROM files ORDER BY path',
  );
  assertEquals(songs.length, 3);
  const server = Deno.serve(
    { hostname: '0.0.0.0', port: 0, onListen() {} },
    (request, info) => app(request, info),
  );
  const http = createTestHttp(`http://melofon.home:${server.addr.port}`);
  return {
    root,
    songs,
    get store() {
      return store;
    },
    request: http.request,
    scan: () => scanLibrary(store),
    async reopen() {
      await store.close();
      store = await openStore(`${dir}/db`);
      app = await router();
    },
    async close() {
      await server.shutdown();
      await store.close();
      await Deno.remove(dir, { recursive: true });
    },
  };
}

async function call(
  request: QueueRequest,
  op: string,
  extra = '',
  method = 'GET',
) {
  const params = new URLSearchParams(`${AUTH}${extra}`);
  const res = await request(
    `/rest/${op}.view${method === 'GET' ? `?${params}` : ''}`,
    method === 'POST' ? { method, body: params } : { method },
  );
  assertEquals(res.status, 200);
  return (await res.json())['subsonic-response'];
}

const idsParam = (ids: string[]) => ids.map((id) => `&id=${id}`).join('');

async function expectQueue(
  request: QueueRequest,
  ids: string[],
  index: number,
  position: number,
) {
  const indexed = (await call(request, 'getPlayQueueByIndex')).playQueueByIndex;
  const legacy = (await call(request, 'getPlayQueue')).playQueue;
  for (const queue of [indexed, legacy]) {
    assertEquals(queue.entry.map((entry: { id: string }) => entry.id), ids);
    assertEquals(queue.position, position);
    assertEquals(queue.username, 'admin');
    assertEquals(queue.changedBy, 'g1-consumer');
    assert(Number.isFinite(Date.parse(queue.changed)));
  }
  assertEquals(indexed.currentIndex, index);
  assertEquals(indexed.current, undefined);
  assertEquals(legacy.current, ids[index]);
  assertEquals(legacy.currentIndex, undefined);
  assertEquals(legacy.changed, indexed.changed);
}

async function expectEmptyQueue(request: QueueRequest) {
  for (
    const [op, key] of [
      ['getPlayQueue', 'playQueue'],
      ['getPlayQueueByIndex', 'playQueueByIndex'],
    ] as const
  ) {
    const path = `/rest/${op}.view?${AUTH}`;
    const json = await request(path);
    assertEquals(json.status, 200);
    const body = (await json.json())['subsonic-response'];
    assertEquals(body.status, 'ok');
    assertEquals(body[key], { username: 'admin' });

    const xml = await request(path.replace('f=json', 'f=xml'));
    assertEquals(xml.status, 200);
    const root = parse(await xml.text()).root;
    assertEquals(root.name.raw, 'subsonic-response');
    assertEquals(root.attributes.status, 'ok');
    const children = root.children.filter((node) => node.type === 'element');
    assertEquals(children.map((node) => node.name.raw), [key]);
    assertEquals({ ...children[0].attributes }, { username: 'admin' });
    assertEquals(children[0].children, []);
  }
}

Deno.test('G1 both queue projections return an empty payload before the first save', async () => {
  const t = await setup();
  try {
    await expectEmptyQueue(t.request);
    assertEquals(await rawSql(t.store).all('SELECT * FROM play_queues'), []);
  } finally {
    await t.close();
  }
});

Deno.test('G1 duplicate occurrence survives restart and both queue projections share one save', async () => {
  const t = await setup();
  try {
    const [a, b] = t.songs.map((s) => s.id);
    const ids = [a, b, a];
    assertEquals(
      (await call(
        t.request,
        'savePlayQueueByIndex',
        `${idsParam(ids)}&currentIndex=2&position=1234`,
        'POST',
      )).status,
      'ok',
    );
    await t.reopen();
    await expectQueue(t.request, ids, 2, 1234);
    const indexed = await call(t.request, 'getPlayQueueByIndex', '', 'POST');
    assertEquals(indexed.playQueueByIndex.currentIndex, 2);
    assertEquals(
      (await call(t.request, 'savePlayQueue', `${idsParam(ids)}&current=${a}`))
        .status,
      'ok',
    );
    await expectQueue(t.request, ids, 0, 0);
    assertEquals(
      (await call(
        t.request,
        'savePlayQueue',
        `${idsParam(ids)}&current=not-in-queue&position=`,
      )).status,
      'ok',
    );
    await expectQueue(t.request, ids, 0, 0);
    const xml = await t.request(
      `/rest/getPlayQueueByIndex?${AUTH.replace('f=json', 'f=xml')}`,
    );
    const text = await xml.text();
    assert(text.includes('<playQueueByIndex'));
    assert(text.includes('currentIndex="0"'));
    assertEquals((text.match(/<entry /g) ?? []).length, 3);
  } finally {
    await t.close();
  }
});

Deno.test('G1 queue parameter error-10 cases preserve the previous saved queue over GET and POST', async () => {
  const t = await setup();
  try {
    const [a, b] = t.songs.map((s) => s.id);
    await call(
      t.request,
      'savePlayQueueByIndex',
      `${idsParam([a, b])}&currentIndex=1&position=99`,
    );
    for (const method of ['GET', 'POST']) {
      for (const op of ['savePlayQueue', 'savePlayQueueByIndex']) {
        const cases = op === 'savePlayQueue'
          ? [`&id=${a}`, `&id=${a}&current=`]
          : [
            `&id=${a}`,
            ...[
              '',
              ' ',
              '-1',
              '1',
              '0.5',
              'NaN',
              'Infinity',
              '1e100',
              '1e-1000',
              'abc',
            ].map(
              (value) => `&id=${a}&currentIndex=${encodeURIComponent(value)}`,
            ),
            '&currentIndex=0',
            '&currentIndex=',
          ];
        for (const extra of cases) {
          const response = await call(t.request, op, extra, method);
          assertEquals(response.status, 'failed', `${method} ${op}${extra}`);
          assertEquals(response.error.code, 10, `${method} ${op}${extra}`);
          await expectQueue(t.request, [a, b], 1, 99);
        }
      }
    }
  } finally {
    await t.close();
  }
});

Deno.test('G1 either empty save clears both projections and deletes the saved row', async () => {
  const t = await setup();
  try {
    const a = t.songs[0].id;
    for (const method of ['GET', 'POST']) {
      for (const op of ['savePlayQueue', 'savePlayQueueByIndex']) {
        await call(
          t.request,
          'savePlayQueueByIndex',
          `&id=${a}&currentIndex=0`,
        );
        assertEquals((await call(t.request, op, '', method)).status, 'ok');
        await expectEmptyQueue(t.request);
        assertEquals(
          await rawSql(t.store).all('SELECT * FROM play_queues'),
          [],
        );
      }
    }
  } finally {
    await t.close();
  }
});

Deno.test('saved queue revision survives clearing and reopening the store', async () => {
  const t = await setup();
  try {
    const [{ id: userId }] = await rawSql(t.store).all<{ id: string }>(
      "SELECT id FROM users WHERE name = 'admin'",
    );
    const trackIds = [t.songs[0].id];
    const original = await t.store.clientQueue.saveByUserId(userId, {
      trackIds,
    });
    await t.store.clientQueue.save('admin', { trackIds: [] });
    await t.reopen();

    const cleared = await t.store.clientQueue.getByUserId(userId);
    assertEquals(cleared, { queue: null, version: original.version + 1 });
    assertEquals(await rawSql(t.store).all('SELECT * FROM play_queues'), []);
    await assertRejects(
      () =>
        t.store.clientQueue.saveByUserId(userId, {
          trackIds,
          expectedVersion: original.version,
        }),
      QueueConflictError,
    );
    assertEquals(await t.store.clientQueue.getByUserId(userId), cleared);

    const restored = await t.store.clientQueue.saveByUserId(userId, {
      trackIds,
      expectedVersion: cleared.version,
    });
    assertEquals(restored.version, cleared.version + 1);
    assertEquals(restored.queue?.trackIds, trackIds);
  } finally {
    await t.close();
  }
});

Deno.test('G1 deleting earlier songs retains the same duplicate occurrence and its position', async () => {
  const t = await setup();
  try {
    const [a, b, c] = t.songs.map((s) => s.id);
    await call(
      t.request,
      'savePlayQueueByIndex',
      `${idsParam([a, b, c, b])}&currentIndex=3&position=5432`,
    );
    await Deno.remove(t.songs[0].path);
    await t.scan();
    await expectQueue(t.request, [b, c, b], 2, 5432);
  } finally {
    await t.close();
  }
});

Deno.test('G1 vanished current advances to the next surviving entry, else last, else cleared', async () => {
  const t = await setup();
  try {
    const [a, b, c] = t.songs.map((s) => s.id);
    // Missing entries on either side of current must not affect its successor.
    await call(
      t.request,
      'savePlayQueueByIndex',
      `${idsParam([a, b, b, c])}&currentIndex=1&position=9876`,
    );
    await Deno.remove(t.songs[1].path);
    await t.scan();
    await expectQueue(t.request, [a, c], 1, 0);
    await Deno.remove(t.songs[2].path);
    await t.scan();
    await expectQueue(t.request, [a], 0, 0);
    await Deno.remove(t.songs[0].path);
    await t.scan();
    assertEquals(await t.store.clientQueue.get('admin'), null);
    const before = await rawSql(t.store).all('SELECT * FROM play_queues');
    await expectEmptyQueue(t.request);
    assertEquals(
      await rawSql(t.store).all('SELECT * FROM play_queues'),
      before,
    );
  } finally {
    await t.close();
  }
});

Deno.test('G1 moving a song keeps its identity, queue occurrence and playback position', async () => {
  const t = await setup();
  try {
    const a = t.songs[0].id;
    await call(
      t.request,
      'savePlayQueueByIndex',
      `${idsParam([a, a])}&currentIndex=1&position=66`,
    );
    await Deno.rename(t.songs[0].path, `${t.root}/moved.mp3`);
    await t.scan();
    await expectQueue(t.request, [a, a], 1, 66);
    const song = (await call(t.request, 'getSong', `&id=${a}`)).song;
    assertEquals(song.id, a);
    assertEquals(song.path, 'moved.mp3');
  } finally {
    await t.close();
  }
});

Deno.test('G1 legacy current-id schema migrates first occurrence, absent and null ids once on upgrade', async () => {
  const t = await setup();
  try {
    const [a, b] = t.songs.map((s) => s.id);
    // Construct the production pre-upgrade table through the store test seam.
    await rawSql(t.store).run('DROP TABLE play_queues');
    await rawSql(t.store).run(`CREATE TABLE play_queues (
      user_id VARCHAR PRIMARY KEY, current_id VARCHAR, position_ms INTEGER,
      changed_at TIMESTAMPTZ NOT NULL, track_ids VARCHAR[] NOT NULL,
      changed_by VARCHAR)`);
    const userId = (await rawSql(t.store).all<{ id: string }>(
      "SELECT id FROM users WHERE name = 'admin'",
    ))[0].id;
    for (
      const [current, index, position] of [
        [`'${a}'`, 0, 0],
        [`'${b}'`, 1, 123],
        ["'absent'", 0, 0],
        ['NULL', 0, 0],
      ] as const
    ) {
      await rawSql(t.store).run(`INSERT INTO play_queues VALUES
        ('${userId}', ${current}, ${position || 'NULL'}, '2026-01-02T03:04:05Z',
        ['${a}', '${b}', '${a}'], 'g1-consumer')
        ON CONFLICT (user_id) DO UPDATE SET current_id = excluded.current_id`);
      await t.reopen();
      await expectQueue(t.request, [a, b, a], index, position);
      assertEquals((await t.store.clientQueue.getByUserId(userId)).version, 1);
      assertEquals(
        (await call(t.request, 'getPlayQueue')).playQueue.changed,
        '2026-01-02T03:04:05.000Z',
      );
      const columns = await rawSql(t.store).all<{ name: string }>(
        "PRAGMA table_info('play_queues')",
      );
      assert(!columns.some((column) => column.name === 'current_id'));
      assert(columns.some((column) => column.name === 'current_index'));
      // Recreate the old schema for each migration input.
      await rawSql(t.store).run('DROP TABLE play_queues');
      await rawSql(t.store).run(`CREATE TABLE play_queues (
        user_id VARCHAR PRIMARY KEY, current_id VARCHAR, position_ms INTEGER,
        changed_at TIMESTAMPTZ NOT NULL, track_ids VARCHAR[] NOT NULL,
        changed_by VARCHAR)`);
    }
    await t.reopen();
    await call(
      t.request,
      'savePlayQueueByIndex',
      `${idsParam([a, b, a])}&currentIndex=2&position=77`,
    );
    await t.reopen();
    await expectQueue(t.request, [a, b, a], 2, 77);
  } finally {
    await t.close();
  }
});

Deno.test('G1 public capability discovery advertises indexBasedQueue version 1', async () => {
  const t = await setup();
  try {
    const response = await t.request(
      '/rest/getOpenSubsonicExtensions?f=json',
    );
    const body = (await response.json())['subsonic-response'];
    assertEquals(
      body.openSubsonicExtensions.filter((cap: { name: string }) =>
        cap.name === 'indexBasedQueue'
      ),
      [
        { name: 'indexBasedQueue', versions: [1] },
      ],
    );
  } finally {
    await t.close();
  }
});
