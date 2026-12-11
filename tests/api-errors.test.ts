import { HttpError } from '@pathfinder/pathfinder';
import { assertEquals, assertRejects } from '@std/assert';
import { core } from '#melofon/errors.ts';
import { SignInError } from '../src/authentication.ts';
import { UserError } from '../src/user-errors.ts';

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
