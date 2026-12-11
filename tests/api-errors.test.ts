import { HttpError } from '@pathfinder/pathfinder';
import { assertEquals, assertRejects } from '@std/assert';
import { core } from '#melofon/errors.ts';
import { SignInError } from '../src/authentication.ts';
import { UserError } from '../src/user-errors.ts';
import { apiFixture } from './helpers/api.ts';

Deno.test('API error mapping: sign-in failure and password changes have distinct errors', async () => {
  const invalid = new UserError('invalid_credentials');
  for (
    const [failure, scope, status, expected] of [
      [
        new SignInError('invalid_credentials'),
        undefined,
        401,
        'invalid_credentials',
      ],
      [invalid, undefined, 403, 'wrong_password'],
      [invalid, 'forbidden', 403, 'forbidden'],
    ] as const
  ) {
    const response = await assertRejects(
      () => core(() => Promise.reject(failure), scope),
      HttpError,
    );
    assertEquals(response.status, status);
    assertEquals((response.body as { code: string }).code, expected);
  }
});

Deno.test('native API error envelope names the rejected input key', async () => {
  const f = await apiFixture();
  try {
    const { credential } = await f.login('bearer');
    const url = '/api/v1/me/queue';
    const cases = [
      [{ songIds: [], typo: true }, 'unknown_field', 'typo'],
      [{ songIds: 42 }, 'invalid_field', 'songIds'],
    ] as const;
    for (const [input, code, field] of cases) {
      const response = await f.json(url, 'PUT', input, credential);
      const body = await response.json();
      assertEquals(response.status, 400);
      assertEquals(typeof body.message, 'string');
      assertEquals(body, { code, message: body.message, details: { field } });
    }
  } finally {
    await f.close();
  }
});

Deno.test('native API distinguishes a missing upgrade and malformed artwork path ID', async () => {
  const f = await apiFixture();
  try {
    const { credential } = await f.login('bearer');
    const upgrade = await f.get('/api/v1/events', credential);
    assertEquals([upgrade.status, (await upgrade.json()).code], [
      426,
      'upgrade_required',
    ]);
    const artwork = await f.get('/api/v1/artwork/wrong:kind', credential);
    assertEquals([artwork.status, (await artwork.json()).code], [
      404,
      'not_found',
    ]);
  } finally {
    await f.close();
  }
});
