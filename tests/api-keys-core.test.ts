import { assert, assertEquals, assertRejects } from '@std/assert';
import { createHash } from 'node:crypto';
import {
  apiKeyTokenPrefix,
  effectiveApiKeyLevel,
  isApiKeyLevel,
  type KeysEnded,
} from '../src/api-keys.ts';
import { createNotify } from '../src/notify.ts';
import { rawSql } from '../src/store/testing.ts';
import { UserError } from '../src/user-errors.ts';
import { authFixture } from './helpers/authentication.ts';
import { createNowPlaying } from '../src/nowplaying.ts';

Deno.test('API key helpers recognize exact levels and cap only admin keys', () => {
  for (const level of ['readonly', 'full', 'admin'] as const) {
    assert(isApiKeyLevel(level));
    assertEquals(effectiveApiKeyLevel(level, 'admin'), level);
    assertEquals(
      effectiveApiKeyLevel(level, 'user'),
      level === 'admin' ? 'full' : level,
    );
  }
  for (const level of [null, false, 'Admin', 'readOnly', '']) {
    assert(!isApiKeyLevel(level));
  }
  assertEquals(apiKeyTokenPrefix('mfk_0123456789abcdef'), 'mfk_01234567');
});

Deno.test('API key creation validates its fields and exposes the secret only once', async () => {
  const f = await authFixture();
  try {
    const { apiKeys } = f.auth;
    const valid = { name: '  Integration  ', level: 'full' } as const;
    for (
      const [input, field] of [
        [{ name: '  ' }, 'name'],
        [{ name: 'x'.repeat(121) }, 'name'],
        [{ expiresAtMs: f.now() }, 'expiresAtMs'],
        [{ expiresAtMs: 1.5 }, 'expiresAtMs'],
        [{ expiresAtMs: Infinity }, 'expiresAtMs'],
      ] as const
    ) {
      const error = await assertRejects(
        () => apiKeys.create(f.admin.id, { ...valid, ...input }),
        UserError,
        'invalid_input',
      );
      assertEquals(error.field, field);
    }
    const { key, apiKey } = await apiKeys.create(f.admin.id, valid);
    assert(/^mfk_[A-Za-z0-9_-]{43}$/.test(key));
    assertEquals(apiKey.name, 'Integration');
    assertEquals(apiKey.prefix, apiKeyTokenPrefix(key));
    assertEquals(apiKey.lastUsedAtMs, null);
    assertEquals(apiKey.expiresAtMs, null);
    const [stored] = await rawSql(f.store).all<{ key_hash: string }>(
      'SELECT key_hash FROM api_keys',
    );
    assertEquals(
      stored.key_hash,
      createHash('sha256').update(key).digest('hex'),
    );
    assertEquals(await apiKeys.list(f.admin.id), [apiKey]);
    assertEquals(await apiKeys.authenticate((await f.signIn()).key), null);
    assertEquals(await apiKeys.authenticate(key + 'x'), null);
  } finally {
    await f.close();
  }
});

Deno.test('API key auth reads the current role, throttles activity, and ends expiry once', async () => {
  const f = await authFixture();
  try {
    const { apiKeys, users } = f.auth;
    const other = await users.create(f.admin.id, {
      username: 'other',
      password: 'password-other',
      role: 'admin',
    });
    const expiresAtMs = f.now() + 120000;
    const { key, apiKey } = await apiKeys.create(other.id, {
      name: 'App',
      level: 'admin',
      expiresAtMs,
    });
    const ended: KeysEnded[] = [];
    apiKeys.onKeysEnded((event) => ended.push(event));
    assertEquals(
      (await apiKeys.authenticate(key, { touch: false }))?.apiKey.lastUsedAtMs,
      null,
    );
    const initialUse = f.now();
    assertEquals((await apiKeys.authenticate(key))?.effectiveLevel, 'admin');
    await users.setRole(f.admin.id, other.id, 'user');
    await assertRejects(
      () => apiKeys.create(other.id, { name: 'Admin', level: 'admin' }),
      UserError,
      'forbidden',
    );
    f.advance(59999);
    const auth = await apiKeys.authenticate(key);
    assertEquals(auth?.effectiveLevel, 'full');
    assertEquals(auth?.apiKey.lastUsedAtMs, initialUse);
    f.advance(1);
    assertEquals(
      (await apiKeys.authenticate(key))?.apiKey.lastUsedAtMs,
      f.now(),
    );
    assertEquals(
      (await apiKeys.list(other.id, f.admin.id))[0].effectiveLevel,
      'full',
    );
    f.advance(60000);
    assertEquals(await apiKeys.authenticate(key), null);
    assertEquals(await apiKeys.authenticate(key), null);
    assertEquals(ended, [{ userId: other.id, keyIds: [apiKey.id] }]);
  } finally {
    await f.close();
  }
});

