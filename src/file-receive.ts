// Raw file receiving, independent of library identity and publication policy.
// Callers validate directory ownership and own handle closure and part removal.
import { createHash } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { IdleLimit } from './body-idle.ts';
import {
  inLibraryLanes,
  libraryCall,
  listFolderNow,
  openingLibraryCall,
} from './library-files.ts';

export type FileReceiveCode =
  | 'invalid_field'
  | 'upload_incomplete'
  | 'too_large';
type ReceiveFailure = (
  code: FileReceiveCode,
  message: string,
  field?: string,
) => Error;

/** Keep each caller's error family without coupling receiving to that service. */
export function createFileReceiver(failure: ReceiveFailure) {
  function length(value?: string | null): number | undefined {
    if (value === undefined || value === null) return undefined;
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) {
      throw failure(
        'invalid_field',
        'Invalid Content-Length',
        'Content-Length',
      );
    }
    return Number(value);
  }

  function digest(value?: string | null): string | undefined {
    if (value === undefined || value === null) return undefined;
    const match = /^sha-256=:([A-Za-z0-9+/]{43}=):$/.exec(value);
    if (match) {
      const bytes = Uint8Array.from(atob(match[1]), (c) => c.charCodeAt(0));
      if (btoa(String.fromCharCode(...bytes)) === match[1]) {
        return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(
          '',
        );
      }
    }
    throw failure('invalid_field', 'Invalid Content-Digest', 'Content-Digest');
  }

  /** Reader cancellation unblocks a pending body on close, disconnect or when
   * the client goes silent. A slow client that keeps sending is never cut off. */
  async function receive(
    body: ReadableStream<Uint8Array> | null,
    signal: AbortSignal,
    idle: IdleLimit,
    max: number,
    length: number | undefined,
    digest: string | undefined,
    file?: { write(buffer: Uint8Array): Promise<{ bytesWritten: number }> },
  ) {
    if (!body) {
      throw failure('upload_incomplete', 'Upload body is missing');
    }
    const reader = body.getReader();
    let cancellation: Promise<void> | undefined;
    let silent = false;
    function cancel(reason: unknown) {
      cancellation ??= reader.cancel(reason).catch(() => {});
    }
    function abort() {
      cancel(signal.reason);
    }
    const silence = idle(() => {
      silent = true;
      cancel(new DOMException('Upload stopped arriving', 'TimeoutError'));
    });
    signal.addEventListener('abort', abort, { once: true });
    const hash = createHash('sha256');
    let sizeBytes = 0;
    try {
      signal.throwIfAborted();
      for (;;) {
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          // Time spent on our own disk is not the client's silence.
          silence.start();
          chunk = await reader.read();
        } catch {
          throw failure('upload_incomplete', 'Upload body interrupted');
        }
        signal.throwIfAborted();
        if (silent) {
          throw failure('upload_incomplete', 'Upload stopped arriving');
        }
        if (chunk.done) break;
        if (!chunk.value.length) continue;
        silence.stop();
        sizeBytes += chunk.value.length;
        if (sizeBytes > max) {
          throw failure('too_large', 'Upload is too large');
        }
        if (length !== undefined && sizeBytes > length) {
          throw failure('upload_incomplete', 'Upload length mismatch');
        }
        hash.update(chunk.value);
        if (file) {
          let at = 0;
          while (at < chunk.value.length) {
            signal.throwIfAborted();
            at += (await file.write(chunk.value.subarray(at))).bytesWritten;
          }
        }
      }
      const sha256 = hash.digest('hex');
      if (
        sizeBytes === 0 || (length !== undefined && sizeBytes !== length) ||
        (digest !== undefined && digest !== sha256)
      ) {
        throw failure('upload_incomplete', 'Upload verification failed');
      }
      return { sizeBytes, sha256 };
    } finally {
      silence.stop();
      signal.removeEventListener('abort', abort);
      await (cancellation ?? reader.cancel().catch(() => {}));
      reader.releaseLock();
    }
  }

  return { length, digest, receive };
}

export async function createReceivePart(directory: string) {
  const path = join(directory, `${crypto.randomUUID()}.part`);
  // Node filesystem errors retain errno codes, notably ENOSPC and EDQUOT.
  const file = await openingLibraryCall(path, () => open(path, 'wx', 0o600));
  return { path, file: inLibraryLanes(file, path, ['write', 'sync', 'chmod']) };
}

export async function removeReceivePart(directory: string, part: string) {
  if (dirname(part) !== directory) throw new Error('Unowned upload part');
  try {
    await libraryCall(part, () => unlink(part));
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'ENOENT') throw error;
  }
}

export async function cleanReceiveParts(directory: string) {
  for (const entry of await listFolderNow(directory)) {
    if (
      entry.isFile &&
      /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.part$/.test(entry.name)
    ) {
      await removeReceivePart(directory, join(directory, entry.name));
    }
  }
}
