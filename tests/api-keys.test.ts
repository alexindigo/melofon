import { assert, assertEquals } from '@std/assert';
import { apiFixture, error } from './helpers/api.ts';
import { statusFixture } from './helpers/api-status.ts';
import { createClientQueue } from '../src/clientqueue.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createMedia } from '../src/media.ts';
import { createNowPlaying } from '../src/nowplaying.ts';
import {
  createPlaybackReports,
  type PlaybackReports,
} from '../src/playback-reports.ts';
import { scanLibrary } from '../src/scan.ts';
import { createStream } from '../src/stream.ts';

const base = '/api/v1';
const ownKeys = `${base}/me/api-keys`;

Deno.test('native API key management is session-only, scoped to the owner or an admin', async () => {
  const f = await apiFixture();
  try {
    const admin = (await f.login()).credential;
    const user = await f.auth.users.create(f.admin.id, {
      username: 'listener',
      password: 'password-listener',
      role: 'user',
    });
    const listener =
      (await f.login('bearer', user.username, 'password-listener')).credential;
    await error(await f.get(ownKeys), 401, 'unauthenticated');
    for (
      const [input, field] of [
        [{ name: ' ', level: 'readonly' }, 'name'],
        [{ name: 'App', level: 'Admin' }, 'level'],
        [
          { name: 'App', level: 'readonly', expiresAtMs: f.now() },
          'expiresAtMs',
        ],
        [
          { name: 'App', level: 'readonly', expiresAtMs: 'never' },
          'expiresAtMs',
        ],
      ] as const
    ) {
      const body = await error(
        await f.json(ownKeys, 'POST', input, listener),
        400,
        'invalid_field',
      );
      assertEquals(body.details?.field, field);
    }
    await error(
      await f.json(ownKeys, 'POST', { name: 'App', level: 'admin' }, listener),
      403,
      'forbidden',
    );
    const creation = await f.json(ownKeys, 'POST', {
      name: ' App ',
      level: 'full',
    }, listener);
    assertEquals(creation.status, 201);
    assertEquals(creation.headers.get('cache-control'), 'private, no-store');
    const { apiKey, key } = await creation.json();
    assertEquals(apiKey, {
      id: apiKey.id,
      name: 'App',
      prefix: key.slice(0, 12),
      level: 'full',
      effectiveLevel: 'full',
      createdAtMs: f.now(),
      lastUsedAtMs: null,
      expiresAtMs: null,
    });
    const targetKeys = `${base}/admin/users/${user.id}/api-keys`;
    await error(await f.get(targetKeys, listener), 403, 'forbidden');
    await error(
      await f.get(`${base}/admin/users/absent/api-keys`, admin),
      404,
      'not_found',
    );
    for (
      const [path, credential] of [[ownKeys, listener], [targetKeys, admin]]
    ) {
      const payload = await (await f.get(path, credential)).text();
      assert(!payload.includes(key));
      assertEquals(JSON.parse(payload), {
        apiKeys: [apiKey],
        offset: 0,
        limit: 1,
        total: 1,
      });
    }
    await error(
      await f.json(`${ownKeys}/${apiKey.id}`, 'DELETE', undefined, admin),
      404,
      'not_found',
    );
    assertEquals(
      (await f.json(`${targetKeys}/${apiKey.id}`, 'DELETE', undefined, admin))
        .status,
      204,
    );
    await error(await f.get(`${base}/me`, key), 401, 'unauthenticated');
    assertEquals((await (await f.get(ownKeys, listener)).json()).apiKeys, []);
  } finally {
    await f.close();
  }
});

