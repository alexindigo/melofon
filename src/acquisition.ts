// Reading for something optional: pictures, lyrics and their suggestions. A scan
// skips the step that needed the file and keeps what is stored for it.

/** Only the read itself is wrapped, never a store or programming error. */
export class AcquisitionError extends Error {
  override name = 'AcquisitionError';
  constructor(readonly path: string, cause: unknown) {
    super(`Could not read ${path}`, { cause });
  }
}

/** A read that was stopped says nothing about its file. */
export function isCancelled(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

export async function acquire<T>(
  path: string,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (isCancelled(error)) throw error;
    throw new AcquisitionError(path, error);
  }
}

const readFailures = new Set([
  'EACCES',
  'EPERM',
  'ENOENT',
  'ENOTDIR',
  'EIO',
  'ESTALE',
  // A network share that went away.
  'ENOTCONN',
  'ETIMEDOUT',
  'EHOSTDOWN',
  'EREMOTEIO',
]);

/** The operating system could not deliver this file. Its content is fine, or
 * nobody knows; a parser's or program's own error is something else. */
export function isReadFailure(error: unknown): boolean {
  return error instanceof Deno.errors.PermissionDenied ||
    error instanceof Deno.errors.NotFound ||
    error instanceof Deno.errors.NotADirectory ||
    readFailures.has((error as { code?: string } | null)?.code ?? '');
}
