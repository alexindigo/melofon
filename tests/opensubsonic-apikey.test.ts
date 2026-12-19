import { assert, assertEquals } from '@std/assert';
import { createHash } from 'node:crypto';
import { hlsQuery } from '../layers/opensubsonic/hls.ts';
import {
  apiKeyAllowsOperation,
  credentialAccess,
  operationAccess,
} from '../layers/opensubsonic/scopes.ts';
import type { ApiKeyLevel } from '../layers/opensubsonic/types.ts';
import { createLibraries } from '../src/libraries.ts';
import { createLibrary } from '../src/library.ts';
import { createZip } from '../src/zip.ts';
import { apiFixture } from './helpers/api.ts';
import { statusFixture } from './helpers/api-status.ts';

type Fixture = Awaited<ReturnType<typeof apiFixture>>;
const INVALID = { code: 44, message: 'Invalid API key.' };
const DENIED = {
  code: 50,
  message: 'User is not authorized for the given operation.',
};

function restRequest(
  f: Fixture,
  operation: string,
  values: Record<string, string> = {},
  post = false,
) {
  const path = `/rest/${operation}`;
  const params = new URLSearchParams({
    v: '1.16.1',
    c: 'api-key-tests',
    ...values,
  });
  return post
    ? f.request(path, { method: 'POST', body: params })
    : f.request(`${path}?${params}`);
}

async function envelope(response: Promise<Response>) {
  const res = await response;
  assertEquals(res.status, 200);
  return (await res.json())['subsonic-response'];
}

async function rest(
  f: Fixture,
  operation: string,
  credentials: Record<string, string>,
  params: Record<string, string> = {},
  post = false,
) {
  return await envelope(
    restRequest(f, operation, { ...credentials, ...params, f: 'json' }, post),
  );
}

function keyFixture(f: Fixture, level: ApiKeyLevel, userId = f.admin.id) {
  return f.auth.apiKeys.create(userId, { name: `${level} client`, level });
}

Deno.test('OpenSubsonic API key discovery, query and form auth, and tokenInfo JSON/XML', async () => {
  const f = await apiFixture({ allLayers: true });
  try {
    const extensions = await envelope(
      f.request('/rest/getOpenSubsonicExtensions.view?f=json'),
    );
    assertEquals(extensions.status, 'ok');
    assertEquals(
      extensions.openSubsonicExtensions.filter(
        ({ name }: { name: string }) => name === 'apiKeyAuthentication',
      ),
      [{ name: 'apiKeyAuthentication', versions: [1] }],
    );
    const { key } = await keyFixture(f, 'readonly');
    for (const post of [false, true]) {
      const credentials = { apiKey: key };
      assertEquals(
        (await rest(f, 'ping.view', credentials, {}, post)).status,
        'ok',
      );
      for (const op of ['tokenInfo', 'tokenInfo.view']) {
        const json = await rest(f, op, credentials, {}, post);
        assertEquals(json.status, 'ok');
        assertEquals(json.tokenInfo, { username: f.admin.username });
        const xml = await restRequest(f, op, credentials, post);
        assertEquals(xml.status, 200);
        assertEquals(
          xml.headers.get('content-type'),
          'application/xml; charset=utf-8',
        );
        assert((await xml.text()).includes('<tokenInfo username="admin"/>'));
      }
      for (const name of ['u', 'p', 't', 's']) {
        const conflict = await rest(
          f,
          'ping',
          credentials,
          { [name]: 'extra' },
          post,
        );
        assertEquals(conflict.status, 'failed');
        assertEquals(conflict.error, {
          code: 43,
          message: 'Multiple conflicting authentication mechanisms provided.',
        });
      }
    }
  } finally {
    await f.close();
  }
});

Deno.test('OpenSubsonic rejects invalid, revoked, and expired keys and legacy logins for tokenInfo', async () => {
  const f = await apiFixture({ allLayers: true });
  try {
    const revoked = await keyFixture(f, 'readonly');
    const expired = await f.auth.apiKeys.create(f.admin.id, {
      name: 'Short-lived client',
      level: 'full',
      expiresAtMs: f.now() + 1,
    });
    for (const { key } of [revoked, expired]) {
      assertEquals((await rest(f, 'tokenInfo', { apiKey: key })).status, 'ok');
    }
    await f.auth.apiKeys.revokeOwn(f.admin.id, revoked.apiKey.id);
    f.advance(1);
    for (const operation of ['ping', 'tokenInfo.view']) {
      for (
        const apiKey of [`mfk_${'A'.repeat(43)}`, revoked.key, expired.key]
      ) {
        const rejected = await rest(f, operation, { apiKey });
        assertEquals(rejected.status, 'failed');
        assertEquals(rejected.error, INVALID);
      }
    }
    const s = 'fixture-salt';
    const t = createHash('md5').update(f.cfg.password + s).digest('hex');
    const legacyCredentials: Record<string, string>[] = [
      { u: f.admin.username, p: f.cfg.password },
      { u: f.admin.username, t, s },
    ];
    for (const credentials of legacyCredentials) {
      assertEquals((await rest(f, 'ping', credentials)).status, 'ok');
      const rejected = await rest(f, 'tokenInfo.view', credentials, {}, true);
      assertEquals(rejected.status, 'failed');
      assertEquals(rejected.error, INVALID);
    }
  } finally {
    await f.close();
  }
});

