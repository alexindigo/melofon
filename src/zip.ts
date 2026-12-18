// app.zip stores already-compressed media without deflating it. Native
// collection downloads stream; download.view uses the buffered archive.
import { BlobWriter, Uint8ArrayReader, ZipWriter } from '@zip-js/zip-js';
import { convertedMp3Body, openId3v23Mp3 } from './id3v23.ts';
import { createZipStream } from './zip-stream.ts';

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

export function createZip(): ZipService {
  return {
    stream: createZipStream,
    async archive(entries, options) {
      const writer = new ZipWriter(new BlobWriter('application/zip'));
      for (const entry of entries) {
        await addEntry(writer, entry, options?.id3v23);
      }
      return await writer.close();
    },
  };
}
