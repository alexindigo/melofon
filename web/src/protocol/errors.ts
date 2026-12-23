import type { ApiErrorBody } from './types.ts';

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function retryAfterSeconds(header: string | null): number | null {
  const seconds = Number(header);
  return header && /^\d+$/.test(header) && Number.isSafeInteger(seconds)
    ? seconds
    : null;
}

export class ApiError extends Error {
  override name = 'ApiError';
  readonly code: string;
  readonly details: ApiErrorBody['details'];

  constructor(
    readonly status: number,
    body: unknown,
    readonly retryAfter: number | null = null,
  ) {
    const fields = isObject(body) ? body : {};
    super(
      typeof fields.message === 'string'
        ? fields.message
        : `Request failed (${status}).`,
    );
    this.code = typeof fields.code === 'string' ? fields.code : 'http_error';
    this.details = isObject(fields.details) ? fields.details : undefined;
  }
}

/** The original draft is no longer a valid basis for another submission. */
export class StaleEditError extends Error {
  override name = 'StaleEditError';
}

export function originGuidance(error: unknown): string | null {
  return error instanceof ApiError && error.status === 403 &&
      error.code === 'origin'
    ? 'Open Melofon at its configured address. If you use a reverse proxy, check server.baseUrl and the forwarded Host header.'
    : null;
}
