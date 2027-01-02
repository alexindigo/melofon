import { assert, assertEquals } from '@std/assert';
import { cp } from 'node:fs/promises';
import { error, unixMs } from './helpers/api.ts';
import { statusFixture } from './helpers/api-status.ts';
import { reservePorts } from './helpers/ports.ts';
import { startServer } from '../src/server.ts';
import { hangGuard } from './helpers/http.ts';

const base = '/api/v1/server';
Deno.test('API server: signed-in projection, actual remapped listens and live hat warnings', async () => {
  const f = await statusFixture(true);
  try {
    await error(await f.get(base), 401, 'unauthenticated');
    const admin = (await f.login()).credential;
    await f.auth.users.create(f.admin.id, {
      username: 'reader',
      password: 'password-reader',
      role: 'user',
    });
    const reader =
      (await f.login('bearer', 'reader', 'password-reader')).credential;
    const response = await f.get(base, reader, { Origin: f.origin });
    assertEquals(response.status, 200);
    const { server: basic } = await response.json();
    assertEquals(Object.keys(basic).sort(), [
      'api',
      'hats',
      'listens',
      'songsBatchMaxIds',
      'startedAtMs',
      'uptimeMs',
      'version',
      'warnings',
    ]);
    assertEquals([basic.hats, basic.listens, basic.warnings], [
      null,
      null,
      null,
    ]);
    assertEquals(
      basic.version,
      JSON.parse(await Deno.readTextFile('deno.json')).version,
    );
    unixMs(basic.startedAtMs);
    assert(Number.isInteger(basic.uptimeMs) && basic.uptimeMs >= 0);
    const { server: status } =
      await (await f.get(base, admin, { Origin: f.origin }))
        .json();
    assertEquals(basic.api, {
      version: 1,
      features: [
        'podcasts-write',
        'shares',
        'playlists-write',
        'playlists-versioned',
        'radio-write',
        'radio-stream',
        'personal',
        'bookmarks',
        'downloads',
        'admin-users-delete',
        'proposals',
        'proposal-publication-status',
        'tag-fixes',
        'proposal-refusals',
        'songs-batch',
        'queue-move-relative',
        'speaker-transfer-precondition',
        'speaker-pair-cancel',
        'library-upload',
        'podcast-episode-stream',
        'cleanup-files',
        'queue-play-entry',
        'podcast-progress',
        'queue-episodes',
        'file-names',
        'queue-remove-guarded',
      ],
    });
    assertEquals(status.api, basic.api);
    assertEquals(basic.songsBatchMaxIds, 200);
    await f.state.set('songs.batchMaxIds', '37');
    const { server: updated } = await (await f.get(base, reader)).json();
    assertEquals(updated.songsBatchMaxIds, 37);
    assertEquals(status.startedAtMs, basic.startedAtMs);
    assert(status.uptimeMs >= basic.uptimeMs);
    assertEquals(status.hats.failed, ['bad']);
    assert(status.hats.active.includes('melofon'));
    assertEquals(status.hats.isRestartRequired, false);
    assert(
      status.warnings.some((w: { code: string }) => w.code === 'noLibrary'),
    );
    assertEquals(
      status.warnings.filter((w: { code: string }) => w.code === 'hatFailed')
        .length,
      1,
    );
    for (const port of f.ownPorts) {
      assertEquals(
        status.listens.find((l: { port: number }) => l.port === port),
        { hostname: '0.0.0.0', port, kind: 'extra', hats: ['owntone'] },
      );
    }
    const normal = status.listens.find((l: { kind: string }) =>
      l.kind === 'default'
    );
    assert(normal.hats.includes('melofon') && !normal.hats.includes('owntone'));
    const deactivated = await f.json(
      '/api/v1/admin/hats/owntone/active',
      'PUT',
      { isActive: false },
      admin,
    );
    assertEquals(deactivated.status, 200);
    await deactivated.text();
    const { server: after } = await (await f.get(base, admin)).json();
    assert(after.hats.isRestartRequired);
    assert(after.hats.active.includes('owntone'));
    assert(
      after.warnings.some((w: { code: string }) =>
        w.code === 'restartRequired'
      ),
    );
    assertEquals(
      after.listens.filter((l: { kind: string }) => l.kind === 'extra').length,
      2,
    );
    // The public service reads current roles, not credentials' cached claims.
    const readerId =
      (await f.store.users.credentials({ username: 'reader' }))!.user.id;
    await f.auth.users.update(f.admin.id, readerId, { role: 'admin' });
    assert(
      Array.isArray((await (await f.get(base, reader)).json()).server.listens),
    );
    await f.auth.users.update(f.admin.id, readerId, { role: 'user' });
    const { server: stillBasic } = await (await f.get(base, reader)).json();
    assertEquals([stillBasic.hats, stillBasic.listens, stillBasic.warnings], [
      null,
      null,
      null,
    ]);
  } finally {
    await f.close();
  }
});

