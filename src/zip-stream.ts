import { convertedMp3Body, openId3v23Mp3 } from './id3v23.ts';
import { ownResponseBody, ResponseBodyCleanupError } from './response-body.ts';
import { openLibraryFile } from './library-files.ts';
import type { SongPlaces } from './song-file.ts';
import { openZipEntry, type ZipService } from './zip.ts';

const MAX_UINT16 = 0xffff;
const MAX_UINT32 = 0xffffffffn;
const ZIP64_VERSION = 45;
const FLAGS = 0x0808; // UTF-8 and data descriptor.
const encoder = new TextEncoder();

function makeCrc32Table() {
  const table = new Uint32Array(256);
  for (let byte = 0; byte < table.length; byte++) {
    let crc = byte;
    for (let bit = 0; bit < 8; bit++) {
      crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
    }
    table[byte] = crc;
  }
  return table;
}

const crc32Table = makeCrc32Table();

/** Pass zero initially, then feed the returned CRC into the next update. */
export function crc32Update(crc: number, bytes: Uint8Array): number {
  let register = ~crc;
  for (let index = 0; index < bytes.length; index++) {
    register = (register >>> 8) ^ crc32Table[(register ^ bytes[index]) & 0xff];
  }
  return (~register) >>> 0;
}

function dosTimestamp(date: Date) {
  return ((date.getFullYear() - 1980) << 25) |
    ((date.getMonth() + 1) << 21) | (date.getDate() << 16) |
    (date.getHours() << 11) | (date.getMinutes() << 5) |
    (date.getSeconds() >>> 1);
}

function zip64Extra(values: readonly bigint[]) {
  if (values.length === 0) return new Uint8Array(0);
  const extra = new Uint8Array(4 + 8 * values.length);
  const view = new DataView(extra.buffer);
  view.setUint16(0, 0x0001, true);
  view.setUint16(2, extra.length - 4, true);
  for (const [index, value] of values.entries()) {
    view.setBigUint64(4 + 8 * index, value, true);
  }
  return extra;
}

interface FileHeader {
  name: Uint8Array;
  date: Date;
  zip64: boolean;
}

interface CentralHeader extends FileHeader {
  crc: number;
  size: bigint;
  offset: bigint;
}

/** PKWARE APPNOTE 4.3.7 and 4.5.3. Unknown sizes go in the descriptor. */
export function localFileHeader({ name, date, zip64 }: FileHeader) {
  if (name.length > MAX_UINT16) throw new RangeError('ZIP filename too long');
  const extra = zip64Extra(zip64 ? [0n, 0n] : []);
  const bytes = new Uint8Array(30 + name.length + extra.length);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x04034b50, true);
  view.setUint16(4, zip64 ? ZIP64_VERSION : 20, true);
  view.setUint16(6, FLAGS, true);
  view.setUint32(10, dosTimestamp(date), true);
  if (zip64) {
    view.setUint32(18, Number(MAX_UINT32), true);
    view.setUint32(22, Number(MAX_UINT32), true);
  }
  view.setUint16(26, name.length, true);
  view.setUint16(28, extra.length, true);
  bytes.set(name, 30);
  bytes.set(extra, 30 + name.length);
  return bytes;
}

/** PKWARE APPNOTE 4.3.9. Stored compressed and uncompressed sizes match. */
export function dataDescriptor(crc: number, size: bigint, zip64: boolean) {
  const bytes = new Uint8Array(zip64 ? 24 : 16);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x08074b50, true);
  view.setUint32(4, crc, true);
  if (zip64) {
    view.setBigUint64(8, size, true);
    view.setBigUint64(16, size, true);
  } else {
    view.setUint32(8, Number(size), true);
    view.setUint32(12, Number(size), true);
  }
  return bytes;
}

/** PKWARE APPNOTE 4.3.12 and 4.5.3. Extend precisely the sentinel fields. */
export function centralDirectoryHeader(
  { name, date, zip64, crc, size, offset }: CentralHeader,
) {
  const largeOffset = offset >= MAX_UINT32;
  const extraValues = zip64 ? [size, size] : [];
  if (largeOffset) extraValues.push(offset);
  const extra = zip64Extra(extraValues);
  const bytes = new Uint8Array(46 + name.length + extra.length);
  const view = new DataView(bytes.buffer);
  const version = zip64 || largeOffset ? ZIP64_VERSION : 20;
  view.setUint32(0, 0x02014b50, true);
  view.setUint16(4, version, true);
  view.setUint16(6, version, true);
  view.setUint16(8, FLAGS, true);
  view.setUint32(12, dosTimestamp(date), true);
  view.setUint32(16, crc, true);
  view.setUint32(20, Number(zip64 ? MAX_UINT32 : size), true);
  view.setUint32(24, Number(zip64 ? MAX_UINT32 : size), true);
  view.setUint16(28, name.length, true);
  view.setUint16(30, extra.length, true);
  view.setUint32(42, Number(largeOffset ? MAX_UINT32 : offset), true);
  bytes.set(name, 46);
  bytes.set(extra, 46 + name.length);
  return bytes;
}

