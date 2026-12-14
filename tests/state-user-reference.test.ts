import { assertEquals, assertRejects } from '@std/assert';
import { createState } from '../src/state.ts';
import { openStore } from '../src/store/index.ts';
import { rawSql } from '../src/store/testing.ts';
import { SettingsValidationError } from '../src/settings-schema.ts';
import { SettingsError } from '../src/settings-errors.ts';
import { createNotify } from '../src/notify.ts';

const schema = { type: 'string', reference: 'user', seed: 'firstAdmin' };
const key = 'fixture.account';

Deno.test('user reference: declaration waits for first admin, deterministically seeds once and announces', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-user-reference-' });
  let store = await openStore(dir);
  try {
    const empty = createState(store);
    empty.declare(key, schema);
    assertEquals(await empty.userReference(key), null);
    assertEquals(await empty.getWithRevision(key), {
      value: null,
      revision: 0,
    });
    // The wizard creates its first account, then normal startup declares again.
    await store.users.createFirstAdmin({
      id: 'z-admin',
      username: 'wizard',
      passwordEnc: 'unused-fixture',
    });
    await store.users.create('z-admin', {
      id: 'a-admin',
      username: 'second',
      passwordEnc: 'unused-fixture',
      role: 'admin',
    });
    await store.users.create('z-admin', {
      id: '0-regular',
      username: 'regular',
      passwordEnc: 'unused-fixture',
      role: 'user',
    });
    await rawSql(store).run(
      "UPDATE users SET created_at = TIMESTAMP '2020-01-01'",
    );
    await store.close();
    store = await openStore(dir);
    const notify = createNotify();
    const events: unknown[] = [];
    notify.subscribe((types, keys, audience) =>
      events.push([types, keys, audience])
    );
    const state = createState(store, undefined, notify);
    const seen: unknown[] = [];
    state.onChange((key, value) => seen.push([key, value]));
    state.declare(key, schema);
    assertEquals(await state.userReference(key), {
      id: 'a-admin',
      username: 'second',
    });
    assertEquals(await state.getWithRevision(key), {
      value: 'a-admin',
      revision: 1,
    });
    assertEquals(seen, [[key, 'a-admin']]);
    assertEquals(events, [[['settings'], { settings: [key] }, 'admins']]);
    state.declare(key, schema);
    assertEquals(await state.seedIfUnset(key, 'z-admin'), false);
    assertEquals((await state.getWithRevision(key)).revision, 1);
    await store.users.update('a-admin', 'a-admin', { username: 'renamed' });
    assertEquals(await state.userReference(key), {
      id: 'a-admin',
      username: 'renamed',
    });
    await assertRejects(
      () => state.userReference('unknown'),
      SettingsValidationError,
    );
    state.declare('plain', { type: 'string' });
    await assertRejects(
      () => state.userReference('plain'),
      SettingsValidationError,
    );
    await state.describe();
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('user reference: every write checks existence in the store transaction and rejects batches atomically', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-reference-writes-' });
  const store = await openStore(dir);
  try {
    await store.users.createFirstAdmin({
      id: 'admin',
      username: 'admin',
      passwordEnc: 'unused',
    });
    const state = createState(store);
    state.declare(key, { type: 'string', reference: 'user' });
    state.declare('fixture.flag', { type: 'boolean', default: false });
    const seen: unknown[] = [];
    state.onChange((key, value) => seen.push([key, value]));
    for (
      const write of [
        () => state.set(key, 'absent'),
        () => state.seedIfUnset(key, 'absent'),
        () => store.state.set(key, 'absent', { reference: 'user' }),
        () => store.state.seedIfUnset(key, 'absent', true, false, 'user'),
      ]
    ) await assertRejects(write, SettingsValidationError);
    await assertRejects(() =>
      state.change('admin', [
        { key: 'fixture.flag', value: true },
        { key, value: 'absent' },
      ]), SettingsError);
    await assertRejects(() =>
      store.state.change('admin', [
        { key: 'fixture.flag', value: 'true', writeOnly: false },
        { key, value: 'absent', writeOnly: false, reference: 'user' },
      ]), SettingsError);
    assertEquals(await state.getWithRevision(key), {
      value: null,
      revision: 0,
    });
    assertEquals(await state.getWithRevision('fixture.flag'), {
      value: null,
      revision: 0,
    });
    assertEquals(seen, []);
    assertEquals(await state.seedIfUnset(key, 'admin'), true);
    await state.set(key, 'admin');
    await state.change('admin', [{ key, value: 'admin' }]);
    assertEquals(await state.getWithRevision(key), {
      value: 'admin',
      revision: 3,
    });
    assertEquals(await state.userReference(key), {
      id: 'admin',
      username: 'admin',
    });
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});

Deno.test('user reference: existing selection, stale target and reset tombstone survive reopen without reseeding', async () => {
  const dir = await Deno.makeTempDir({ prefix: 'melofon-reference-reopen-' });
  let store = await openStore(dir);
  try {
    await store.users.createFirstAdmin({
      id: 'admin',
      username: 'admin',
      passwordEnc: 'unused',
    });
    await store.users.create('admin', {
      id: 'selected',
      username: 'selected',
      passwordEnc: 'unused',
      role: 'user',
    });
    const state = createState(store);
    state.declare(key, schema);
    await state.set(key, 'selected');
    await store.users.update('admin', 'selected', { username: 'new-name' });
    await store.close();
    store = await openStore(dir);
    let current = createState(store);
    current.declare(key, schema);
    assertEquals(await current.userReference(key), {
      id: 'selected',
      username: 'new-name',
    });
    // No deletion API is added: simulate an unavailable target at the test-only boundary.
    await rawSql(store).run("DELETE FROM users WHERE id = 'selected'");
    assertEquals(await current.userReference(key), null);
    await store.close();
    store = await openStore(dir);
    current = createState(store);
    current.declare(key, schema);
    assertEquals(await current.userReference(key), null);
    assertEquals(await current.getTyped(key), 'selected');
    await current.change('admin', [{ key, value: null }]);
    const tombstone = await current.getWithRevision(key);
    await store.close();
    store = await openStore(dir);
    current = createState(store);
    current.declare(key, schema);
    assertEquals(await current.userReference(key), null);
    assertEquals(await current.getWithRevision(key), tombstone);
    assertEquals(await current.seedIfUnset(key, 'admin'), false);
  } finally {
    await store.close();
    await Deno.remove(dir, { recursive: true });
  }
});