Deno.test('native API key transport, scope, effective rights and session-only routes', async () => {
  const f = await statusFixture(true);
  try {
    const session = (await f.login()).credential;
    const admin = await f.auth.apiKeys.create(f.admin.id, {
      name: 'Admin key',
      level: 'admin',
    });
    const full = await f.auth.apiKeys.create(f.admin.id, {
      name: 'Full key',
      level: 'full',
    });
    const read = await f.auth.apiKeys.create(f.admin.id, {
      name: 'Read key',
      level: 'readonly',
    });
    const mePath = `${base}/me`;
    const adminPath = `${base}/admin/users`;
    for (const { key, apiKey } of [admin, full, read]) {
      const { me } = await (await f.get(mePath, key)).json();
      assertEquals(me.auth, {
        kind: 'apiKey',
        apiKeyId: apiKey.id,
        level: apiKey.level,
      });
      assertEquals(me.session, null);
      const { server } = await (await f.get(`${base}/server`, key)).json();
      if (apiKey.level === 'admin') {
        assert(me.rights.includes('admin.serverDiagnostics'));
        assert(Array.isArray(server.listens));
        assertEquals((await f.get(adminPath, key)).status, 200);
      } else {
        assertEquals(me.rights, []);
        assertEquals([server.hats, server.listens, server.warnings], [
          null,
          null,
          null,
        ]);
        await error(await f.get(adminPath, key), 403, 'forbidden');
      }
    }
    await error(
      await f.get(mePath, `melofon_session=${full.key}`),
      401,
      'unauthenticated',
    );
    await error(
      await f.get(`${mePath}?apiKey=${full.key}`),
      401,
      'unauthenticated',
    );
    await error(
      await f.get(mePath, session, { Authorization: `Bearer ${full.key}x` }),
      401,
      'unauthenticated',
    );
    await error(
      await f.json(mePath, 'PATCH', { displayName: 'No' }, read.key),
      403,
      'forbidden',
    );
    const changed = await f.json(
      mePath,
      'PATCH',
      { displayName: 'New' },
      full.key,
      null,
    );
    assertEquals(changed.status, 200);
    assertEquals((await changed.json()).me.displayName, 'New');
    const target = `${adminPath}/${f.admin.id}`;
    for (
      const [method, path, body] of [
        ['DELETE', `${base}/session`, undefined],
        ['PUT', `${mePath}/password`, {
          current: 'password-admin',
          new: 'new-password',
        }],
        ['GET', `${mePath}/sessions`, undefined],
        ['DELETE', `${mePath}/sessions`, undefined],
        ['DELETE', `${mePath}/sessions/absent`, undefined],
        ['GET', ownKeys, undefined],
        ['POST', ownKeys, { name: 'No', level: 'full' }],
        ['DELETE', `${ownKeys}/${read.apiKey.id}`, undefined],
        ['GET', `${target}/api-keys`, undefined],
        ['DELETE', `${target}/api-keys/${read.apiKey.id}`, undefined],
        ['GET', `${target}/sessions`, undefined],
        ['DELETE', `${target}/sessions`, undefined],
        ['PUT', `${target}/password`, { new: 'new-password' }],
        ['GET', `${mePath}/playback-capabilities`, undefined],
        ['PUT', `${mePath}/playback-capabilities`, {}],
      ] as const
    ) {
      await error(
        await f.json(path, method, body, admin.key),
        403,
        'forbidden',
      );
    }
    assertEquals((await f.get(mePath, session)).status, 200);
  } finally {
    await f.close();
  }
});

Deno.test("a restricted admin key cannot read private playlists or someone else's shares", async () => {
  const f = await apiFixture();
  try {
    await f.state.set('sharing.enabled', 'true');
    const other = await f.auth.users.create(f.admin.id, {
      username: 'owner',
      password: 'password-owner',
      role: 'user',
    });
    const login =
      (await f.login('bearer', other.username, 'password-owner')).credential;
    const create = await f.json(`${base}/playlists`, 'POST', {
      name: 'Private',
    }, login);
    assertEquals(create.status, 201);
    const { playlist } = await create.json();
    const shareResponse = await f.json(`${base}/shares`, 'POST', {
      kind: 'playlist',
      ids: [playlist.id],
    }, login);
    assertEquals(shareResponse.status, 201);
    const { share } = await shareResponse.json();
    const full = await f.auth.apiKeys.create(f.admin.id, {
      name: 'App',
      level: 'full',
    });
    const admin = await f.auth.apiKeys.create(f.admin.id, {
      name: 'Admin',
      level: 'admin',
    });
    const playlistPath = `${base}/playlists/${playlist.id}`;
    const sharePath = `${base}/shares/${share.id}`;
    const artwork = `${base}/artwork/${
      encodeURIComponent(`playlist:${playlist.id}`)
    }`;
    for (
      const path of [
        playlistPath,
        `${playlistPath}/songs`,
        `${playlistPath}/m3u`,
        `${playlistPath}/download`,
        artwork,
        sharePath,
      ]
    ) {
      await error(await f.get(path, full.key), 404, 'not_found');
      const allowed = path.endsWith('/download')
        ? await f.request(path, {
          method: 'HEAD',
          headers: { Authorization: `Bearer ${admin.key}` },
        })
        : await f.get(path, admin.key);
      assertEquals(allowed.status, 200);
      await allowed.arrayBuffer();
    }
    assertEquals(
      (await (await f.get(`${base}/playlists`, full.key)).json()).playlists,
      [],
    );
    assertEquals(
      (await (await f.get(`${base}/shares`, full.key)).json()).shares,
      [],
    );
    await error(
      await f.json(`${base}/shares`, 'POST', {
        kind: 'playlist',
        ids: [playlist.id],
      }, full.key),
      404,
      'missing_reference',
    );
    await error(
      await f.json(sharePath, 'PATCH', { description: 'No' }, full.key),
      403,
      'forbidden',
    );
    await error(
      await f.json(playlistPath, 'PATCH', { name: 'No' }, full.key),
      404,
      'not_found',
    );
  } finally {
    await f.close();
  }
});

