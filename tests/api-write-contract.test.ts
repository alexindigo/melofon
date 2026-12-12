import { assertEquals } from '@std/assert';
import { apiFixture, error } from './helpers/api.ts';

Deno.test('write contract: DELETE returns 204 with no body', async () => {
  const f = await apiFixture();
  try {
    const { credential } = await f.login('bearer');
    const response = await f.json(
      '/api/v1/session',
      'DELETE',
      undefined,
      credential,
    );
    assertEquals(response.status, 204);
    assertEquals(response.body, null);
    await error(await f.get('/api/v1/me', credential), 401, 'unauthenticated');
  } finally {
    await f.close();
  }
});

Deno.test('write contract: PATCH and PUT return 200 with a named resource', async () => {
  const f = await apiFixture();
  try {
    const { credential } = await f.login('bearer');
    const patch = await f.json('/api/v1/me', 'PATCH', {
      displayName: 'Updated',
    }, credential);
    assertEquals(patch.status, 200);
    const patched = await patch.json();
    assertEquals(Object.keys(patched), ['me']);
    assertEquals(patched.me.displayName, 'Updated');
    assertEquals(await (await f.get('/api/v1/me', credential)).json(), patched);

    const put = await f.json('/api/v1/me/password', 'PUT', {
      current: 'password-admin',
      new: 'replacement-password',
    }, credential);
    assertEquals(put.status, 200);
    const changed = await put.json();
    assertEquals(Object.keys(changed), ['user']);
    const next = await f.login('bearer', 'admin', 'replacement-password');
    assertEquals(changed.user.id, next.body.me.id);
  } finally {
    await f.close();
  }
});

Deno.test('write contract: create returns 201 with a named resource', async () => {
  const f = await apiFixture();
  try {
    const { credential } = await f.login('bearer');
    const response = await f.json('/api/v1/admin/users', 'POST', {
      username: 'contract-reader',
      password: 'reader-password',
    }, credential);
    assertEquals(response.status, 201);
    const created = await response.json();
    assertEquals(Object.keys(created), ['user']);
    assertEquals(created.user.username, 'contract-reader');
    const detail = await f.get(
      `/api/v1/admin/users/${created.user.id}`,
      credential,
    );
    assertEquals(detail.status, 200);
    assertEquals(await detail.json(), created);
  } finally {
    await f.close();
  }
});

Deno.test('write contract: login returns 201 with me and a nullable key', async () => {
  const f = await apiFixture();
  try {
    const cookie = await f.login('cookie');
    assertEquals(Object.keys(cookie.body).sort(), ['key', 'me']);
    assertEquals(cookie.body.key, null);
    assertEquals(
      await (await f.get('/api/v1/me', cookie.credential)).json(),
      { me: cookie.body.me },
    );
    const bearer = await f.login('bearer');
    assertEquals(Object.keys(bearer.body).sort(), ['key', 'me']);
    assertEquals(await (await f.get('/api/v1/me', bearer.credential)).json(), {
      me: bearer.body.me,
    });
  } finally {
    await f.close();
  }
});