Deno.test('OpenSubsonic key scopes apply to GET, POST, routed suffixes, and current roles', async () => {
  const f = await apiFixture({
    allLayers: true,
    services: ({ store }) =>
      Promise.resolve({ libraries: createLibraries(store) }),
  });
  try {
    const other = await f.auth.users.create(f.admin.id, {
      username: 'other-admin',
      password: 'password-other-admin',
      role: 'admin',
    });
    const levels = ['readonly', 'full', 'admin'] as const;
    for (const level of levels) {
      const { key: apiKey } = await keyFixture(f, level, other.id);
      const auth = { apiKey };
      for (const post of [false, true]) {
        const self = await rest(f, 'getUser.view', auth, {
          username: other.username,
        }, post);
        assertEquals(self.status, 'ok');
        assertEquals(self.user.adminRole, level === 'admin');
        assertEquals(self.user.podcastRole, level === 'admin');

        const nonself = await rest(f, 'getUser', auth, {
          username: f.admin.username,
        }, post);
        const users = await rest(f, 'getUsers.view/', auth, {}, post);
        if (level === 'admin') {
          assertEquals(nonself.user.username, f.admin.username);
          assertEquals(users.users.user.length, 2);
        } else {
          assertEquals(nonself.error, DENIED);
          assertEquals(users.error, DENIED);
          assertEquals(
            (await rest(f, 'startScan%2Eview/', auth, {}, post)).error,
            DENIED,
          );
        }

        for (
          const op of [
            'createPlaylist',
            'createPlaylist/',
            'createPlaylist%2Eview/',
          ]
        ) {
          const name = `Playlist ${level} ${post} ${op}`;
          const write = await rest(f, op, auth, { name }, post);
          if (level === 'readonly') assertEquals(write.error, DENIED);
          else assertEquals(write.playlist.name, name);
        }
      }
      if (level === 'admin') {
        await f.auth.users.setRole(f.admin.id, other.id, 'user');
        assertEquals((await rest(f, 'getUsers', auth)).error, DENIED);
        assertEquals(
          (await rest(f, 'getUser', auth, { username: f.admin.username }))
            .error,
          DENIED,
        );
        const write = await rest(f, 'createPlaylist', auth, {
          name: 'Demoted',
        });
        assertEquals(write.playlist.name, 'Demoted');
      }
    }
  } finally {
    await f.close();
  }
});

Deno.test('restricted OpenSubsonic keys cannot inspect or manage private resources as admin', async () => {
  const f = await apiFixture({
    allLayers: true,
    services: ({ store }) =>
      Promise.resolve({
        library: createLibrary(store),
        stream: { source: () => Promise.resolve(null) },
        zip: createZip(),
      }),
  });
  try {
    await f.state.set('sharing.enabled', 'true');
    const owner = { u: 'owner', p: 'password-owner' };
    await f.auth.users.create(f.admin.id, {
      username: owner.u,
      password: owner.p,
      role: 'user',
    });
    const { playlist } = await rest(f, 'createPlaylist', owner, {
      name: 'Private',
    });
    const shared = await rest(f, 'createShare', owner, { id: playlist.id });
    const [share] = shared.shares.share;
    for (const level of ['readonly', 'full'] as const) {
      const { key: apiKey } = await keyFixture(f, level);
      const auth = { apiKey };
      assertEquals(
        (await rest(f, 'getPlaylists', auth)).playlists.playlist,
        [],
      );
      assertEquals(
        (await rest(f, 'getPlaylists', auth, { username: owner.u })).error.code,
        50,
      );
      for (const operation of ['getPlaylist', 'download', 'getCoverArt']) {
        const id = operation === 'getCoverArt'
          ? playlist.coverArt
          : playlist.id;
        assertEquals((await rest(f, operation, auth, { id })).error.code, 70);
      }
      assertEquals((await rest(f, 'getShares', auth)).shares.share, []);
      for (const operation of ['updateShare', 'deleteShare']) {
        const edited = await rest(f, operation, auth, {
          id: share.id,
          description: 'No',
        }, true);
        assertEquals(edited.error.code, 50);
      }
      const writeDenial = level === 'readonly' ? 50 : 70;
      for (const operation of ['createPlaylist', 'updatePlaylist']) {
        const result = await rest(f, operation, auth, {
          playlistId: playlist.id,
          name: 'No',
        });
        assertEquals(result.error.code, writeDenial);
      }
      for (const operation of ['createShare', 'deletePlaylist']) {
        const result = await rest(f, operation, auth, { id: playlist.id });
        assertEquals(result.error.code, writeDenial);
      }
    }
    const { key: apiKey } = await keyFixture(f, 'admin');
    const auth = { apiKey };
    assertEquals(
      (await rest(f, 'getPlaylists', auth)).playlists.playlist[0].id,
      playlist.id,
    );
    assertEquals(
      (await rest(f, 'getPlaylist', auth, { id: playlist.id })).playlist.name,
      'Private',
    );
    assertEquals(
      (await rest(f, 'getShares', auth)).shares.share[0].id,
      share.id,
    );
    const zip = await restRequest(f, 'download', { ...auth, id: playlist.id });
    assertEquals(zip.headers.get('content-type'), 'application/zip');
    await zip.arrayBuffer();
    const art = await restRequest(f, 'getCoverArt', {
      ...auth,
      id: playlist.coverArt,
    });
    assertEquals(art.status, 200);
    assert(art.headers.get('content-type')?.startsWith('image/'));
    await art.arrayBuffer();
    assertEquals(
      (await rest(f, 'updateShare', auth, {
        id: share.id,
        description: 'Allowed',
      })).status,
      'ok',
    );
    assertEquals(
      (await rest(f, 'getShares', owner)).shares.share[0].description,
      'Allowed',
    );
    assertEquals(
      (await rest(f, 'deleteShare', auth, { id: share.id })).status,
      'ok',
    );
    assertEquals((await rest(f, 'getShares', owner)).shares.share, []);
  } finally {
    await f.close();
  }
});