Deno.test('native API keys stream without a session and attribute queue and playback writes', async () => {
  let playback!: PlaybackReports;
  const f = await apiFixture({
    services: async (f) => {
      await createLibraries(f.store).add(
        'Music',
        await Deno.realPath('tests/fixtures/library'),
      );
      await scanLibrary(f.store);
      const library = createLibrary(f.store);
      playback = createPlaybackReports({
        nowPlaying: createNowPlaying(f.store, { state: f.state, now: f.now }),
        library,
        apiKeys: f.auth.apiKeys,
        notify: f.notify,
        serverRows: () => [],
      });
      return {
        library,
        playback,
        stream: createStream(createMedia(undefined, f.state), f.cfg),
        clientQueue: createClientQueue(f.store, f.notify),
      };
    },
  });
  try {
    const [song] = await createLibrary(f.store).listSongs({
      offset: 0,
      size: 1,
    });
    const read = await f.auth.apiKeys.create(f.admin.id, {
      name: 'Read',
      level: 'readonly',
    });
    const full = await f.auth.apiKeys.create(f.admin.id, {
      name: 'Headless player',
      level: 'full',
    });
    const media = await f.request(`${base}/songs/${song.id}/stream`, {
      method: 'HEAD',
      headers: { Authorization: `Bearer ${read.key}` },
    });
    assertEquals(media.status, 200);
    assertEquals(media.headers.get('content-type'), 'audio/mpeg');
    const queued = await f.json(`${base}/me/queue`, 'PUT', {
      songIds: [song.id],
    }, full.key);
    assertEquals(queued.status, 200);
    assertEquals((await queued.json()).queue.changedBy, 'Headless player');
    const report = {
      songId: song.id,
      run: 1,
      sequence: 0,
      state: 'playing',
      positionMs: 0,
    };
    await error(
      await f.json(`${base}/me/playback`, 'POST', report, read.key),
      403,
      'forbidden',
    );
    const accepted = await f.json(
      `${base}/me/playback`,
      'POST',
      report,
      full.key,
    );
    assertEquals(accepted.status, 200);
    assertEquals(await accepted.json(), { accepted: true });
    const playing = await (await f.get(`${base}/now-playing`, read.key)).json();
    assertEquals(
      playing.nowPlaying.map((row: { client: string }) => row.client),
      ['Headless player'],
    );
    await f.auth.apiKeys.revokeOwn(f.admin.id, full.apiKey.id);
    assertEquals(
      (await (await f.get(`${base}/now-playing`, read.key)).json()).nowPlaying,
      [],
    );
  } finally {
    await playback.close();
    await f.close();
  }
});

Deno.test('native request logs redact API key headers and opaque credentials', async () => {
  const f = await statusFixture(false, true);
  try {
    const { key } = await f.auth.apiKeys.create(f.admin.id, {
      name: 'Reader',
      level: 'readonly',
    });
    const r = await f.get(`${base}/me`, key, { 'X-Trace-Marker': key });
    assertEquals(r.status, 200);
    await r.json();
    assert(
      f.lines.some((line) =>
        line.includes('/api/v1/me') && line.includes('[redacted]')
      ),
    );
    assert(!f.lines.join('').includes('mfk_'));
    assert(!JSON.stringify(f.logger.records({ limit: 1000 })).includes('mfk_'));
  } finally {
    await f.close();
  }
});
