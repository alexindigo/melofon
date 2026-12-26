import type { HatContext } from './types.ts';
import { invalidField, unknownField } from './errors.ts';

export function queryFields(
  params: URLSearchParams,
  allowed: string[],
  repeatable?: string,
): URLSearchParams {
  for (const key of params.keys()) {
    if (!allowed.includes(key)) unknownField(key, 'Unknown query parameter');
    if (key !== repeatable && params.getAll(key).length !== 1) {
      invalidField(key, 'Repeated query parameter');
    }
  }
  return params;
}

/** Whether a query's percent-encoding is valid UTF-8. URLSearchParams would
 * silently replace invalid bytes, giving another value than the one sent. */
export function wellFormedQuery(search: string): boolean {
  try {
    // A % that starts no byte is literal text to URLSearchParams too.
    decodeURIComponent(search.replace(/%(?![0-9a-f]{2})/gi, '%25'));
    return true;
  } catch {
    return false;
  }
}

export function fields(context: HatContext, allowed: string[]) {
  const body = context.state.json;
  const unknown = Object.keys(body).find((key) => !allowed.includes(key));
  if (unknown !== undefined) unknownField(unknown);
  return body;
}
export function volume(context: HatContext): number {
  const { volume } = fields(context, ['volume']);
  if (
    typeof volume !== 'number' || !Number.isInteger(volume) ||
    volume < 0 || volume > 100
  ) invalidField('volume', 'volume must be an integer from 0 to 100');
  return volume;
}
export function text(body: Record<string, unknown>, key: string): string {
  if (typeof body[key] !== 'string') {
    invalidField(key, `${key} must be a string`);
  }
  return body[key];
}
export function optionalText(
  body: Record<string, unknown>,
  key: string,
): string | undefined {
  return body[key] === undefined ? undefined : text(body, key);
}
export function optionalBoolean(
  body: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const value = body[key];
  if (value !== undefined && typeof value !== 'boolean') {
    invalidField(key, `${key} must be a boolean`);
  }
  return value;
}
export function nullableText(
  body: Record<string, unknown>,
  key: string,
): string | null | undefined {
  if (body[key] === null) return null;
  const value = optionalText(body, key);
  if (value === '') invalidField(key, `${key} must not be empty; use null`);
  return value;
}
export function role(
  body: Record<string, unknown>,
): 'admin' | 'user' | undefined {
  if (
    body.role === undefined || body.role === 'admin' || body.role === 'user'
  ) return body.role;
  invalidField('role', 'role must be admin or user');
}
export function username(body: Record<string, unknown>): string {
  const value = text(body, 'username');
  if (!value.trim()) invalidField('username', 'username must not be empty');
  return value;
}