Deno.test('API key revocation is account-scoped and deletion ends all remaining keys', async () => {
  const notify = createNotify();
  const f = await authFixture(notify);
  try {
    const { apiKeys, users } = f.auth;
    const other = await users.create(f.admin.id, {
      username: 'other',
      password: 'password-other',
      role: 'user',
    });
    const ended: KeysEnded[] = [];
    const invalidated: unknown[] = [];
    apiKeys.onKeysEnded((event) => ended.push(event));
    notify.subscribe((types, keys, audience) => {
      if (types.includes('api-keys')) invalidated.push({ keys, audience });
    });
    const first = await apiKeys.create(other.id, {
      name: 'First',
      level: 'full',
    });
    f.advance(1);
    const last = await apiKeys.create(other.id, {
      name: 'Last',
      level: 'readonly',
    });
    assertEquals((await apiKeys.list(other.id)).map((key) => key.id), [
      first.apiKey.id,
      last.apiKey.id,
    ]);
    await assertRejects(
      () => apiKeys.revokeOwn(f.admin.id, first.apiKey.id),
      UserError,
      'not_found',
    );
    await assertRejects(
      () => apiKeys.list(f.admin.id, other.id),
      UserError,
      'forbidden',
    );
    await apiKeys.revoke(f.admin.id, other.id, first.apiKey.id);
    assertEquals(await apiKeys.authenticate(first.key), null);
    await users.delete(f.admin.id, other.id);
    assertEquals(await apiKeys.authenticate(last.key), null);
    assertEquals(ended, [
      { userId: other.id, keyIds: [first.apiKey.id] },
      { userId: other.id, keyIds: [last.apiKey.id] },
    ]);
    assertEquals(invalidated, [
      {
        keys: { 'api-keys': [first.apiKey.id] },
        audience: { userId: other.id },
      },
      {
        keys: { 'api-keys': [last.apiKey.id] },
        audience: { userId: other.id },
      },
      {
        keys: { 'api-keys': [first.apiKey.id] },
        audience: { userId: other.id },
      },
      {
        keys: { 'api-keys': [last.apiKey.id] },
        audience: { userId: other.id },
      },
    ]);
  } finally {
    await f.close();
  }
});

Deno.test('API key playback uses the key name, and expiry prevents late reports', async () => {
  const f = await authFixture();
  try {
    const nowPlaying = createNowPlaying(f.store, {
      state: f.state,
      now: f.now,
    });
    const { apiKey } = await f.auth.apiKeys.create(f.admin.id, {
      name: 'Headless player',
      level: 'full',
      expiresAtMs: f.now() + 1000,
    });
    const report = {
      userId: f.admin.id,
      apiKeyId: apiKey.id,
      run: 1,
      sequence: 0,
      trackId: 'song',
      state: 'playing',
      positionMs: 0,
      playbackRate: 1,
      ignoreScrobble: true,
    } as const;
    assertEquals(await nowPlaying.reportSession(report, 10000), true);
    assertEquals((await nowPlaying.list()).map((row) => row.client), [
      apiKey.name,
    ]);
    f.advance(1000);
    assertEquals(
      await nowPlaying.reportSession({ ...report, sequence: 1 }, 10000),
      false,
    );
    assertEquals(await nowPlaying.list(), []);
    assertEquals(await nowPlaying.expire(), true);
    assertEquals(await nowPlaying.expire(), false);
  } finally {
    await f.close();
  }
});