Deno.test('API server: production composition exposes deno.json version and startup logging through the real facade', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-production-status-' });
  using reserved = reservePorts(3);
  const [port, own, ws] = reserved.ports;
  const origin = `http://melofon.home:${port}`;
  const exits: number[] = [];
  reserved.release();
  const server = await startServer({
    exit: (code) => {
      exits.push(code);
    },
    env: {
      MELOFON_DATA: dir,
      MELOFON_SECRET: 'production-status-secret',
      MELOFON_USER: 'admin',
      MELOFON_PASSWORD: 'production-status-password',
      MELOFON_LISTEN: `0.0.0.0:${port}`,
      MELOFON_LISTEN_owntone: `${own},${ws}`,
      MELOFON_AIRPLAY_MDNS: 'off',
    },
  });
  try {
    const login = await fetch(`${origin}/api/v1/session`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'admin',
        password: 'production-status-password',
        use: 'bearer',
      }),
      signal: hangGuard(),
    });
    assertEquals(login.status, 201);
    const { key } = await login.json();
    const get = (path: string) =>
      fetch(origin + path, {
        headers: { Authorization: `Bearer ${key}`, Origin: origin },
        signal: hangGuard(),
      });
    const statusResponse = await get(base);
    assertEquals(statusResponse.status, 200);
    const { server: status } = await statusResponse.json();
    assertEquals(
      status.version,
      JSON.parse(await Deno.readTextFile('deno.json')).version,
    );
    assertEquals(status.listens.length, 3);
    assert(status.hats.active.includes('melofon'));
    const log = await get('/api/v1/admin/log?component=server');
    assertEquals(log.status, 200);
    const records = (await log.json()).records;
    assertEquals(
      records.filter((r: { event: string }) => r.event === 'listening').length,
      3,
    );
  } finally {
    await server.shutdown();
    assertEquals(exits, [0]);
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('API server: no-library, scanning, scan failure and log loss reflect current core state', async () => {
  const f = await statusFixture(true);
  try {
    const admin = (await f.login('bearer')).credential;
    const warnings = async () =>
      (await (await f.get(base, admin)).json()).server.warnings.map((
        w: { code: string },
      ) => w.code);
    assert((await warnings()).includes('noLibrary'));
    const music = `${f.dir}/music`;
    await cp('tests/fixtures/library', music, { recursive: true });
    f.hold();
    f.failMedia(true);
    const add = await f.json('/api/v1/admin/libraries', 'POST', {
      name: 'Music',
      path: music,
    }, admin);
    assertEquals(add.status, 201);
    await add.text();
    assert(!(await warnings()).includes('noLibrary'));
    assert((await warnings()).includes('scanning'));
    f.release();
    await f.scan.start({ ifRunning: true });
    assert((await warnings()).includes('scanFailed'));
    assert(!(await warnings()).includes('scanning'));
    f.failMedia(false);
    await f.scan.run();
    assert(!(await warnings()).includes('scanFailed'));
    f.failSink(true);
    f.logger.event('fixture_info', {});
    f.failSink(false);
    assert((await warnings()).includes('logDropped'));
  } finally {
    await f.close();
  }
});