Deno.test('OpenSubsonic request traces redact real API keys in query, form, and headers', async () => {
  const f = await statusFixture(true, true);
  try {
    const { key } = await keyFixture(f, 'readonly');
    const params = new URLSearchParams({
      apiKey: key,
      v: '1.16.1',
      c: 'trace',
      f: 'json',
    });
    for (const post of [false, true]) {
      const response = await envelope(
        f.request(post ? '/rest/tokenInfo.view' : `/rest/tokenInfo?${params}`, {
          method: post ? 'POST' : 'GET',
          headers: { 'X-Trace-Marker': key },
          ...(post ? { body: params } : {}),
        }),
      );
      assertEquals(response.tokenInfo, { username: 'admin' });
    }
    assert(
      f.lines.some((line) =>
        line.includes('/rest/tokenInfo') && line.includes('redacted')
      ),
    );
    assert(!f.lines.join('').includes('mfk_'));
    assert(!JSON.stringify(f.logger.records({ limit: 1000 })).includes('mfk_'));
  } finally {
    await f.close();
  }
});

Deno.test('OpenSubsonic operation access and key level matrix', () => {
  const admin = [
    'startScan',
    'createPodcastChannel',
    'deletePodcastChannel',
    'refreshPodcasts',
    'downloadPodcastEpisode',
    'deletePodcastEpisode',
    'createInternetRadioStation',
    'updateInternetRadioStation',
    'deleteInternetRadioStation',
    'getUsers',
  ];
  const write = [
    'star',
    'unstar',
    'setRating',
    'scrobble',
    'reportPlayback',
    'createBookmark',
    'deleteBookmark',
    'createPlaylist',
    'updatePlaylist',
    'deletePlaylist',
    'savePlayQueue',
    'savePlayQueueByIndex',
    'createShare',
    'updateShare',
    'deleteShare',
  ];
  const read = [
    'getScanStatus',
    'getNowPlaying',
    'getPlayQueue',
    'getAlbum',
    'getShares',
    'ping',
    'getUser',
    'getLicense',
    'getOpenSubsonicExtensions',
    'tokenInfo',
    'stream',
    'download',
    'hls.m3u8',
    'hls/segment.ts',
  ];
  for (
    const [access, operations, allows] of [
      ['admin', admin, [false, false, true]],
      ['write', write, [false, true, true]],
      ['read', read, [true, true, true]],
    ] as const
  ) {
    for (const operation of operations) {
      assertEquals(operationAccess(operation), access, operation);
      assertEquals(
        (['readonly', 'full', 'admin'] as const).map((level) =>
          apiKeyAllowsOperation(level, operation)
        ),
        [...allows],
        operation,
      );
    }
  }
  assertEquals(credentialAccess(), { asAdmin: true });
  assertEquals(credentialAccess('readonly'), { asAdmin: false });
  assertEquals(credentialAccess('full'), { asAdmin: false });
  assertEquals(credentialAccess('admin'), { asAdmin: true });
});

Deno.test('OpenSubsonic HLS links carry the first API key for downstream requests', () => {
  const query = new URLSearchParams({
    apiKey: 'mfk_example',
    v: '1.16.1',
    c: 'fixture',
  });
  query.append('apiKey', 'ignored');
  assertEquals(new URLSearchParams(hlsQuery(query, {})).getAll('apiKey'), [
    'mfk_example',
  ]);
});
