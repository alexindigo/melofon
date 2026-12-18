// app.zip stores already-compressed media without deflating it. Native
// collection downloads stream; download.view uses the buffered archive.
import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip-js/zip-js';
import { convertedMp3Body, openId3v23Mp3 } from './id3v23.ts';
import { ownResponseBody, ResponseBodyCleanupError } from './response-body.ts';

export interface ZipEntry {
  /** Path inside the archive (the simulated Artist/Album/01 - Song.mp3). */
  name: string;
  /** Absolute path of the file to read. */
  path: string;
}

export interface ZipService {
  archive(entries: ZipEntry[], options?: { id3v23?: boolean }): Promise<Blob>;
  stream(
    entries: ZipEntry[],
    options?: { id3v23?: boolean; signal?: AbortSignal },
  ): { stream: ReadableStream<Uint8Array>; completion: Promise<void> };
}

async function addEntry(
  writer: ZipWriter<Blob>,
  entry: ZipEntry,
  id3v23?: boolean,
) {
  const converted = id3v23 ? await openId3v23Mp3(entry.path) : null;
  if (!converted) {
    await writer.add(
      entry.name,
      new Uint8ArrayReader(await Deno.readFile(entry.path)),
      {
        level: 0,
      },
    );
    return;
  }
  const body = convertedMp3Body(converted);
  try {
    const input = { readable: body.stream, size: converted.totalBytes };
    await writer.add(entry.name, input, { level: 0 });
  } finally {
    await body.close();
  }
}

async function streamEntry(
  writer: ZipWriter<unknown>,
  entry: ZipEntry,
  signal: AbortSignal,
  id3v23?: boolean,
) {
  const options = { level: 0, dataDescriptor: true, signal };
  const converted = id3v23 ? await openId3v23Mp3(entry.path) : null;
  if (converted) {
    const body = convertedMp3Body(converted);
    try {
      signal.throwIfAborted();
      await writer.add(
        entry.name,
        { readable: body.stream, size: converted.totalBytes },
        options,
      );
    } finally {
      await body.close();
    }
    return;
  }
  signal.throwIfAborted();
  using file = await Deno.open(entry.path, { read: true });
  // Iterator cancellation waits for an in-flight file read before closing.
  const body = ownResponseBody(ReadableStream.from(file.readable));
  try {
    signal.throwIfAborted();
    await writer.add(entry.name, body.stream, options);
  } finally {
    await body.close();
  }
}

const streamArchive: ZipService['stream'] = function streamArchive(
  entries,
  options,
) {
  const requestSignal = options?.signal;
  const cancellation = new AbortController();
  const signal = requestSignal
    ? AbortSignal.any([requestSignal, cancellation.signal])
    : cancellation.signal;
  let output!: TransformStreamDefaultController<Uint8Array>;
  const transformer = {
    start(controller: TransformStreamDefaultController<Uint8Array>) {
      output = controller;
    },
    cancel(reason: unknown) {
      cancellation.abort(reason);
    },
  };
  const transform = new TransformStream<Uint8Array, Uint8Array>(
    transformer,
    { highWaterMark: 1 },
    { highWaterMark: 1 },
  );
  // Stored entries only need CRC calculation. Keep cancellation in the same
  // stream pipeline rather than handing it across a worker boundary.
  const writer = new ZipWriter(transform.writable, {
    zip64: true,
    useWebWorkers: false,
  });

  function abort() {
    // ZIP headers and the central directory write directly to the transform.
    // Unblock those writes as well as the signal-aware entry data pipe.
    output.error(requestSignal?.reason);
  }

  async function writeArchive() {
    requestSignal?.addEventListener('abort', abort, { once: true });
    if (requestSignal?.aborted) abort();
    try {
      for (const entry of entries) {
        signal.throwIfAborted();
        await streamEntry(writer, entry, signal, options?.id3v23);
      }
      signal.throwIfAborted();
      await writer.close();
    } catch (error) {
      if (!signal.aborted || error instanceof ResponseBodyCleanupError) {
        output.error(error);
        throw error;
      }
    } finally {
      requestSignal?.removeEventListener('abort', abort);
    }
  }

  const completion = writeArchive();
  // A producer can fail before the consumer starts reading the body.
  void completion.catch(() => {});
  return { stream: transform.readable, completion };
};

export function createZip(): ZipService {
  return {
    stream: streamArchive,
    async archive(entries, options) {
      const writer = new ZipWriter(new BlobWriter('application/zip'));
      for (const entry of entries) {
        await addEntry(writer, entry, options?.id3v23);
      }
      return await writer.close();
    },
  };
}