/** PKWARE APPNOTE 4.3.14-16. The ZIP64 end record precedes its locator. */
export function endOfCentralDirectory(
  count: number,
  size: bigint,
  offset: bigint,
) {
  const zip64 = count >= MAX_UINT16 || size >= MAX_UINT32 ||
    offset >= MAX_UINT32;
  const standardOffset = zip64 ? 76 : 0;
  const bytes = new Uint8Array(standardOffset + 22);
  const view = new DataView(bytes.buffer);
  if (zip64) {
    view.setUint32(0, 0x06064b50, true);
    view.setBigUint64(4, 44n, true);
    view.setUint16(12, ZIP64_VERSION, true);
    view.setUint16(14, ZIP64_VERSION, true);
    view.setBigUint64(24, BigInt(count), true);
    view.setBigUint64(32, BigInt(count), true);
    view.setBigUint64(40, size, true);
    view.setBigUint64(48, offset, true);
    view.setUint32(56, 0x07064b50, true);
    view.setBigUint64(64, offset + size, true);
    view.setUint32(72, 1, true); // One disk.
  }
  view.setUint32(standardOffset, 0x06054b50, true);
  view.setUint16(standardOffset + 8, Math.min(count, MAX_UINT16), true);
  view.setUint16(standardOffset + 10, Math.min(count, MAX_UINT16), true);
  view.setUint32(
    standardOffset + 12,
    Number(size >= MAX_UINT32 ? MAX_UINT32 : size),
    true,
  );
  view.setUint32(
    standardOffset + 16,
    Number(offset >= MAX_UINT32 ? MAX_UINT32 : offset),
    true,
  );
  return bytes;
}

async function openEntry(path: string, signal: AbortSignal, id3v23?: boolean) {
  const converted = id3v23 ? await openId3v23Mp3(path) : null;
  if (converted) {
    return { body: convertedMp3Body(converted), size: converted.totalBytes };
  }
  signal.throwIfAborted();
  const file = await openLibraryFile(path, { signal, sound: true });
  try {
    signal.throwIfAborted();
    const { size } = await file.stat();
    // The iterator joins a pending file read before closing the descriptor.
    return { body: ownResponseBody(ReadableStream.from(file.readable)), size };
  } catch (error) {
    file.close();
    throw error;
  }
}

async function* archiveChunks(
  entries: Parameters<ZipService['stream']>[0],
  signal: AbortSignal,
  id3v23?: boolean,
  songPlaces?: SongPlaces,
) {
  const centralDirectory: Uint8Array[] = [];
  const date = new Date();
  let offset = 0n;
  for (const entry of entries) {
    signal.throwIfAborted();
    const name = encoder.encode(entry.name);
    const { body, size: expectedSize } = (await openZipEntry(
      entry,
      songPlaces,
      (path) => openEntry(path, signal, id3v23),
      signal,
    ))!;
    const closeOnAbort = function closeOnAbort() {
      // Start cleanup even if this iterator is suspended at a yield.
      // The finally below joins the same cleanup and propagates its errors.
      void body.close(signal.reason).catch(() => {});
    };
    signal.addEventListener('abort', closeOnAbort, { once: true });
    const zip64 = offset >= MAX_UINT32 || BigInt(expectedSize) >= MAX_UINT32;
    const start = offset;
    let crc = 0;
    let size = 0n;
    try {
      signal.throwIfAborted();
      const header = localFileHeader({ name, date, zip64 });
      offset += BigInt(header.length);
      yield header;
      for await (const chunk of body.stream) {
        signal.throwIfAborted();
        size += BigInt(chunk.length);
        // A concurrently growing file cannot change the already sent header.
        if (!zip64 && size >= MAX_UINT32) {
          throw new Error('ZIP entry grew beyond its header');
        }
        crc = crc32Update(crc, chunk);
        yield chunk;
      }
    } finally {
      signal.removeEventListener('abort', closeOnAbort);
      await body.close(signal.reason);
    }
    const descriptor = dataDescriptor(crc, size, zip64);
    offset += size + BigInt(descriptor.length);
    centralDirectory.push(
      centralDirectoryHeader({ name, date, zip64, crc, size, offset: start }),
    );
    yield descriptor;
  }
  const directoryStart = offset;
  for (const header of centralDirectory) {
    offset += BigInt(header.length);
    yield header;
  }
  yield endOfCentralDirectory(
    centralDirectory.length,
    offset - directoryStart,
    directoryStart,
  );
}

export function createZipStream(
  entries: Parameters<ZipService['stream']>[0],
  options?: Parameters<ZipService['stream']>[1],
  songPlaces?: SongPlaces,
): ReturnType<ZipService['stream']> {
  const requestSignal = options?.signal;
  const cancellation = new AbortController();
  const { signal } = cancellation;
  const chunks = archiveChunks(entries, signal, options?.id3v23, songPlaces);
  const completion = Promise.withResolvers<void>();
  void completion.promise.catch(() => {});
  let output: ReadableStreamDefaultController<Uint8Array>;

  function finish(failure?: { error: unknown }) {
    requestSignal?.removeEventListener('abort', abort);
    if (failure) completion.reject(failure.error);
    else completion.resolve();
  }

  function cancel(reason: unknown) {
    if (!signal.aborted) {
      cancellation.abort(reason);
      // return() joins the current pull and its finally before settling.
      void chunks.return(undefined).then(
        () => finish(),
        (error) => finish({ error }),
      );
    }
    return completion.promise;
  }

  function abort() {
    output.error(requestSignal?.reason);
    void cancel(requestSignal?.reason).catch(() => {});
  }

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      output = controller;
      requestSignal?.addEventListener('abort', abort, { once: true });
      if (requestSignal?.aborted) abort();
    },
    async pull(controller) {
      try {
        const chunk = await chunks.next();
        if (signal.aborted) return;
        if (chunk.done) {
          controller.close();
          finish();
        } else controller.enqueue(chunk.value);
      } catch (error) {
        if (!signal.aborted || error instanceof ResponseBodyCleanupError) {
          controller.error(error);
          finish({ error });
        }
      }
    },
    cancel,
  }, { highWaterMark: 1 });
  return { stream, completion: completion.promise };
}
