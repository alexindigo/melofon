import type { ApiErrorBody } from '#protocol/types.ts';
import { type Context, HttpError } from '@pathfinder/pathfinder';

const secretErrors: Record<string, string> = {
  secret_missing: 'MELOFON_SECRET is required for saved speaker credentials',
  secret_unavailable: 'Speaker credential encryption is unavailable',
  invalid_ciphertext: 'Saved speaker credential is malformed',
  unsupported_ciphertext: 'Saved speaker credential version is unsupported',
  authentication_failed:
    'Saved speaker credential could not be authenticated; restore MELOFON_SECRET or re-enter the password/pair again',
};

export default function internalError(_request: unknown, context: Context) {
  const body = context.error instanceof HttpError ? context.error.body : null;
  if (body && typeof body === 'object' && 'code' in body) {
    const { code } = body;
    if (typeof code === 'string' && Object.hasOwn(secretErrors, code)) {
      return Response.json(
        { code, message: secretErrors[code] } satisfies ApiErrorBody,
        { status: 500, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    if (code === 'persistence_failed') {
      return Response.json(
        {
          code,
          message: 'Speaker configuration could not be saved',
        } satisfies ApiErrorBody,
        { status: 500 },
      );
    }
  }
  return Response.json(
    {
      code: 'internal_error',
      message: 'Internal server error',
    } satisfies ApiErrorBody,
    { status: 500 },
  );
}
